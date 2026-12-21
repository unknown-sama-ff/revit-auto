// Offline delivery index. Attribute offsets follow the STEP positional layout,
// not heuristics on the first quoted string or enum encountered in a row.
import { z } from 'zod';
import { parseIfcStep } from './ifc-step-syntax.mjs';

export const ifcInspectSchema = z.object({
  path: z.string().min(1).max(4096),
  topN: z.number().int().min(1).max(200).default(100),
}).strict();

const names = list => new Set(list.trim().toUpperCase().split(/\s+/u).map(n => 'IFC' + n));
// Explicit occurrence classes avoid mistaking, e.g., a material, reference,
// OwnerHistory, property definition or element type for a physical element.
const elements = names(`
  Element BuiltElement BuildingElement Beam Bearing BuildingElementProxy Chimney Column Course Covering
  CurtainWall DeepFoundation CaissonFoundation Pile Door EarthworksElement EarthworksFill ReinforcedSoil
  Footing Kerb Member MooringDevice NavigationElement Pavement Plate Rail Railing Ramp RampFlight Roof
  ShadingDevice Slab Stair StairFlight TrackElement Wall Window CivilElement DistributionElement
  DistributionControlElement Actuator Alarm Controller FlowInstrument ProtectiveDeviceTrippingUnit Sensor
  UnitaryControlElement DistributionFlowElement DistributionChamberElement EnergyConversionDevice
  AirToAirHeatRecovery Boiler Burner Chiller Coil Condenser CooledBeam CoolingTower ElectricGenerator
  ElectricMotor Engine EvaporativeCooler Evaporator HeatExchanger Humidifier MotorConnection SolarDevice
  Transformer TubeBundle UnitaryEquipment FlowController AirTerminalBox Damper DistributionBoard
  ElectricDistributionBoard ElectricTimeControl FlowMeter ProtectiveDevice SwitchingDevice Valve FlowFitting
  CableCarrierFitting CableFitting DuctFitting JunctionBox PipeFitting FlowMovingDevice Compressor Fan Pump
  FlowSegment CableCarrierSegment CableSegment ConveyorSegment DuctSegment PipeSegment FlowStorageDevice
  ElectricFlowStorageDevice Tank FlowTerminal AirTerminal AudioVisualAppliance CommunicationsAppliance
  ElectricAppliance FireSuppressionTerminal Lamp LightFixture LiquidTerminal MedicalDevice
  MobileTelecommunicationsAppliance Outlet SanitaryTerminal Signal SpaceHeater StackTerminal WasteTerminal
  FlowTreatmentDevice DuctSilencer ElectricFlowTreatmentDevice Filter Interceptor ElementAssembly
  ElementComponent BuildingElementPart DiscreteAccessory Fastener ImpactProtectionDevice MechanicalFastener
  ReinforcingElement ReinforcingBar ReinforcingMesh Tendon TendonAnchor TendonConduit Sign VibrationDamper
  VibrationIsolator FeatureElement FeatureElementAddition ProjectionElement FeatureElementSubtraction
  EarthworksCut OpeningElement OpeningStandardCase VoidingFeature SurfaceFeature FurnishingElement Furniture
  SystemFurnitureElement GeographicElement GeotechnicalElement GeotechnicalAssembly Borehole Geomodel Geoslice
  GeotechnicalStratum TransportationDevice TransportElement Vehicle VirtualElement ElectricDistributionPoint
  WallStandardCase WallElementedCase SlabStandardCase SlabElementedCase BeamStandardCase ColumnStandardCase
  MemberStandardCase PlateStandardCase DoorStandardCase WindowStandardCase
`);
const spaces = names(`SpatialElement SpatialStructureElement ExternalSpatialStructureElement ExternalSpatialElement
  BuildingStorey Facility Bridge Building MarineFacility Railway Road FacilityPart BridgePart FacilityPartCommon
  MarinePart RailwayPart RoadPart Site Space SpatialZone`);
