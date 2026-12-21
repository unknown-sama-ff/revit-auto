import test from 'node:test';
import assert from 'node:assert/strict';
import { extractCadSemantics } from '../cad-semantic-extractor.mjs';
import { analyzeCadCompletenessDiff } from '../cad-completeness-diff.mjs';
import { buildExpectedScopeLedger, ledgerDigest, scopeFloorKey } from '../cad-expected-scope.mjs';

const point=(xMm,yMm)=>({xMm,yMm});
const coordinateFrame='revit-internal-mm';
const rectangle=(width=8000,height=6000)=>[point(0,0),point(width,0),point(width,height),point(0,height)];
const outline=(h,l,w=8000)=>({t:'LWPOLYLINE',h,l,c:true,pts:rectangle(w).map(({xMm,yMm})=>[xMm,yMm])});
const text=(h,v,x=0,y=0,l='TEXT')=>({t:'TEXT',h,l,v,p:[x,y]});
const source=(name,...rows)=>rows.map(r=>({...r,__src:name}));
const ledger=async(primitives,opt={})=>(await extractCadSemantics({primitives,scopeOptions:{coordinateFrame,...opt}})).expectedScopeLedger;
const native=(scope,overrides={})=>({
  documentIdentity:'a'.repeat(32),documentRevision:5,complete:true,verified:true,coordinateFrame,scopeDigest:scope.scopeDigest,
  levels:[{id:1,name:'1F',elevationMm:0},{id:2,name:'二层',elevationMm:3000},{id:3,name:'RF',elevationMm:6000}],
  walls:[],rooms:[],openings:[],roofs:[],floors:[],columns:[],firstFloorLevelId:1,...overrides
});
const compare=(scope,overrides,exemptions)=>analyzeCadCompletenessDiff({
  expectedScopeLedger:scope,nativeReadback:native(scope,overrides),exemptions});
const roomPlan=[text('A1','二层平面图'),text('A2','Space A',5100,4500,'ROOM-NAME')];
const room={id:8,name:'Space A',levelId:2,xMm:5200,yMm:4500,closed:true,areaM2:13};
const floor=(width,id=10)=>({id,levelId:1,polygons:[{outer:rectangle(width)}],structural:false});
const ground=[text('A1','首层平面图'),outline('A2','FOOTPRINT')];
const exemption=item=>({scopeId:item.scopeId,cadHandles:item.cadHandles,coordinates:item.coordinates,
  reasonCategory:'open_space',evidence:'Plan identifies a permanently open passage.'});

test('scope inventory retains all sheets and plan levels, including small elevated and pitched areas',async()=>{
  const list=await ledger([
    ...source('plan',...ground),...source('level',...roomPlan),
    ...source('mezz',text('B1','局部夹层平面图'),text('B2','Service','100',50,'ROOM-NAME')),
    ...source('roof',text('12','塔楼坡屋面平面图'),outline('13','ROOF'),{t:'INSERT',h:'16',l:'HIGH-COL',b:'TOWER_COLUMN',p:[1200,700]}),
    ...source('details',text('B4','南立面图'),text('B5','1-1剖面图'),text('B6','门窗表'),text('F3','楼地面做法表')),
    ...source('excluded',text('CE','既有不改造三层平面图'),text('CF','Existing',200,80,'ROOM-NAME'))
  ]);
  assert.deepEqual(list.sheets.map(x=>x.type),['plan','plan','mezzaninePlan','towerPlan','elevation','section','openingSchedule','finishSchedule','plan']);
  assert.ok(list.items.some(x=>x.kind==='slopedRoof' && x.status==='confirmed'));
  assert.ok(list.items.some(x=>x.kind==='highSupport' && x.status==='confirmed'));
  assert.ok(list.items.some(x=>x.floorKey==='MEZZ' && x.status==='ambiguous'));
  assert.ok(list.items.some(x=>x.floorKey==='3F' && x.status==='out_of_scope'));
  assert.deepEqual(list.items.find(x=>x.kind==='room').cadHandles,['A2','A1']);
  assert.equal(scopeFloorKey('地下二层'),'B2');
  assert.equal(scopeFloorKey('Level 02'),'2F');
  assert.equal(scopeFloorKey('十三层'),'13F');
});

