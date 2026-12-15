import {test} from 'node:test';
import assert from 'node:assert/strict';
import {preflightRouting} from '../coordination-routing.mjs';

const base={moving:{id:'tray',kind:'tray',locked:false},startMm:[0,0,2800],
  lengthMm:9000,widthMm:300,heightMm:100,floorMm:0,ceilingMm:3600,lateralMinMm:-1200,lateralMaxMm:1200,
  clearanceMm:25,minStraightMm:60,takeoutMm:40,maxOffsetMm:1100,fittingAllowanceMm:10,
  supports:[{id:'support',stationMm:4500,canRelocate:true,bottomDropMm:20}],
  obstacles:[{id:'duct',kind:'duct',minMm:[4000,-500,2650],maxMm:[5000,500,2950]}]};
const reply={status:'candidate',readOnly:true,writeAuthorized:false,nativeRecheckRequired:true,
  supportAnchorAndSolidRecheckRequired:true,angle:90,headroomMm:2740,issues:[],
  pathMm:[[0,0,2800],[3874,0,2800],[3874,0,3056],[5126,0,3056],[5126,0,2800],[9000,0,2800]],
  clearLengthsMm:[3834,176,1172,176,3834],supportMoves:[{id:'support',fromMm:[4500,0,2800],toMm:[4500,0,3056]}]};

test('coordination routing delegates exactly once with support moves conditional on native recheck',async()=>{
  let count=0;
  assert.deepEqual(await preflightRouting(base,async input=>{count++; assert.deepEqual(input,base); return reply;}),reply);
  assert.equal(count,1);
});
test('routing rejects missing/invalid stock, footprint, corridor, locks, or priority before transport',async()=>{
  let calls=0;
  for(const patch of [{takeoutMm:0},{fittingAllowanceMm:undefined},{clearanceMm:-1},{ceilingMm:NaN},
    {angles:[45,45]},{angles:[60]},{priority:['tray','tray','branch','gravity','duct']},{floorMm:3600},
    {startMm:[1,0,100]},{moving:{id:'tray',kind:'tray'}},{supports:undefined},{obstacles:[]},
    {supports:[{...base.supports[0],stationMm:9100}]},{supports:[{...base.supports[0],id:'DUCT'}]},
    {obstacles:[{...base.obstacles[0],minMm:[6000,0,0]}]},{enableCoordination:true}]){
    await assert.rejects(preflightRouting({...base,...patch},()=>{calls++;return reply;}));
  }
  assert.equal(calls,0);
});
test('blocked proposals preserve code, blocker ID and coordinates without write intents',async()=>{
  const blocked={...reply,status:'review',pathMm:[],angle:null,headroomMm:null,supportMoves:[],
    supportAnchorAndSolidRecheckRequired:false,clearLengthsMm:[],issues:[{code:'soffit',id:'tray',atMm:[3800,0,3450]}]};
  assert.deepEqual(await preflightRouting(base,async()=>blocked),blocked);
});
test('routing fails closed on incomplete, unsafe or replayable proposal evidence',async()=>{
  for(const patch of [{readOnly:false},{writeAuthorized:true},{nativeRecheckRequired:false},
    {headroomMm:2199.9},{supportAnchorAndSolidRecheckRequired:false},{angle:60},{pathMm:[]},
    {status:'review',issues:[]},{clearLengthsMm:[100,59,500,90,100]}]){
    await assert.rejects(preflightRouting(base,async()=>({...reply,...patch})));
  }
});
