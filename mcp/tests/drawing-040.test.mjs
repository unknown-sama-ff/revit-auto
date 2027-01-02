import {test} from 'node:test';
import assert from 'node:assert/strict';
import {projectionPlan,labelLane,choosePaper,auditDrawing,fitDrawingLayout,auditDrawingArea,registerDrawing040Tools} from '../drawing-040.mjs';
import {resolveTolerance} from '../drawing-040-policy.mjs';
import {validateDrawingProjection} from '../drawing-040-input.mjs';
const cornersMm=[0,1800].flatMap(x=>[0,440].flatMap(y=>[0,220].map(z=>[x,y,z])));
const source={elements:[{id:21,typeId:4,cornersMm,axis:[1,0,0],faces:[{normal:[1,0,0],pointMm:[0,0,0],stable:'example-a'},{normal:[-1,0,0],pointMm:[1800,0,0],stable:'example-b'}],connectors:[{shape:'Rectangular',widthMm:440,widthAxis:[0,1,0]}]}],sectionTypes:[{id:6}],titleBlocks:[{id:14,widthMm:420,heightMm:297}]};
const args={mode:'fabrication',namePrefix:'Example',scale:25,paddingMm:250,sectionTypeId:6,titleBlockId:14,sheetNumber:'T-1'};
test('three measured orthogonal component views, referenced dimensions, native sheet operations',()=>{
 const r=projectionPlan(args,source);
 assert.equal(r.views.length,3);assert.equal(r.operations.filter(o=>o.operationType==='create_drawing_dimension').length,3);
 assert.equal(r.operations.filter(o=>o.operationType==='place_viewport').length,3);
 assert.deepEqual(r.operations[0].originMm,[900,220,110]);assert.equal(r.compliance,'not_certified');
 assert.throws(()=>validateDrawingProjection({...r.operations[0],up:r.operations[0].right}));
});
test('construction plan and section preserve real extents; absent type or axis rejected',()=>{
 const r=projectionPlan({...args,mode:'construction'},source);assert.equal(r.views.length,2);
 assert.throws(()=>projectionPlan({...args,sectionTypeId:999},source));
 assert.throws(()=>projectionPlan(args,{...source,elements:[{...source.elements[0],axis:null}]}));
});
test('sheet fit is bounded; label lanes reject impossibilities and move overlapping labels',()=>{
 assert.equal(choosePaper([[5000,100]],[],undefined),null);
 assert.deepEqual(choosePaper([[40,40]],source.titleBlocks).matchingTitleBlocks,[14]);
 const a=labelLane([0,0],6,3,[],[-20,-20,20,20]);assert.ok(a);
 const b=labelLane([0,0],6,3,[a.rect],[-20,-20,20,20]);assert.notDeepEqual(a.rect,b.rect);
 assert.equal(labelLane([0,0],100,100,[],[-5,-5,5,5]),null);
});
test('tolerances require unique edition, scope and approved size range; no invented fit',()=>{
 const rule={sourceDocument:'Approved example',edition:'example-edition',clause:'1.2',applicableTypeId:4,profile:'Rectangular',dimension:'width',aboveMm:100,throughMm:440,plusMm:1,minusMm:0.5,approvalRef:'example-review'};
 const e=source.elements[0];assert.equal(resolveTolerance(e,[rule]).status,'project_rule_match');
 assert.equal(resolveTolerance(e,[{...rule,aboveMm:440,throughMm:450}]).status,'review_required');
 assert.equal(resolveTolerance(e,[rule,rule]).status,'review_required');assert.throws(()=>resolveTolerance(e,[{...rule,clause:''}]));
});
test('sheet audit flags scale/text, geometry overlaps and absent semantic evidence',()=>{
 const sheet={id:5,name:'Example',number:'P1',views:[{id:1,scale:100,annotations:[{id:2,kind:'TextNote',textSizeMm:2,rect:[0,0,4,2]},{id:3,kind:'TextNote',textSizeMm:2,rect:[1,0,6,2]}]}]};
 const layout={complete:true,outOfSheet:[],intersectionCandidateCount:0,titleBlockContainment:{complete:true,outOfBounds:[]}};
 assert.equal(auditDrawing(sheet,layout,{scales:[50],textSizesMm:[3]}).status,'fail');
 const r=auditDrawing(sheet,layout,{scales:[100],textSizesMm:[2]});assert.equal(r.status,'fail');assert.equal(r.checks.find(c=>c.rule==='annotationBounds:1').evidence.count,1);
});
test('MCP refuses stale or missing bridge evidence without invoking a mutator',async()=>{
 const mock=new Map(),calls=[];const call=async(m,p)=>{calls.push(m);return m==='revit.bridge.info'?{features:['drawing-source-geometry-v1']}:{document:{identity:'different',revision:0}};};
 registerDrawing040Tools((name,desc,schema,fn)=>mock.set(name,fn),call);
 await assert.rejects(()=>mock.get('revit.drawing.plan')({...args,documentIdentity:'first',expectedRevision:0,elementIds:[21]}),/identity/);
 assert.deepEqual(calls,['revit.bridge.info','revit.context.get']);
});
test('complete project-specific native audit passes only the reviewed rules',()=>{
 const dimensionBindings=['overall','location','elevation'].map((role,i)=>({viewId:7,role,annotationId:10+i,ruleSource:'Approved sample requirements, section '+i}));
 const annotations=dimensionBindings.map((b,i)=>({id:b.annotationId,kind:i===2?'SpotDimension':'Dimension',referenceCount:2,rect:[i*5,0,i*5+2,2]}));
 annotations.push({id:20,kind:'TextNote',typeId:9,textSizeMm:3,text:'Approved note',rect:[20,0,22,2]});
 const s={id:3,name:'Sheet',number:'A1',fields:{drawnBy:'Example'},views:[{id:7,scale:25,templateId:8,annotations}]};
 const l={complete:true,outOfSheet:[],intersectionCandidateCount:0,titleBlockContainment:{complete:true,outOfBounds:[]}};
 const req=[{viewId:7,exactText:'Approved note',ruleSource:'Example design rule, section 1'}];
 const policy={scales:[25],textTypeIds:[9],textSizesMm:[3],dimensionBindings,technicalNotes:req,manufacturingTolerance:req,templateIds:[8],requiredTitleFields:['drawnBy']};
 assert.equal(auditDrawing(s,l,policy).status,'pass');s.views[0].annotations[0].referenceCount=0;assert.equal(auditDrawing(s,l,policy).status,'fail');
});
test('project level and plan type must be read back before issuing a true cropped plan',()=>{
 const src={...source,levels:[{id:15}],floorPlanTypes:[{id:16}]};
 const r=projectionPlan({...args,mode:'construction',planLevelId:15,floorPlanTypeId:16},src);
 assert.equal(r.operations[0].planLevelId,15);assert.equal(r.operations[0].viewFamilyTypeId,16);
 assert.throws(()=>projectionPlan({...args,planLevelId:999},source));
 assert.equal(choosePaper([[15,25]],[{id:4,widthMm:594,heightMm:420}]).paperSize,'A2');
});
test('A3 adaptive scale fits all view envelopes, reserved strip and 15 mm gaps',()=>{
 const spans=[[1800,520],[2200,520],[1800,2200]];
 const r=fitDrawingLayout(spans,[100,200,520,497],{rightTitleWidthMm:115});
 assert.ok(r);
 assert.ok([15,20,25,30].includes(r.scale));
 assert.deepEqual(r.usable,[125,215,390,482]);
 assert.equal(r.slots.length,3);
 assert.ok(r.slots.every(s=>Math.abs(s.titleEnvelope[3]-s.titleEnvelope[1]-28)<1e-8&&s.envelope[1]>=r.notesArea[3]+15));
 const gap=(a,b)=>Math.max(a[0]-b[2],b[0]-a[2],a[1]-b[3],b[1]-a[3]);
 assert.ok(r.slots.every((s,i)=>r.slots.slice(i+1).every(t=>gap(s.envelope,t.envelope)>=15-1e-8)));
 assert.equal(fitDrawingLayout(spans,[100,200,520,497],{rightTitleWidthMm:115,fixedScale:10}),null);
 assert.equal(fitDrawingLayout([[100000,100000]],[0,0,420,297]),null);
});
test('native sheet gate refuses title strip, label overlap, unknown and tight gaps',()=>{
 const b=(x,y,x1,y1)=>({status:'known',min:{xMm:x,yMm:y},max:{xMm:x1,yMm:y1}});
 const n={viewports:[{id:5,content:b(40,100,140,180),label:b(40,80,100,92)}],schedulePlacements:[],annotationPlacements:[{id:15,geometry:b(40,20,150,36)}]};
 assert.equal(auditDrawingArea(n,[0,0,420,297]).pass,true);
 n.viewports[0].label=b(40,96,140,101);assert.deepEqual(auditDrawingArea(n,[0,0,420,297]).intersection,[[5,5]]);
 n.viewports[0].label=b(40,80,100,92);n.annotationPlacements[0].geometry=b(310,50,350,60);assert.deepEqual(auditDrawingArea(n,[0,0,420,297]).overflow,[15]);
 n.annotationPlacements[0].geometry=b(40,45,150,60);assert.equal(auditDrawingArea(n,[0,0,420,297]).insufficientGaps.length,1);
 n.viewports[0].label={status:'unknown'};assert.equal(auditDrawingArea(n,[0,0,420,297]).complete,false);
 n.viewports[0].label=b(40,80,100,92);n.annotationPlacements=[];
 n.schedulePlacements=[{id:25,geometry:b(280,55,405,200),titleBlockRevisionSchedule:true}];
 const strip=auditDrawingArea(n,[0,0,420,297]);assert.equal(strip.pass,true);assert.equal(strip.effectiveRightTitleWidthMm,140);
 n.schedulePlacements[0].titleBlockRevisionSchedule=false;assert.deepEqual(auditDrawingArea(n,[0,0,420,297]).overflow,[25]);
});
function tiledElement(id){
 const n=id%1000,x=(n%20)*150,y=Math.floor(n/20)*150;
 return {id,categoryId:-1,cornersMm:[[x,y,0],[x+80,y,0],[x,y+80,100],[x+80,y+80,100]]};
}
function tiledInput(elementIds,overrides={}){
 return {documentIdentity:'doc-tiled',expectedRevision:7,elementIds,floorPlanTypeId:8,planLevelId:7,titleBlockId:9,textTypeId:10,scale:100,overlapMm:1000,paddingMm:500,rightTitleWidthMm:95,namePrefix:'Plan',sheetPrefix:'T-',tagRules:[],...overrides};
}
function tiledSource(ids,overrides={}){
 return {readOnly:true,titleBlocks:[{id:9,widthMm:420,heightMm:297}],levels:[{id:7}],floorPlanTypes:[{id:8}],elements:ids.map(tiledElement),...overrides};
}
test('tiled_plan batches 501 IDs into K+3 pinned calls, forwards pin per chunk, and preserves merged element order',async()=>{
 const ids=Array.from({length:501},(_,i)=>1501-i);
 const mock=new Map(),methods=[],sourcePayloads=[];
 const call=async(m,p)=>{
  methods.push(m);
  if(m==='revit.bridge.info')return {features:['drawing-source-geometry-v1']};
  if(m==='revit.context.get')return {document:{identity:'doc-tiled',revision:7}};
  if(m==='revit.drawing.source'){sourcePayloads.push(p);return tiledSource(p.elementIds);}
  throw Error('Unexpected method: '+m);
 };
 registerDrawing040Tools((name,desc,schema,fn)=>mock.set(name,fn),call);
 const out=await mock.get('revit.drawing.tiled_plan')(tiledInput(ids));
 assert.deepEqual(methods,['revit.bridge.info','revit.context.get','revit.drawing.source','revit.drawing.source','revit.drawing.source','revit.context.get']);
 assert.deepEqual(sourcePayloads.map(p=>p.elementIds.length),[250,250,1]);
 for(const p of sourcePayloads){
  assert.equal(p.documentIdentity,'doc-tiled');
  assert.equal(p.expectedRevision,7);
 }
 assert.equal(out.readOnly,true);
 assert.equal(out.batches.length,1);
 assert.deepEqual(out.review.map(r=>r.elementId),ids);
});
test('tiled_plan rejects mid-loop revision drift at trailing pin',async()=>{
 const ids=Array.from({length:501},(_,i)=>i+1);
 const mock=new Map(),methods=[];
 let revision=7,chunkCount=0;
 const call=async(m,p)=>{
  methods.push(m);
  if(m==='revit.bridge.info')return {features:['drawing-source-geometry-v1']};
  if(m==='revit.context.get')return {document:{identity:'doc-tiled',revision}};
  if(m==='revit.drawing.source'){
   chunkCount++;
   if(chunkCount===1)revision=8;
   return tiledSource(p.elementIds);
  }
  throw Error('Unexpected method: '+m);
 };
 registerDrawing040Tools((name,desc,schema,fn)=>mock.set(name,fn),call);
 await assert.rejects(()=>mock.get('revit.drawing.tiled_plan')(tiledInput(ids)),/identity|revision/i);
 assert.deepEqual(methods,['revit.bridge.info','revit.context.get','revit.drawing.source','revit.drawing.source','revit.drawing.source','revit.context.get']);
});
test('tiled_plan fails immediately when chunk 2 is incomplete, reordered, or non-readOnly without calling chunk 3 or trailing pin',async()=>{
 const ids=Array.from({length:501},(_,i)=>i+1);
 const corruptions=[
  ['incomplete',p=>tiledSource(p.elementIds.slice(0,-1))],
  ['reordered',p=>tiledSource([p.elementIds[1],p.elementIds[0],...p.elementIds.slice(2)])],
  ['non-readOnly',p=>tiledSource(p.elementIds,{readOnly:false})]
 ];
 for(const [label,makeBad] of corruptions){
  const mock=new Map(),methods=[];
  let chunkCount=0;
  const call=async(m,p)=>{
   methods.push(m);
   if(m==='revit.bridge.info')return {features:['drawing-source-geometry-v1']};
   if(m==='revit.context.get')return {document:{identity:'doc-tiled',revision:7}};
   if(m==='revit.drawing.source'){
    chunkCount++;
    return chunkCount===2?makeBad(p):tiledSource(p.elementIds);
   }
   throw Error('Unexpected method: '+m);
  };
  registerDrawing040Tools((name,desc,schema,fn)=>mock.set(name,fn),call);
  await assert.rejects(()=>mock.get('revit.drawing.tiled_plan')(tiledInput(ids)),/Incomplete or reordered native source evidence\./,label);
  assert.deepEqual(methods,['revit.bridge.info','revit.context.get','revit.drawing.source','revit.drawing.source'],label);
 }
});
test('tiled_plan honors AbortSignal before bridge, between chunks, and before trailing pin',async()=>{
 const ids=Array.from({length:501},(_,i)=>i+1);
 const mock=new Map(),methods=[];
 const ac=new AbortController();
 const call=async(m,p)=>{
  methods.push(m);
  if(m==='revit.bridge.info')return {features:['drawing-source-geometry-v1']};
  if(m==='revit.context.get')return {document:{identity:'doc-tiled',revision:7}};
  if(m==='revit.drawing.source'){ac.abort(new Error('stopped between chunks'));return tiledSource(p.elementIds);}
  throw Error('Unexpected method: '+m);
 };
 registerDrawing040Tools((name,desc,schema,fn)=>mock.set(name,fn),call);
 await assert.rejects(()=>mock.get('revit.drawing.tiled_plan')(tiledInput(ids),ac.signal),/stopped between chunks/);
 assert.deepEqual(methods,['revit.bridge.info','revit.context.get','revit.drawing.source']);

 const preMethods=[];
 const preAc=new AbortController();
 preAc.abort(new Error('already aborted'));
 const preMock=new Map();
 registerDrawing040Tools((name,desc,schema,fn)=>preMock.set(name,fn),async m=>{preMethods.push(m);return {};});
 await assert.rejects(()=>preMock.get('revit.drawing.tiled_plan')(tiledInput([1,2]),preAc.signal),/already aborted/);
 assert.deepEqual(preMethods,[]);

 const trailMethods=[];
 const trailAc=new AbortController();
 const trailMock=new Map();
 registerDrawing040Tools((name,desc,schema,fn)=>trailMock.set(name,fn),async(m,p)=>{
  trailMethods.push(m);
  if(m==='revit.bridge.info')return {features:['drawing-source-geometry-v1']};
  if(m==='revit.context.get')return {document:{identity:'doc-tiled',revision:7}};
  if(m==='revit.drawing.source'){trailAc.abort(new Error('aborted before trailing pin'));return tiledSource(p.elementIds);}
  throw Error('Unexpected method: '+m);
 });
 await assert.rejects(()=>trailMock.get('revit.drawing.tiled_plan')(tiledInput([1,2]),trailAc.signal),/aborted before trailing pin/);
 assert.deepEqual(trailMethods,['revit.bridge.info','revit.context.get','revit.drawing.source']);
});
test('tiled_plan rejects empty or duplicate elementIds before any bridge call and snapshots against concurrent mutation',async()=>{
 const calls=[];
 const mock=new Map();
 registerDrawing040Tools((name,desc,schema,fn)=>mock.set(name,fn),async m=>{calls.push(m);return {};});
 await assert.rejects(()=>mock.get('revit.drawing.tiled_plan')(tiledInput([])),/Missing source elements\./);
 await assert.rejects(()=>mock.get('revit.drawing.tiled_plan')(tiledInput(undefined)),/Missing source elements\./);
 await assert.rejects(()=>mock.get('revit.drawing.tiled_plan')(tiledInput([11,22,11])),/Duplicate source IDs\./);
 assert.deepEqual(calls,[]);

 const mutableIds=Array.from({length:251},(_,i)=>i+1);
 const snapshotMock=new Map(),chunks=[];
 registerDrawing040Tools((name,desc,schema,fn)=>snapshotMock.set(name,fn),async(m,p)=>{
  if(m==='revit.bridge.info')return {features:['drawing-source-geometry-v1']};
  if(m==='revit.context.get')return {document:{identity:'doc-tiled',revision:7}};
  if(m==='revit.drawing.source'){
   chunks.push([...p.elementIds]);
   if(chunks.length===1)mutableIds.splice(0,mutableIds.length,99999);
   return tiledSource(p.elementIds);
  }
  throw Error('Unexpected method: '+m);
 });
 const out=await snapshotMock.get('revit.drawing.tiled_plan')(tiledInput(mutableIds));
 assert.deepEqual(chunks.map(c=>c.length),[250,1]);
 assert.equal(chunks[1][0],251);
 assert.equal(out.review.length,251);
});
