import polygonClipping from 'polygon-clipping';
import { ledgerDigest, scopeFloorKey } from './cad-expected-scope.mjs';
import { openingInventory, scopeLevels } from './cad-scope-matching.mjs';

const text = s => typeof s==='string' && Boolean(s.trim());
const validId = id => (Number.isSafeInteger(id) && id>0) || text(id);
const xy = p => Number.isFinite(p?.xMm) && Number.isFinite(p?.yMm);
const distance = (a,b) => Math.hypot(a.xMm-b.xMm,a.yMm-b.yMm);
const norm = s => String(s??'').normalize('NFKC').toUpperCase().replace(/\s+/gu,'');
const reasons = new Set(['out_of_scope','existing_building','deferred_detail','drawing_conflict',
  'open_space','declared_void','design_exception']);
const collections = {level:'levels',wall:'walls',room:'rooms',opening:'openings',
  roof:'roofs',slopedRoof:'roofs',floor:'floors',highSupport:'columns'};

function accepts(x,item) {
  return x?.scopeId===item.scopeId && reasons.has(x.reasonCategory) && text(x.evidence ?? x.basis) && (x.evidence??x.basis).trim().length>=6 &&
    Array.isArray(x.cadHandles) && x.cadHandles.every(text) && item.cadHandles.length>0 &&
    x.cadHandles.length===item.cadHandles.length && item.cadHandles.every(h=>x.cadHandles.includes(h)) && xy(x.coordinates) &&
    xy(item.coordinates) && distance(x.coordinates,item.coordinates)<0.001;
}

function ring(points) {
  if (!Array.isArray(points) || points.length<3 || !points.every(xy)) throw new Error('invalid_ring');
  return points.map(p=>[p.xMm,p.yMm]);
}
function area(loop) {
  let a=0;
  for(let i=2;i<loop.length;i++) {
    a+=(loop[i-1][0]-loop[0][0])*(loop[i][1]-loop[0][1])-(loop[i][0]-loop[0][0])*(loop[i-1][1]-loop[0][1]);
  }
  return Math.abs(a)/2;
}
const areaOf = polygons => polygons.reduce((sum,[outer,...holes])=>
  sum+area(outer)-holes.reduce((n,h)=>n+area(h),0),0);
const projectionEpsilonMm2=1e-4;

function projection(item, elements, exclusions=[], {exact=false}={}) {
  if (!elements.length) return {reason:'missing_'+item.kind};
  try {
    const source = ring(item.outline);
    const targetArea = area(source);
    if (!(targetArea>0)) return {reason:'invalid_outline'};
    const projected = [];
    for (const e of elements) {
      if (!Array.isArray(e.polygons) || !e.polygons.length) return {reason:'missing_native_projection'};
      for (const polygon of e.polygons) projected.push([ring(polygon.outer),...(polygon.holes??[]).map(ring)]);
    }
    // Never deduct a generic exception or a scope-wide ratio adjustment.
    for (const e of exclusions) {
      if (!['pilotis','stairs','shaft','courtyard'].includes(e?.kind) || !text(e.basis) || e.basis.trim().length<10)
        return {reason:'unverified_exclusion'};
      projected.push([ring(e.outer)]);
    }
    const diff = polygonClipping.difference([source],...projected);
    const missing = areaOf(diff);
    if (!Number.isFinite(missing) || missing<0 || missing>targetArea+projectionEpsilonMm2) return {reason:'invalid_projection'};
    const coverage = 1-missing/targetArea;
    // Roof coverage is not a bounding box test. Also reject an oversized surrogate.
    const excess = exact ? areaOf(polygonClipping.difference(polygonClipping.union(...projected),[source])) : 0;
    if (!Number.isFinite(excess) || excess<0) return {reason:'invalid_projection'};
    return {reason:missing>projectionEpsilonMm2?'incomplete_projection':excess>projectionEpsilonMm2?'excess_roof_projection':null,
      coverage,missingAreaM2:missing/1e6,...(exact?{excessAreaM2:excess/1e6}:{}),
      uncoveredBounds:diff.map(([loop])=>loop.reduce((b,[x,y])=>({
        minXMm:Math.min(b.minXMm,x),maxXMm:Math.max(b.maxXMm,x),
        minYMm:Math.min(b.minYMm,y),maxYMm:Math.max(b.maxYMm,y)
      }),{minXMm:Infinity,maxXMm:-Infinity,minYMm:Infinity,maxYMm:-Infinity}))};
  } catch { return {reason:'unverified_projection'}; }
}

