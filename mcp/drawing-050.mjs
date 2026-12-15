import {layoutLabels} from './drawing-label-layout.mjs';
export {layoutLabels};
import {validateAnnotationCreation} from './annotation-creation.mjs';
import {z} from 'zod';
import {validateDrawingProjection} from './drawing-040-input.mjs';
import {planSheetSet} from './sheet-set-planner.mjs';
const finite=Number.isFinite;
const id=z.number().int().positive().safe(),pos=z.number().finite().positive();
export const tileFields={documentIdentity:z.string().min(1).max(200),expectedRevision:z.number().int().nonnegative(),elementIds:z.array(id).min(1).max(10000).refine(v=>new Set(v).size===v.length),
 floorPlanTypeId:id,planLevelId:id,titleBlockId:id,textTypeId:id,sheetPrefix:z.string().trim().min(1).max(24),namePrefix:z.string().trim().min(1).max(60).refine(v=>![...v].some(c=>c.charCodeAt(0)<32||'{}[]|;<>?'.includes(c)||c===String.fromCharCode(47)||c===String.fromCharCode(92)||c===':'),'Native view name contains a prohibited character.').default('机电综合平面'),
 scale:z.union([z.literal(50),z.literal(100)]),overlapMm:pos.max(10000).default(1000),paddingMm:pos.max(5000).default(500),rightTitleWidthMm:pos.max(1000).default(95),
 dimensionChains:z.array(z.object({axis:z.enum(["right","up"]),elementIds:z.array(id).min(2).max(20).refine(v=>new Set(v).size===v.length)}).strict()).max(20).default([]),tagRules:z.array(z.object({categoryId:z.number().int().negative(),tagTypeId:id,priority:z.number().int().min(-100).max(100).optional(),widthPaperMm:pos.max(120),heightPaperMm:pos.max(40)}).strict()).max(40).default([])};
