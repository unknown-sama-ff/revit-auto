import test from 'node:test';
import assert from 'node:assert/strict';
import {tileGrid,tagLane,fabricationSummary,tiledPlan,sheetNotePlan} from '../drawing-050.mjs';
test('tiles cover signed bounds with exact overlap, smallest fixed-orientation grid, north first and reciprocal indices',()=>{
 const tiles=tileGrid([-20,-30,180,150],[110,105],10);assert.equal(tiles.length,4);
 assert.deepEqual(tiles[0].adjacent,{west:null,east:2,north:null,south:3});
 assert.equal(tiles[0].bounds[2]-tiles[1].bounds[0],10);
 assert.equal(tiles[2].bounds[3]-tiles[0].bounds[1],10);
 assert.deepEqual([tiles[0].bounds[0],tiles[2].bounds[1],tiles[1].bounds[2],tiles[0].bounds[3]],[-20,-30,180,150]);
 assert.throws(()=>tileGrid([0,0,10,10],[2,3],2));assert.throws(()=>tileGrid([0,0,1000,1000],[2,2],1));
});
test('occupied label lanes shift or fail without leaking outside crop',()=>{
 const b=[-20,-20,20,20],a=tagLane([0,0],10,4,[],b),c=tagLane([0,0],10,4,[a.r],b);
 assert.notDeepEqual(a.r,c.r);assert.equal(tagLane([0,0],10,4,[b],b),null);
});
test('fabrication summary uses native connector dimensions and declares absent material',()=>{
 assert.match(fabricationSummary({nativeTypeName:'Type A',connectors:[{shape:'Rectangular',widthMm:300,heightMm:180}]}),/300×180 mm[\s\S]*未核实/);
});
test('plan creates independent native floor projection, sheet, indexed notes and no duplicate tagged element',()=>{
 const ids=[1,2,3],args={titleBlockId:9,floorPlanTypeId:8,planLevelId:7,textTypeId:10,scale:100,overlapMm:1500,paddingMm:500,rightTitleWidthMm:95,namePrefix:'Plan',sheetPrefix:'T-',tagRules:[{categoryId:-1,tagTypeId:48,widthPaperMm:10,heightPaperMm:3}]};
 const src={titleBlocks:[{id:9,widthMm:420,heightMm:297}],levels:[{id:7}],floorPlanTypes:[{id:8}],elements:ids.map((id,i)=>({id,categoryId:-1,cornersMm:[[i*14000,0,0],[i*14000,500,0],[i*14000+100,0,100],[i*14000+100,500,100]]}))};
 assert.equal(tiledPlan({...args,namePrefix:undefined},src).batches[0].operations.find(o=>o.operationType==='create_sheet').name,'机电综合平面-1');const out=tiledPlan(args,src);assert.equal(out.batches.length,2);
 for(const b of out.batches)for(const op of ['create_drawing_projection','create_sheet','place_viewport'])assert.ok(b.operations.some(o=>o.operationType===op));
 for(const b of out.batches){const op=sheetNotePlan(212,b.sheetNote);assert.equal(op.viewId,212);assert.match(op.text,/接/);}
 const tagged=out.batches.flatMap(b=>b.operations.filter(o=>o.operationType==='create_tag').map(t=>t.elementId));assert.equal(new Set(tagged).size,tagged.length);assert.equal(out.compliance,'not_certified');
});
test('location chains need native axis-aligned witnesses and never invent them',()=>{
 const a={titleBlockId:1,floorPlanTypeId:2,planLevelId:3,textTypeId:4,scale:50,overlapMm:500,paddingMm:1000,rightTitleWidthMm:95,namePrefix:'Plan',sheetPrefix:'A',tagRules:[],dimensionChains:[{axis:'right',elementIds:[7,8]}]};
 const src={titleBlocks:[{id:1,widthMm:420,heightMm:297}],levels:[{id:3}],floorPlanTypes:[{id:2}],elements:[7,8].map((id,i)=>({id,faces:[{stable:'r'+i,pointMm:[i*4000,0,0],normal:[1,0,0]}],cornersMm:[[i*4000,0,0],[i*4000,80,0],[i*4000+20,0,100],[i*4000+20,80,100]]}))};
 assert.equal(tiledPlan(a,src).batches[0].operations.filter(o=>o.operationType==='create_drawing_dimension').length,1);
 src.elements[0].faces=[];assert.equal(tiledPlan(a,src).batches[0].operations.filter(o=>o.operationType==='create_drawing_dimension').length,0);
});
test('coordination corridor section requires stable deep mode, native section type and geometric corridor witness',async()=>{
 const {planCorridorSections}=await import('../drawing-050.mjs');
 const input={documentIdentity:'section-test',expectedRevision:42,sectionTypeId:3,
   sections:[{name:'Section 1',scale:30,originMm:[0,0,0],right:[1,0,0],spanMm:[2000,1000,500],witnessIds:[12]}]};
 const native={readOnly:true,sectionTypes:[{id:3,name:'Section'}],
  elements:[{id:12,verticesMm:[[0,0,0],[5,0,0],[5,0,5],[0,5,5]]}]};
 const call=(name)=>name==='revit.context.get'?{document:{identity:'section-test',revision:42},coordinationMode:{mode:'coordination',minClearanceMm:2200}}:native;
 const plan=await planCorridorSections(input,call);
 assert.equal(plan.operations[0].operationType,'create_drawing_projection');
 assert.equal(plan.evidence[0].exactSectionCutVerified,false);
 await assert.rejects(()=>planCorridorSections({...input,sections:[{...input.sections[0],originMm:[9000,0,0]}]},call),/No reviewed witness/);
 await assert.rejects(()=>planCorridorSections(input,n=>n==='revit.context.get'?{document:{identity:'section-test',revision:42},coordinationMode:{mode:'strict',minClearanceMm:2200}}:native),/deep coordination/);
});

