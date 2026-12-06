import { splitFloorOperationsIntoBatches } from './cad-multistory-orchestrator.mjs';

const stage = '07_delivery';
const syntheticFloorPlanTypeId = 930001;
const nativeId = value => Number.isSafeInteger(value) && value > 0;

// Autodesk BuiltInParameter IDs let ModelExecutor resolve fields in any Revit UI language.
const openingFields = [-1001203, -1001301, -1001300]; // Mark, Width, Height
const roomFields = [-1006901, -1006900, -1006902]; // Number, Name, Area
const structuralFields = [-1001203, -1002050]; // Mark, Family and Type
const schedules = [
  ['doors', 'OST_Doors', 'AI-门明细表', openingFields],
  ['windows', 'OST_Windows', 'AI-窗明细表', openingFields],
  ['rooms', 'OST_Rooms', 'AI-房间明细表', roomFields]
];
const structuralSchedules = [
  ['beams', 'OST_StructuralFraming', 'AI-结构梁明细表', structuralFields],
  ['columns', 'OST_StructuralColumns', 'AI-结构柱明细表', structuralFields]
];

function viewScale(value, field) {
  const scale = value ?? 100;
  if (!Number.isInteger(scale) || scale < 1 || scale > 24000) {
    throw new RangeError(`${field} must be an integer in [1, 24000].`);
  }
  return scale;
}

function buildSectionCuts(grid, levels) {
  const x = Object.values(grid?.verticalMm ?? grid?.vertical ?? {}).filter(Number.isFinite);
  const y = Object.values(grid?.horizontalMm ?? grid?.horizontal ?? {}).filter(Number.isFinite);
  const z = levels.map(level => level?.elevationMm).filter(Number.isFinite);
  if (x.length < 2 || y.length < 2 || z.length < 2) return null;

  const [minX, maxX] = [Math.min(...x), Math.max(...x)];
  const [minY, maxY] = [Math.min(...y), Math.max(...y)];
  const [lowZ, highZ] = [Math.min(...z), Math.max(...z)];
  const spanX = maxX - minX;
  const spanY = maxY - minY;
  const midX = minX + spanX / 2;
  const midY = minY + spanY / 2;
  const minZMm = lowZ - 1000;
  const maxZMm = highZ + 4000;
  if (spanX < 10 || spanY < 10 || lowZ === highZ ||
      !Number.isFinite(maxZMm - minZMm) || maxZMm - minZMm < 10) return null;

  const cutX = { start: { xMm: minX, yMm: midY }, end: { xMm: maxX, yMm: midY }, depthMm: spanY / 2 + 2000 };
  const cutY = { start: { xMm: midX, yMm: minY }, end: { xMm: midX, yMm: maxY }, depthMm: spanX / 2 + 2000 };
  if (Math.max(cutX.depthMm, cutY.depthMm) > 1e6) return null;

  const cuts = spanX >= spanY ? [cutX, cutY] : [cutY, cutX];
  return cuts.map(cut => ({ ...cut, minZMm, maxZMm }));
}

function buildElevationMarkerBounds(globalGridTable) {
  const xs = (globalGridTable?.vertical ?? []).map(grid => grid.coordMm).filter(Number.isFinite);
  const ys = (globalGridTable?.horizontal ?? []).map(grid => grid.coordMm).filter(Number.isFinite);
  if (xs.length < 2 || ys.length < 2) return null;
  const minX = Math.min(...xs), maxX = Math.max(...xs);
  const minY = Math.min(...ys), maxY = Math.max(...ys);
  const span = Math.max(maxX - minX, maxY - minY);
  if (!Number.isFinite(span) || span < 100) return null;
  return {
    center: { xMm: Math.round((minX + maxX) / 2), yMm: Math.round((minY + maxY) / 2) },
    offsetMm: Math.min(500000, Math.max(2000, Math.round(span / 2 + 5000)))
  };
}

