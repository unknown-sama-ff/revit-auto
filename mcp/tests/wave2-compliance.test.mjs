import test from 'node:test';
import assert from 'node:assert/strict';
import {auditWave2,validateWave2,wave2Feature,validateWave2HeatmapView} from '../wave2-compliance.mjs';
const pin={documentIdentity:'synthetic',expectedRevision:0};
const grid={...pin,kind:'heatmap',points:[{xMm:-500,yMm:500}],minZMm:-7000,floorSearchTopZMm:-4000,maxZMm:0};
const reject=x=>assert.throws(()=>validateWave2(x),{code:'invalid_wave2_compliance'});
test('wave 2 read dispatch requires exact revision and published native feature',async()=>{
 const calls=[];await auditWave2(grid,(...a)=>calls.push(a));
 assert.deepEqual(calls,[['revit.coordination.wave2_audit',grid,undefined,{requiredFeatures:[wave2Feature]}]]);
 reject({...grid,expectedRevision:undefined});
});
test('wave 2 rejects misaligned tiles, duplicated samples and unbounded heights',()=>{
 reject({...grid,points:[{xMm:0,yMm:500}]});
 reject({...grid,points:[...grid.points,...grid.points]});
 reject({...grid,maxZMm:40000});
 assert.equal(validateWave2({...grid,sampleKind:'reference',points:[{xMm:2,yMm:0,obstructionId:42}]}).points[0].obstructionId,42);
});
test('wave 2 cannot be turned into a write or override the native UI mode',()=>{
 const space={...pin,kind:'space',check:'panel',elementIds:[1,2]};
 reject({...space,allowWrite:true});reject({...space,mode:'coordination'});reject({...space,hinge:'left'});
 reject({...space,elementIds:[2,2]});
 assert.deepEqual(validateWave2(space),space);
});
test('wave 2 flow limit is anchored to distinct systems and explicit source',()=>{
 const flow={...pin,kind:'flow',elementIds:[1],velocityLimits:[{systemTypeId:2,maxMps:7,source:'synthetic design limit'}]};
 assert.deepEqual(validateWave2(flow),flow);
 reject({...flow,velocityLimits:[...flow.velocityLimits,...flow.velocityLimits]});
 reject({...flow,velocityLimits:[{systemTypeId:2,maxMps:7}]});
});

test('wave 2 native report accepts runs but rejects shared cells and unpinned sources',()=>{
 const op={operationType:'create_coordination_heatmap_view',name:'example',sourceRevision:0,rows:[{xMm:500,yMm:500,cells:2,band:'green'}]};
 assert.deepEqual(validateWave2HeatmapView(op),op);
 assert.throws(()=>validateWave2HeatmapView({...op,rows:[...op.rows,{xMm:1500,yMm:500,cells:1,band:'red'}]}),{code:'invalid_wave2_compliance'});
 assert.throws(()=>validateWave2HeatmapView({...op,sourceRevision:-1}),{code:'invalid_wave2_compliance'});
});
test('sprinkler diameter assumptions are bounded, opt-in and only apply to fitting flange checks',()=>{
 const a={...pin,kind:'space',check:'flange',elementIds:[1],sprinklerAssumptionSystemTypeIds:[11,22]};
 assert.deepEqual(validateWave2(a),a);
 reject({...a,check:'wall'});reject({...a,kind:'flow'});
 for(const ids of [[],[0],[11,11],Array.from({length:33},(_,i)=>i+1)])reject({...a,sprinklerAssumptionSystemTypeIds:ids});
});