const others = names(`Project ProjectLibrary Group Asset Inventory System BuildingSystem BuiltSystem
  DistributionSystem DistributionCircuit ElectricalCircuit StructuralAnalysisModel Zone Annotation Grid Proxy
  Port DistributionPort Alignment AlignmentCant AlignmentHorizontal AlignmentSegment AlignmentVertical Referent
  StructuralCurveMember StructuralCurveMemberVarying StructuralSurfaceMember StructuralSurfaceMemberVarying
  StructuralPointConnection StructuralCurveConnection StructuralSurfaceConnection StructuralCurveAction
  StructuralLinearAction StructuralPointAction StructuralSurfaceAction StructuralPlanarAction
  StructuralCurveReaction StructuralPointReaction StructuralSurfaceReaction`);
export function isSupportedIfcOccurrenceClass(entity) {
  const key = typeof entity === 'string' ? entity.toUpperCase() : '';
  return elements.has(key) || spaces.has(key) || others.has(key);
}

const virtual = names('OpeningElement OpeningStandardCase VoidingFeature VirtualElement FeatureElementSubtraction');
const predefinedSlots = new Map([
  ['IFCSPACE', 9], ['IFCSPATIALZONE', 8], ['IFCEXTERNALSPATIALELEMENT', 8],
  ['IFCDOOR', 10], ['IFCWINDOW', 10], ['IFCELEMENTASSEMBLY', 9],
  ['IFCSTAIRFLIGHT', 12], ['IFCMECHANICALFASTENER', 10], ['IFCREINFORCINGBAR', 12],
  ['IFCDISTRIBUTIONSYSTEM', 6], ['IFCDISTRIBUTIONCIRCUIT', 6], ['IFCDISTRIBUTIONPORT', 8],
]);
const quantityTypes = new Map(['LENGTH','AREA','VOLUME','COUNT','WEIGHT','TIME','NUMBER'].map(kind =>
  ['IFCQUANTITY' + kind, 'IFC' + (kind === 'WEIGHT' ? 'MASS' : kind === 'NUMBER' ? 'NUMERIC' : kind) + 'MEASURE']));
const dimensionless = names('CountMeasure NumericMeasure RatioMeasure PositiveRatioMeasure NormalisedRatioMeasure');
const siDimensions = {
  IFCLENGTHMEASURE: ['LENGTHUNIT','METRE'], IFCPOSITIVELENGTHMEASURE: ['LENGTHUNIT','METRE'],
  IFCAREAMEASURE: ['AREAUNIT','SQUARE_METRE'], IFCVOLUMEMEASURE: ['VOLUMEUNIT','CUBIC_METRE'],
  IFCMASSMEASURE: ['MASSUNIT','GRAM','KILO'], IFCTIMEMEASURE: ['TIMEUNIT','SECOND'],
};
const string = v => typeof v === 'string' ? v : null;
const array = v => v == null ? [] : Array.isArray(v) ? v : [v];
const scalar = v => v == null ? null : typeof v === 'object' ? v.enum ?? null : v;
const isType = e => e.endsWith('TYPE') || ['IFCTYPEOBJECT','IFCTYPEPRODUCT','IFCDOORSTYLE','IFCWINDOWSTYLE'].includes(e);

function product({ stepId, entity, args: a }, legacy) {
  const context = entity === 'IFCPROJECT' || entity === 'IFCPROJECTLIBRARY';
  const e = entity.replace(/(?:STANDARD|ELEMENTED)CASE$/u, '');
  const slot = predefinedSlots.get(e) ?? (elements.has(entity) ? 8 : null);
  const attributes = {
    GlobalId: string(a[0]), Name: string(a[2]), Description: string(a[3]), ObjectType: string(a[4]),
    Tag: elements.has(entity) ? string(a[7]) : null,
    LongName: context ? string(a[5]) : spaces.has(entity) ? string(a[7]) : null,
    PredefinedType: slot != null && !(legacy && e === 'IFCSPACE') ? a[slot]?.enum ?? null : null,
  };
  if (entity === 'IFCBUILDINGSTOREY') attributes.Elevation = scalar(a[9]);
  if (e === 'IFCDOOR' || e === 'IFCWINDOW') {
    attributes.OverallHeight = scalar(a[8]);
    attributes.OverallWidth = scalar(a[9]);
  }
  return { stepId, entity, globalId: attributes.GlobalId, name: attributes.Name,
    description: attributes.Description, objectType: attributes.ObjectType, tag: attributes.Tag,
    longName: attributes.LongName, predefinedType: attributes.PredefinedType, attributes,
    properties: [], classifications: [], materials: [], parents: [] };
}

