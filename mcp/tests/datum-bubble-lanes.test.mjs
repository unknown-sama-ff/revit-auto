import test from 'node:test';
import assert from 'node:assert/strict';
import {planDatumBubbleLanes as plan} from '../datum-bubble-lanes.mjs';
const frame={minX:0,minY:0,maxX:100,maxY:100};
const box=(x,y)=>({minX:x,minY:y,maxX:x+6,maxY:y+6});
const head=(id,x,y,along,offsetsMm)=>({id,along,offsetsMm,box:box(x,y)});
test('crowded plan heads alternate lanes without moving their anchor axis',()=>{
  const heads=[head('a',10,20,'y',[0,10]),head('b',14,20,'y',[0,10])];
  const result=plan({frame,heads});
  assert.deepEqual(result.planned.map(h=>[h.id,h.deltaMm,h.box.minX]),[['a',10,10],['b',0,14]]);
  assert.equal(result.complete,true);
  assert.deepEqual(plan({frame,heads:heads.reverse()}),result);
});
test('elevation levels and static sheet objects reserve clearance',()=>{
  const heads=[head('grid',82,12,'y',[]),head('level',82,12,'x',[0,12,-12])];
  const result=plan({frame,heads});
  assert.equal(result.planned.find(h=>h.id==='level').deltaMm,-12);
  assert.equal(result.complete,true);
});
test('unresolved heads retain their geometry and report blockers plus boundary',()=>{
  const heads=[head('a',90,90,'x',[0,9]),head('b',91,90,'y',[])];
  const result=plan({frame,heads});
  assert.deepEqual(result.unresolved.map(h=>h.blockers),[['b','layout_boundary'],['a']]);
  assert.equal(result.planned.length,0);
  assert.equal(result.complete,false);
});
test('rejects duplicate IDs, unknown dimensions, and invalid move values',()=>{
  const h=head('a',1,2,'x',[0]);
  for(const heads of [[h,h],[{...h,box:null}],[{...h,offsetsMm:[Infinity]}]])
    assert.throws(()=>plan({frame,heads}),/Invalid datum head/);
});
test('native datum evidence is revision pinned, read-only, and never certifies unmeasured glyph bounds',async()=>{
  const read=(path)=>import('node:fs/promises').then(fs=>fs.readFile(new URL(path,import.meta.url),'utf8'));
  const native=await read('../../v27/DatumLayoutEvidenceService.cs');
  const router=await read('../../v27/RevitCommandRouter.cs');
  const mcp=await read('../revit-custom.mjs');
  assert.match(router,/"revit\.drawing\.datum_layout_evidence" => CommandResult\.Success\(DatumLayoutEvidenceService\.Get/);
  assert.match(mcp,/register\('revit\.drawing\.datum_layout_evidence'.*expectedRevision:.*viewId:.*callRevit/);
  for (const t of ['IsBubbleVisibleInView','GetCurvesInView','GetDatumExtentTypeInView','GetLeader','RevitCommandRouter.Revision(doc)','glyphBoundsStatus="unknown"','usedSheetTransform=false','nativeCollisionCertification=false']) assert.ok(native.includes(t),t);
  assert.doesNotMatch(native,/SetLeader|SetCurveInView|new Transaction|\.Regenerate\(|\.Save\(/);
});

import {validateOperations} from '../workflows.mjs';
const move={operationType:'move_datum_bubble',viewId:101,elementId:102,end:1,
  expectedScale:150,expectedExtent:'Model',expectedXMm:-4.1,expectedYMm:12,along:'y',deltaMm:10};
test('view-only datum writeback accepts planned paper lanes in a homogeneous plan',()=>{
  assert.doesNotThrow(()=>validateOperations([move,{...move,elementId:103,expectedExtent:'ViewSpecific',deltaMm:-10}]));
  for(const changes of [{expectedExtent:'3D'},{expectedScale:0},{elementId:101},{along:'z'},
    {deltaMm:41},{deltaMm:0},{expectedXMm:null},{end:2},{force:true},{dependencies:[]}])
    assert.throws(()=>validateOperations([{...move,...changes}]),/datum bubble/);
});
test('view-only moves reject stale and mixed plan scopes',()=>{
  for(const changes of [{},{elementId:103,viewId:201},{elementId:103,expectedScale:200},{operationType:'create_level'}])
    assert.throws(()=>validateOperations([move,{...move,...changes}]),/datum bubble/);
  assert.throws(()=>validateOperations(Array.from({length:65},(_,i)=>({...move,elementId:200+i}))),/64 datum/);
});
test('native write is view-specific and requires rendered verification and post-commit audit',async()=>{
  const read=path=>import('node:fs/promises').then(fs=>fs.readFile(new URL(path,import.meta.url),'utf8'));
  const native=await read('../../v27/DatumBubbleService.cs');
  const router=await read('../../v27/RevitCommandRouter.cs');
  assert.match(native,/SetCurveInView\(DatumExtentType\.ViewSpecific/);
  assert.doesNotMatch(native,/SetCurveInView\(DatumExtentType\.Model|new Transaction|\.Save\(|Pinned\s*=/);
  for(const guard of ['datum.Pinned','datum.GetLeader','IsCurveValidInView','s.Model.A','s.Model.B','requiresRenderedReview=true'])
    assert.ok(native.includes(guard),guard);
  for(const guard of ['datum_bubble_requires_pin','datum_bubble_scope_changed','executor.VerifyDatumBubbles()'])
    assert.ok(router.includes(guard),guard);
});

test('draft binds measured lane to native endpoint, not glyph origin; refuses incomplete scopes',()=>{
  const writeScope={coordinateSpace:'view_origin_right_up_paper_mm',documentIdentity:'doc',documentRevision:5,
    viewId:101,scale:150,truncated:false,items:[{elementId:102,end:1,visibility:'bubble_enabled',
      extent:'Model',curveCount:1,displayedStraightCurveEndpoint:{xMm:-4.1,yMm:12}}]};
  const input={frame,heads:[head('102:1',10,10,'y',[0,10]),head('fixed',12,10,'y',[])],writeScope};
  const draft=plan(input).draft;
  assert.deepEqual(draft.operations,[{...move,id:'datum1'}]);
  assert.equal(draft.expectedRevision,5);
  assert.equal(draft.requiresRenderedReview,true);
  const cross=plan({...input,heads:[{...input.heads[0],datumAxis:'x'},input.heads[1]]}).draft;
  assert.deepEqual(cross.operations,[{...move,id:'datum1',along:'x',deltaMm:0,staggerMm:10}]);
  assert.throws(()=>plan({...input,writeScope:{...writeScope,truncated:true}}),/evidence/);
  assert.throws(()=>plan({...input,writeScope:{...writeScope,coordinateSpace:'sheet'}}),/evidence/);
  assert.deepEqual(plan({...input,frame:{...frame,maxY:18}}).draft,{operations:[],reason:'unresolved_heads'});
});

test('right-hand level bays bind both grid ids and existing leader offset at one scale',()=>{
  const bay={...move,expectedExtent:'ViewSpecific',along:'x',staggerMm:4,deltaMm:175,bayLeftGridId:11,bayRightGridId:12};
  assert.doesNotThrow(()=>validateOperations([bay]));
  for (const patch of [{bayLeftGridId:12},{bayRightGridId:null},{bayLeftGridId:bay.viewId},
    {bayRightGridId:bay.elementId},{along:'y'},{expectedExtent:'Model'},{staggerMm:null},{deltaMm:251},{deltaMm:0}])
    assert.throws(()=>validateOperations([{...bay,...patch}]),/datum bubble/);
  assert.throws(()=>validateOperations([bay,{...move,elementId:21}]),/datum bubble/);
});
test('native leader offset requires an explicit bounded displacement and native prevalidation',async()=>{
  for (const staggerMm of [-40,0.1,30]) assert.doesNotThrow(()=>validateOperations([{...move,deltaMm:0,staggerMm}]));
  for (const staggerMm of [0,-41,null,'5',0.05]) assert.throws(()=>validateOperations([{...move,staggerMm}]),/datum bubble/);
  const native=await import('node:fs/promises').then(fs=>fs.readFile(new URL('../../v27/DatumBubbleService.cs',import.meta.url),'utf8'));
  for(const guard of ['.AddLeader(','.IsLeaderValid(','.SetLeader(','Across(s,leader.Anchor)','Across(s,leader.End)'])
    assert.ok(native.includes(guard),guard);
});
test('existing grid knees require measured prior offset and a nonempty bounded edit',()=>{
  const op={...move,expectedExtent:'ViewSpecific',deltaMm:0,staggerMm:5,expectedGridStaggerMm:3};
  assert.doesNotThrow(()=>validateOperations([op]));
  for(const changes of [{expectedExtent:'Model'},{expectedGridStaggerMm:0},{expectedGridStaggerMm:41},
    {expectedGridStaggerMm:5},{expectedGridStaggerMm:null},{staggerMm:undefined}])
    assert.throws(()=>validateOperations([{...op,...changes}]),/datum bubble/);
});