test('missing second level and missing or flat substitute for pitched roof are P0 omissions',async()=>{
  const list=await ledger([...source('L',...roomPlan),...source('R',text('C3','坡屋面平面图'),outline('C4','ROOF'))]);
  const builtRoof={id:7,levelId:3,sloped:false,polygons:[{outer:rectangle()}]};
  const bad=compare(list,{levels:[{id:3,name:'RF'}],roofs:[builtRoof]});
  assert.equal(bad.readyForIssue,false);
  assert.ok(bad.unresolvedOmissions.some(x=>x.kind==='level' && x.floorKey==='2F'));
  assert.ok(bad.unresolvedOmissions.some(x=>x.kind==='slopedRoof'));
  assert.ok(bad.unresolvedOmissions.every(x=>x.severity==='P0' && x.code==='unresolvedOmission'));
  assert.equal(compare(list,{rooms:[room],roofs:[{...builtRoof,sloped:true}]}).readyForIssue,true);
});

function pitchedFixture() {
  const outline=rectangle(8400,5900);
  const ridge=[point(2850,2700),point(6350,2700)];
  const facets=[
    [outline[0],outline[1],ridge[1],ridge[0]], [outline[1],outline[2],ridge[1]],
    [outline[2],outline[3],ridge[0],ridge[1]], [outline[3],outline[0],ridge[0]]
  ].map(outer=>({polygon:{outer,holes:[]},minZMm:6800,maxZMm:9100}));
  return {id:18,levelId:3,sloped:true,baseZMm:6650,topZMm:9100,
    minimumTopZMm:6800,maximumTopZMm:9100,elevationEvidence:'native-planar-top-facets',
    polygons:facets.map(f=>f.polygon),facets};
}

async function pitchedLedger(fields={}) {
  const list=await ledger([text('33','坡屋面平面图'),
    {t:'LWPOLYLINE',h:'34',l:'ROOF',c:true,pts:rectangle(8400,5900).map(p=>[p.xMm,p.yMm])}]);
  for(const item of list.items) if(item.kind==='slopedRoof') Object.assign(item,fields);
  return {...list,scopeDigest:ledgerDigest(list)};
}

test('four unequal-slope facets exactly cover CAD roof without confusing floor bounds and roof top',async()=>{
  const roof=pitchedFixture();
  const list=await pitchedLedger({roofElevation:{eaveZMm:6800,ridgeZMm:9101,toleranceMm:2}});
  const result=compare(list,{roofs:[roof]});
  assert.equal(result.readyForIssue,true);
  const match=result.matched.find(x=>x.kind==='slopedRoof');
  assert.deepEqual(match.elementIds,[18]);
  assert.equal(match.minimumTopZMm,6800);
  assert.equal(match.ridgeDeltaMm,-1);
  const oversized={...roof,facets:[{minZMm:6800,maxZMm:9100,polygon:{outer:rectangle(8500,5900)}}]};
  const result2=compare(list,{roofs:[oversized]});
  assert.equal(result2.readyForIssue,false);
  assert.equal(result2.unresolvedOmissions.at(-1).reason,'excess_roof_projection');
});

test('missing facet, internal void, and flat replacement cannot satisfy the CAD roof footprint',async()=>{
  const roof=pitchedFixture(), list=await pitchedLedger();
  const narrowHole=[point(1000,100),point(1100,100),point(1100,200),point(1000,200)];
  const hole={...roof.facets[0].polygon,holes:[narrowHole]};
  for (const facets of [roof.facets.slice(0,3),[{...roof.facets[0],polygon:hole},...roof.facets.slice(1)]]) {
    // The stale full-footprint surrogate in polygons must not mask failed facet coverage.
    const result=compare(list,{roofs:[{...roof,facets,polygons:[{outer:rectangle(8400,5900)}]}]});
    assert.equal(result.readyForIssue,false);
    assert.equal(result.unresolvedOmissions.at(-1).reason,'incomplete_projection');
    assert.ok(result.unresolvedOmissions.at(-1).missingAreaM2>0);
  }
  assert.equal(compare(list,{roofs:[{...roof,sloped:false}]}).readyForIssue,false);
});

