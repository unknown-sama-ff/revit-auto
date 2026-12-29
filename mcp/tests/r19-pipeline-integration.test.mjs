import test from 'node:test';
import assert from 'node:assert/strict';
import { OPERATIONS, validateOperations } from '../workflows.mjs';
import { buildDeliveryStageOperations } from '../cad-delivery-stage.mjs';
import { buildCurtainGridEditOperations, buildWallSweepOperations } from '../cad-facade-material-stage.mjs';
import { buildStructuralJoinPriorityOperations, buildStructuralAdvancedOperations } from '../cad-structural-solver.mjs';
import { buildMepR19RoutingOperations } from '../cad-mep-stage.mjs';
import {
  buildShaftOpeningOperations,
  buildToposolidSubdivisionOperations,
  buildCadTraceMetadataOperations,
  buildParametricFamilyFallbackOperation
} from '../cad-r19-extensions.mjs';

test('OPERATIONS includes all R19 native operation types', () => {
  const requiredR19 = [
    'create_elevation_views', 'create_callout_view', 'apply_view_template', 'set_view_filter_override',
    'edit_curtain_grid', 'create_wall_sweep', 'switch_join_order', 'unjoin_geometry', 'cut_geometry_void',
    'create_toposolid_subdivision', 'set_toposolid_stability', 'bind_shared_parameter', 'write_element_storage_metadata',
    'break_mep_curve', 'insert_inline_accessory', 'add_mep_insulation', 'create_flex_mep',
    'create_extrusion_roof', 'create_roof_edge_element', 'create_shaft_opening', 'create_ramp',
    'create_spot_annotation', 'configure_color_fill_scheme', 'create_revision_cloud', 'configure_schedule_formatting',
    'configure_project_coordinates', 'create_model_group', 'place_model_group', 'purge_unused_elements',
    'create_area_reinforcement', 'create_path_reinforcement', 'create_beam_system', 'create_structural_brace',
    'generate_parametric_family', 'configure_wall_cross_section', 'set_coreless_compound_layers',
    'create_analytical_member', 'create_analytical_panel', 'create_mep_space', 'create_hvac_zone',
    'create_mep_system', 'set_element_phase', 'manage_design_option'
  ];
  for (const op of requiredR19) {
    assert.ok(OPERATIONS.has(op), `OPERATIONS missing ${op}`);
  }
});

test('Stage 7 delivery emits R19 elevations, color fill scheme, schedule formatting, and export recipe', () => {
  const result = buildDeliveryStageOperations({
    boundLevels: [
      { floorKey: 'F1', name: '1F', levelId: 101, elevationMm: 0 },
      { floorKey: 'F2', name: '2F', levelId: 102, elevationMm: 3600 }
    ],
    globalGridTable: {
      vertical: [{ name: '1', coordMm: 0 }, { name: '2', coordMm: 12000 }],
      horizontal: [{ name: 'A', coordMm: 0 }, { name: 'B', coordMm: 8000 }]
    },
    options: {
      includeDelivery: true,
      includeElevations: true,
      roomColorFillScheme: { category: 'OST_Rooms', schemeName: 'Department' },
      scheduleFormatting: true,
      exportFormats: ['pdf', 'dwg', 'nwc']
    }
  });

  validateOperations(result.operations);
  assert.equal(result.summary.elevationCount, 4);
  assert.equal(result.summary.colorFillCount, 1);
  assert.ok(result.summary.formattedScheduleCount >= 3);
  assert.deepEqual(result.deliveryExportRecipe.endpoints, ['revit.export.pdf', 'revit.export.dwg', 'revit.export.nwc']);
});

test('Facade R19 helpers compile validated curtain grid edits and wall sweeps', () => {
  const gridOps = buildCurtainGridEditOperations([
    {
      wallId: 500,
      addGridLines: [{ axis: 'U', positionMm: 2100, addMullion: true }],
      replacePanels: [{ panelIndex: 0, targetTypeName: 'Curtain Wall Door' }]
    }
  ]);
  const sweepOps = buildWallSweepOperations([
    { wallIds: [501, 502], sweepType: 'Sweep', distanceMm: 200, fromTop: true }
  ]);
  assert.equal(gridOps.length, 1);
  assert.equal(gridOps[0].operationType, 'edit_curtain_grid');
  assert.equal(sweepOps.length, 1);
  assert.equal(sweepOps[0].operationType, 'create_wall_sweep');
});