const rect=(q)=>q.length===4&&q.every(finite)&&q[0]<q[2]&&q[1]<q[3];
const hit=(a,b)=>a[2]>b[0]&&b[2]>a[0]&&a[3]>b[1]&&b[3]>a[1];
const point=(xMm,yMm,zMm=0)=>({xMm,yMm,zMm});
export function tileGrid(bounds,[maxW,maxH],overlap){
 if(!rect(bounds)||![maxW,maxH,overlap].every(finite)||overlap<=0||Math.min(maxW,maxH)<=overlap)throw Error('Invalid tile geometry or overlap.');
 const [l,b,r,t]=bounds,w=r-l,h=t-b,nx=Math.max(1,Math.ceil((w-overlap)/(maxW-overlap))),ny=Math.max(1,Math.ceil((h-overlap)/(maxH-overlap)));
 if(nx*ny>250)throw Error('Requested grid exceeds 250 sheets.');
 const tw=(w+(nx-1)*overlap)/nx,th=(h+(ny-1)*overlap)/ny;
 const tiles=[];for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){
 const x=l+i*(tw-overlap),y=t-j*(th-overlap),n=j*nx+i+1;
 tiles.push({n,bounds:[x,y-th,x+tw,y],adjacent:{west:i?n-1:null,east:i<nx-1?n+1:null,north:j?n-nx:null,south:j<ny-1?n+nx:null}});}
 return tiles;
}
export function tagLane(anchor,w,h,occupied,bounds){
 for(let k=0;k<=10;k++)for(const dy of k?[k,-k]:[0])for(const dx of [1,-1]){
 const x=anchor[0]+(w/2+3)*dx,y=anchor[1]+dy*(h+2),r=[x-w/2-1,y-h/2-1,x+w/2+1,y+h/2+1];
 if(r[0]>=bounds[0]&&r[1]>=bounds[1]&&r[2]<=bounds[2]&&r[3]<=bounds[3]&&!occupied.some(b=>hit(r,b)))return {x,y,r};
 }return null;
}
export function fabricationSummary(e){
 const fmt=v=>Number.isFinite(v)?String(Number(v.toFixed(2))):'待核';
 const size=c=>c.shape==='Round'?'Ø'+fmt(c.diameterMm):c.shape==='Rectangular'?fmt(c.widthMm)+'×'+fmt(c.heightMm):'截面待核';
 return ['规格：'+(e.nativeTypeName||'待核'),'接口：'+(e.connectors?.length?e.connectors.map(c=>size(c)+' mm').join(' / '):'待核'),'材质：'+(e.materialNames?.length?e.materialNames.join('、'):'未核实')].join('\n');
}
export function tiledPlan(a,src){
 const tb=src.titleBlocks.find(t=>t.id===a.titleBlockId),W=tb?.widthMm,H=tb?.heightMm;
 if(!finite(W)||!finite(H)||!src.floorPlanTypes.some(t=>t.id===a.floorPlanTypeId)||!src.levels.some(l=>l.id===a.planLevelId))throw Error('Missing measured titleblock, plan type or level.');
 const [ox,oy]=tb.paperOriginMm??[0,0],right=ox+W-15-Math.max(95,a.rightTitleWidthMm,tb.rightTitleWidthMm??0),area=[ox+25,oy+15,right,oy+H-15];
 // A separate 12 mm index strip + 15 mm gap, title box 28 mm and 8 mm guard each side.
 const content=[area[0]+8,area[1]+12+15+28+8,area[2]-8,area[3]-8],s=a.scale,p=a.paddingMm;
 const rows=src.elements.map(e=>{const pts=e.verticesMm??e.cornersMm;if(!Array.isArray(pts)||pts.length<4||pts.some(v=>v.length!==3||!v.every(finite)))throw Error('Missing source coordinates.');
 const ext=[0,1,2].map(i=>[Math.min(...pts.map(v=>v[i])),Math.max(...pts.map(v=>v[i]))]);return {e,ext,x:(ext[0][0]+ext[0][1])/2,y:(ext[1][0]+ext[1][1])/2};});
 if(!rows.length)throw Error('Missing source elements.');
 const ext=[0,1,2].map(i=>rows.reduce(([lo,hi],e)=>[Math.min(lo,e.ext[i][0]-p),Math.max(hi,e.ext[i][1]+p)],[Infinity,-Infinity]));
 const tiles=tileGrid([ext[0][0],ext[1][0],ext[0][1],ext[1][1]],[(content[2]-content[0])*s,(content[3]-content[1])*s],a.overlapMm);
 const z=(ext[2][0]+ext[2][1])/2,tagRules=new Map(a.tagRules.map(t=>[t.categoryId,t]));if(tagRules.size!==a.tagRules.length)throw Error('Ambiguous tag rules.');
 const used=new Set(),review=[],batches=[],blocked=new Map();
 for(const {n,bounds:B,adjacent} of tiles){
 const [l,b,r,t]=B,x=(l+r)/2,y=(b+t)/2,title=(a.namePrefix??'机电综合平面')+(/[一-鿿]/u.test(a.namePrefix??'机电综合平面')?'-':' ')+n,number=a.sheetPrefix+n;
 const ops=[validateDrawingProjection({operationType:'create_drawing_projection',id:'tile',name:title,viewFamilyTypeId:a.floorPlanTypeId,planLevelId:a.planLevelId,scale:s,originMm:[x,y,z],right:[1,0,0],up:[0,1,0],spanMm:[r-l,t-b,ext[2][1]-ext[2][0]]})];
 const occupied=[];
 // Dimensions refer only to stable extreme faces actually returned for reviewed elements,
 // never to synthetic centerlines. Adjacent witness pairs form a native dimension chain.
 for(const [chainNo,chain] of (a.dimensionChains??[]).entries()){
 const axis=chain.axis==='right'?0:1,other=1-axis,range=axis?[b,t]:[l,r],lane=(axis?r:t)-(4+7*chainNo)*s;
 const witnesses=chain.elementIds.flatMap(id=>{
 const row=rows.find(v=>v.e.id===id);if(!row||row.x<l||row.x>r||row.y<b||row.y>t)return [];
 const fs=(row.e.faces??[]).filter(f=>f.stable&&Math.abs(f.normal[axis])>0.999&&f.pointMm.every(finite)).sort((u,v)=>u.pointMm[axis]-v.pointMm[axis]);
 return fs.length?[{id,v:fs[0].pointMm[axis]}]:[];
 }).sort((u,v)=>u.v-v.v||u.id-v.id);
 if(witnesses.length<2)continue;
 for(let k=1;k<witnesses.length;k++){
 const lo=witnesses[k-1],hi=witnesses[k];if(hi.v-lo.v<5*s||lo.v<range[0]||hi.v>range[1])continue;
 const stripe=axis?[lane-2.5*s,lo.v,lane+2.5*s,hi.v]:[lo.v,lane-2.5*s,hi.v,lane+2.5*s];
 const box=[(stripe[0]-x)/s,(stripe[1]-y)/s,(stripe[2]-x)/s,(stripe[3]-y)/s];
 if(stripe[0]<l||stripe[1]<b||stripe[2]>r||stripe[3]>t||occupied.some(o=>hit(o,box)))continue;
 const p=v=>axis?point(lane,v,z):point(v,lane,z);
 ops.push({operationType:'create_drawing_dimension',viewId:'@tile',sourceElementIds:[lo.id,hi.id],axis:chain.axis,start:p(lo.v),end:p(hi.v)});occupied.push(box);
 }}
 const labels=[];
 for(const {e,x:ex,y:ey} of rows){
   if(used.has(e.id)||ex<l||ex>r||ey<b||ey>t)continue;
   const rule=tagRules.get(e.categoryId);if(!rule)continue;
   labels.push({id:e.id,priority:rule.priority,anchor:[(ex-x)/s,(ey-y)/s],leader:false,
     measuredRect:[0,0,rule.widthPaperMm,rule.heightPaperMm],tagTypeId:rule.tagTypeId});
 }
 const types=new Map(labels.map(q=>[q.id,q.tagTypeId]));
 const solved=layoutLabels({labels,usable:[(l-x)/s,(b-y)/s,(r-x)/s,(t-y)/s],
    obstacles:occupied.map((rect,i)=>({id:'dimension:'+i,rect}))});
 for(const q of solved.review)blocked.set(q.id,{...q,sheetNumber:number});
 for(const q of solved.placed){
   used.add(q.id);
   ops.push({operationType:'create_tag',viewId:'@tile',elementId:q.id,tagTypeId:types.get(q.id),
     ...point(x+q.center[0]*s,y+q.center[1]*s,z),leader:false});
 }
 const sheet=planSheetSet({priorOperations:ops,titleBlockId:tb.id,customSheets:[{number,name:title,views:[{viewId:'@tile',point:point((content[0]+content[2])/2,(content[1]+content[3])/2)}]}]});
 const dirs={west:'西',east:'东',north:'北',south:'南'},index=Object.entries(adjacent).filter(([,v])=>v).map(([k,v])=>dirs[k]+'接 '+a.sheetPrefix+v).join('；');
 ops.push(...sheet.operations);const sheetNote={textTypeId:a.textTypeId,text:number+' / '+tiles.length+(index?'　'+index:''),point:point(area[0]+2,area[1]+10),widthMm:right-area[0]-4};
 batches.push({number,bounds:B,adjacent,sheetNote,operations:ops,executionMode:'atomic',nativeAuditRequired:true});
 }
 for(const {e} of rows)if(!used.has(e.id))review.push({...blocked.get(e.id),elementId:e.id,cause:tagRules.has(e.categoryId)?'no_clear_tag_lane':'no_measured_tag_rule'});
 return {readOnly:true,requiresPlanConfirmation:true,compliance:'not_certified',scale:s,overlapMm:a.overlapMm,batches,review};
}

