import {validateAnnotationCreation} from './annotation-creation.mjs';
import {z} from 'zod';
import {validateDrawingProjection} from './drawing-040-input.mjs';
import {planSheetSet} from './sheet-set-planner.mjs';
const finite=Number.isFinite;
const id=z.number().int().positive().safe(),pos=z.number().finite().positive();
export const tileFields={documentIdentity:z.string().min(1).max(200),expectedRevision:z.number().int().nonnegative(),elementIds:z.array(id).min(1).max(10000).refine(v=>new Set(v).size===v.length),
 floorPlanTypeId:id,planLevelId:id,titleBlockId:id,textTypeId:id,sheetPrefix:z.string().trim().min(1).max(24),namePrefix:z.string().trim().min(1).max(60).refine(v=>![...v].some(c=>c.charCodeAt(0)<32||'{}[]|;<>?'.includes(c)||c===String.fromCharCode(47)||c===String.fromCharCode(92)||c===':'),'Native view name contains a prohibited character.').default('机电综合平面'),
 scale:z.union([z.literal(50),z.literal(100)]),overlapMm:pos.max(10000).default(1000),paddingMm:pos.max(5000).default(500),rightTitleWidthMm:pos.max(1000).default(95),
 dimensionChains:z.array(z.object({axis:z.enum(["right","up"]),elementIds:z.array(id).min(2).max(20).refine(v=>new Set(v).size===v.length)}).strict()).max(20).default([]),tagRules:z.array(z.object({categoryId:z.number().int().negative(),tagTypeId:id,widthPaperMm:pos.max(120),heightPaperMm:pos.max(40)}).strict()).max(40).default([])};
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
 const used=new Set(),review=[],batches=[];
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
 for(const {e,x:ex,y:ey} of rows){
 if(used.has(e.id)||ex<l||ex>r||ey<b||ey>t)continue;
 const rule=tagRules.get(e.categoryId);if(!rule)continue;
 const lane=tagLane([(ex-x)/s,(ey-y)/s],rule.widthPaperMm,rule.heightPaperMm,occupied,[(l-x)/s,(b-y)/s,(r-x)/s,(t-y)/s]);if(!lane)continue;
 used.add(e.id);occupied.push(lane.r);ops.push({operationType:'create_tag',viewId:'@tile',elementId:e.id,tagTypeId:rule.tagTypeId,...point(x+lane.x*s,y+lane.y*s,z),leader:false});
 }
 const sheet=planSheetSet({priorOperations:ops,titleBlockId:tb.id,customSheets:[{number,name:title,views:[{viewId:'@tile',point:point((content[0]+content[2])/2,(content[1]+content[3])/2)}]}]});
 const dirs={west:'西',east:'东',north:'北',south:'南'},index=Object.entries(adjacent).filter(([,v])=>v).map(([k,v])=>dirs[k]+'接 '+a.sheetPrefix+v).join('；');
 ops.push(...sheet.operations);const sheetNote={textTypeId:a.textTypeId,text:number+' / '+tiles.length+(index?'　'+index:''),point:point(area[0]+2,area[1]+10),widthMm:right-area[0]-4};
 batches.push({number,bounds:B,adjacent,sheetNote,operations:ops,executionMode:'atomic',nativeAuditRequired:true});
 }
 for(const {e} of rows)if(!used.has(e.id))review.push({elementId:e.id,cause:tagRules.has(e.categoryId)?'no_clear_tag_lane':'no_measured_tag_rule'});
 return {readOnly:true,requiresPlanConfirmation:true,compliance:'not_certified',scale:s,overlapMm:a.overlapMm,batches,review};
}

export function sheetNotePlan(sheetId,note){
 return validateAnnotationCreation({operationType:'create_text_note',...note,viewId:sheetId});
}