// A survey may supply either the explicit elevation contract or the legacy
// CAD section's eave elevation and XYZ peak. Never use model bounding box Z.
function roofExpectation(item) {
  const explicit=item.roofElevation;
  const legacy=item.geometry;
  if (explicit===undefined && legacy?.minEaveZ===undefined && legacy?.peakXYZ===undefined) return null;
  const eave=explicit===undefined?legacy?.minEaveZ:explicit?.eaveZMm;
  const ridge=explicit===undefined?legacy?.peakXYZ?.[2]:explicit?.ridgeZMm;
  const tolerance=explicit?.toleranceMm??2;
  return [eave,ridge,tolerance].every(Number.isFinite) && ridge>eave &&
    tolerance>0 && tolerance<=20 ? {eave,ridge,tolerance} : {invalid:true};
}

function roofCandidate(item, roof, expectation) {
  let projected=roof;
  const facets=roof.facets;
  if (facets!==undefined) {
    if (!Array.isArray(facets) || !facets.length ||
        !facets.every(f=>f?.polygon && Number.isFinite(f.minZMm) && Number.isFinite(f.maxZMm) && f.minZMm<=f.maxZMm))
      return {reason:'unverified_roof_facets',elementIds:[roof.id]};
    // Use actual facets rather than an outline that could hide incomplete facets.
    projected={...roof,polygons:facets.map(f=>f.polygon)};
  }
  const planarEvidence=roof.elevationEvidence==='native-planar-top-facets';
  if (planarEvidence && (!facets?.length || !facets.some(f=>f.maxZMm-f.minZMm>1e-5)))
    return {reason:'unverified_roof_facets',elementIds:[roof.id]};
  const result={...projection(item,[projected],[],{exact:true}),elementIds:[roof.id]};
  if (result.reason || !expectation) return result;
  const min=roof.minimumTopZMm,max=roof.maximumTopZMm;
  if (!planarEvidence || ![min,max].every(Number.isFinite) || min>=max ||
      Math.abs(min-Math.min(...facets.map(f=>f.minZMm)))>1e-3 ||
      Math.abs(max-Math.max(...facets.map(f=>f.maxZMm)))>1e-3)
    return {...result,reason:'unverified_roof_elevations'};
  const eaveDeltaMm=min-expectation.eave,ridgeDeltaMm=max-expectation.ridge;
  return {...result,minimumTopZMm:min,maximumTopZMm:max,eaveDeltaMm,ridgeDeltaMm,
    reason:Math.max(Math.abs(eaveDeltaMm),Math.abs(ridgeDeltaMm))<=expectation.tolerance?null:'roof_elevation_mismatch'};
}

function comparePitchedRoof(item, native, floorMatches, floorKey) {
  const expectation=roofExpectation(item);
  if (expectation?.invalid) return {reason:'invalid_roof_elevation_expectation'};
  if (floorMatches.length>1) return {reason:'ambiguous_level'};
  const host=floorMatches[0];
  // A roof's Revit base constraint need not be a dedicated RF datum. A
  // registered footprint plus measured CAD eave/ridge can still identify it.
  // Only RF and explicit vertical evidence permit this fallback.
  if (!host && (floorKey!=='RF'||!expectation)) return {reason:'missing_level'};
  const [first,...rest]=Array.isArray(item.outline)?item.outline:[];
  const box=xy(first)&&rest.every(xy)?rest.reduce((b,p)=>({
    minX:Math.min(b.minX,p.xMm),maxX:Math.max(b.maxX,p.xMm),
    minY:Math.min(b.minY,p.yMm),maxY:Math.max(b.maxY,p.yMm)
  }),{minX:first.xMm,maxX:first.xMm,minY:first.yMm,maxY:first.yMm}):null;
  if (!box || !rest.length) return {reason:'invalid_outline'};
  const candidates=native.roofs.filter(roof=> {
    if (host && String(roof.levelId)!==String(host.id)) return false;
    const {minXMm:x,maxXMm:X,minYMm:y,maxYMm:Y}=roof;
    // A model bounding box may only reject a disjoint element; it never
    // proves even partial footprint coverage.
    return ![x,X,y,Y].every(Number.isFinite) || x>=X||y>=Y ||
      x<box.maxX&&X>box.minX&&y<box.maxY&&Y>box.minY;
  });
  if (!candidates.length) return {reason:'missing_slopedRoof'};
  const checks=candidates.filter(x=>x.sloped===true).map(x=>roofCandidate(item,x,expectation));
  const resolved=checks.filter(c=>!c.reason);
  if (resolved.length===1) return {...resolved[0],levelBinding:host?'named_level':'cad_footprint_and_roof_elevations'};
  if (resolved.length>1) return {reason:'ambiguous_sloped_roof',elementIds:resolved.flatMap(c=>c.elementIds)};
  if (!checks.length) return {reason:candidates.some(r=>r.sloped!==false)?'unverified_roof_facets':'missing_slopedRoof'};
  return checks.sort((a,b)=>(b.coverage??-1)-(a.coverage??-1))[0];
}

