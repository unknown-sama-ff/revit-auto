import test from 'node:test';
import assert from 'node:assert/strict';
import {planTrayAdaptiveAngle,trayAdaptiveAngles} from '../mep-tray-adaptive-angle.mjs';
const m=(angleDegrees,n,extra={})=>({angleDegrees,profileKey:'tray:300x100/type:A/material:B',nativeVerified:true,evidenceRef:'fixture:measured',
 knees:Array.from({length:4},()=>({beforeMm:n,afterMm:n})),...extra});
const base={profileKey:m(45,0).profileKey,stockStartMm:0,stockEndMm:2500,obstacleStartMm:1150,obstacleEndMm:1300,offsetZMm:160,clearanceMm:2400};
test('mixed standard angles are evaluated using each measured four-knee profile',()=>{
 assert.deepEqual(trayAdaptiveAngles,[45,30,22.5,15]);
 const r=planTrayAdaptiveAngle({...base,measurements:[m(45,100),m(30,100),m(22.5,100),m(15,100)]});
 assert.deepEqual(r.candidates.map(x=>x.angleDegrees),[30,22.5,15]);
 assert(r.candidates.every(c=>c.straightStockMm.every(s=>s>=50)&&c.corridorStatus==='native_route_validation_required'));
 assert.equal(r.rejected[0].reason,'insufficient_ramp_stock');
});
test('nearby obstacle and shortest stock reject shallow angle before native write',()=>{
 const r=planTrayAdaptiveAngle({...base,stockEndMm:1700,measurements:[m(45,20),m(15,20)]});
 assert.deepEqual(r.candidates.map(x=>x.angleDegrees),[45]);
 assert(r.rejected.some(x=>x.angleDegrees===15&&x.reason==='insufficient_axial_stock'&&x.missingAfterMm>0));
});
test('other profile, duplicate, inferred or invalid takeout never count as native evidence',()=>{
 const r=planTrayAdaptiveAngle({...base,measurements:[m(45,20,{profileKey:'different'}),m(30,20),m(30,20),m(22.5,20,{nativeVerified:false}),m(15,-1)]});
 assert.equal(r.candidates.length,0);assert.equal(r.rejected.length,4);
 assert.equal(planTrayAdaptiveAngle({...base,clearanceMm:2199}).rejected[0].reason,'invalid_adaptive_angle_input');
});
