import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCadSemantics, classifyOpeningCode } from '../cad-semantic-extractor.mjs';
import { analyzeCadCompletenessDiff } from '../cad-completeness-diff.mjs';
import { buildBoqScopeComparison, buildBoqSheets } from '../boq-export.mjs';
import { ledgerDigest } from '../cad-expected-scope.mjs';

const coordinateFrame='revit-internal-mm';
const stamp=items=>{
  const data={schemaVersion:1,items,coordinateFrame,unverified:[]};
  return {...data,scopeDigest:ledgerDigest(data)};
};
const at={xMm:22,yMm:46};
const entry=(id,kind,fields)=>({scopeId:'test-'+id,kind,status:'confirmed',coordinates:at,
  cadHandles:['A'+id,'B'+id],...fields});
const opening=(id,openingCode,quantity=1,floorKey=null)=>entry(id,'opening',{openingCode,quantity,floorKey});
const levels=[{id:1,name:'标高 1',elevationMm:0},{id:2,name:'标高 2',elevationMm:3800},
  {id:3,name:'设备平台',elevationMm:5100}];
const compare=(ledger,openings=[],extra={})=>analyzeCadCompletenessDiff({expectedScopeLedger:ledger,
  nativeReadback:{complete:true,verified:true,documentIdentity:'a'.repeat(32),documentRevision:2,
    coordinateFrame,scopeDigest:ledger.scopeDigest,levels,firstFloorLevelId:1,openings,...extra}});
const boq=(rows,extra={})=>({details:rows.map(({id,kind,levelId,...row})=>({
  elementId:id,category:kind==='window'?'OST_Windows':'OST_Doors',levelId,
  level:levels.find(l=>l.id===levelId)?.name,...row})),detailsTruncated:false,
  totals:{elementCount:rows.length},levels,...extra});

test('registered CAD elevations select the unique actual Revit level without re-labelling the snapshot',()=>{
  const scope=stamp([entry(1,'level',{floorKey:'二层',elevationMm:5100}),
    entry(2,'room',{floorKey:'2F',name:'值班室'})]);
  const rooms=[{id:8,levelId:3,name:'值班室',...at,closed:true,areaM2:9}];
  const original=structuredClone({levels,rooms,scope});
  const result=compare(scope,[],{rooms});
  assert.equal(result.readyForIssue,true);
  assert.equal(result.levelBindings.find(b=>b.floorKey==='2F').levelId,3);
  assert.deepEqual({levels,rooms,scope},original);
  for(const others of [
    [...levels,{id:4,name:'楼面',elevationMm:5100}],
    levels.map(l=>l.id===2?{...l,name:'二层'}:l),
    levels.map(l=>l.id===3?{...l,elevationMm:5103}:l),
  ]) assert.equal(compare(scope,[],{rooms,levels:others}).readyForIssue,false);
  const conflict=stamp([...scope.items,entry(3,'level',{floorKey:'2F',elevationMm:3800})]);
  assert.equal(compare(conflict,[],{rooms}).readyForIssue,false);
});

test('a code bounded inside a family or type is traceable in both audits and does not require editing typeMark',()=>{
  const scope=stamp([opening(1,'FM1122甲'),opening(2,'M1022'),opening(3,'C1224')]);
  const rows=[{id:10,kind:'door',typeMark:'M801',familyName:'自建_钢质门_FM1122甲_居中',typeName:'类型 1'},
    {id:11,kind:'door',typeName:'Ｍ１０２２ 1000×2200'},
    {id:12,kind:'window',familyName:'窗_C1224_测试',typeName:'C1224'}];
  const result=compare(scope,rows);
  assert.equal(result.readyForIssue,true);
  assert.deepEqual(result.matched.map(r=>r.elementIds),[[10],[11],[12]]);
  assert.equal(result.matched[0].matchSources.familyName,1);
  assert.equal(rows[0].typeMark,'M801');
  assert.equal(buildBoqScopeComparison(boq(rows),scope).status,'match');
  for(const name of ['门_FM1122乙','门_GFM1122甲','门_FM1122甲-A','门_FM1122甲加长','门_XFM1122甲']) {
    const variants=[{...rows[0],familyName:name},...rows.slice(1)];
    assert.equal(compare(scope,variants).readyForIssue,false,name);
    assert.notEqual(buildBoqScopeComparison(boq(variants),scope).status,'match',name);
  }
});

test('conflicting codes, types, incomplete level evidence or overlapping scopes cannot spend the same instance twice',()=>{
  const item=opening(1,'M1022');
  const row={id:11,kind:'door',typeMark:'M1022'};
  for(const [items,rows] of [
    [[item,opening(2,'M1122')],[{...row,mark:'M1122'}]],
    [[item],[{...row,familyName:'样例_M1122_左开'}]],
    [[item],[{...row,kind:'window'}]],
    [[item,opening(2,'M1022')],[row]],
    [[item,opening(2,'M1022',1,'一层')],[{...row,levelId:1}]],
    [[opening(1,'M1022',1,'1F')],[row]],
    [[opening(1,'M1022',1,'1F')],[{...row,levelId:2}]]
  ]) {
    const scope=stamp(items);
    assert.equal(compare(scope,rows).readyForIssue,false,JSON.stringify(rows));
    assert.notEqual(buildBoqScopeComparison(boq(rows),scope).status,'match');
  }
});