// Project all parallel wall centre-lines touching the CAD face onto the expected
// segment. Merge intervals so a short existing piece cannot satisfy a long run.
function wallCoverage(item, walls) {
  const a=item.coordinates,b=item.end;
  if (!xy(a)||!xy(b)||distance(a,b)<=2) return {reason:'invalid_wall_extent'};
  const length=distance(a,b), dx=(b.xMm-a.xMm)/length, dy=(b.yMm-a.yMm)/length;
  const intervals=[];
  for (const w of walls) {
    const {startXMm:x,startYMm:y,endXMm:u,endYMm:v,thicknessMm:t}=w;
    if (![x,y,u,v,t].every(Number.isFinite) || !(t>0) || Math.hypot(x-u,y-v)<=2) continue;
    if (Math.abs((u-x)*dy-(v-y)*dx)>2) continue;
    const offset = Math.max(Math.abs((x-a.xMm)*dy-(y-a.yMm)*dx),Math.abs((u-a.xMm)*dy-(v-a.yMm)*dx));
    if (offset>t/2+2) continue;
    const from=(x-a.xMm)*dx+(y-a.yMm)*dy,to=(u-a.xMm)*dx+(v-a.yMm)*dy;
    intervals.push([Math.min(from,to),Math.max(from,to),w.id]);
  }
  const ids=[];
  let covered=0, next=length;
  for (const [l,r,id] of intervals.sort((a,b)=>a[0]-b[0])) {
    if (l>covered+2) { next=Math.min(length,l); break; }
    if (r>covered) { covered=Math.min(length,r);ids.push(id); }
    if (ids.length && length-covered<=2) return {reason:null,elementIds:ids};
  }
  return {reason:'incomplete_wall',elementIds:ids,firstGapMm:covered,gapLengthMm:next-covered,
    gapStart:{xMm:a.xMm+dx*covered,yMm:a.yMm+dy*covered},
    gapEnd:{xMm:a.xMm+dx*next,yMm:a.yMm+dy*next}};
}

function compare(item,native,usedRooms,levels,openings) {
  const records=native[collections[item.kind]];
  if (item.kind==='opening') return openings.check(item);
  const level=scopeFloorKey(item.floorKey);
  const {level:floor,reason}=levels.resolve(level);
  if (item.kind==='slopedRoof' && (!reason || reason==='missing_level'))
    return comparePitchedRoof(item,native,floor?[floor]:[],level);
  if (!floor) return {reason};
  if (item.kind==='level') return {reason:null,elementIds:[floor.id]};
  const candidates=records.filter(x=>String(x.levelId)===String(floor.id));
  switch(item.kind) {
    case 'wall': return wallCoverage(item,candidates);
    case 'room': {
      const rooms=candidates.filter(x=>norm(x.name)===norm(item.name) && xy(x) && !usedRooms.has(x.id) &&
        distance(x,item.coordinates)<=1000);
      if (rooms.length!==1) return {reason:rooms.length?'ambiguous_room':'missing_room'};
      const [room]=rooms;
      if (room.closed!==true || !Number.isFinite(room.areaM2) || room.areaM2<=0)
        return {reason:'unclosed_room',elementIds:[room.id]};
      usedRooms.add(room.id);
      return {reason:null,elementIds:[room.id],areaM2:room.areaM2};
    }
    case 'highSupport': {
      const contains=x=>x && [x.minXMm,x.maxXMm,x.minYMm,x.maxYMm,x.topZMm,x.baseZMm].every(Number.isFinite) &&
        x.minXMm<x.maxXMm && x.minYMm<x.maxYMm &&
        x.minXMm<=item.coordinates.xMm && x.maxXMm>=item.coordinates.xMm &&
        x.minYMm<=item.coordinates.yMm && x.maxYMm>=item.coordinates.yMm &&
        x.topZMm>x.baseZMm && x.topZMm>floor.elevationMm;
      const hits=candidates.filter(x=>x.geometryVerified!==false && contains(x) &&
        (x.cells==null || (Array.isArray(x.cells) && x.cells.some(contains))));
      return hits.length===1?{reason:null,elementIds:[hits[0].id]}:{reason:'missing_or_ambiguous_support'};
    }
    case 'floor':return projection(item,candidates.filter(x=>x.structural===false),
      String(floor.id)===String(native.firstFloorLevelId)?native.exclusions??[]:[]);
    case 'roof':return projection(item,candidates);
    default:return {reason:'unsupported_scope_kind'};
  }
}