export function sheetNotePlan(sheetId,note){
 return validateAnnotationCreation({operationType:'create_text_note',...note,viewId:sheetId});
}


// Plan one truthful sheet-owned index note from measured paper. No view creation or synthetic references.
export function reservedSheetIndex({sheetId,textTypeId,reservationMm,usableMm,occupiedMm,entries}){
 const rect=r=>Array.isArray(r)&&r.length===4&&r.every(Number.isFinite)&&r[0]<r[2]&&r[1]<r[3];
 const contains=(a,b)=>a[0]<=b[0]&&a[1]<=b[1]&&a[2]>=b[2]&&a[3]>=b[3];
 const gap=(a,b)=>Math.max(a[0]-b[2],b[0]-a[2],a[1]-b[3],b[1]-a[3]);
 if(!rect(reservationMm)||!rect(usableMm)||!contains(usableMm,reservationMm)||!Array.isArray(occupiedMm)||
    !occupiedMm.every(q=>rect(q)&&gap(q,reservationMm)>=15)) throw Error('Unverified paper reservation.');
 if(!Array.isArray(entries)||!entries.length||entries.length>12||entries.some(e=>!Number.isSafeInteger(e?.viewId)||e.viewId<=0||
    typeof e.number!=='string'||!e.number.trim()||typeof e.title!=='string'||!e.title.trim()||/[\r\n]/u.test(e.number+e.title)))
    throw Error('Native index entries required.');
 const [x,y,right,top]=reservationMm;
 return sheetNotePlan(sheetId,{textTypeId,text:'图纸索引\n'+entries.map(e=>e.number+'　'+e.title).join('\n'),
  point:{xMm:x+3,yMm:top-3,zMm:0},widthMm:right-x-6,sheetReservationMm:reservationMm});
}