test('Structural and MEP R19 helpers emit validated operations', () => {
  const joinOps = buildStructuralJoinPriorityOperations([
    { cuttingElementId: 10, cutElementId: 20 }
  ]);
  const structOps = buildStructuralAdvancedOperations({
    areaReinforcements: [{ hostElementId: 30, boundary: [{ xMm: 0, yMm: 0 }, { xMm: 4000, yMm: 0 }, { xMm: 4000, yMm: 4000 }] }],
    beamSystems: [{ levelId: 5, boundary: [{ xMm: 0, yMm: 0 }, { xMm: 6000, yMm: 0 }, { xMm: 6000, yMm: 6000 }], spacingMm: 1800 }],
    braces: [{ levelId: 5, symbolId: 40, start: { xMm: 0, yMm: 0, zMm: 0 }, end: { xMm: 3000, yMm: 0, zMm: 3000 } }]
  });
  const mepOps = buildMepR19RoutingOperations({
    breaks: [{ elementId: 60, fraction: 0.5 }],
    inlineAccessories: [{ mepCurveId: 60, symbolId: 61, fraction: 0.5 }],
    insulations: [{ elementId: 60, insulationTypeId: 62, thicknessMm: 25 }],
    flexConnections: [{ kind: 'duct', typeId: 63, systemTypeId: 64, levelId: 5, points: [{ xMm: 0, yMm: 0, zMm: 2800 }, { xMm: 600, yMm: 0, zMm: 2600 }], diameterMm: 200 }]
  });
  validateOperations([...joinOps, ...structOps, ...mepOps]);
  assert.equal(joinOps.length, 1);
  assert.equal(structOps.length, 3);
  assert.equal(mepOps.length, 4);
});

test('Site, shaft, CAD trace metadata, and parametric family fallback helpers emit validated operations', () => {
  const shaftOps = buildShaftOpeningOperations([
    { baseLevelId: 1, topLevelId: 2, boundary: [{ xMm: 0, yMm: 0 }, { xMm: 2400, yMm: 0 }, { xMm: 2400, yMm: 2400 }, { xMm: 0, yMm: 2400 }] }
  ]);
  const siteOps = buildToposolidSubdivisionOperations({
    toposolidId: 900,
    stabilizeCutVoids: true,
    subdivisions: [{ loops: [[{ xMm: 0, yMm: 0 }, { xMm: 5000, yMm: 0 }, { xMm: 5000, yMm: 3000 }]], subdivideOffsetMm: 50 }]
  });
  const traceOps = buildCadTraceMetadataOperations({
    bindSharedParameters: true,
    elements: [{ elementId: 1001, cadSourceUid: 'arch_plan:wall:01', cadHash: 'deadbeef', layer: 'WALL' }]
  });
  const famOp = buildParametricFamilyFallbackOperation({
    familyName: 'Auto_Canopy_01',
    geometryKind: 'canopy_extrusion',
    widthMm: 3000,
    depthMm: 1500,
    heightMm: 180
  });
  validateOperations([...shaftOps, ...siteOps, ...traceOps, famOp]);
  assert.equal(shaftOps[0].operationType, 'create_shaft_opening');
  assert.equal(siteOps.length, 2);
  assert.equal(traceOps.length, 2);
  assert.equal(famOp.operationType, 'generate_parametric_family');
});

