// Review-only CAD evidence. Never infer scale or a discipline from size alone.
const norm = x => String(x ?? '').normalize('NFKC').toUpperCase().trim();
const proxy = /(?:^|[^A-Z0-9])(?:TCH_[A-Z0-9_]+|AEC_[A-Z0-9_]+|ACAD_PROXY_ENTITY)(?=$|[^A-Z0-9])/;
// A domain or system is accepted by consensus only. Standalone Latin
// tokens avoid false positives such as SA in SAMPLE or DUCT in DUCTILE.
const patterns=[
  ['hvac',null,/暖通|通风|空调|风管|新风|\b(?:HVAC|DUCTS?|DUCTWORK)\b/],
  ['plumbing',null,/给排水|给水|排水|污水|废水|雨水|消防水|\b(?:PIPES?|PIPING|PLUMB(?:ING)?)\b/],
  ['power',null,/强电|动力|照明|配电|\b(?:POWER|LIGHTING)\b/],
  ['low-voltage',null,/弱电|综合布线|通信|监控|网络|\b(?:LOW VOLT(?:AGE)?|ELV)\b/],
  ['electrical',null,/电气|桥架|线槽|线管|电缆|\b(?:CABLE ?TRAYS?|CONDUITS?|TRAYS?)\b/],
  ['plumbing','domestic-cold-water',/生活冷水|生活给水|\b(?:DCW|DOMESTIC COLD WATER)\b/],
  ['plumbing','domestic-hot-water',/生活热水|\b(?:DHW|DOMESTIC HOT WATER)\b/],
  ['plumbing','hydrant',/消火栓|\b(?:FH|HYDRANTS?)\b/],
  ['plumbing','sprinkler',/喷淋|自动喷水|\b(?:SPRK|SPKL|SPRINKLERS?)\b/],
  ['hvac','smoke-exhaust',/排烟|\b(?:SMOKE EXHAUST|SEF)\b/],
  ['hvac','supply-air',/送风|\b(?:SA|SUPPLY AIR)\b/],
  ['hvac','return-air',/回风|\b(?:RA|RETURN AIR)\b/],
  ['hvac','exhaust-air',/排风|\b(?:EA|EXHAUST AIR)\b/],
  ['power','power-tray',/强电 *桥架|\b(?:POWER (?:CABLE )?TRAY|PWR CT)\b/],
  ['low-voltage','elv-tray',/弱电 *桥架|\bELV (?:CT|(?:CABLE )?TRAY)\b/],
  ['electrical','fire-tray',/消防 *桥架|\bFIRE (?:CT|(?:CABLE )?TRAY)\b/]
];
const dirty = v => v != null && (typeof v !== 'string' || v.length > 1024 ||
  /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u200b-\u200f\u202a-\u202e\ufeff\ufffd]/u.test(v));
