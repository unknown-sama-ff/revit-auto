import { scopeFloorKey } from './cad-expected-scope.mjs';

const clean = value => typeof value === 'string' ? value.normalize('NFKC').trim().toUpperCase() : '';
const idOf = row => row.id ?? row.elementId;
const distinct = values => new Set(values.filter(Boolean)).size;
const codePattern = /^(GFMJ|GFMY|GFMB|GFM|FMB|FM[甲乙丙]?|FJM|MLC|FC[JY]?|LBY|BYC|GM|LM|TM|DM|CM|MQ|MC|LC|GC|TC|PC|GDC|BM|ZM|M|C)[\s_-]*(\d{2,3})(\d{2})([甲乙丙]?)(-[0-9A-Z]+)?$/u;

export function parseCodeDimensions(raw) {
  const match = codePattern.exec(clean(raw));
  if (!match) return null;
  const [,prefix,w,h,grade,variant=''] = match;
  if (grade && prefix !== 'FM' && prefix !== 'GFM') return null;
  const widthMm = Number(w) * 100, heightMm = Number(h) * 100;
  if (widthMm < 300 || widthMm > 20000 || heightMm < 300 || heightMm > 15000) return null;
  return { prefix, widthMm, heightMm, code:prefix+w+h+grade+variant, grade };
}

// "标高 2" may be a template datum, unrelated to the second storey in the drawing.
// Only compare a confirmed, registered CAD Z with Revit's project-relative elevation.
export function scopeLevels(ledger, native) {
  const levels = Array.isArray(native.levels) ? native.levels.filter(l => l?.id != null) : [];
  const ids = new Set(levels.map(l=>String(l.id)));
  const elevations = new Map(), cache = new Map();
  const items = Array.isArray(ledger?.items) ? ledger.items : [];
  for (const item of items) {
    if (item?.kind !== 'level' || item.status !== 'confirmed' || item.elevationMm === undefined ||
        !Array.isArray(item.cadHandles) || distinct(item.cadHandles) < 2) continue;
    const key = scopeFloorKey(item.floorKey);
    if (!elevations.has(key)) elevations.set(key, new Set());
    elevations.get(key).add(item.elevationMm);
  }
  const named = new Map(), defaults = new Map();
  for (const level of levels) {
    const defaultName = !level.floorKey && /^标高\s*0*([1-9]\d{0,2})$/u.exec(clean(level.name));
    const key = scopeFloorKey(defaultName ? defaultName[1] : level.floorKey ?? level.name);
    if (!key) continue;
    const index = defaultName ? defaults : named;
    if (!index.has(key)) index.set(key, []);
    index.get(key).push(level);
  }
  const choose = key => {
    const z = elevations.get(key);
    const direct = named.get(key) ?? [];
    if (z) {
      if (z.size !== 1 || !Number.isFinite([...z][0])) return {reason:'conflicting_cad_elevations'};
      const [height] = z;
      const measured = levels.filter(l=>Number.isFinite(l.elevationMm) && Math.abs(l.elevationMm-height)<=1);
      if (measured.length !== 1) return {reason:measured.length?'ambiguous_level':'level_elevation_mismatch'};
      const namedKey = scopeFloorKey(measured[0].floorKey ?? measured[0].name);
      if ((/^(?:[1-9]\d*F|B[1-9]\d*|RF|MRF|MEZZ)$/u.test(namedKey) && namedKey!==key) ||
          direct.some(l=>l!==measured[0]) ||
          (key === '1F' && native.firstFloorLevelId != null && String(native.firstFloorLevelId)!==String(measured[0].id)))
        return {reason:'level_elevation_mismatch'};
      return {level:measured[0],method:'registered_elevation'};
    }
    const choices = [...direct,...(defaults.get(key)??[])];
    if (choices.length !== 1) return {reason:choices.length?'ambiguous_level':'missing_level'};
    if (key==='1F' && native.firstFloorLevelId!=null && String(choices[0].id)!==String(native.firstFloorLevelId))
      return {reason:'level_elevation_mismatch'};
    return {level:choices[0],method:direct.length?'level_name':'template_level_name'};
  };
  const resolve = floorKey => {
    const key=scopeFloorKey(floorKey);
    if (!cache.has(key)) cache.set(key,choose(key));
    return cache.get(key);
  };
  const bindings = () => [...cache].filter(([,v])=>v.level).map(([floorKey,{level,method}])=>({
    floorKey,levelId:level.id,method,elevationMm:level.elevationMm
  }));
  return {resolve,bindings,hasLevels:levels.length>0,hasElevation:key=>elevations.has(key),
    contains:id=>ids.has(String(id))};
}