test('Structural foundation authoring emits only reviewed stand-alone output', () => {
  const common = { familyName:'Synthetic_Foundation', templatePath:'C:/fixtures/structure.rft',
    saveRfaPath:'C:/fixtures/output.rfa', materialName:'Concrete', loadIntoProject:false };
  const round = buildParametricFamilyFallbackOperation({ ...common, geometryKind:'round_pile',
    widthMm:650, depthMm:650, heightMm:53000 });
  assert.equal(round.heightMm,53000);
  assert.equal(round.loadIntoProject,false);
  assert.throws(() => validateOperations([ round, {...round,id:'other'} ]),/only operation/);
  assert.throws(() => validateOperations([{ ...round, saveRfaPath:'relative.rfa' }]),/absolute/);
  assert.throws(() => validateOperations([{ ...round, loadIntoProject:true }]),/false/);
  assert.throws(() => validateOperations([{ ...round, depthMm:700 }]),/diameter/);
  const profileMm=[{xMm:100,yMm:100},{xMm:1400,yMm:100},{xMm:1400,yMm:950},{xMm:800,yMm:500},{xMm:100,yMm:950}];
  const cap=buildParametricFamilyFallbackOperation({ ...common, geometryKind:'polygon_cap',
    widthMm:1300, depthMm:850, heightMm:600, profileMm });
  assert.deepEqual(cap.profileMm,profileMm);
  assert.throws(()=>validateOperations([{...cap,widthMm:1250}]),/bounds/);
  assert.throws(()=>validateOperations([{...cap,profileMm:[profileMm[0],profileMm[2],profileMm[1],profileMm[4]]}]),/self-intersects/);
});

test('system insulation planner holds ambiguous systems, existing layers and failed outer clearance', async () => {
  const {planSystemInsulation} = await import('../cad-mep-stage.mjs');
  const policy={systemTypeId:12,category:'OST_DuctCurves',insulationTypeId:20,thicknessMm:50};
  const host={elementId:33,systemTypeId:12,category:'OST_DuctCurves',existingLayerCount:0,measuredBareClearanceMm:2250};
  const pass=planSystemInsulation([host],[policy]);
  assert.equal(pass.operations.length,1);
  assert.equal(pass.requiresNativeSolidClashAndFloorVerification,true);
  for(const [rows,policies,cause] of [
    [[host],[policy,policy],'system_policy_unresolved'],
    [[{...host,existingLayerCount:1}],[policy],'existing_or_unknown_layer'],
    [[{...host,measuredBareClearanceMm:2249.9}],[policy],'insulated_clearance_unproven']]){
    const r=planSystemInsulation(rows,policies);
    assert.equal(r.operations.length,0); assert.equal(r.holds[0].cause,cause);
  }
});

test('duplicate native insulation type action requires an explicit source, material and name', () => {
  const op={operationType:'duplicate_mep_insulation_type',sourceTypeId:20,materialId:21,name:'绝热协调'};
  assert.doesNotThrow(()=>validateOperations([op]));
  for (const key of ['sourceTypeId','materialId','name']){
    const malformed={...op}; delete malformed[key];
    assert.throws(()=>validateOperations([malformed]));
  }
});

test('hollow square pile fallback forwards exact hole and prestress data without inference',()=>{
 const spec={familyName:'FixtureHollow',geometryKind:'hollow_square_pile',widthMm:620,depthMm:620,heightMm:41800,
   templatePath:'Q'+':/synthetic/empty.rft',saveRfaPath:'Q'+':/synthetic/hollow.rfa',loadIntoProject:false,pilePrestressed:true,holeDiameterMm:280};
 const op=buildParametricFamilyFallbackOperation(spec);
 assert.equal(op.holeDiameterMm,280);assert.equal(op.pilePrestressed,true);
 for(const diff of [{depthMm:621},{holeDiameterMm:620},{holeDiameterMm:undefined},{pilePrestressed:undefined},{pilePrestressed:'true'},{geometryKind:'round_pile'}])
  assert.throws(()=>buildParametricFamilyFallbackOperation({...spec,...diff}));
 const hole=[{xMm:-90,yMm:-70},{xMm:100,yMm:-70},{xMm:100,yMm:100},{xMm:-90,yMm:100}];
 assert.deepEqual(buildParametricFamilyFallbackOperation({...spec,holeDiameterMm:undefined,holeProfileMm:hole}).holeProfileMm,hole);
 assert.throws(()=>buildParametricFamilyFallbackOperation({...spec,holeProfileMm:hole}));
 assert.throws(()=>buildParametricFamilyFallbackOperation({...spec,holeDiameterMm:undefined,holeProfileMm:[hole[0],hole[2],hole[1],hole[3]]}));
});