test('coordination sheet index rejects strict mode and duplicate destination drawing numbers before native layout',async()=>{
 const {planCoordinationSheetIndex}=await import('../drawing-050.mjs');
 const a={documentIdentity:'doc',expectedRevision:7,sheetId:1,textTypeId:2,indexedSheetIds:[1,3],reservationMm:[30,40,120,160]};
 let reads=0;
 const c=async(method)=>{reads++;assert.equal(method,'revit.context.get');
  return {document:{identity:'doc',revision:7},coordinationMode:{mode:'strict',minClearanceMm:2200}};};
 await assert.rejects(()=>planCoordinationSheetIndex(a,c),/deep coordination/);
 assert.equal(reads,1);
 await assert.rejects(()=>planCoordinationSheetIndex({...a,indexedSheetIds:[1,1]},c));
 assert.equal(reads,1);
});

test('A1 review selects measured parallel linked grids and checks leader footprint; never fabricates a missing datum',async()=>{
 const {planLinkedGridAndLeader:plan}=await import('../drawing-050.mjs');
 const samples=[{kind:'IndependentTag',typeId:12,tagEvidence:{supported:true,text:'800x200 B+2500.0',references:[{elementId:22}]}}];
 const candidates=[20,80].map((x,i)=>({name:'AB'[i],stableReference:'ref'+i,startMm:[x*100,0,0],endMm:[x*100,10000,0]}));
 const view={id:11,scale:100,annotations:[],linkedGridEvidence:{candidates,unresolved:[]},planEvidence:{
   originMm:[0,0,0],right:[1,0,0],up:[0,1,0],bounds:[0,0,100,100],
   ducts:[{id:20,centerMm:[4000,5000,1000],widthMm:700,heightMm:400,bottomMm:800}]}};
 const a=plan(view,samples);
 assert.deepEqual(a.operations.map(o=>o.operationType),['create_dimension','create_tag']);
 assert.deepEqual(a.operations[1].reviewedMepLeader,{sizeText:'700x400',elevationText:'B+800.0'});
 assert.equal(a.operations[1].leader,true);
 assert.equal(plan(view,[]).operations.length,1);
 candidates.pop();
 assert.deepEqual(plan(view,samples).holds,['fewer_than_two_visible_parallel_linked_grids']);
 view.annotations=[{rect:[0,0,100,100]}];assert.equal(plan(view,samples).operations.length,0);
 view.annotations=[{rect:null}];assert.deepEqual(plan(view,samples).holds,['missing_plan_frame_or_annotation_bounds']);
});

import {layoutLabels} from '../drawing-label-layout.mjs';
import {auditDrawing} from '../drawing-040.mjs';
import {validateAnnotationInput} from '../annotation-input.mjs';

