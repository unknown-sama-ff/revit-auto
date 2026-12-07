import test from 'node:test';
import assert from 'node:assert/strict';
import {planRoofFraming,planHorizontalFraming} from '../framing-layout.mjs';
const point = (xMm,yMm,zMm)=>({xMm,yMm,zMm});
const end = (stationMm,fromRidgeMm,seat)=>({stationMm,fromRidgeMm,seat});
const roof=members=>({origin:point(100,200,10000),azimuthDeg:90,startStationMm:0,endStationMm:4000,
  planes:[{side:'positive',runMm:3000,risePerRun:.05,ridgeClearanceMm:100},
    {side:'negative',runMm:4000,risePerRun:.125,ridgeClearanceMm:100}],members});
test('rotated double slopes emit bearings and orientation for purlins, ties and braces',()=>{
  const actual=planRoofFraming(roof([
    {key:'P',kind:'purlin',side:'positive',start:end(0,300,point(-200,200,9985)),end:end(4000,300,point(-200,4200,9985)),crossHalfEnvelopeMm:30},
    {key:'T',kind:'tie',side:'negative',start:end(500,200,point(300,700,9975)),end:end(500,2000,point(2100,700,9750)),crossHalfEnvelopeMm:15},
    {key:'B',kind:'brace',side:'negative',start:end(1000,200,point(300,1200,9975)),end:end(3000,2000,point(2100,3200,9750)),crossHalfEnvelopeMm:15}
  ]));
  assert.equal(actual.accepted.length,3);
  assert.equal(actual.accepted[0].ridgeClearanceMm,270);
  assert.ok(Math.abs(actual.accepted[0].normalRollDeg+Math.atan(.05)*180/Math.PI)<1e-8);
  assert.ok(Math.abs(actual.accepted[1].normalRollDeg)<1e-8);
  assert.ok(actual.accepted[2].axis.z<0);
  for(const {roofNormal:n,axis:a} of actual.accepted) assert.ok(Math.abs(n.x*a.x+n.y*a.y+n.z*a.z)<1e-12);
});
test('roof detects ridge intrusion, slope bearing errors and missing native evidence',()=>{
  const member={key:'P',kind:'purlin',side:'positive',start:end(0,110,point(-10,200,9994.5)),end:end(4000,110,point(-10,4200,9995)),crossHalfEnvelopeMm:30};
  const actual=planRoofFraming(roof([member,{...member,key:'M',end:end(4000,110)}]));
  assert.deepEqual(actual.rejected[0].reasons,['ridge_clearance_violation','bearing_contact_exceeds_0_1_mm']);
  assert.ok(actual.rejected[1].reasons.includes('bearing_evidence_missing'));
  assert.throws(()=>planRoofFraming(roof([{...member,crossHalfEnvelopeMm:-1}])),RangeError);
});
const facade=members=>({origin:point(10,20,30),azimuthDeg:90,startStationMm:0,endStationMm:1000,members,
  openings:[{key:'door',fromMm:200,toMm:450,bottomMm:0,topMm:2000,clearanceMm:5},{key:'window',fromMm:440,toMm:600,bottomMm:800,topMm:1800}],
  cornerPosts:[{key:'post',fromMm:900,toMm:1050,bottomMm:0,topMm:3000,clearanceMm:2}]});
test('facade subtracts merged openings and corner sections only where vertical envelopes overlap',()=>{
  const rows=planHorizontalFraming(facade([
    {key:'G',kind:'girt',elevationMm:1990,halfHeightMm:20,lateralOffsetMm:30},
    {key:'R',kind:'ring_beam',elevationMm:1000,halfHeightMm:50,minimumSegmentMm:250},
    {key:'U',kind:'girt',elevationMm:3010,halfHeightMm:5}])).results;
  assert.deepEqual(rows[0].segments.map(x=>[x.fromMm,x.toMm]),[[0,195],[455,898]]);
  assert.deepEqual(rows[0].segments[0].start,point(-20,20.000000000000004,1990));
  assert.deepEqual(rows[1].segments.map(x=>[x.fromMm,x.toMm]),[[600,898]]);
  assert.deepEqual(rows[1].shortSegments,[{fromMm:0,toMm:195,lengthMm:195}]);
  assert.equal(rows[2].segments[0].toMm,1000);
  assert.throws(()=>planHorizontalFraming({...facade([]),extra:true}),/Invalid facade/);
});