export function openingKey(value) {
  const s=clean(value);
  return parseCodeDimensions(s)?.code ?? s.replace(/\s+/gu,'');
}

const openingKind = code => {
  const prefix=parseCodeDimensions(code)?.prefix;
  if (prefix && /^(?:G?FM|M$|[GBZLCTD]M$)/u.test(prefix)) return 'door';
  if (prefix && /^(?:[LGTP]?C$|GDC$|FC)/u.test(prefix)) return 'window';
  return null;
};
const categoryOf = row => {
  const type=clean(row.kind??row.category??row.categoryName);
  if (['DOOR','DOORS','OST_DOORS','门'].includes(type)) return 'door';
  if (['WINDOW','WINDOWS','OST_WINDOWS','窗'].includes(type)) return 'window';
  return null;
};

// A full code token may be surrounded by separators, but never strip a grade,
// variant or the first letters of another code. Do not rewrite Revit marks.
function candidateCodes(row, wanted) {
  const found=new Map();
  for (const field of ['openingTypeCode','typeMark','mark','typeName','familyName']) {
    const raw=clean(row[field]);
    if (!raw) continue;
    const exact=openingKey(raw);
    if (wanted.has(exact) || parseCodeDimensions(raw) || field==='openingTypeCode') {
      if (!found.has(exact)) found.set(exact,field);
    } else if (field==='typeName' || field==='familyName') {
      for (const segment of raw.split(/[^\p{L}\p{N}_-]+/u).filter(Boolean)) {
        const direct=parseCodeDimensions(segment)?.code;
        if (direct) {
          if (!found.has(direct)) found.set(direct,field);
          continue;
        }
        if (!segment.includes('_')) continue;
        const parts=segment.split('_').filter(Boolean);
        for (let i=0; i<parts.length; i++) {
          const single=parseCodeDimensions(parts[i])?.code;
          if (single) {
            if (!found.has(single)) found.set(single,field);
            continue;
          }
          if (i+1<parts.length && (i===0 || !/^[A-Z]+$/u.test(parts[i-1]))) {
            const joined=parseCodeDimensions(parts[i]+'_'+parts[i+1])?.code;
            if (joined && !found.has(joined)) found.set(joined,field);
          }
        }
      }
    }
  }
  return found;
}

export function validFloorQuantities(rows, total) {
  if (!Array.isArray(rows) || !rows.length || rows.length>300) return false;
  const keys = new Set(), handles = new Set();
  let sum=0;
  for (const row of rows) {
    const key=scopeFloorKey(row?.floorKey);
    if (!key || keys.has(key) || !Number.isSafeInteger(row.quantity) || row.quantity<0 ||
        !clean(row.columnHandle) || !clean(row.quantityHandle)) return false;
    keys.add(key);
    handles.add(clean(row.columnHandle));
    handles.add(clean(row.quantityHandle));
    sum+=row.quantity;
  }
  return sum===total && handles.size===rows.length*2;
}