const label=(id,x,y,w=14,h=4,priority=0)=>({id,anchor:[x,y],measuredRect:[0,0,w,h],priority});
const pairs=(n,make)=>Array.from({length:n},(_,i)=>make(i+1));
const frame=[0,0,200,100];
const jambs=[{id:601,rect:[1,48,48.5,52]},{id:602,rect:[51.5,48,99,52]}];
const scenarios=[
 ['dense corridor',{labels:pairs(64,i=>label(i,10+5*(i%32),40+10*Math.floor(i/32)))}],
 ['narrow viewport',{viewport:[45,3,64,90],labels:pairs(10,i=>label(i,55,7*i+4))}],
 ['mixed trade priorities',{labels:[label(1,40,20),label(2,40,20,18,4,9),label(3,60,50,9,6,3)]}],
 ['title strip and legend',{usable:[5,10,140,90],obstacles:[{id:'legend',rect:[90,12,140,45]}],
   labels:pairs(24,i=>label(i,40+4*i,30))}],
 ['leader dogleg around two occupied notes',{labels:[label(1,50,50)],obstacles:jambs}],
 ['blocked paper with no possible lane',{labels:pairs(60,i=>label(i,60,50)),obstacles:[{id:'occupied',rect:frame}]}],
 ['negative paper origin',{usable:[-160,-100,-10,-20],labels:pairs(25,i=>label(i,-148+5*i,-50))}],
 ['oversize and unknown text',{labels:[label(1,10,10,250),{id:2,anchor:[50,50],measuredRect:null}]}]
];
for(const [name,data] of scenarios)test('paper layout invariant: '+name,()=>{
 const input={usable:frame,obstacles:[],...data};
 const result=layoutLabels(input);
 assert.deepEqual(result,layoutLabels(input));
 const {placed,review}=result, expected=input.labels.map(q=>q.id).sort((a,b)=>a-b);
 assert.deepEqual([...placed,...review].map(q=>q.id).sort((a,b)=>a-b),expected);
 const boxes=input.obstacles.map(o=>o.rect);
 for(const p of placed){
   const parts=[p.rect,...p.strips];
   for(const [l,b,r,t] of parts){
     for(const bounds of [input.usable,input.viewport??frame].slice(0,input.viewport?2:1))
       assert.ok(l>=bounds[0]+1&&b>=bounds[1]+1&&r<=bounds[2]-1&&t<=bounds[3]-1);
     assert.ok(boxes.every(([x,y,X,Y])=>r<x||X<l||t<y||Y<b));
   }
   boxes.push(...parts);
 }
 for(const q of review)assert.ok(q.cause==='missing_measured_text_bounds'||q.conflicts.some(c=>c.id&&c.rect.length===4&&c.candidate.length===4));
 if(name.startsWith('blocked')||name.startsWith('oversize'))assert.equal(placed.length,0);
 else assert.ok(placed.length>0);
 if(name.startsWith('leader'))assert.equal(placed[0].path.length,3);
 if(name.startsWith('mixed'))assert.equal(placed[0].id,2);
});
test('A1 audit proposes verified elbow only from known native paper and measured sample',()=>{
 const measured=r=>({status:'known',min:{xMm:r[0],yMm:r[1]},max:{xMm:r[2],yMm:r[3]}});
 const view={id:41,name:'Plan',viewportRotation:'None',scale:100,annotations:[
   ...jambs,{id:31,kind:'IndependentTag',rect:[1,82,55,90],typeId:7,
   tagEvidence:{supported:true,text:'700x400 B+2500.0',references:[{elementId:98}]}}],
   planEvidence:{originMm:[0,0,0],right:[1,0,0],up:[0,1,0],bounds:[0,0,140,100],
     ducts:[{id:24,centerMm:[5000,5000,0],widthMm:400,heightMm:200,bottomMm:2700}]}};
 const layout={complete:true,outOfSheet:[],intersectionCandidateCount:0,annotationPlacements:[],schedulePlacements:[],
   titleBlockContainment:{boundary:measured([0,0,420,297]),complete:true,outOfBounds:[]},
   viewports:[{id:72,viewId:41,labelHidden:true,content:measured([50,50,190,150])}]};
 const plan=()=>auditDrawing({id:12,name:'Plan',number:'A',views:[view]},layout,{layoutViewId:41,layoutSampleId:31}).labelLayout;
 const first=plan(); assert.equal(first.readOnly,true);
 const op=first.operations.find(q=>q.operationType==='create_tag');
 assert.ok(op.reviewedMepLeader.elbowMm);validateAnnotationInput(op);
 assert.equal(first.placements[0].rect[2]-first.placements[0].rect[0],54);
 op.reviewedMepLeader.elbowMm={xMm:1,yMm:2};assert.throws(()=>validateAnnotationInput(op),/elbow/);
 layout.annotationPlacements.push({id:50,geometry:measured([135,130,175,180])});
 assert.deepEqual(plan().operations,[]);assert.equal(plan().review[0].id,24);
 assert.equal(plan().paperEvidence.blockers[0].id,50);
 layout.annotationPlacements=[];view.annotations[2].rect=null;
 assert.deepEqual(plan().operations,[]);assert.equal(plan().review[0].id,24);
});