export function analyzeCadCompletenessDiff({expectedScopeLedger:ledger,nativeReadback:raw,exemptions=[]}={}) {
  const native=raw?.completenessAudit??raw??{};
  const documentIdentity=native.documentIdentity, revision=native.documentRevision??native.revision;
  const unverified=[],unresolvedOmissions=[],matched=[],exempted=[];
  const usedRooms=new Set(), scopeIds=new Set(), usedExemptions=new Set();
  if (!text(documentIdentity) || !Number.isSafeInteger(revision) || revision<0) unverified.push({code:'missing_revision'});
  if (native.complete!==true || native.verified!==true) unverified.push({code:'incomplete_native_readback'});
  if (ledger?.schemaVersion!==1 || !Array.isArray(ledger?.items) || !ledger.items.length ||
      !Array.isArray(ledger.unverified)) unverified.push({code:'missing_scope_ledger'});
  if (Array.isArray(ledger?.unverified)) {
    for(const problem of ledger.unverified) unverified.push(text(problem?.code) ? problem : {code:'invalid_ledger_evidence'});
  }
  if (!text(ledger?.scopeDigest) || ledger.scopeDigest!==native.scopeDigest ||
      ledger.scopeDigest!==ledgerDigest(ledger)) unverified.push({code:'scope_digest_mismatch'});
  const frameMatches=ledger?.coordinateFrame==='revit-internal-mm' && native.coordinateFrame===ledger.coordinateFrame;
  if (!frameMatches) unverified.push({code:'unregistered_coordinate_frame'});
  if (!Array.isArray(exemptions)) { unverified.push({code:'malformed_exemptions'});exemptions=[]; }
  const missing = new Set(), checked=new Set();
  const items=Array.isArray(ledger?.items)?ledger.items:[];
  const levels=scopeLevels(ledger,native);
  const openings=openingInventory(items,Array.isArray(native.openings)?native.openings:[],levels);
  for (const item of items) {
    if (!text(item?.scopeId) || scopeIds.has(item.scopeId) || !Object.hasOwn(collections,item.kind) ||
        !['confirmed','ambiguous','out_of_scope'].includes(item.status) ||
        !Array.isArray(item.cadHandles) || !item.cadHandles.every(text)) {
      unverified.push({code:'invalid_or_duplicate_scope',scopeId:item?.scopeId});
      continue;
    }
    scopeIds.add(item.scopeId);
    const {scopeId,kind,cadHandles,coordinates,floorKey}=item;
    const basis={scopeId,kind,cadHandles,coordinates,floorKey,
      ...(kind==='opening'?{openingCode:item.openingCode}:{})};
    for (const collection of ['levels',collections[kind]]) {
      if (checked.has(collection)) continue;
      checked.add(collection);
      const rows=native[collection];
      if (!Array.isArray(rows) || rows.some(x=>!validId(x?.id)) ||
          new Set(rows.map(x=>String(x.id))).size!==rows.length) missing.add(collection);
    }
    const badBasis=item.status!=='confirmed' || !xy(coordinates) || new Set(cadHandles).size<2;
    const delta = badBasis ? {reason:'scope_requires_review'} :
      !frameMatches || missing.has('levels') || missing.has(collections[kind]) ? {reason:'missing_native_evidence'} :
        compare(item,native,usedRooms,levels,openings);
    if (!delta.reason) { matched.push({...basis,...delta});continue; }
    if (['unverified_projection','missing_native_projection','invalid_outline','invalid_projection',
      'unverified_exclusion','invalid_wall_extent','invalid_roof_elevation_expectation','unverified_roof_facets',
      'unverified_roof_elevations','conflicting_cad_elevations','level_elevation_mismatch','ambiguous_level',
      'ambiguous_cad_quantity','ambiguous_native_type_match','unclassified_native_openings','unverified_native_level'].includes(delta.reason))
      unverified.push({...basis,code:delta.reason});
    const omission={...basis,...delta,code:'unresolvedOmission',severity:'P0'};
    const exceptions=exemptions.filter(x=>accepts(x,item));
    if (exceptions.length===1 && delta.reason!=='missing_native_evidence') {
      usedExemptions.add(exceptions[0]);
      exempted.push({...basis,...delta,exemption:exceptions[0]});
    } else unresolvedOmissions.push(omission);
  }
  for (const collection of missing) unverified.push({code:'missing_or_invalid_collection',collection});
  if (usedExemptions.size!==exemptions.length) unverified.push({code:'stale_or_invalid_exemption'});
  const verified=unverified.length===0;
  return {schemaVersion:1,documentIdentity,documentRevision:revision,revision,verified,
    readyForIssue:verified && unresolvedOmissions.length===0,unresolvedOmissionCount:unresolvedOmissions.length,
    unresolvedOmissions,unverified,matched,exempted,levelBindings:levels.bindings()};
}
