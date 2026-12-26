import { createHash } from 'node:crypto';

// No implicit 1F, room-name-to-level guesses, or nearest-title registration.
// Only geometry in an unambiguous frame can corroborate its plan title.
const clean = s => String(s ?? '').normalize('NFKC').replace(/\\P|\s+|[{}]/gu, '').trim();
const finite = Number.isFinite;
const point = p => Array.isArray(p) && finite(p[0]) && finite(p[1]) ? {xMm:p[0], yMm:p[1]} : null;
const distinct = a => [...new Set(a.filter(Boolean))];
const handle = r => String(r?.h ?? r?.handle ?? '').trim();
const slope = /坡屋面|斜屋顶|坡屋顶|坡顶|斜屋面|(?:SLOPED|PITCHED|HIP)ROOF/i;
const high = /高位承托|塔楼|高位柱|高位梁|高位板|高位屋面|TOWER|PENTHOUSE/i;
const firstFloor = /地面|地坪|室内铺地|建筑轮廓|建筑外廓|首层轮廓|GROUND[-_ ]?FLOOR|FLOOR[-_ ]?(?:FINISH|BOUNDARY)|FOOTPRINT/i;
const roof = /屋面|屋顶|ROOF/i;
const wall = /墙体|墙线|隔墙|外墙|内墙|剪力墙|(?:^|[-_ ])WALLS?(?:[-_ ]|$)/i;
const outside = /不在本次范围|本次不实施|既有不改造|不在设计范围|OUTOFSCOPE|NOTINCONTRACT/i;

export function scopeFloorKey(value) {
  const s = clean(value).toUpperCase().replace(/\([±+\-−]?\d+(?:\.\d+)?(?:MM|M|米)?\)$/u, '');
  if (/^(?:RF|ROOF|屋面层?|屋顶层?)$/.test(s)) return 'RF';
  if (/^(?:夹层|MEZZ(?:ANINE)?|M1)$/.test(s)) return 'MEZZ';
  if (/^(?:设备层|机房层|屋面机房|ROOF_MR|MRF)$/.test(s)) return 'MRF';
  if (/^(?:首层|底层|GF|GROUNDFLOOR|FIRSTFLOOR)$/.test(s)) return '1F';
  const m = /^(地下|负|B|L|F|LEVEL|FLOOR|-|第)?([一二三四五六七八九十\d]{1,3})(?:层|F)?$/.exec(s);
  if (!m) return s;
  const n = token => '零一二三四五六七八九'.indexOf(token);
  const [t,u] = m[2].split('十');
  const key = /^\d+$/.test(t) && u == null ? +t : u == null ? n(t) : 10*(t ? n(t) : 1)+(u ? n(u) : 0);
  return key > 0 ? /^(?:地下|负|B|-)$/.test(m[1]) ? 'B'+key : key+'F' : s;
}

function sheetKind(text) {
  if (/门窗表|门表|窗表|卷帘表|(?:DOOR|WINDOW)SCHEDULE/i.test(text)) return 'openingSchedule';
  if (/做法表|装修表|构造表|FINISHSCHEDULE/i.test(text)) return 'finishSchedule';
  if (/剖面|剖切图|SECTION/i.test(text)) return 'section';
  if (/立面|ELEVATION/i.test(text)) return 'elevation';
  if (!/平面|布置图|PLAN\b|配筋图/i.test(text)) return null;
  if (high.test(text)) return 'towerPlan';
  if (slope.test(text)) return 'slopedRoofPlan';
  if (roof.test(text)) return 'roofPlan';
  if (/夹层|MEZZ/i.test(text)) return 'mezzaninePlan';
  if (/设备间|机房|设备层/i.test(text)) return 'equipmentPlan';
  return 'plan';
}

function titleLevels(text) {
  const range = /([一二三四五六七八九十\d]+)([~-]|至|、|到)([一二三四五六七八九十\d]+)(?:层|F)/i.exec(text);
  if (range) {
    const a = parseInt(scopeFloorKey(range[1]),10), b = parseInt(scopeFloorKey(range[3]),10);
    if (a > 0 && b > a && b <= 150)
      return range[2] === '、' ? [a+'F',b+'F'] : Array.from({length:b-a+1},(_,i) => (a+i)+'F');
    return [];
  }
  const m = /夹层|MEZZ(?:ANINE)?|首层|底层|GROUNDFLOOR|(?:地下|负)?[一二三四五六七八九十\d]{1,3}层|B\d{1,2}F?|\d{1,2}F|(?:LEVEL|FLOOR|L)\d{1,2}|设备层|机房层|屋面机房|屋面|屋顶|ROOF|RF/i.exec(text);
  return m ? [scopeFloorKey(m[0])] : [];
}