export function buildDeliveryStageOperations({
  boundLevels = [], globalGridTable = null, revitCatalog = null, isLiveCatalog = false, options = {}
} = {}) {
  const result = {
    operations: [], batches: [],
    summary: { planViewCount: 0, view3dCount: 0, sectionCount: 0, scheduleCount: 0, sheetCount: 0 },
    warnings: []
  };
  if (options.includeDelivery !== true) return result;
  const { operations, summary, warnings } = result;
  const catalogId = key => [options[key], revitCatalog?.[key]].find(nativeId);

  if (boundLevels.length) {
    const typeId = catalogId('floorPlanViewFamilyTypeId') ?? (isLiveCatalog ? undefined : syntheticFloorPlanTypeId);
    if (!typeId) {
      warnings.push('Stage 7 skipped floor plans: Revit catalog is missing floorPlanViewFamilyTypeId (FloorPlan).');
    } else {
      const scale = viewScale(options.planScale, 'planScale');
      for (const [index, level] of boundLevels.entries()) {
        const name = level?.name?.trim() || level?.floorKey?.trim();
        if (!name || !nativeId(level?.levelId)) {
          warnings.push(`Stage 7 skipped floor plan ${index + 1}: level name or levelId is unavailable.`);
          continue;
        }
        operations.push({ operationType: 'create_view_plan', id: `view_plan_${index + 1}`,
          viewFamilyTypeId: typeId, levelId: level.levelId, name: `AI-平面-${name}`, scale });
        summary.planViewCount++;
      }
    }
  }

  const view3dFamilyTypeId = catalogId('view3dFamilyTypeId');
  if (isLiveCatalog && view3dFamilyTypeId === undefined) {
    warnings.push('Stage 7 skipped the 3D overview: Revit catalog is missing view3dFamilyTypeId (ThreeDimensional).');
  } else {
    const name = options.overview3dName ?? 'AI-三维总览';
    if (typeof name !== 'string' || !name.trim()) throw new TypeError('overview3dName must be non-empty text.');
    operations.push({ operationType: 'create_view_3d', id: 'view_3d_overview', name, perspective: false,
      displayStyle: 'ShadingWithEdges', detailLevel: 'Fine', ...(view3dFamilyTypeId && { viewFamilyTypeId: view3dFamilyTypeId }) });
    summary.view3dCount++;
  }

  const cuts = buildSectionCuts(globalGridTable, boundLevels);
  const sectionViewFamilyTypeId = catalogId('sectionViewFamilyTypeId');
  if (!cuts) {
    warnings.push('Stage 7 skipped building sections: a non-degenerate XY grid and level elevation span within native section limits are required.');
  } else if (isLiveCatalog && sectionViewFamilyTypeId === undefined) {
    warnings.push('Stage 7 skipped building sections: Revit catalog is missing sectionViewFamilyTypeId (Section).');
  } else {
    const scale = viewScale(options.sectionScale, 'sectionScale');
    const names = ['AI-纵剖面-1', 'AI-横剖面-1'];
    for (const [index, cut] of cuts.entries()) {
      operations.push({ operationType: 'create_view_section', id: `view_section_${index + 1}`, name: names[index],
        ...cut, scale, ...(sectionViewFamilyTypeId && { viewFamilyTypeId: sectionViewFamilyTypeId }) });
      summary.sectionCount++;
    }
  }

  if (options.includeElevations === true) {
    const firstPlan = operations.find(op => op.operationType === 'create_view_plan');
    const elevBounds = buildElevationMarkerBounds(globalGridTable);
    const elevationViewFamilyTypeId = catalogId('elevationViewFamilyTypeId');
    if (!firstPlan || !elevBounds) {
      warnings.push('Stage 7 skipped exterior elevations: requires at least one floor plan and a valid XY grid span.');
    } else if (isLiveCatalog && elevationViewFamilyTypeId === undefined) {
      warnings.push('Stage 7 skipped exterior elevations: Revit catalog is missing elevationViewFamilyTypeId (Elevation).');
    } else {
      const directions = Array.isArray(options.elevationDirections) && options.elevationDirections.length
        ? options.elevationDirections : ['North', 'South', 'East', 'West'];
      const scale = viewScale(options.elevationScale ?? options.sectionScale, 'elevationScale');
      operations.push({
        operationType: 'create_elevation_views',
        id: 'views_elevation_exterior',
        planViewId: `@${firstPlan.id}`,
        center: elevBounds.center,
        offsetMm: elevBounds.offsetMm,
        directions,
        namePrefix: options.elevationNamePrefix ?? 'AI-立面',
        scale,
        ...(elevationViewFamilyTypeId && { viewFamilyTypeId: elevationViewFamilyTypeId })
      });
      summary.elevationCount = directions.length;
    }
  }

  if (options.roomColorFillScheme && typeof options.roomColorFillScheme === 'object') {
    const firstPlan = operations.find(op => op.operationType === 'create_view_plan');
    if (firstPlan) {
      const cfg = options.roomColorFillScheme;
      operations.push({
        operationType: 'configure_color_fill_scheme',
        id: 'color_fill_plan_1',
        viewId: `@${firstPlan.id}`,
        category: cfg.category ?? 'OST_Rooms',
        ...(cfg.schemeName ? { schemeName: cfg.schemeName } : {}),
        ...(Array.isArray(cfg.entries) ? { entries: cfg.entries } : {})
      });
      summary.colorFillCount = 1;
    }
  }

  if (options.includeSchedules !== false) {
    for (const [key, category, name, fields] of schedules) {
      operations.push({ operationType: 'create_schedule', id: `schedule_${key}`, category, name, fields: [...fields] });
      summary.scheduleCount++;
    }
    if (options.includeStructuralSchedules === true) {
      for (const [key, category, name, fields] of structuralSchedules) {
        operations.push({ operationType: 'create_schedule', id: `schedule_${key}`, category, name, fields: [...fields] });
        summary.scheduleCount++;
      }
    }
    if (options.scheduleFormatting === true) {
      let formatted = 0;
      for (const schedOp of operations.filter(op => op.operationType === 'create_schedule')) {
        const sortField = schedOp.fields.includes('Family and Type') ? 'Family and Type' : schedOp.fields[0];
        if (!sortField) continue;
        operations.push({
          operationType: 'configure_schedule_formatting',
          id: `format_${schedOp.id}`,
          scheduleId: `@${schedOp.id}`,
          sortGroups: [{ fieldName: sortField, ascending: true, footer: true }],
          showGrandTotal: true,
          showGrandTotalCount: true,
          itemizeEveryInstance: false
        });
        formatted++;
      }
      summary.formattedScheduleCount = formatted;
    }
  }

  if (Array.isArray(options.exportFormats) && options.exportFormats.length) {
    const allowedFormats = new Set(['pdf', 'dwg', 'nwc', 'ifc']);
    const formats = [...new Set(options.exportFormats.map(f => String(f).toLowerCase()).filter(f => allowedFormats.has(f)))];
    if (formats.length) {
      result.deliveryExportRecipe = {
        formats,
        endpoints: formats.map(f => `revit.export.${f}`),
        combinePdf: options.combinePdf !== false
      };
    }
  }

  if (options.includeSheets === true) {
    const titleBlockId = catalogId('titleBlockId');
    if (options.requireTitleBlock === true && !titleBlockId) {
      warnings.push('Stage 7 skipped sheets: Revit catalog is missing titleBlockId.');
    } else {
      for (const [index, name] of ['AI-建筑平面', 'AI-建筑剖面'].entries()) {
        operations.push({ operationType: 'create_sheet', id: `sheet_${index + 1}`, number: `A-0${index + 1}`,
          name, ...(titleBlockId && { titleBlockId }) });
        summary.sheetCount++;
      }
      if (options.autoPlaceViewports === true) {
        summary.viewportCount = 0;
        const firstPlan = operations.find(op => op.operationType === 'create_view_plan');
        const firstSection = operations.find(op => op.operationType === 'create_view_section');
        if (firstPlan) {
          operations.push({
            operationType: 'place_viewport', id: 'viewport_plan_1',
            sheetId: '@sheet_1', viewId: `@${firstPlan.id}`, xMm: 420, yMm: 297
          });
          summary.viewportCount++;
        }
        if (firstSection) {
          operations.push({
            operationType: 'place_viewport', id: 'viewport_section_1',
            sheetId: '@sheet_2', viewId: `@${firstSection.id}`, xMm: 420, yMm: 297
          });
          summary.viewportCount++;
        }
      }
    }
  }

  const maxOpsPerBatch = options.maxOpsPerBatch ?? 900;
  if (!Number.isInteger(maxOpsPerBatch) || maxOpsPerBatch < 1 || maxOpsPerBatch > 1000) {
    throw new RangeError('maxOpsPerBatch must be an integer in [1, 1000].');
  }
  result.batches = splitFloorOperationsIntoBatches(operations, stage, maxOpsPerBatch).map((batch, index) => ({
    ...batch, stage, batchId: `${stage}_batch_${String(index + 1).padStart(2, '0')}`
  }));
  return result;
}
