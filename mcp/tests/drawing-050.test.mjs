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
