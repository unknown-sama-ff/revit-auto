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