function unitResolver(rows) {
  const projects = [...rows.values()].filter(r => r.entity === 'IFCPROJECT');
  const units = projects.length === 1 ? rows.get(projects[0].args[8]?.ref) : undefined;
  const defaults = new Map();
  if (units?.entity === 'IFCUNITASSIGNMENT') for (const id of array(units.args[0])) {
    const unit = rows.get(id?.ref), kind = unit?.args[1]?.enum;
    if (kind) defaults.set(kind, defaults.has(kind) ? null : unit);
  }
  // Never silently treat mm or conversion-based units as metres.
  return (dataType, explicit) => {
    const dim = siDimensions[dataType];
    if (!dim) return explicit || (dataType?.endsWith('MEASURE') && !dimensionless.has(dataType)) ? 'raw' : 'none';
    const [kind, suffix, prefix] = dim;
    const unit = explicit ? rows.get(explicit.ref) : defaults.get(kind);
    return unit?.entity === 'IFCSIUNIT' && unit.args[1]?.enum === kind && unit.args[3]?.enum === suffix &&
      unit.args[2]?.enum === prefix ? 'si' : 'raw';
  };
}

function inventory(products, issues) {
  let total = 0, covered = 0, duplicateCodes = 0;
  const codes = new Map(), duplicateSamples = [];
  for (const item of products) {
    if (!elements.has(item.entity) || virtual.has(item.entity)) continue;
    total++;
    const values = new Set();
    for (const p of item.properties) {
      if (p.inherited || !(p.baseName === 'RevitAuto_InventoryCode' ||
          (p.propertySet === 'RevitAuto_Identity' && p.baseName === 'InventoryCode'))) continue;
      if (typeof p.value === 'string' && p.value.length > 1024) {
        issues.add('inventory_code_length_limit');
        continue;
      }
      const value = string(p.value)?.trim();
      if (value) values.add(value);
    }
    if (values.size > 1) issues.add('ambiguous_inventory_code');
    if (values.size !== 1) continue;
    const [code] = values;
    covered++;
    const count = codes.get(code) ?? 0;
    codes.set(code, count + 1);
    if (count === 1) {
      duplicateCodes++;
      if (duplicateSamples.length < 10 && /^[\w.-]{1,80}$/u.test(code)) duplicateSamples.push(code);
    }
  }
  return { scope: 'physical_element_instances_excluding_openings_and_virtuals',
    total, covered, missing: total - covered, duplicateCodes, duplicateSamples };
}

const parentSlots = new Map([
  ['IFCRELCONTAINEDINSPATIALSTRUCTURE', [4, 5]], ['IFCRELAGGREGATES', [5, 4]],
  ['IFCRELNESTS', [5, 4]], ['IFCRELVOIDSELEMENT', [5, 4]],
  ['IFCRELFILLSELEMENT', [5, 4]], ['IFCRELASSIGNSTOGROUP', [4, 6]],
  ['IFCRELASSIGNSTOGROUPBYFACTOR', [4, 6]],
]);
const links = new Map([
  ['IFCRELDEFINESBYPROPERTIES', 'psets'], ['IFCRELASSOCIATESCLASSIFICATION', 'classes'],
  ['IFCRELASSOCIATESMATERIAL', 'materials'], ['IFCRELDEFINESBYTYPE', 'types'],
]);