test('RF footprint and vertical CAD evidence can match a unique roof without a dedicated level',async()=>{
  const roof=pitchedFixture();
  const list=await pitchedLedger({geometry:{minEaveZ:6800,peakXYZ:[4900,2700,9100]}});
  const override={levels:[{id:3,name:'Roof bearing datum',elevationMm:6650}],roofs:[roof]};
  // The physical roof matches, but the CAD separately required RF level is still absent.
  const row=compare(list,override);
  assert.ok(row.matched.some(x=>x.kind==='slopedRoof'&&x.levelBinding==='cad_footprint_and_roof_elevations'));
  assert.ok(row.unresolvedOmissions.some(x=>x.kind==='level'&&x.reason==='missing_level'));
  const variants=[
    [{...roof,minimumTopZMm:undefined},'unverified_roof_elevations'],
    [{...roof,facets:[]},'unverified_roof_facets'],
    [{...roof,elevationEvidence:undefined},'unverified_roof_elevations'],
    [{...roof,maximumTopZMm:9110},'unverified_roof_elevations'],
    [{...roof,maximumTopZMm:9150,facets:roof.facets.map(f=>({...f,maxZMm:9150}))},'roof_elevation_mismatch'],
  ];
  for (const [candidate,reason] of variants)
    assert.equal(compare(list,{...override,roofs:[candidate]}).unresolvedOmissions.at(-1).reason,reason);
  assert.equal(compare(list,{...override,roofs:[roof,{...roof,id:19}]}).unresolvedOmissions.at(-1).reason,'ambiguous_sloped_roof');
});

test('two disjoint frames register real coordinates; overlapping or unnamed frames cannot be guessed',async()=>{
  const rows=[...roomPlan,text('D1','三层平面图',20000,0),text('D2','Space A',25100,4500,'ROOM-NAME')];
  const frames=[0,20000].map((x,i)=>({id:'F'+i,boundsMm:{minXMm:x,minYMm:0,maxXMm:x+8000,maxYMm:6000},offsetMm:point(-x,0)}));
  const list=await ledger(rows,{frames});
  assert.deepEqual(list.items.filter(x=>x.kind==='room').map(x=>[x.floorKey,x.coordinates]),[
    ['2F',point(5100,4500)],['3F',point(5100,4500)]
  ]);
  assert.ok((await ledger(rows)).items.every(x=>x.status==='ambiguous'));
  assert.ok((await ledger(rows,{frames:[...frames,frames[0]]})).items.some(x=>x.status==='ambiguous'));
  assert.equal(compare(buildExpectedScopeLedger({primitives:roomPlan}),{rooms:[room]}).readyForIssue,false);
});

test('closed rooms require both level and distinct native evidence; unclosed rooms never match',async()=>{
  const scope=await ledger(roomPlan);
  assert.equal(compare(scope,{rooms:[room]}).readyForIssue,true);
  for(const change of [{closed:false},{areaM2:0},{levelId:1},{xMm:9999}])
    assert.equal(compare(scope,{rooms:[{...room,...change}]}).unresolvedOmissionCount,1);
  const repeated=await ledger([...roomPlan,text('A3','Space A',5150,4550,'ROOM-NAME')]);
  assert.equal(compare(repeated,{rooms:[room]}).unresolvedOmissionCount,1);
});

test('exemptions must individually pin the exact evidence, location, scope and basis',async()=>{
  const list=await ledger(roomPlan);
  const expected=exemption(list.items.find(x=>x.kind==='room'));
  const ok=compare(list,{},[expected]);
  assert.equal(ok.readyForIssue,true);
  assert.equal(ok.exempted.length,1);
  for (const patch of [{scopeId:'other'},{cadHandles:['A1']},{evidence:''},{reasonCategory:'other'},{coordinates:point(1,2)}])
    assert.equal(compare(list,{},[{...expected,...patch}]).readyForIssue,false);
  assert.equal(compare(list,{},[expected,expected]).readyForIssue,false);
  assert.equal(compare(list,{rooms:[room]},[expected]).readyForIssue,false);
});