const finiteMm=z.number().finite().min(-1e7).max(1e7);
const p3=z.tuple([finiteMm,finiteMm,finiteMm]);
const u3=z.tuple([z.number().min(-1).max(1),z.number().min(-1).max(1),z.literal(0)]);
const span3=z.tuple([pos.max(100000),pos.max(100000),pos.max(100000)]);
export const corridorSectionFields={documentIdentity:z.string().min(1).max(200),expectedRevision:z.number().int().nonnegative().safe(),
 sectionTypeId:id,sections:z.array(z.object({name:z.string().trim().min(1).max(70),scale:z.union([z.literal(20),z.literal(30)]),
  originMm:p3,right:u3,spanMm:span3,witnessIds:z.array(id).min(1).max(25).refine(a=>new Set(a).size===a.length)}).strict()).min(1).max(6)};
const corridorSchema=z.object(corridorSectionFields).strict();
export async function planCorridorSections(input,call,signal){
 const a=corridorSchema.parse(input),p={documentIdentity:a.documentIdentity,expectedRevision:a.expectedRevision};
 const pin=async()=>{const r=await call('revit.context.get',{},signal);
  if(r.document?.identity!==p.documentIdentity||r.document?.revision!==p.expectedRevision||
     r.coordinationMode?.mode!=='coordination'||!(r.coordinationMode.minClearanceMm>=2200))
   throw Error('Requires stable pinned deep coordination and its 2200 mm gate.');
 };
 await pin();
 const elementIds=[...new Set(a.sections.flatMap(x=>x.witnessIds))];
 const native=await call('revit.drawing.source',{...p,elementIds},signal);
 if(!native.readOnly||!native.sectionTypes?.some(t=>t.id===a.sectionTypeId))throw Error('Reviewed native section type missing.');
 const map=new Map((native.elements??[]).map(e=>[e.id,e]));
 const vertices=e=>e?.verticesMm?.length>=4?e.verticesMm:e?.cornersMm;
 if(new Set(a.sections.map(s=>s.name)).size!==a.sections.length||map.size!==elementIds.length||
   !elementIds.every(i=>Array.isArray(vertices(map.get(i)))&&vertices(map.get(i)).length>=4))
  throw Error('A named section or required native geometry is missing.');
 const evidence=[];
 const operations=a.sections.map((s,i)=>{
  const t=Math.hypot(...s.right);
  if(Math.abs(t-1)>1e-7)throw Error('Section right vector must be a horizontal unit direction.');
  const fit=s.witnessIds.map(id=>{
   const coords=vertices(map.get(id)).map(v=>v.map((k,j)=>k-s.originMm[j]));
   if(!coords.every(v=>v.length===3&&v.every(finite)))throw Error('Unverified native section vertices.');
   const axes=[coords.map(([x,y])=>x*s.right[0]+y*s.right[1]),coords.map(v=>v[2]),
    coords.map(([x,y])=>x*s.right[1]-y*s.right[0])];
   const box=axes.map(v=>[Math.min(...v),Math.max(...v)]);
   return {id,source:map.get(id).verticesMm?.length>=4?'native_solid_vertices':'native_bounds',intersectsEnvelope:box.every(([lo,hi],j)=>lo<=s.spanMm[j]/2&&hi>=-s.spanMm[j]/2)};
  });
  if(!fit.some(x=>x.intersectsEnvelope))throw Error('No reviewed witness intersects the requested section envelope.');
  evidence.push({name:s.name,witnesses:fit,exactSectionCutVerified:false});
  const {witnessIds,...spec}=s;
  return validateDrawingProjection({operationType:'create_drawing_projection',id:'coordSection'+(i+1),
   viewFamilyTypeId:a.sectionTypeId,up:[0,0,1],...spec});
 });
 await pin();
 return {readOnly:true,p,executionMode:'atomic',operations,evidence,
   nativeGeometryEnvelopeVerified:true,requiresNativeSectionAndAnnotationReadback:true};
}