function bounds(points) {
  return points.reduce((b,p) => ({
    minXMm:Math.min(b.minXMm,p.xMm), minYMm:Math.min(b.minYMm,p.yMm),
    maxXMm:Math.max(b.maxXMm,p.xMm), maxYMm:Math.max(b.maxYMm,p.yMm)
  }), {minXMm:Infinity,minYMm:Infinity,maxXMm:-Infinity,maxYMm:-Infinity});
}
const contains = (b,p) => p && b && b.minXMm <= p.xMm && p.xMm <= b.maxXMm &&
  b.minYMm <= p.yMm && p.yMm <= b.maxYMm;
const shift = (p,o) => p && ({ xMm:p.xMm+(o?.xMm ?? 0), yMm:p.yMm+(o?.yMm ?? 0) });
// Hash the actual serializable evidence (not object insertion order), so a
// dropped row or an edited quantity invalidates the pin held by the audit.
export function ledgerDigest(ledger) {
  const json = JSON.stringify(ledger, (key,value) => {
    if (key==='scopeDigest') return undefined;
    if (!value || typeof value!=='object' || Array.isArray(value)) return value;
    return Object.fromEntries(Object.keys(value).sort().map(k=>[k,value[k]]));
  });
  return createHash('sha256').update(json).digest('hex');
}

const idOf = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0,24);

