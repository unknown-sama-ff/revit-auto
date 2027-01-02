import {planLinkedGridAndLeader,tileFields,tiledPlan,fabricationSummary,sheetNotePlan} from './drawing-050.mjs';
import {toleranceRule,resolveTolerance} from './drawing-040-policy.mjs';
import {z} from 'zod';
import {validateDrawingProjection,validateDrawingDimension} from './drawing-040-input.mjs';
import {PAPER_SIZES_MM,planSheetSet} from './sheet-set-planner.mjs';
import {diagnoseSheetLayout} from './sheet-layout.mjs';
const dot=(a,b)=>a.reduce((s,x,i)=>s+x*b[i],0), mul=(v,k)=>v.map(x=>x*k), add=(v,w)=>v.map((x,i)=>x+w[i]), sub=(v,w)=>add(v,mul(w,-1));
const cross=([a,b,c],[d,e,f])=>[b*f-c*e,c*d-a*f,a*e-b*d];
const unit=a=>{const m=Math.hypot(...a); if(!Number.isFinite(m)||m<1e-8)throw Error('Missing or degenerate source axis.');return mul(a,1/m);};
const point=([xMm,yMm,zMm])=>({xMm,yMm,zMm});
const id=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const citation=z.string().trim().min(1).max(180);
const dimensionBinding=z.object({viewId:id,role:z.enum(['overall','location','elevation']),annotationId:id,ruleSource:citation}).strict();
const noteRequirement=z.object({viewId:id,exactText:z.string().trim().min(1).max(1500),ruleSource:citation}).strict();
const common={documentIdentity:z.string().min(1).max(200),expectedRevision:z.number().int().nonnegative(),elementIds:z.array(id).min(1).max(500)};
const planFields={...common,mode:z.enum(['construction','fabrication']),namePrefix:z.string().trim().min(1).max(70).optional(),scale:z.number().int().min(1).max(24000),sectionTypeId:id,floorPlanTypeId:id.optional(),planLevelId:id.optional(),paddingMm:z.number().positive().max(100000),titleBlockId:id.optional(),sheetNumber:z.string().trim().min(1).max(40).optional(),dimensionTypeId:id.optional(),textTypeId:id.optional(),tagTypeId:id.optional(),sectionElementIds:z.array(id).min(1).max(500).optional(),tagSizePaperMm:z.tuple([z.number().positive(),z.number().positive()]).optional(),toleranceRules:z.array(toleranceRule).max(40).optional(),paperSize:z.enum(['A0','A1','A2','A3']).optional()};
const area=r=>(r[2]-r[0])*(r[3]-r[1]);
const hit=(a,b)=>Math.min(a[2],b[2])>Math.max(a[0],b[0])&&Math.min(a[3],b[3])>Math.max(a[1],b[1]);
export function labelLane(anchor,w,h,obstacles,bounds){
 if(![...anchor,w,h,...bounds].every(Number.isFinite)||w<=0||h<=0)throw Error('Invalid label geometry.');
 for(let lane=0;lane<12;lane++)for(const sign of [1,-1]){
  const x=anchor[0]+(w/2+2)*sign,y=anchor[1]+lane*(h+1),r=[x-w/2,y-h/2,x+w/2,y+h/2];
  if(r[0]>=bounds[0]&&r[1]>=bounds[1]&&r[2]<=bounds[2]&&r[3]<=bounds[3]&&!obstacles.some(o=>hit(r,o)))return {rect:r,leader:lane>0,center:[x,y]};
 } return null;
}
export const DRAWING_SCALES=Object.freeze([10,15,20,25,30,50,100]);
const drawingGap=15, titleHeight=28;
const finitePositive=v=>Number.isFinite(v)&&v>0;
export function drawingArea(frame,rightTitleWidthMm=95){
 if(!Array.isArray(frame)||frame.length!==4||!frame.every(Number.isFinite)||!finitePositive(rightTitleWidthMm))throw Error('Invalid drawing frame or title strip.');
 const [x0,y0,x1,y1]=frame;
 return [x0+25,y0+15,x1-15-Math.max(95,rightTitleWidthMm),y1-15];
}
// Enumerate every row order and break for up to three bounded drawing views.
function rowLayouts(indices){
 if(!indices.length)return [[]];
 return indices.flatMap((i,j)=>rowLayouts(indices.filter((_,k)=>j!==k)).flatMap(rest=>
  rest.length?[[[i],...rest],[[i,...rest[0]],...rest.slice(1)]]:[[[i]]]));
}
// Frames are paper coordinates. The 28 mm title envelope is below its own viewport,
// and the optional notes strip is entirely separate from all viewport envelopes.
export function fitDrawingLayout(spans,frame,{rightTitleWidthMm=95,notesHeightMm=48,fixedScale,paperGuardMm=8}={}){
 if(!Array.isArray(spans)||spans.length<1||spans.length>3||spans.some(s=>!Array.isArray(s)||s.length!==2||!s.every(finitePositive))||
    !Number.isFinite(notesHeightMm)||notesHeightMm<0||!Number.isFinite(paperGuardMm)||paperGuardMm<0||
    (fixedScale!==undefined&&!finitePositive(fixedScale)))throw Error('Invalid drawing layout sizes.');
 const usable=drawingArea(frame,rightTitleWidthMm),[x0,y0,x1,y1]=usable;
 const ny=y0+notesHeightMm;
 const contentBottom=notesHeightMm>0?ny+drawingGap:y0;
 if(x1<=x0||y1<=contentBottom)return null;
 for(const scale of fixedScale?[fixedScale]:DRAWING_SCALES){
  const sizes=spans.map(([w,h])=>[Math.max(w/scale+2*paperGuardMm,70),h/scale+2*paperGuardMm+titleHeight]);
  const choices=rowLayouts(sizes.map((_,i)=>i)).map(rows=>({rows,
   width:Math.max(...rows.map(r=>r.reduce((n,i)=>n+sizes[i][0],0)+(r.length-1)*drawingGap)),
   height:rows.reduce((n,r)=>n+Math.max(...r.map(i=>sizes[i][1])),0)+(rows.length-1)*drawingGap
  })).filter(r=>r.width<=x1-x0 && r.height<=y1-contentBottom)
   .sort((a,b)=>a.height-b.height||a.width-b.width);
  const pack=choices[0];if(!pack)continue;
  const slots=[];let top=(y1+contentBottom+pack.height)/2;
  for(const row of pack.rows){
   const rowHeight=Math.max(...row.map(i=>sizes[i][1]));
   const rowWidth=row.reduce((n,i)=>n+sizes[i][0],0)+(row.length-1)*drawingGap;
   let left=(x0+x1-rowWidth)/2;
   for(const i of row){const [w,h]=sizes[i],bottom=top-(rowHeight+h)/2;
    slots[i]={center:[left+w/2,bottom+titleHeight+(h-titleHeight)/2],envelope:[left,bottom,left+w,bottom+h],
      titleEnvelope:[left,bottom,left+w,bottom+titleHeight]};
    left+=w+drawingGap;
   }
   top-=rowHeight+drawingGap;
  }
  return {scale,usable,slots,notesArea:notesHeightMm>0?[x0,y0,x1,ny]:null,gapMm:drawingGap,titleHeightMm:titleHeight,verified:false};
 }
 return null;
}
export function choosePaper(spans,catalog,requested,opts={}){
 let fallback=null;
 for(const name of requested?[requested]:['A3','A2','A1','A0']){
  const p=PAPER_SIZES_MM[name];if(!p)throw Error('Unknown sheet size.');
  const match=catalog.filter(t=>Math.abs(t.widthMm-p.widthMm)<=1&&Math.abs(t.heightMm-p.heightMm)<=1);
  const fit=fitDrawingLayout(spans,[0,0,p.widthMm,p.heightMm],{fixedScale:1,notesHeightMm:0,...opts,
   rightTitleWidthMm:Math.max(95,...match.map(t=>t.rightTitleWidthMm??95))});
  if(fit){const result={paperSize:name,matchingTitleBlocks:match.map(t=>t.id),layoutVerified:false,fit};if(match.length)return result;fallback??=result;}
 }
 return fallback;
}
const rectOf=g=>g?.status==='known'?[g.min.xMm,g.min.yMm,g.max.xMm,g.max.yMm]:null;
const union=(a,b)=>[Math.min(a[0],b[0]),Math.min(a[1],b[1]),Math.max(a[2],b[2]),Math.max(a[3],b[3])];
const gap=(a,b)=>Math.max(a[0]-b[2],b[0]-a[2],a[1]-b[3],b[1]-a[3]);
export function auditDrawingArea(layout,frame,rightTitleWidthMm=95){
 const revisionStrips=(layout.schedulePlacements??[]).filter(x=>x.titleBlockRevisionSchedule===true);
 const measured=revisionStrips.map(x=>rectOf(x.geometry)).filter(r=>r&&r[0]>(frame[0]+frame[2])/2&&r[2]<=frame[2]+0.01);
 const effectiveRight=Math.max(rightTitleWidthMm,...measured.map(r=>frame[2]-r[0]));
 const usable=drawingArea(frame,effectiveRight);
 if(usable[0]>=usable[2]||usable[1]>=usable[3])throw Error('Measured drawing area is empty.');
 const rows=[], unknown=[],overflow=[],insufficientGaps=[],intersection=[];
 const inside=(r,b)=>r[0]>=b[0]-0.01&&r[1]>=b[1]-0.01&&r[2]<=b[2]+0.01&&r[3]<=b[3]+0.01;
 const add=(id,r)=>{if(!r||!r.every(Number.isFinite)){unknown.push(id);return;}rows.push({id,r});if(!inside(r,usable))overflow.push(id);};
 for(const v of layout.viewports??[]){
  const a=rectOf(v.content),b=rectOf(v.label);
  if(v.labelHidden===true){add(v.id,a);continue;}
  if(!a||!b){unknown.push(v.id);continue;}
  if(hit(a,b))intersection.push([v.id,v.id]);
  const title=[b[0],a[1]-titleHeight,b[2],a[1]];
  if(!inside(b,title))overflow.push(v.id);
  add(v.id,union(a,title));
 }
 for(const x of [...layout.schedulePlacements??[],...layout.annotationPlacements??[]]){
  const r=rectOf(x.geometry);
  // Only an API-identified titleblock revision schedule wholly to the right
  // belongs to frame furniture; an ordinary user schedule is always audited.
  if(x.titleBlockRevisionSchedule===true&&r&&r[0]>=usable[2]+15-0.01&&r[2]<=frame[2]+0.01&&r[1]>=frame[1]-0.01&&r[3]<=frame[3]+0.01)continue;
  add(x.id,r);
 }
 const overlap=(a,b)=>hit(a.r,b.r);
 for(let i=0;i<rows.length;i++)for(let j=0;j<i;j++){
  const a=rows[i],b=rows[j],ids=[a.id,b.id];
  if(overlap(a,b))intersection.push(ids);
  else if(gap(a.r,b.r)<drawingGap-0.01)insufficientGaps.push(ids);
 }
 const complete=Array.isArray(layout.viewports)&&Array.isArray(layout.schedulePlacements)&&Array.isArray(layout.annotationPlacements)&&rows.length>0&&!unknown.length;
 return {usable,effectiveRightTitleWidthMm:effectiveRight,complete,unknown,overflow,intersection,insufficientGaps,pass:complete&&!overflow.length&&!intersection.length&&!insufficientGaps.length};
}
function basis(mode,element){
 if(mode==='construction')return [['Plan',[1,0,0],[0,1,0]],['Section',[1,0,0],[0,0,1]]];
 if(!element.axis)throw Error('Fabrication requires an actual native component axis.');
 const x=unit(element.axis);
 const width=element.connectors?.find(c=>c.shape==='Rectangular'&&Math.abs(dot(c.widthAxis,x))<1e-6)?.widthAxis;
 const y=width?unit(width):unit(cross(Math.abs(x[2])<0.95?[0,0,1]:[0,1,0],x)),up=unit(cross(x,y));
 return [['Front',x,up],['Side',y,up],['Top',x,(cross(x,y)[2]>0?mul(y,-1):y)]];
}
export function projectionPlan(args,src){
 const prefix=args.namePrefix??(args.mode==='fabrication'?'加工三视图':'机电综合施工图');
 if(args.tagTypeId&&!args.tagSizePaperMm)throw Error('Measured native tag paper bounds are required for lane placement.');
 if(!src.elements?.length||!src.sectionTypes.some(t=>t.id===args.sectionTypeId))throw Error('Native source/type unavailable.');
 if(args.mode==='fabrication'&&src.elements.length!==1)throw Error('Select exactly one fabrication component.');
 if(args.floorPlanTypeId||args.planLevelId){
 if(args.mode!=='construction'||!src.floorPlanTypes?.some(t=>t.id===args.floorPlanTypeId)||!src.levels?.some(l=>l.id===args.planLevelId))throw Error('Exact floor plan type and level must both be verified.');}
 const points=e=>Array.isArray(e.verticesMm)&&e.verticesMm.length>=4?e.verticesMm:e.cornersMm;
 if(args.sectionElementIds&&(args.mode!=='construction'||new Set(args.sectionElementIds).size!==args.sectionElementIds.length||args.sectionElementIds.some(id=>!src.elements.some(e=>e.id===id))))throw Error('Section scope must be a unique subset of the reviewed native elements.');
 if(src.elements.some(e=>!Array.isArray(points(e))||points(e).length<4)||src.elements.flatMap(points).some(v=>!Array.isArray(v)||v.length!==3||!v.every(Number.isFinite)))throw Error('Missing native bounds.');
 let sheetNote=null;const operations=[],views=[],review=[];let sequence=0;
 const drafts=basis(args.mode,src.elements[0]).map(([name,right,up])=>{
  const axes=[right,up,cross(right,up)];
  const target=name==='Section'&&args.sectionElementIds?src.elements.filter(e=>args.sectionElementIds.includes(e.id)):src.elements;
  const corners=target.flatMap(points);
  const bounds=axes.map(a=>{const q=corners.map(c=>dot(a,c));return [Math.min(...q),Math.max(...q)];});
  const originMm=axes.reduce((s,a,i)=>add(s,mul(a,(bounds[i][0]+bounds[i][1])/2)),[0,0,0]);
  const spanMm=bounds.map(([a,b])=>Math.max(10,b-a+2*args.paddingMm));
  return {name,right,up,axes,bounds,originMm,spanMm,target};
 });
 const catalog=src.titleBlocks.filter(t=>!args.titleBlockId||t.id===args.titleBlockId);
 const paper=choosePaper(drafts.map(v=>v.spanMm.slice(0,2)),catalog,args.paperSize,{fixedScale:undefined,notesHeightMm:48});
 const layout=paper?.fit;
 const scale=layout?.scale??args.scale;
 for(const {name,right,up,axes,bounds,originMm,spanMm,target} of drafts){
 const view='proj'+(++sequence);
 operations.push(validateDrawingProjection({operationType:'create_drawing_projection',id:view,name:prefix+(/[一-鿿]/u.test(prefix)?'-'+({Front:'正视',Side:'侧视',Top:'俯视',Plan:'平面',Section:'剖面'}[name]??name):' '+name),...(args.mode==='fabrication'?{isolateElementIds:target.map(e=>e.id)}:{}),viewFamilyTypeId:args.sectionTypeId,...(name==='Plan'&&args.floorPlanTypeId?{viewFamilyTypeId:args.floorPlanTypeId,planLevelId:args.planLevelId}:{}),originMm,right,up,spanMm,scale}));
 views.push({scale,viewId:'@'+view,name,spanMm});
 const paperBounds=[-spanMm[0]/2/scale,-spanMm[1]/2/scale,spanMm[0]/2/scale,spanMm[1]/2/scale],obstacles=[];
 const position=([x,y])=>point(add(originMm,add(mul(right,x*scale),mul(up,y*scale))));
 if(args.tagTypeId&&args.tagSizePaperMm){
 for(const el of target){
 const coords=points(el).map(p=>[dot(sub(p,originMm),right)/scale,dot(sub(p,originMm),up)/scale]);
 const loc=[Math.max(...coords.map(p=>p[0])),coords.reduce((v,p)=>v+p[1],0)/coords.length];
 const lane=labelLane(loc,...args.tagSizePaperMm,obstacles,paperBounds);
 if(!lane){review.push(name+': no tag lane for '+el.id);continue;}
 obstacles.push(lane.rect);operations.push({operationType:'create_tag',viewId:'@'+view,elementId:el.id,tagTypeId:args.tagTypeId,...position(lane.center),leader:true});
 }}
 if(name==='Front'&&resolveTolerance(src.elements[0],args.toleranceRules).status!=='project_rule_match')
  review.push('Manufacturing tolerance is a reference only unless approved for the selected component.');
 // Keep independent witness directions in separate views to avoid bounding-box overlap.
 // Front: length; Side: height; Top: width. Construction sections use their reviewed local scope.
 const requested=name==='Front'?[0,1]:name==='Side'?[]:name==='Top'?[1]:name==='Section'?[1]:[0];
 for(const i of requested){
  const axis=axes[i],other=axes[1-i],min=bounds[i][0],max=bounds[i][1];
  if(max-min<1){review.push(name+': degenerate outer size');continue;}
  const lane=spanMm[1-i]/2-Math.min(args.paddingMm/2,scale*2);
  const base=add(originMm,mul(other,i===1&&name==='Front'?-lane:lane));
  const witness=value=>point(add(base,mul(axis,value-dot(axis,base))));
  operations.push(validateDrawingDimension({operationType:'create_drawing_dimension',id:view+'dim'+i,viewId:'@'+view,sourceElementIds:target.map(e=>e.id),axis:i===0?'right':'up',...(name==='Front'&&i===1?{geometryReferenceKind:'edge'}:{}),start:witness(min),end:witness(max),...(args.dimensionTypeId?{dimensionTypeId:args.dimensionTypeId}:{})}));
 }

 }
 if(paper?.matchingTitleBlocks.length===1&&args.sheetNumber){
 const sheet=planSheetSet({priorOperations:operations,titleBlockId:paper.matchingTitleBlocks[0],paperSize:paper.paperSize,customSheets:[{name:prefix,number:args.sheetNumber,views:views.map((v,i)=>({...v,point:{xMm:layout.slots[i].center[0],yMm:layout.slots[i].center[1],zMm:0}}))}]});
 operations.push(...sheet.operations);
 if(args.mode==='fabrication'&&args.textTypeId&&layout.notesArea){
 const [l,b,r,t]=layout.notesArea;
 sheetNote={textTypeId:args.textTypeId,text:fabricationSummary(src.elements[0]),point:{xMm:l+2,yMm:t-2,zMm:0},widthMm:r-l-4};
 }
 }else review.push('No unique native titleblock fitting the layout, no sheet number, or views exceed the frame. Do not fabricate a titleblock.');

 return {operations,views,paper,layout,sheetNote,review,executionMode:'atomic',readOnly:true,requiresPlanConfirmation:true,compliance:'not_certified',sourceElements:src.elements};
}