test('net footprint union excludes justified pilotis, duplicate floor halves do not count twice',async()=>{
  const list=await ledger(ground);
  const bad=compare(list,{floors:[floor(4000),floor(4000,12)]});
  assert.equal(bad.unresolvedOmissions[0].coverage,0.5);
  assert.equal(bad.unresolvedOmissions[0].missingAreaM2,24);
  assert.equal(bad.unresolvedOmissions[0].uncoveredBounds[0].minXMm,4000);
  const exclusions=[{kind:'pilotis',basis:'Approved open first level bay.',outer:rectangle(4000).map(p=>point(p.xMm+4000,p.yMm))}];
  assert.equal(compare(list,{floors:[floor(4000)],exclusions}).readyForIssue,true);
  assert.equal(compare(list,{floors:[floor(4000)],exclusions:[{...exclusions[0],basis:''}]}).readyForIssue,false);
  assert.equal(compare(list,{floors:[{...floor(8000),structural:true}]}).readyForIssue,false);
  assert.equal(compare(list,{floors:[floor(8000)]}).readyForIssue,true);
});

test('wall face can be built in segments; missing interior segment remains localised',async()=>{
  const list=await ledger([text('D1','2F PLAN'),{h:'D2',t:'LINE',l:'A-WALL',p1:[500,0],p2:[8000,0]}]);
  const w=(id,startXMm,endXMm)=>({id,levelId:2,startXMm,endXMm,startYMm:100,endYMm:100,thicknessMm:200});
  assert.equal(compare(list,{walls:[w(6,500,4000),w(7,8000,4000)]}).readyForIssue,true);
  const missing=compare(list,{walls:[w(6,500,4000),w(7,8000,4550)]});
  assert.deepEqual(missing.unresolvedOmissions[0].gapStart,point(4000,0));
});

test('schedule quantity uses row and numeric cell handles, not a generic nearby door',async()=>{
  const list=await ledger([text('E1','门窗表',0,6000),text('E2','门窗编号',0,5000),text('E3','数量',3500,5000),
    text('E4','M1021',0,4400),text('E5','2',3500,4400)]);
  const opening=list.items.find(x=>x.kind==='opening');
  assert.equal(opening.quantity,2);
  assert.deepEqual(opening.cadHandles,['E4','E5']);
  const one={id:10,typeMark:'M1021'};
  assert.equal(compare(list,{openings:[one]}).unresolvedOmissions[0].actual,1);
  assert.equal(compare(list,{openings:[one,{id:11,typeName:'M1021'}]}).readyForIssue,true);
});

test('an unreadable schedule or a section-only tower cannot disappear behind a complete plan',async()=>{
  const list=await ledger([...source('plan',...roomPlan),...source('section',text('A9','塔楼坡屋面剖面图')),
    ...source('table',text('BA','门窗表'))]);
  const result=compare(list,{rooms:[room]});
  assert.equal(result.readyForIssue,false);
  assert.ok(result.unverified.some(x=>x.code==='schedule_unreadable'));
  assert.deepEqual(result.unresolvedOmissions.map(x=>x.kind).sort(),['highSupport','slopedRoof']);
  assert.ok(!JSON.stringify(result).includes('Space A'));
});

test('empty, edited, unverified, incomplete and mismatched-frame evidence never issues',async()=>{
  const scope=await ledger(roomPlan), good={rooms:[room]};
  assert.equal(compare(await ledger([]),good).readyForIssue,false);
  for (const delta of [{scopeDigest:'1'.repeat(64)},{documentRevision:null},{complete:false},{verified:false},
    {coordinateFrame:'unknown'},{rooms:undefined},{rooms:[room,room]}])
    assert.equal(compare(scope,{...good,...delta}).readyForIssue,false);
  assert.equal(compare({...scope,items:scope.items.slice(0,1)},good).readyForIssue,false);
  assert.equal(compare(JSON.parse(JSON.stringify(scope)),good).readyForIssue,true);
});