const clean = v=>norm(v).replace(/\\P(?=[^A-Z]|DN|CT|SC)/g,' ');
export function resolveCadEvidence(...fields){
  if(fields.some(dirty))return {discipline:'ambiguous',system:null,reviewReason:'invalid-text'};
  const domains=new Set(),services=new Set();
  for(const field of fields){
    const s=clean(field).replace(/[^A-Z0-9\u3400-\u9fff]+/g,' ');
    for(const [domain,service,re] of patterns)if(re.test(s)){
      domains.add(domain);
      if(service)services.add(service);
    }
  }
  if(!services.has('fire-tray') && (domains.has('power')||domains.has('low-voltage')))domains.delete('electrical');
  if(domains.size>1 || services.size>1)return {discipline:'ambiguous',system:null,reviewReason:'conflicting-evidence'};
  return {discipline:[...domains][0]??'unknown',system:[...services][0]??null};
}
export function classifyGbCadLayer(layer){
  return resolveCadEvidence(layer).discipline;
}
export function parseGbCadSpec(text) {
  if(dirty(text))return null;
  const s = clean(text).replace(/\b(DN|SC|CT)[_:\s]+(?=\d)/g,'$1 ').replace(/[×✕＊*]/g, 'X');
  if (/\b(?:DN|SC|CT)\s*[-+]/.test(s)) return null;
  const tokens = [...s.matchAll(/(?<![A-Z0-9.])(?:(DN|SC)\s*(\d{1,4})(?![\d.])|(?:(CT)\s*)?(\d{1,4})\s*X\s*(\d{1,4})(?![\d.X]))/g)];
  if (tokens.length !== 1) return null;
  const [, prefix, diameter, tray, width, height] = tokens[0];
  const a = Number(diameter ?? width), b = Number(height);
  if (!(a > 0) || (!prefix && !(b > 0))) return null;
  return prefix ? { kind:prefix === 'DN' ? 'pipe' : 'conduit', nominalMm:a }
    : { kind:tray ? 'tray' : 'rectangular', widthMm:a, heightMm:b };
}
const regionPatterns = [
  ['detail', /详图|大样|节点|剖面|立面|DETAIL|SECTION|ELEVATION/],
  ['schedule', /表格|明细表|材料表|设备表|门窗表|SCHEDULE/],
  ['frame', /图框|图签|标题栏|TITLE.?BLOCK|BORDER/],
  ['plan', /平面图|布置图|\bPLAN\b/]
];
function regionKind(name) { return regionPatterns.find(([, re]) => re.test(norm(name)))?.[0] ?? 'unknown'; }
function xy(p) {
  const v = Array.isArray(p) ? p : p && [p.x ?? p.xMm, p.y ?? p.yMm];
  return v?.length >= 2 && Number.isFinite(v[0]) && Number.isFinite(v[1]) ? v.slice(0,2) : null;
}
function hit(p, r) {return p[0] >= r.min[0] && p[0] <= r.max[0] && p[1] >= r.min[1] && p[1] <= r.max[1];}
function distance(p, a, b) {
  const dx=b[0]-a[0], dy=b[1]-a[1], len=dx*dx+dy*dy;
  const t=len ? Math.max(0,Math.min(1,((p[0]-a[0])*dx+(p[1]-a[1])*dy)/len)) : 0;
  return Math.hypot(p[0]-a[0]-t*dx,p[1]-a[1]-t*dy);
}
function appropriate(discipline, spec) {
  return discipline === 'plumbing' ? spec.kind === 'pipe'
    : discipline === 'hvac' ? spec.kind === 'rectangular'
    : ['electrical','power','low-voltage'].includes(discipline) && ['tray','conduit'].includes(spec.kind);
}
export function reviewGbCadMep({ entities = [], regions = [], maxBindingDistance, maxPairChecks = 100000 } = {}) {
  if (!Array.isArray(entities) || !Array.isArray(regions) || regions.length > 256 ||
    !Number.isSafeInteger(maxPairChecks) || maxPairChecks < 1 || maxPairChecks > 1000000 ||
    (maxBindingDistance !== undefined && (!Number.isFinite(maxBindingDistance) || maxBindingDistance <= 0)))
    throw new TypeError('Invalid bounded CAD evidence options');
  const regionList = regions.map((r,i) => {
    const min=xy(r.min),max=xy(r.max),kind=r.kind ?? regionKind(r.name);
    if(!min || !max || min.some((v,j)=>v>=max[j]) || !['plan','frame','detail','schedule','unknown'].includes(kind))
      throw new TypeError('Invalid CAD region');
    return {id:String(r.id ?? i),kind,min,max};
  });
  if (new Set(regionList.map(r=>r.id)).size !== regionList.length) throw new TypeError('Duplicate CAD region ID');
  const rows=[], annotations=[], routes=[], proxies=[], regionTitleHints=[];
  const regionCounts=Object.create(null), disciplineCounts=Object.create(null);
  let proxyCount=0, pairChecks=0, truncated=false;
  const classify = (a,b,layer,space) => {
    if (space === 'paper' || space === 'paperspace') return {status:'excluded',reason:'paper-space'};
    const named = regionKind(layer);
    if (['detail','frame','schedule'].includes(named)) return {status:'excluded',reason:named};
    if (!a) return {status:'unknown',reason:'missing-geometry'};
    // Conservative AABB rejection: crossing or even potentially intersecting non-plan bounds cannot bind.
    const overlaps = r => [0,1].every(i=>Math.max(a[i],b[i])>=r.min[i] && Math.min(a[i],b[i])<=r.max[i]);
    const excluded = regionList.find(r=>r.kind !== 'plan' && overlaps(r));
    if(excluded) return {status:'excluded',reason:excluded.kind, regionId:excluded.id};
    const candidates=regionList.filter(r=>r.kind==='plan' && hit(a,r) && hit(b,r));
    return candidates.length === 1 ? {status:'plan',regionId:candidates[0].id}
      : {status:'unknown',reason:candidates.length?'ambiguous-plan-region':'no-confirmed-plan-region'};
  };
  for (const e of entities) {
    if (!e || typeof e !== 'object') continue;
    const id=String(e.handle ?? e.id ?? e.h ?? ''), type=norm(e.type ?? e.entityType ?? e.t), layer=norm(e.layer ?? e.l);
    const space=String(e.space ?? '').toLowerCase();
    const text= e.text ?? e.value ?? e.v;
    const a=xy(e.start ?? e.position ?? e.insertionPoint ?? e.point ?? e.p1 ?? e.p), b=xy(e.end ?? e.p2) ?? a;
    const region=classify(a,b,layer,space);
    const isProxy = proxy.test([type,layer,norm(e.className),norm(e.blockName ?? e.b),norm(e.name),norm(e.fb)].join(' '));
    const isText=['TEXT','MTEXT','ATTRIB','MLEADER'].includes(type);
    const evidence=resolveCadEvidence(e.layer??e.l, type==='INSERT' ? (e.blockName??e.b??e.name) : null, isText ? text : null);
    const {discipline,system}=evidence;
    const titleKind=isText && !e.fb && typeof text==='string' && text.length<=120 ? regionKind(text) : 'unknown';
    if(titleKind!=='unknown' && a && regionTitleHints.length<100)
      regionTitleHints.push({id,kind:titleKind,position:a,text});
    const bucket=region.reason??region.status;
    regionCounts[bucket]=(regionCounts[bucket]??0)+1;
    disciplineCounts[discipline]=(disciplineCounts[discipline]??0)+1;
    if(isProxy){proxyCount++; if(proxies.length<30)proxies.push({id,type,layer});}
    if(rows.length<1000) rows.push({id,...evidence,proxy:isProxy,...region});
    if(isProxy || region.status!=='plan' || e.fb) continue;
    const spec=isText ? parseGbCadSpec(text) : null;
    if(spec && id) annotations.push({id,a,spec,regionId:region.regionId,discipline,system});
    if(type==='LINE' && a && xy(e.end ?? e.p2) && id && Math.hypot(b[0]-a[0],b[1]-a[1])>0 &&
      !['unknown','ambiguous'].includes(discipline)) routes.push({id,a,b,discipline,system,regionId:region.regionId});
  }
  const bindings=[], unresolved=[];
  if(maxBindingDistance !== undefined) {
    const choices=[];
    for(const r of routes){
      const candidates=[];
      for(const t of annotations){
        if(++pairChecks>maxPairChecks){truncated=true; break;}
        if((r.system && t.system && r.system!==t.system) || r.regionId!==t.regionId || !appropriate(r.discipline,t.spec) ||
          (t.discipline!=='unknown' && t.discipline!==r.discipline &&
            !(t.discipline==='electrical' && ['power','low-voltage'].includes(r.discipline)))) continue;
        const d=distance(t.a,r.a,r.b);
        if(d<=maxBindingDistance)candidates.push({labelId:t.id,system:r.system??t.system,distanceDrawingUnits:d,spec:t.spec});
      }
      if(truncated)break;
      candidates.sort((a,b)=>a.distanceDrawingUnits-b.distanceDrawingUnits);
      if(new Set(candidates.map(c=>c.system).filter(Boolean)).size>1) {
        unresolved.push({routeId:r.id,reason:'conflicting-system-labels'});
        continue;
      }
      if(!candidates.length || candidates[1]?.distanceDrawingUnits===candidates[0].distanceDrawingUnits)
        unresolved.push({routeId:r.id,reason:candidates.length?'equidistant-labels':'no-compatible-label'});
      else choices.push({routeId:r.id,discipline:r.discipline,...candidates[0]});
    }
    const claims=new Map();
    for(const c of choices)claims.set(c.labelId,(claims.get(c.labelId)??0)+1);
    if(!truncated)
      for(const c of choices) {
        if(claims.get(c.labelId)===1)bindings.push(c);
        else unresolved.push({routeId:c.routeId,reason:'label-claimed-by-multiple-routes'});
      }
  }
  return {readOnly:true, regionList, regionCounts, disciplineCounts, regionTitleHints,
    rows, rowsTruncated:entities.length>rows.length, proxyCount, proxySamples:proxies,
    proxyGuidance:proxyCount?'Work on a copy in the originating Tianzheng version or compatible object enabler; use its export/decompose workflow to create native DWG line/text geometry. Re-run preflight and compare counts, layers and specifications before modeling.':null,
    routeCount:routes.length, annotationCount:annotations.length, bindings, unresolved,
    bindingStatus:truncated?'budget-exhausted':maxBindingDistance===undefined?'distance-not-explicitly-provided':'review-only',
    pairChecks:Math.min(pairChecks,maxPairChecks)};
}