const rect4=z.tuple([finiteMm,finiteMm,finiteMm,finiteMm]);
export const coordinationSheetIndexFields={documentIdentity:z.string().min(1).max(200),expectedRevision:z.number().int().nonnegative().safe(),
 sheetId:id,textTypeId:id,indexedSheetIds:z.array(id).min(1).max(12).refine(a=>new Set(a).size===a.length),reservationMm:rect4};
const coordinationSheetIndexSchema=z.object(coordinationSheetIndexFields).strict();
export async function planCoordinationSheetIndex(input,call,signal){
 const a=coordinationSheetIndexSchema.parse(input),p={documentIdentity:a.documentIdentity,expectedRevision:a.expectedRevision};
 const pin=async()=>{const r=await call('revit.context.get',{},signal);if(r.document?.identity!==p.documentIdentity||r.document?.revision!==p.expectedRevision||
    r.coordinationMode?.mode!=='coordination'||!(r.coordinationMode.minClearanceMm>=2200))throw Error('Requires stable pinned deep coordination and its 2200 mm gate.');};
 await pin();
 const {diagnoseSheetLayout}=await import('./sheet-layout.mjs');
 const layout=await diagnoseSheetLayout({...p,sheetId:a.sheetId},call,signal);
 const rectOf=g=>{if(g?.status!=='known')throw Error('Unknown sheet occupancy.');return [g.min.xMm,g.min.yMm,g.max.xMm,g.max.yMm];};
 const b=layout.titleBlockContainment;
 if(!layout.complete||!b.complete||b.outOfBounds.length||layout.outOfSheet.length||layout.intersectionCandidateCount||
    !b.boundary||layout.titleBlocks.length!==1)throw Error('Unverified baseline paper frame.');
 const {min,max}=b.boundary,usableMm=[min.xMm+25,min.yMm+15,max.xMm-15,max.yMm-15];
 const occupiedMm=[...(layout.viewports??[]).flatMap(v=>[rectOf(v.content),rectOf(v.label)]),
  ...(layout.schedulePlacements??[]).map(q=>rectOf(q.geometry)),...(layout.annotationPlacements??[]).map(q=>rectOf(q.geometry))];
 const entries=[];
 for(const sheetId of a.indexedSheetIds){
  const r=await call('revit.drawing.source',{...p,sheetId,elementIds:[sheetId]},signal);
  const s=r.sheet;
  if(r.readOnly!==true||s?.id!==sheetId||!s.views?.length)throw Error('Reviewed native index sheet or view missing.');
  entries.push({viewId:s.views[0].id,number:s.number,title:s.name});
 }
 await pin();
 return {readOnly:true,p,sheetId:a.sheetId,operations:[reservedSheetIndex({...a,usableMm,occupiedMm,entries})],entries,
  nativePrintAndOverlapGateRequired:true,doesNotInferNorthOrGridDatum:true};
}

// Legend rows stay independent atomic rectangles. Each swatch derives its color from
// the visible native filter on the placed view at apply and transaction readback.
export function guardedPaperLegend({sheetId,sourceViewId,textTypeId,regionTypeId,area,entries}){
 if(!Array.isArray(area)||area.length!==4||!area.every(Number.isFinite)||area[2]-area[0]<103||area[3]-area[1]<108||
    !Array.isArray(entries)||!entries.length||entries.length>8||new Set(entries.map(e=>e.id)).size!==entries.length||
    entries.some(e=>!e.visible||!e.enabled||!e.solid||!Array.isArray(e.rgb)||e.rgb.length!==3||
      e.rgb.some(x=>!Number.isInteger(x)||x<0||x>255)||typeof e.label!=='string'||!/^[^\r\n]{1,10}$/u.test(e.label)))
  throw Error('Legend requires verified source filters and a measured 103x108 mm pocket.');
 return entries.map((e,i)=>{
   const x=area[0]+60*(i%2),top=area[3]-28*Math.floor(i/2);
   return sheetNotePlan(sheetId,{textTypeId,text:e.label,point:{xMm:x+12,yMm:top-3,zMm:0},widthMm:29,
     sheetReservationMm:[x,top-12,x+43,top],legendSwatch:{sourceViewId,filterId:e.id,regionTypeId,boxMm:[x+2,top-9,x+9,top-4]}});
 });
}