// scheduleRows carry actual quantity-cell + row handles, not the historical
// max(plan,schedule) heuristic. Missing or contradictory evidence stays open.
export function buildExpectedScopeLedger({primitives=[], coordinateFrame=null, frames=[], scheduleRows=[],
  isRoomLabel=()=>false, openingCode=()=>null, elevationCallout=()=>null}={}) {
  const groups = new Map(), sheets = [], items = [], unverified = [], sources = new Map();
  const openByCode = new Map(), seenIds = new Set();
  const sourceKey = raw => {
    if (!sources.has(raw)) sources.set(raw,'source-'+(sources.size+1));
    return sources.get(raw);
  };
  const add = (kind, row, support, fields, valid=true) => {
    const cadHandles = distinct([row.handle,...support.map(x=>x.handle)]);
    const coordinates = row.p;
    const status = row.excluded ? 'out_of_scope' : valid && row.handle && coordinates && cadHandles.length >= 2 &&
      support.some(x=>x.handle && x.handle!==row.handle && x.p) ? 'confirmed' : 'ambiguous';
    const body = {kind,source:row.src,frameId:row.frameId,cadHandles,coordinates,...fields};
    const scopeId = idOf(body);
    if (kind !== 'opening' && seenIds.has(scopeId)) return;
    seenIds.add(scopeId);
    items.push({scopeId,status,...body});
  };
  const extracted = [];
  for (const r of primitives) {
    if (!r || r.measurementSpace === 'block_local') continue;
    const src = sourceKey(r.__src ?? 'inline'), type=r.t ?? r.type, layer=String(r.l ?? r.layer ?? '');
    const model = [r.space,r.layout].every(v=>v==null || /^(?:model(?:[ _-]?space)?)?$/i.test(String(v).trim()));
    const rawPts = type==='LINE' ? [r.p1,r.p2] : (type==='LWPOLYLINE' || type==='POLYLINE') ? r.pts : [];
    const pts = Array.isArray(rawPts) ? rawPts.map(point) : [];
    const values = type==='INSERT' ? (Array.isArray(r.a ?? r.attributes) ? r.a ?? r.attributes : [])
      .filter(a=>a?.visible!==false).map(a=>a.val ?? a.value) :
      (type==='TEXT'||type==='MTEXT') ? [r.v ?? r.s ?? r.text] : [];
    const b = r.effectiveBlockName ?? r.b ?? r.blockName;
    const code = type==='INSERT' ? [...values,b].map(openingCode).find(Boolean) : null;
    const geometry = model && pts.length && (wall.test(layer) || roof.test(layer) || high.test(layer) || firstFloor.test(layer) ||
      /图框|BORDER|FRAME/i.test(layer));
    const supportPoint = model && type==='INSERT' && high.test(layer+' '+(b??'')) && /柱|COL(?:UMN)?/i.test(layer+' '+(b??''));
    if (!geometry && !values.length && !code && !supportPoint) continue;
    const p = point(r.p) ?? pts[0] ?? null;
    if (model && /图框|BORDER|FRAME/i.test(layer) && pts.length>=4 && pts.every(Boolean) &&
        (r.c || r.closed) && handle(r)) {
      extracted.push({id:'border-'+handle(r),source:src,boundsMm:bounds(pts)});
    }
    if (!groups.has(src)) groups.set(src,[]);
    groups.get(src).push({src,handle:handle(r),layer,supportPoint,values:values.map(clean).filter(Boolean),model,p,pts,
      closed:Boolean(r.c || r.closed),curved:Array.isArray(r.b) && r.b.some(x=>x!==0),code});
  }
  for (const [src,rows] of groups) {
    const sourceFrames = (frames.length ? frames : extracted).filter(f=>!f.source || f.source===src || sources.get(f.source)===src);
    if (new Set(sourceFrames.map(f=>f.id)).size!==sourceFrames.length ||
        sourceFrames.some(f=>!f.id || ['paper','unregistered'].includes(f.id) ||
          !(f.boundsMm?.minXMm<f.boundsMm?.maxXMm && f.boundsMm?.minYMm<f.boundsMm?.maxYMm)))
      unverified.push({code:'invalid_frame_registration',source:src});
    const partitions = new Map();
    for (const row of rows) {
      const match = row.model ? sourceFrames.filter(f=>contains(f.boundsMm,row.p)) : [];
      const f = match.length===1 ? match[0] : null;
      const frameId = row.model ? f?.id ?? (sourceFrames.length?'unregistered':'model') : 'paper';
      if (f && (!row.pts.every(p=>contains(f.boundsMm,p)) ||
          (f.offsetMm && ![f.offsetMm.xMm,f.offsetMm.yMm].every(finite)))) {
        unverified.push({code:'frame_geometry_unresolved',source:src,handle:row.handle,coordinates:row.p});
      }
      row.frameId = frameId;
      row.p=shift(row.p,f?.offsetMm);
      row.pts=row.pts.map(p=>shift(p,f?.offsetMm));
      if (!partitions.has(frameId)) partitions.set(frameId,{titles:[],features:[],frame:f});
      const partition=partitions.get(frameId);
      for (const value of row.values) {
        const type = value.length<=90 && sheetKind(value);
        if (type) {
          const plan = /plan$/i.test(type);
          const floorKeys = plan ? titleLevels(value) : [];
          const title = {...row,type,floorKeys,value,excluded:outside.test(value)};
          sheets.push({type,title:value,source:src,frameId,cadHandles:row.handle?[row.handle]:[],
            coordinates:row.p,floorKeys,status:outside.test(value)?'out_of_scope':'ambiguous'});
          title.sheet = sheets.at(-1);
          partition.titles.push(title);
          if (!plan && (slope.test(value) || high.test(value)))
            partition.features.push({...row,feature:'verticalNote',name:value});
          continue;
        }
        const name=value.replace(/[（(]?\d+(?:\.\d+)?(?:㎡|m2|m²)[)）]?$/iu,'');
        if (row.model && name && name.length<=60 && (isRoomLabel(name) ||
            /房间名称|房间名|房名|功能区|ROOM[-_ ]?(?:NAME|TAG)|SPACE[-_ ]?NAME/i.test(row.layer) ||
            (value!==name && !/面积|合计|总计/.test(name)) || /(?:设备间|设备用房|机房)$/.test(name))) {
          partition.features.push({...row,feature:'room',name});
        }
        if (slope.test(value) || high.test(value))
          partition.features.push({...row,feature:'verticalNote',name:value});
      }
      if (row.supportPoint) partition.features.push({...row,feature:'highSupport'});
      if (row.code && row.model) {
        if (!openByCode.has(row.code)) openByCode.set(row.code,[]);
        openByCode.get(row.code).push(row);
      }
      if (!row.model || !row.pts.length || /图框|BORDER|FRAME/i.test(row.layer)) continue;
      const feature = wall.test(row.layer)?'wall':roof.test(row.layer)?'roof':firstFloor.test(row.layer)?'floor':high.test(row.layer)?'verticalGeometry':null;
      if (feature) partition.features.push({...row,feature});
    }
    for (const [frameId,{titles,features,frame}] of partitions) {
      const plans = titles.filter(t=>/plan$/i.test(t.type));
      const levels = distinct(plans.flatMap(t=>t.floorKeys));
      const plan = plans.length===1 && plans[0].floorKeys.length ? plans[0] : null;
      const isPlanFrame=plan && frameId!=='unregistered' && frameId!=='paper' &&
        (!frame?.floorKey || plan.floorKeys.includes(scopeFloorKey(frame.floorKey))) && titles.length===1;
      const hasZ = frame?.elevationMm!==undefined || frame?.elevationHandle!==undefined;
      const zHandle = String(frame?.elevationHandle??'').trim();
      const references=hasZ ? rows.filter(row=>row.handle.toUpperCase()===zHandle.toUpperCase() &&
        row.frameId===frameId && row.p) : [];
      const [reference]=references;
      const supportsZ = hasZ && isPlanFrame && finite(frame.elevationMm) && Math.abs(frame.elevationMm)<=32e6 &&
        /^[a-f0-9]{1,32}$/iu.test(zHandle) && plan.floorKeys.length===1 &&
        scopeFloorKey(frame.floorKey)===plan.floorKeys[0] && references.length===1 && reference.values.length===1 &&
        /^(?:标高[:：]?)?[±+\-−]?\d{1,3}\.\d{3}(?:m|米)?(?:\((?:建|结|建筑|结构)\))?$/iu.test(reference.values[0]) &&
        elevationCallout(reference.values[0],reference.layer)?.valueMm===frame.elevationMm;
      if (hasZ && !supportsZ) unverified.push({code:'frame_elevation_unverified',source:src,
        cadHandles:zHandle?[zHandle]:[],coordinates:plan?.p});
      const keys = isPlanFrame ? plan.floorKeys : [null];
      const physical = features.filter(x=>x.feature!=='verticalNote' && x.handle && x.p);
      for (const t of plans) {
        const evidence = physical.find(x=>x.handle!==t.handle);
        const valid = isPlanFrame && evidence && !outside.test(t.value);
        if (valid && t.handle && t.p) t.sheet.status='confirmed';
        if (!t.floorKeys.length) {
          unverified.push({code:outside.test(t.value)?'scope_boundary_review':'unclassified_plan',
            coordinates:t.p,source:src,cadHandles:t.sheet.cadHandles});
        }
        for (const floorKey of t.floorKeys) {
          const support=evidence?[evidence]:[];
          if (supportsZ) support.push(reference);
          add('level',t,support,{floorKey,...(supportsZ?{elevationMm:frame.elevationMm,elevationHandle:reference.handle}:{})},valid);
          if ((floorKey==='RF' || slope.test(t.value)) && !physical.some(x=>x.feature==='roof')) {
            add(slope.test(t.value)?'slopedRoof':'roof',t,[],
              {floorKey,outlineRequired:true},false);
          }
          if (high.test(t.value) && !physical.some(x=>x.feature==='highSupport')) add('highSupport',t,evidence?[evidence]:[],{floorKey},false);
        }
      }
      for (const x of features) {
        const support=plan?[plan]:[];
        x.excluded = Boolean(isPlanFrame && plan.excluded);
        for (const floorKey of keys) {
          const valid = Boolean(isPlanFrame && !outside.test(plan.value));
          const group = {floorKey};
          if (x.feature==='highSupport' || x.feature==='verticalGeometry') add('highSupport',x,support,group,valid && x.feature==='highSupport');
          if (x.feature==='room') add('room',x,support,{...group,name:x.name},valid);
          if (x.feature==='verticalNote') {
            const refs = [...support,...titles.filter(t=>t.type==='elevation'||t.type==='section')];
            if (slope.test(x.name) && !physical.some(p=>p.feature==='roof' && slope.test(p.layer))) add('slopedRoof',x,refs,{...group,outlineRequired:true},false);
            if (high.test(x.name) && !physical.some(p=>p.feature==='highSupport')) add('highSupport',x,refs,group,false);
          }
          const pts=x.pts;
          if (x.feature==='wall') {
            for (let i=1;i<pts.length+(x.closed?1:0);i++) {
              const a=pts[i-1], b=pts[i%pts.length];
              if (a && b && a.xMm===b.xMm && a.yMm===b.yMm && i===pts.length) continue;
              add('wall',{...x,p:a},support,{...group,end:b,exterior:/外墙|EXT(?:ERIOR)?\b/i.test(x.layer)},
                valid && !x.curved && b && !/PARAPET|女儿墙|幕墙|CURTAIN/i.test(x.layer));
            }
          }
          if (['floor','roof'].includes(x.feature)) {
            const closed = x.closed || (pts.length>=4 && pts[0] && pts.at(-1) &&
              pts[0].xMm===pts.at(-1).xMm && pts[0].yMm===pts.at(-1).yMm);
            const ok = valid && closed && pts.length>=3 && pts.every(Boolean) && !x.curved;
            const kind=x.feature==='roof' && (slope.test(x.layer)||slope.test(plan?.value)) ? 'slopedRoof' : x.feature;
            add(kind,x,support,{...group,outline:pts,boundsMm:ok?bounds(pts):null},ok);
          }
        }
      }
      if (levels.includes('1F') && !features.some(x=>x.feature==='floor'))
        add('floor',plans.find(x=>x.floorKeys.includes('1F')),[],{floorKey:'1F',outlineRequired:true},false);
    }
  }
  for (const sheet of sheets.filter(x=>x.type==='openingSchedule')) {
    if (!scheduleRows.some(r=>sources.get(r.src)===sheet.source && Number.isSafeInteger(r.quantity)))
      unverified.push({code:'schedule_unreadable',source:sheet.source,coordinates:sheet.coordinates,cadHandles:sheet.cadHandles});
  }
  for (const f of frames) {
    if (f.source && !sources.has(f.source) && !groups.has(f.source))
      unverified.push({code:'unknown_frame_source'});
  }
  const schedule = new Map();
  for (const row of scheduleRows) {
    if (!schedule.has(row.code)) schedule.set(row.code,[]);
    schedule.get(row.code).push(row);
  }
  for (const code of distinct([...schedule.keys(),...openByCode.keys()])) {
    const rows = schedule.get(code) ?? [], inserts = openByCode.get(code) ?? [];
    for (const row of rows.length ? rows : [null]) {
      const anchor=row?{src:sourceKey(row.src),handle:row.handle,frameId:'schedule',p:row.coordinates}:inserts[0];
      const quantity = row?.quantity ?? inserts.length;
      const qtyRef = row ? [{handle:row.quantityHandle,p:row.quantityCoordinates}] : [];
      const floorQuantities=row?.floorQuantities;
      for(const cell of floorQuantities??[]) {
        qtyRef.push({handle:cell.columnHandle,p:cell.columnCoordinates},
          {handle:cell.quantityHandle,p:cell.quantityCoordinates});
      }
      const hasQuantity = row?.quantityHandle && row.quantityHandle!==row.handle && row.quantityCoordinates;
      if (row?.quantityIssue) unverified.push({code:row.quantityIssue,source:anchor.src,
        coordinates:anchor.p,cadHandles:distinct([anchor.handle,...qtyRef.map(q=>q.handle)])});
      add('opening',anchor,qtyRef,{openingCode:code,quantity,planCount:inserts.length,
        ...(floorQuantities?{floorQuantities}:{}),
        planEvidence:inserts.map(i=>({source:i.src,handle:i.handle,coordinates:i.p}))},
        rows.length===1 && hasQuantity && !row.quantityIssue && quantity>0 && Number.isSafeInteger(quantity) &&
          (!inserts.length || quantity===inserts.length));
    }
  }
  if (!items.length) unverified.push({code:'no_expected_scope'});
  const counts = {confirmed:0,ambiguous:0,out_of_scope:0};
  for (const x of items) counts[x.status]++;
  const ledger={schemaVersion:1,coordinateFrame,sourceCount:sources.size,sheets,items,counts,unverified};
  return {...ledger,scopeDigest:ledgerDigest(ledger)};
}