// Cap graph expansion independently of the bounded STEP index. One tiny
// relation can otherwise attach a large shared set to thousands of products.
function indexDelivery(parsed, signal) {
  const { rows, schema } = parsed;
  const products = [], byId = new Map(), associated = new Map(), issues = new Set(parsed.incomplete);
  const indexedProductClasses = new Set();
  const propertySetNames = new Set(), classificationSystems = new Set(), storeys = [];
  const unitsOf = unitResolver(rows), legacy = schema.startsWith('IFC2X3');
  if (!/^IFC(?:2X3(?:_TC1)?|4(?:X3)?(?:_ADD[12])?(?:_TC1)?)$/u.test(schema)) issues.add('unsupported_ifc_schema');
  let remaining = 2_000_000;
  function reserve(cost = 1) {
    if ((remaining & 1023) === 0) signal?.throwIfAborted();
    remaining -= cost;
    if (remaining >= 0) return true;
    issues.add('semantic_expansion_limit');
    return false;
  }
  function resolve(id) {
    const r = rows.get(id?.ref);
    if (!r) issues.add('unresolved_semantic_reference');
    return r;
  }
  for (const row of rows.values()) {
    signal?.throwIfAborted();
    const { entity: e, args: a, stepId } = row;
    if (e === 'IFCPROPERTYSET' || e === 'IFCELEMENTQUANTITY') {
      if (string(a[2])) propertySetNames.add(a[2]);
    } else if (e === 'IFCCLASSIFICATION') {
      if (string(a[3])) classificationSystems.add(a[3]);
    } else if (isSupportedIfcOccurrenceClass(e)) {
      const item = product(row, legacy);
      if (!item.globalId) issues.add('missing_product_global_id');
      byId.set(stepId, item);
      products.push(item);
      indexedProductClasses.add(e);
      if (e === 'IFCBUILDINGSTOREY') storeys.push({ stepId, globalId: item.globalId, name: item.name, elevation: item.attributes.Elevation });
    } else if (e.startsWith('IFCRELDEFINESBY') && !links.has(e) && e !== 'IFCRELDEFINESBYOBJECT') {
      issues.add('unsupported_definition_relationship');
    } else if (!e.startsWith('IFCREL') && !isType(e) && !e.startsWith('IFCPROPERTY') &&
        !e.endsWith('PROPERTIES') && string(a[0])?.length === 22 && /^[0-3][A-Za-z0-9_$]{21}$/u.test(a[0]) &&
        (a[1] === null || a[1]?.ref)) {
      // A plausible IfcRoot outside our known occurrence table cannot be
      // silently dropped: an applicable object might otherwise evade IDS.
      issues.add('unsupported_root_entity');
    }
  }

  function attach(target, kind, value) {
    if (!associated.has(target)) associated.set(target, {});
    const bundle = associated.get(target);
    (bundle[kind] ??= []).push(value);
  }
  for (const { entity, args } of rows.values()) {
    if (remaining < 0) break;
    const slots = parentSlots.get(entity), kind = links.get(entity);
    if (slots) {
      const [childSlot, parentSlot] = slots;
      const children = array(args[childSlot]);
      if (!children.length) issues.add('invalid_semantic_relationship');
      for (const child of children) {
        if (!reserve()) break;
        const item = byId.get(child?.ref);
        if (!item) {
          if (!rows.has(child?.ref)) issues.add('unresolved_semantic_reference');
          continue;
        }
        const parent = byId.get(args[parentSlot]?.ref);
        if (!parent || parent === item) issues.add('invalid_semantic_parent');
        else item.parents.push({ relation: entity === 'IFCRELASSIGNSTOGROUPBYFACTOR'
          ? 'IFCRELASSIGNSTOGROUP' : entity, stepId: parent.stepId });
      }
    } else if (kind) {
      const target = args[5]?.type === 'IFCPROPERTYSETDEFINITIONSET' ? args[5].value : args[5];
      const refs = array(target);
      if (!refs.length || !array(args[4]).length) issues.add('invalid_semantic_relationship');
      for (const source of array(args[4])) {
        if (!reserve(refs.length + 1)) break;
        if (!resolve(source)) continue;
        for (const ref of refs) attach(source.ref, kind, ref);
      }
    }
  }

  function property(row, propertySet, inherited) {
    const { entity, args: a } = row, baseName = string(a[0]);
    if (!baseName) issues.add('missing_property_name');
    let dataType = quantityTypes.get(entity), value, unit;
    if (dataType) {
      value = scalar(a[3]?.value ?? a[3]);
      unit = a[2];
      if (typeof value !== 'number') issues.add('invalid_quantity_value');
    } else {
      let raw;
      switch (entity) {
        case 'IFCPROPERTYSINGLEVALUE': raw = [a[2]]; unit = a[3]; break;
        case 'IFCPROPERTYBOUNDEDVALUE': raw = [a[2], a[3], a[5]]; unit = a[4]; break;
        case 'IFCPROPERTYLISTVALUE': raw = array(a[2]); unit = a[3]; break;
        case 'IFCPROPERTYENUMERATEDVALUE':
          raw = array(a[2]);
          if (a[3]) unit = resolve(a[3])?.args[2];
          break;
        default:
          issues.add('unsupported_property_or_quantity');
          return null;
      }
      if (!reserve(raw.length)) return null;
      const values = [];
      for (const v of raw) {
        if (v == null) continue;
        if (v.type && dataType && v.type !== dataType) issues.add('mixed_property_types');
        dataType ??= v.type ?? null;
        const x = scalar(v.type ? v.value : v);
        if (x === null) issues.add('unsupported_property_value');
        else values.push(x);
      }
      value = entity === 'IFCPROPERTYSINGLEVALUE' ? values[0] ?? null : values;
    }
    const prop = { propertySet, baseName, value, dataType, inherited, units: unitsOf(dataType, unit) };
    if (entity === 'IFCPROPERTYBOUNDEDVALUE') {
      prop.bounds = { lower: scalar(a[3]?.value ?? a[3]), upper: scalar(a[2]?.value ?? a[2]) };
      if (typeof prop.bounds.lower === 'number' && typeof prop.bounds.upper === 'number' &&
          prop.bounds.lower > prop.bounds.upper) issues.add('invalid_property_bounds');
    }
    return prop;
  }

  function properties(item, sets, inherited, seen) {
    for (const ref of sets) {
      if (!reserve()) break;
      const set = resolve(ref);
      if (!set) continue;
      const name = string(set.args[2]);
      if (!name) issues.add('missing_property_set_name');
      if (set.entity !== 'IFCPROPERTYSET' && set.entity !== 'IFCELEMENTQUANTITY') {
        issues.add('unsupported_property_definition');
        continue;
      }
      const members = array(set.args[set.entity === 'IFCPROPERTYSET' ? 4 : 5]);
      if (!members.length) issues.add('empty_property_set');
      if (!seen.has(name)) seen.set(name, new Map());
      const byName = seen.get(name);
      for (const member of members) {
        if (!reserve()) break;
        const row = resolve(member);
        if (!row) continue;
        const key = string(row.args[0]);
        if (byName.has(key)) {
          const previous = byName.get(key);
          if (previous.inherited === inherited && previous.stepId !== row.stepId) issues.add('ambiguous_property');
          continue; // Occurrence overrides its type even when explicitly unset.
        }
        byName.set(key, { inherited, stepId: row.stepId });
        const prop = property(row, name, inherited);
        if (prop) item.properties.push(prop);
      }
    }
  }

  function classify(item, ref) {
    const chain = new Set(), values = [];
    while (reserve()) {
      const row = resolve(ref);
      if (!row) return;
      if (chain.has(row.stepId) || chain.size >= 64) {
        issues.add('invalid_classification_chain');
        return;
      }
      chain.add(row.stepId);
      if (row.entity === 'IFCCLASSIFICATION') {
        const system = string(row.args[3]);
        if (!system) issues.add('missing_classification_system');
        if (!values.length) values.push(null);
        for (const value of values) item.classifications.push({ system, value });
        return;
      }
      if (row.entity !== 'IFCCLASSIFICATIONREFERENCE') {
        issues.add('unsupported_classification');
        return;
      }
      values.push(string(row.args[1]));
      ref = row.args[3];
    }
  }

  function material(item, ref, chain) {
    if (!reserve()) return;
    const row = resolve(ref);
    if (!row) return;
    if (chain.has(row.stepId) || chain.size >= 32) {
      issues.add('invalid_material_chain');
      return;
    }
    const a = row.args;
    let name, category, next;
    switch (row.entity) {
      case 'IFCMATERIAL': name = a[0]; category = a[2]; break;
      case 'IFCMATERIALLAYER':
      case 'IFCMATERIALLAYERWITHOFFSETS': name = a[3]; category = a[5]; next = a[0]; break;
      case 'IFCMATERIALLAYERSET': name = a[1]; next = a[0]; break;
      case 'IFCMATERIALLIST':
      case 'IFCMATERIALLAYERSETUSAGE':
      case 'IFCMATERIALPROFILESETUSAGE': next = a[0]; break;
      case 'IFCMATERIALPROFILESETUSAGETAPERING': next = [a[0], a[3]]; break;
      case 'IFCMATERIALCONSTITUENTSET':
      case 'IFCMATERIALPROFILESET': name = a[0]; next = a[2]; break;
      case 'IFCMATERIALCONSTITUENT': name = a[0]; category = a[4]; next = a[2]; break;
      case 'IFCMATERIALPROFILE':
      case 'IFCMATERIALPROFILEWITHOFFSETS': name = a[0]; category = a[5]; next = a[2]; break;
      default: issues.add('unsupported_material'); return;
    }
    if (string(name) || string(category)) item.materials.push({ name: string(name), category: string(category) });
    chain.add(row.stepId);
    for (const child of array(next)) {
      if (remaining < 0) break;
      material(item, child, chain);
    }
    chain.delete(row.stepId);
  }

  for (const item of products) {
    if (remaining < 0) break;
    const instance = associated.get(item.stepId) ?? {};
    const seen = new Map();
    properties(item, instance.psets ?? [], false, seen);
    let inherited;
    if (instance.types?.length) {
      if (instance.types.length > 1) issues.add('ambiguous_type_relationship');
      const type = resolve(instance.types[0]);
      if (!type || !isType(type.entity)) issues.add('invalid_type_relationship');
      else {
        item.typeId = type.stepId;
        inherited = associated.get(type.stepId);
        properties(item, array(type.args[5]), true, seen);
        properties(item, inherited?.psets ?? [], true, seen);
        const predefined = type.args[9]?.enum;
        if (predefined && predefined !== 'NOTDEFINED' && type.entity.endsWith('TYPE')) {
          item.predefinedType = predefined;
          item.elementType = string(type.args[8]);
        }
      }
    }
    for (const source of [instance, inherited]) {
      for (const ref of source?.classes ?? []) {
        if (remaining < 0) break;
        classify(item, ref);
      }
    }
    for (const ref of instance.materials ?? inherited?.materials ?? []) {
      if (remaining < 0) break;
      material(item, ref, new Set());
    }
  }
  const inventoryCodeAudit = inventory(products, issues);
  const { rows: unused, ...metadata } = parsed;
  return { ...metadata, products, byId, indexedProductClasses, indexedProductCount: products.length, storeys,
    propertySetNames: [...propertySetNames], classificationSystems: [...classificationSystems],
    inventoryCodeAudit, incomplete: [...issues] };
}

export async function readIfcStep(path, options = {}) {
  return indexDelivery(await parseIfcStep(path, options), options.signal);
}

export async function inspectIfc(input, signal) {
  const { path, topN } = ifcInspectSchema.parse(input);
  const graph = await readIfcStep(path, { signal });
  const { sha256, fileSizeBytes, schema, totalStepEntities, indexedProductCount,
    inventoryCodeAudit, incomplete, storeys, propertySetNames, classificationSystems } = graph;
  const counts = [...graph.entityCounts].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
  const brief = s => s?.slice(0, 256) ?? null;
  return { sha256, fileSizeBytes, schema, totalStepEntities, indexedProductCount,
    entityCounts: Object.fromEntries(counts.slice(0, topN)),
    storeys: storeys.slice(0, 200).map(s => ({ ...s, name: brief(s.name), globalId: brief(s.globalId) })),
    propertySetNames: propertySetNames.slice(0, 200).map(brief),
    classificationSystems: classificationSystems.slice(0, 200).map(brief),
    truncated: { entityCounts: counts.length > topN, storeys: storeys.length > 200,
      propertySetNames: propertySetNames.length > 200, classificationSystems: classificationSystems.length > 200 },
    inventoryCodeAudit, incomplete };
}