// The input is the active plan's linked-grid collector evidence, not DWG names.
export function linkedGridDimensionCandidate({viewId,candidates,start,end}){
 if(!Array.isArray(candidates)||candidates.length<2||candidates.length>20)
   return {operations:[],hold:'fewer_than_two_visible_parallel_linked_grids'};
 const point=p=>[p?.xMm,p?.yMm,p?.zMm];
 const vector=(a,b)=>b.map((x,i)=>x-a[i]),length=v=>Math.hypot(...v);
 const unit=v=>v.map(x=>x/length(v));
 const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0);
 const axis=vector(point(start),point(end));
 if(!axis.every(Number.isFinite)||Math.abs(axis[2])>0.01||length(axis)<100)return {operations:[],hold:'missing_measured_dimension_line'};
 const dir=unit(axis),seen=new Set();
 const valid=candidates.every(c=>{
   if(!Array.isArray(c.startMm)||!Array.isArray(c.endMm)||c.startMm.length!==3||c.endMm.length!==3||
      !c.startMm.every(Number.isFinite)||!c.endMm.every(Number.isFinite)||typeof c.stableReference!=='string'||
      !c.stableReference.length||seen.has(c.stableReference))return false;
   seen.add(c.stableReference);
   const v=vector(c.startMm,c.endMm);
   return length(v)>100&&Math.abs(dot(dir,unit(v)))<1e-6&&Math.abs(unit(v)[2])<1e-6;
 });
 if(!valid)return {operations:[],hold:'linked_references_or_dimension_axis_not_verified'};
 return {operations:[{operationType:'create_dimension',viewId,start,end,references:[...seen]}],hold:null,dimensionSuitabilityVerified:false};
}

