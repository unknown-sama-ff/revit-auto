import test from 'node:test';
import assert from 'node:assert/strict';
import { reviewDeliveryWave } from '../mep-delivery-wave-review.mjs';
const base={port:'12:0',kind:'sprinkler_riser',liveOpenVerified:true,cadRef:'DWG-8A',topologyVerified:true,existingTerminalAbsent:true,systemVerified:true,completeSolidCheck:true,nonRegisteredClashes:0,netClearanceMm:2200};
const run=(...rows)=>reviewDeliveryWave({kind:'terminal',rows});
test('verified sprinkler reaches review-ready at exact floor threshold',()=>assert.deepEqual(run(base).ready,[{port:'12:0',kind:'sprinkler_riser',cadRef:'DWG-8A'}]));
test('blocks duplicate tips and existing or unverified terminal',()=>{
 assert.deepEqual(run(base,base).holds.map(r=>r.cause),['duplicate_port','duplicate_port']);
 assert.equal(run({...base,existingTerminalAbsent:false}).holds[0].cause,'sprinkler_duplicate_or_unknown');
});
test('blocks cap without positive terminal evidence and blocks unresolved headroom',()=>{
 assert.equal(run({...base,kind:'duct_cap'}).holds[0].cause,'end_cap_role_unproved');
 assert.equal(run({...base,netClearanceMm:2199.99}).holds[0].cause,'headroom_not_cleared');
});
test('does not equate an unpaired opening with a building or zone boundary',()=>{
 assert.equal(run({...base,kind:'tower_riser_boundary'}).holds[0].cause,'boundary_destination_unproved');
 assert.equal(run({...base,kind:'east_zone_boundary',destinationVerified:true}).boundaries.length,1);
});

import { validateOperations } from '../workflows.mjs';
test('native duct cap requires a precise connector and CAD closure witness',()=>{
 const cap={operationType:'place_duct_end_cap',elementId:21,portIndex:0,symbolId:22,cadTerminalRef:'CAB-17'};
 assert.doesNotThrow(()=>validateOperations([cap]));
 assert.throws(()=>validateOperations([{...cap,cadTerminalRef:'  '}]));
 assert.throws(()=>validateOperations([{...cap,portIndex:-1}]));
});