// BOQ details and geometry readbacks have different field names. Reconcile both
// inventories here so a conflict cannot be counted as one occurrence of each type.
export function openingInventory(items, rows, levels) {
  const groups=new Map(), actual=new Map(), ambiguous=new Set();
  const unknownKinds=new Set();
  let unmatchedOpeningCount=0,unclassifiedOpeningCount=0;
  for (const item of items) {
    if (item?.kind!=='opening' || item.status==='out_of_scope') continue;
    const key=openingKey(item.openingCode);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key,[]);
    groups.get(key).push(item);
  }
  if (groups.size) for (const row of rows) {
    if (!row || typeof row!=='object') continue;
    const found=candidateCodes(row,groups);
    const wanted=[...found.keys()].filter(k=>groups.has(k));
    const category=categoryOf(row);
    if (!wanted.length) {
      unmatchedOpeningCount++;
      if (!found.size && !clean(row.typeMark)) {
        unclassifiedOpeningCount++;
        unknownKinds.add(category);
      }
      continue;
    }
    const [code]=wanted;
    if (found.size!==1 || (category && openingKind(code) && category!==openingKind(code))) {
      for (const k of wanted) ambiguous.add(k);
      continue;
    }
    if (!actual.has(code)) actual.set(code,[]);
    actual.get(code).push({row,source:found.get(code)});
  }
  const overlaps=new Set();
  for (const [code,group] of groups) {
    if (group.length<2) continue;
    const keys=group.map(item=>scopeFloorKey(item.floorKey));
    if (distinct(keys)!==group.length || (levels.hasLevels &&
        distinct(keys.map(k=>levels.resolve(k).level?.id).map(id=>id==null?'':String(id)))!==group.length))
      overlaps.add(code);
  }
  function check(item) {
    const code=openingKey(item.openingCode), expected=item.quantity;
    const key=scopeFloorKey(item.floorKey), floors=item.floorQuantities;
    const all=actual.get(code)??[];
    const unknown=reason=>({reason,expected,actual:null,elementIds:[]});
    if (!code || !Number.isSafeInteger(expected) || expected<=0 || overlaps.has(code) ||
        (floors!==undefined && (key || !validFloorQuantities(floors,expected))))
      return unknown('ambiguous_cad_quantity');
    if (ambiguous.has(code)) return unknown('ambiguous_native_type_match');
    if (unknownKinds.has(null) || unknownKinds.has(openingKind(code)) || (unknownKinds.size && !openingKind(code)))
      return unknown('unclassified_native_openings');
    const matchFloor = floorKey => {
      const k=scopeFloorKey(floorKey);
      if (levels.hasLevels) {
        const {level}=levels.resolve(k);
        if (!level || all.some(({row})=>row.levelId==null || !levels.contains(row.levelId))) return null;
        return all.filter(({row})=>String(row.levelId)===String(level.id));
      }
      if (levels.hasElevation(k) || all.some(({row})=>!clean(row.level) ||
          ['UNKNOWN','UNASSIGNED','未分配','未知'].includes(clean(row.level)))) return null;
      return all.filter(({row})=>scopeFloorKey(row.level)===k);
    };
    const hits=key?matchFloor(key):all;
    if (!hits) return unknown('unverified_native_level');
    const floorCounts=[];
    if (floors) {
      const seen=new Set();
      for (const floor of floors) {
        const matches=matchFloor(floor.floorKey);
        if (!matches || matches.some(hit=>seen.has(hit))) return unknown('unverified_native_level');
        for (const hit of matches) seen.add(hit);
        floorCounts.push({floorKey:scopeFloorKey(floor.floorKey),quantityHandle:floor.quantityHandle,
          expected:floor.quantity,actual:matches.length,difference:matches.length-floor.quantity,
          elementIds:matches.map(({row})=>idOf(row))});
      }
    }
    const matchSources={};
    for (const {source} of hits) matchSources[source]=(matchSources[source]??0)+1;
    return {expected,actual:hits.length,elementIds:hits.map(({row})=>idOf(row)),matchSources,
      ...(floorCounts.length?{floorCounts}:{}),
      reason:hits.length!==expected?'opening_count_mismatch':
        floorCounts.some(c=>c.difference!==0)?'opening_floor_count_mismatch':null};
  }
  return {check,groups,overlaps,unmatchedOpeningCount,unclassifiedOpeningCount};
}