// Read-only candidate generation. Revit placement and final tag bounds still require native verification.
export function planLinkedGridAndLeader(view, samples=[], paper={}){
 const ev=view.planEvidence, grids=view.linkedGridEvidence, ann=view.annotations;
 const result={operations:[],holds:[],review:[],nativeAuditRequired:true,visibleGrids:grids?.candidates?.map(g=>g.name)??[]};
 const v3=p=>Array.isArray(p)&&p.length===3&&p.every(finite);
 if(!ev||![ev.originMm,ev.right,ev.up].every(v3)||!Array.isArray(ev.bounds)||!rect(ev.bounds)||
    !finite(view.scale)||view.scale<=0||!Number.isSafeInteger(view.id)||view.id<=0||
    !Array.isArray(ann)||ann.some(a=>!Array.isArray(a.rect)||!rect(a.rect))){
    result.holds.push('missing_plan_frame_or_annotation_bounds');return result;
 }
 const {originMm:o,right:r,up:u,bounds:b}=ev,s=view.scale,occupied=ann.map(a=>a.rect);
 const inside=q=>q[0]>=b[0]+1&&q[1]>=b[1]+1&&q[2]<=b[2]-1&&q[3]<=b[3]-1&&!occupied.some(a=>hit(q,a));
 const world=([x,y])=>point(...o.map((v,i)=>v+s*(r[i]*x+u[i]*y)));
 const paperPoint=p=>[r,u].map(a=>a.reduce((sum,k,i)=>sum+k*(p[i]-o[i]),0)/s);
 if(!grids?.candidates||grids.unresolved?.length)result.holds.push('unresolved_linked_grid_evidence');
 else {
   const groups=[[],[]];
   for(const g of grids.candidates){
     if(!v3(g.startMm)||!v3(g.endMm)){result.holds.push('invalid_grid');continue;}
     const a=paperPoint(g.startMm),c=paperPoint(g.endMm);
     const axis=Math.abs(a[0]-c[0])<1e-5?0:Math.abs(a[1]-c[1])<1e-5?1:-1;
     if(axis<0){result.holds.push('oblique_grid_requires_review');continue;}
     groups[axis].push({g,pos:a[axis],min:Math.min(a[1-axis],c[1-axis]),max:Math.max(a[1-axis],c[1-axis])});
   }
   if(!groups.some(group=>group.length))result.holds.push('no_visible_linked_grids');
   for(const [i,group] of groups.entries()){
     if(!group.length)continue;
     group.sort((a,b)=>a.pos-b.pos);
     if(group.length<2){result.holds.push('fewer_than_two_visible_parallel_linked_grids');continue;}
     if(group.some((g,j)=>j>0&&g.pos-group[j-1].pos<8)){result.holds.push('tight_or_duplicate_grid');continue;}
     const start=group[0].pos,end=group.at(-1).pos;
     const xy=(a,c)=>i?[c,a]:[a,c];
     let placed=false;
     for(const off of [8,16,24,32])for(const line of [b[1-i]+off,b[3-i]-off]){
       if(placed||group.some(g=>line<g.min||line>g.max))continue;
       const area=[...xy(start-3,line-4),...xy(end+3,line+4)];
       if(!inside(area))continue;
       const plan=linkedGridDimensionCandidate({viewId:view.id,candidates:group.map(t=>t.g),
         start:world(xy(start-1,line)),end:world(xy(end+1,line))});
       if(plan.hold)continue;
       result.operations.push(...plan.operations);occupied.push(area);placed=true;
     }
     if(!placed)result.holds.push('no_safe_dimension_lane');
   }
 }
 const sample=samples.find(a=>a.kind==='IndependentTag'&&a.tagEvidence?.supported&&
   a.tagEvidence.references?.length===1&&Number.isSafeInteger(a.typeId)&&a.typeId>0&&
   /^\d+x\d+\s+B[+-]\d+\.\d$/.test(a.tagEvidence.text));
 const used=new Set(ann.flatMap(a=>a.tagEvidence?.references?.map(q=>q.elementId)??[]));
 const ducts=(ev.ducts??[]).filter(d=>!used.has(d.id));
 const candidates=[];
 const byId=new Map();
 for(const d of ducts){
   if(!Number.isSafeInteger(d.id)||d.id<=0||![d.widthMm,d.heightMm,d.bottomMm].every(finite)||
      d.widthMm<=0||d.heightMm<=0||!v3(d.centerMm)||!sample){
      result.review.push({id:d.id,anchor:d.anchor??null,cause:sample?'invalid_native_geometry':'missing_native_dual_field_sample'});continue;
   }
   // Measured tag boxes can include a previous leader; never shrink them.
   const measured=Array.isArray(sample.rect)&&rect(sample.rect)?sample.rect:null;
   // The historical direct helper permits an unmeasured preview. Public
   // drawing.audit rejects it before reaching this branch.
   result.sampleBoundsSource=measured?'native_tag_rect':'legacy_estimate_requires_review';
   const w=measured?Math.max(42,measured[2]-measured[0]):42;
   const h=measured?Math.max(6,measured[3]-measured[1]):6;
   candidates.push({id:d.id,anchor:paperPoint(d.centerMm),measuredRect:[0,0,w,h],priority:d.priority??0});
   byId.set(d.id,d);
 }
 const layout=layoutLabels({labels:candidates,usable:paper.usable??b,viewport:b,
   obstacles:[...occupied.map((rect,i)=>({id:ann[i]?.id??'annotation:'+i,rect})),...(paper.obstacles??[])]});
 result.review.push(...layout.review);
 result.placements=layout.placed;
 for(const q of layout.placed){
   const d=byId.get(q.id);
   result.operations.push({operationType:'create_tag',viewId:view.id,elementId:q.id,tagTypeId:sample.typeId,
      ...world(q.center),leader:true,reviewedMepLeader:{
        sizeText:Math.round(d.widthMm)+'x'+Math.round(d.heightMm),
        elevationText:'B'+(d.bottomMm>=0?'+':'')+d.bottomMm.toFixed(1),
        ...(q.path.length===3?{elbowMm:world(q.path[1])}:{})}});
 }
 if(!result.operations.some(op=>op.operationType==='create_tag'))result.holds.push(sample?'no_safe_untagged_duct':'missing_native_dual_field_sample');
 return result;
}