test('one code on two non-overlapping floors is reconciled separately and survives CSV/workbook projection',()=>{
  const scope=stamp([opening(1,'M1022',1,'1F'),opening(2,'M1022',1,'2F')]);
  const rows=[{id:10,kind:'door',typeMark:'M1022',levelId:1},{id:11,kind:'door',typeMark:'M1022',levelId:2}];
  assert.equal(compare(scope,rows).readyForIssue,true);
  const applied=buildBoqScopeComparison(boq(rows),scope);
  assert.equal(applied.status,'match');
  assert.deepEqual(applied.rows.map(r=>[r.floorKey,r.actualCount]),[['1F',1],['2F',1]]);
  const sheet=buildBoqSheets({summaryRows:[],totals:{},byLevel:[],byDiscipline:[]},null,{scopeComparison:applied})
    .find(s=>s.name==='CAD应建实建对账');
  assert.ok(sheet.rows[1].includes('1F'));
  assert.ok(sheet.rows[2].includes('2F'));
  rows[1].levelId=1;
  assert.equal(compare(scope,rows).readyForIssue,false);
  assert.deepEqual(buildBoqScopeComparison(boq(rows),scope).rows.map(r=>r.difference),[1,-1]);
});

const cell=(h,v,x,y)=>({t:'TEXT',h,v,p:[x,y]});
test('a surveyed frame keeps its own elevation handle and cannot borrow a note from another frame',async()=>{
  const frame={id:'A',floorKey:'2F',boundsMm:{minXMm:0,minYMm:0,maxXMm:10000,maxYMm:8000},
    elevationMm:5100,elevationHandle:'AB'};
  const read=async f=>(await extractCadSemantics({scopeOptions:{coordinateFrame,frames:[f]},primitives:[
    cell('A0','二层平面图',0,0),cell('AB','+5.100',100,200),
    {...cell('A1','值班室',22,46),l:'ROOM-NAME'},cell('CC','+5.100',10400,200)]})).expectedScopeLedger;
  const ledger=await read(frame);
  const level=ledger.items.find(x=>x.kind==='level');
  assert.equal(level.elevationMm,5100);
  assert.ok(level.cadHandles.includes('AB'));
  for (const changes of [{elevationHandle:'CC'},{floorKey:'3F'},{elevationMm:undefined},
    {elevationMm:4300},{elevationHandle:'A1'}]) {
    const other=await read({...frame,...changes});
    assert.ok(other.unverified.some(r=>r.code==='frame_elevation_unverified'));
  }
});
const schedule=async (second='1',more=[])=>{
  const {expectedScopeLedger}=await extractCadSemantics({scopeOptions:{coordinateFrame},primitives:[
    cell('A1','门窗表',0,1000),cell('A2','门窗编号',0,0),cell('A3','一层',2400,0),
    cell('A4','2F',2900,0),cell('A5','合计',3400,0),cell('A6','FM1022甲',0,-500),
    cell('A7','2',2400,-500),cell('A8',second,2900,-500),cell('A9','3',3400,-500),...more]});
  return expectedScopeLedger;
};
test('floor cells carry their own CAD evidence; a correct grand total cannot hide a misplaced door',async()=>{
  assert.equal(classifyOpeningCode('FM1022甲').fireRating,'甲级');
  assert.equal(classifyOpeningCode('GFM1118乙').fireRating,'乙级');
  assert.equal(classifyOpeningCode('BM0722').category,'door');
  assert.equal(classifyOpeningCode('ZM1122').category,'door');
  const scope=await schedule();
  const expected=scope.items.find(x=>x.kind==='opening');
  assert.equal(expected.quantity,3);
  assert.equal(expected.status,'confirmed');
  assert.deepEqual(expected.floorQuantities.map(q=>[q.floorKey,q.quantity,q.quantityHandle]),[['1F',2,'A7'],['2F',1,'A8']]);
  const rows=[1,1,2].map((levelId,i)=>({id:i+10,kind:'door',levelId,typeMark:'FM1022甲'}));
  assert.equal(compare(scope,rows).readyForIssue,true);
  assert.equal(buildBoqScopeComparison(boq(rows),scope).status,'match');
  rows[2].levelId=1;
  const mismatch=compare(scope,rows).unresolvedOmissions[0];
  assert.equal(mismatch.reason,'opening_floor_count_mismatch');
  assert.deepEqual(mismatch.floorCounts.map(f=>f.difference),[1,-1]);
  assert.equal(buildBoqScopeComparison(boq(rows),scope).status,'mismatch');
  for (const bad of [await schedule('2'),await schedule(''),await schedule('1',[cell('B1','3',3400,-500)])])
    assert.equal(compare(bad,rows).readyForIssue,false);
});