export function auditDrawing(sheet,layout,policy={}){
 const checks=[];
 function check(rule,status,evidence){checks.push({rule,status,evidence});}
 check('nativeSheetLayout',!layout.complete?'review':layout.outOfSheet.length||layout.intersectionCandidateCount?'fail':'pass',{outside:layout.outOfSheet,candidates:layout.intersectionCandidateCount});
 const frame=layout.titleBlockContainment?.boundary;
 if(frame?.min&&frame?.max){
  const area=auditDrawingArea(layout,[frame.min.xMm,frame.min.yMm,frame.max.xMm,frame.max.yMm],policy.rightTitleWidthMm??95);
  check('printableDrawingArea',!area.complete?'review':area.pass?'pass':'fail',area);
 }
 check('titleBlockFrame',layout.titleBlockContainment?.outOfBounds?.length?'fail':layout.titleBlockContainment?.complete?'pass':'review',layout.titleBlockContainment);
 check('sheetTitle',sheet.name?.trim()&&sheet.number?.trim()?'pass':'fail',{name:sheet.name,number:sheet.number});
 const required=policy.requiredTitleFields??[];check('titleBlockRequiredFields',required.length?(required.every(f=>typeof sheet.fields?.[f]==='string'&&sheet.fields[f].trim())?'pass':'fail'):'review',{required,actual:sheet.fields??{}});
 if(!sheet.views.length)check('viewPresence','fail','No placed views.');
 for(const v of sheet.views){
 check('scale:'+v.id,policy.scales?.length?(policy.scales.includes(v.scale)?'pass':'fail'):'review',v.scale);
 const ann=v.annotations,missing=ann.filter(a=>!Array.isArray(a.rect)||a.rect.length!==4||!a.rect.every(Number.isFinite)||area(a.rect)<=0);
 const collisions=[];let count=0;
 for(let i=0;i<ann.length;i++)for(let j=0;j<i;j++)if(ann[i].rect&&ann[j].rect&&hit(ann[i].rect,ann[j].rect)){count++;if(count<=100)collisions.push([ann[i].id,ann[j].id]);}
 check('annotationBounds:'+v.id,count?'fail':missing.length?'review':'pass',{count,collisions,unknown:missing.length}); 
 const text=ann.filter(a=>a.kind==='TextNote');const sizes=text.map(a=>a.textSizeMm);
 check('textSize:'+v.id,text.length&&policy.textSizesMm?.length&&sizes.every(Number.isFinite)?(sizes.every(s=>policy.textSizesMm.some(t=>Math.abs(s-t)<1e-4))?'pass':'fail'):'review',sizes);
 check('textStyle:'+v.id,text.length&&policy.textTypeIds?.length?(text.every(a=>policy.textTypeIds.includes(a.typeId))?'pass':'fail'):'review',[...new Set(text.map(t=>t.typeId))]);
 for(const role of ['overall','location','elevation']){
 const binds=policy.dimensionBindings?.filter(b=>b.viewId===v.id&&b.role===role)??[];
 const valid=binds.length>0&&binds.every(b=>ann.some(a=>a.id===b.annotationId&&(role==='elevation'?a.kind==='SpotDimension'&&a.referenceCount>0:['Dimension','LinearDimension'].includes(a.kind)&&a.referenceCount>=2)));
 check('dimension-'+role+':'+v.id,binds.length?(valid?'pass':'fail'):'review',{bindings:binds});
 }
 for(const key of ['technicalNotes','manufacturingTolerance']){
 const req=policy[key]?.filter(r=>r.viewId===v.id)??[];
 check(key+':'+v.id,req.length?(req.every(r=>text.some(t=>t.text?.trim()===r.exactText))?'pass':'fail'):'review',{requirements:req});
 }
 check('professionalTemplate:'+v.id,policy.templateIds?.length?(policy.templateIds.includes(v.templateId)?'pass':'fail'):'review',{actual:v.templateId});

 }
 // Passing bounded checks certifies only the configured rules, not blanket standards compliance.
 const proposals={};
 if(policy.layoutViewId!==undefined||policy.layoutSampleId!==undefined){
   const view=sheet.views.find(v=>v.id===policy.layoutViewId);
   const samples=sheet.views.flatMap(v=>v.annotations).filter(a=>a.id===policy.layoutSampleId&&
     a.kind==='IndependentTag'&&Array.isArray(a.rect)&&a.rect.length===4&&a.rect.every(Number.isFinite)&&a.rect[0]<a.rect[2]&&a.rect[1]<a.rect[3]);
   const plates=(layout.viewports??[]).filter(v=>v.viewId===policy.layoutViewId);
   const baseline=['nativeSheetLayout','printableDrawingArea','titleBlockFrame','annotationBounds:'+policy.layoutViewId]
     .every(rule=>checks.some(c=>c.rule===rule&&c.status==='pass'));
   // Crop-local placement is safe only after native sheet-space clearance
   // against the entire viewport, schedules, title strip and legends passes.
   const viewport=plates.length===1?rectOf(plates[0].content):null,crop=view?.planEvidence?.bounds;
   const fits=viewport&&Array.isArray(crop)&&crop.length===4&&crop.every(Number.isFinite)&&
     crop[2]-crop[0]<=viewport[2]-viewport[0]+0.01&&crop[3]-crop[1]<=viewport[3]-viewport[1]+0.01;
   const valid=view&&baseline&&fits&&samples.length===1&&view.viewportRotation==='None';
   const paperAudit=checks.find(c=>c.rule==='printableDrawingArea')?.evidence;
   const conflicts=checks.filter(c=>c.status!=='pass'&&['nativeSheetLayout','printableDrawingArea',
     'titleBlockFrame','annotationBounds:'+policy.layoutViewId].includes(c.rule)).map(c=>c.rule);
   proposals.labelLayout=valid?planLinkedGridAndLeader(view,samples):
     {operations:[],holds:['unverified_sheet_or_native_sample'],review:(view?.planEvidence?.ducts??[]).map(
       d=>({id:d.id,anchor:d.anchor,cause:'unverified_sheet_or_native_sample',viewId:policy.layoutViewId}))};
   proposals.labelLayout.paperEvidence={viewport,usable:paperAudit?.usable,conflicts,
     blockers:[...(layout.viewports??[]).filter(v=>v.viewId!==policy.layoutViewId).map(v=>({id:v.id,rect:rectOf(v.content)})),
       ...[...layout.annotationPlacements??[],...layout.schedulePlacements??[]].map(q=>({id:q.id,rect:rectOf(q.geometry)}))]};
   proposals.labelLayout.readOnly=true;
   proposals.labelLayout.requiresPlanConfirmation=true;
 }
 return {...proposals,scope:'Project-configured checks only; not a blanket standards certification.',sheetId:sheet.id,status:checks.some(c=>c.status==='fail')?'fail':checks.some(c=>c.status==='review')?'review_required':'pass',checks,markdown:checks.map(c=>'- '+c.rule+': '+c.status).join('\n')};
}
const DRAWING_SOURCE_CHUNK_SIZE=250;
async function ensureDrawingSourceBridge(call,signal){
 const info=await call('revit.bridge.info',{},signal);
 if(!info?.features?.includes('drawing-source-geometry-v1'))throw Error('drawing-source-geometry-v1 unavailable.');
}
async function pinDrawingDocument(args,call,signal){
 const c=await call('revit.context.get',{},signal);
 if(c?.document?.identity!==args.documentIdentity||c.document.revision!==args.expectedRevision)throw Error('Document identity/revision changed.');
}
async function readDrawingSourceChunk(args,elementIds,call,signal){
 const src=await call('revit.drawing.source',{documentIdentity:args.documentIdentity,expectedRevision:args.expectedRevision,elementIds,...(args.sheetId?{sheetId:args.sheetId}:{})},signal);
 if(!src?.readOnly||src.elements?.length!==elementIds.length||!src.elements.every((e,i)=>e?.id===elementIds[i]))throw Error('Incomplete or reordered native source evidence.');
 return src;
}
async function read(args,call,signal){
 await ensureDrawingSourceBridge(call,signal);
 await pinDrawingDocument(args,call,signal);
 const src=await readDrawingSourceChunk(args,args.elementIds,call,signal);
 await pinDrawingDocument(args,call,signal);
 return src;
}
async function readChunked(args,call,signal,chunkSize=DRAWING_SOURCE_CHUNK_SIZE){
 const ids=Array.isArray(args?.elementIds)?[...args.elementIds]:[];
 if(!ids.length)throw Error('Missing source elements.');
 if(new Set(ids).size!==ids.length)throw Error('Duplicate source IDs.');
 const pinned={documentIdentity:args.documentIdentity,expectedRevision:args.expectedRevision,...(args.sheetId?{sheetId:args.sheetId}:{})};
 signal?.throwIfAborted?.();
 await ensureDrawingSourceBridge(call,signal);
 signal?.throwIfAborted?.();
 await pinDrawingDocument(pinned,call,signal);
 let merged=null;
 for(let k=0;k<ids.length;k+=chunkSize){
  signal?.throwIfAborted?.();
  const chunk=ids.slice(k,k+chunkSize);
  const src=await readDrawingSourceChunk(pinned,chunk,call,signal);
  if(!merged)merged={...src,elements:[]};
  merged.elements.push(...src.elements);
 }
 signal?.throwIfAborted?.();
 await pinDrawingDocument(pinned,call,signal);
 return merged;
}
export function registerDrawing040Tools(register,call){
 register('revit.drawing.sheet_note_plan','Prepare a native sheet note from a measured drawing draft after the created sheet ID is known.',{...common,sheetId:id,note:z.object({textTypeId:id,text:z.string().min(1).max(1000),point:z.object({xMm:z.number().finite(),yMm:z.number().finite(),zMm:z.literal(0)}).strict(),widthMm:z.number().positive()}).strict()},async(a,s)=>{const src=await read(a,call,s);if(src.sheet?.id!==a.sheetId)throw Error('Native sheet mismatch.');return {operations:[sheetNotePlan(a.sheetId,a.note)],readOnly:true,requiresPlanConfirmation:true};});
 register('revit.drawing.tiled_plan','Plan individually auditable native floor-plan sheets with indexed overlaps and category-specific native tags from pinned geometry; no writes.',tileFields,async(a,s)=>tiledPlan(a,await readChunked(a,call,s)));
 register('revit.drawing.source','Inspect native bounds, axes, profiles, face references and connector evidence without modifying the document.',common,(a,s)=>read(a,call,s));
 register('revit.drawing.plan','Prepare measured construction projections or fabrication three-view drawings; native sheet and dimension operations require separate plan approval.',planFields,async(a,s)=>projectionPlan(a,await read(a,call,s)));
 register('revit.drawing.audit','Read placed sheet, native geometry and annotation bounds; missing standards or dimensions require review. Optional layoutViewId + layoutSampleId propose native leaders from a measured same-sheet dual-field tag.',{...common,sheetId:id,layoutViewId:id.optional(),layoutSampleId:id.optional(),rightTitleWidthMm:z.number().positive().max(1000).optional(),dimensionBindings:z.array(dimensionBinding).max(1000).optional(),technicalNotes:z.array(noteRequirement).max(200).optional(),manufacturingTolerance:z.array(noteRequirement).max(200).optional(),templateIds:z.array(id).max(50).optional(),requiredTitleFields:z.array(z.enum(["drawnBy","checkedBy","issueDate"])).max(3).optional(),textTypeIds:z.array(id).max(50).optional(),scales:z.array(z.number().int().positive()).max(100).optional(),textSizesMm:z.array(z.number().positive()).max(50).optional()},async(a,s)=>{
 const source=await read(a,call,s);const layout=await diagnoseSheetLayout({documentIdentity:a.documentIdentity,expectedRevision:a.expectedRevision,sheetId:a.sheetId},call,s);return auditDrawing(source.sheet,layout,a);
 });
}