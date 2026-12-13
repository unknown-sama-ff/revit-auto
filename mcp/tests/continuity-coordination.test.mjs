import test from 'node:test';
import assert from 'node:assert/strict';
import {runContinuityReview} from '../continuity-coordination.mjs';
const fake=mode=>async(m)=>{assert.equal(m,'revit.context.get');return {active:true,document:{identity:'d',revision:2},coordinationMode:{mode}};};
const request={documentIdentity:'d',expectedRevision:2,trace:{origin:{point:[0,0],service:'cold',pressureZone:'high'},edges:[]}};
test('rejects disabled detailed coordination and stale model pins',async()=>{
 await assert.rejects(runContinuityReview(request,fake('as_drawn')),{code:'coordination_required'});
 await assert.rejects(runContinuityReview({...request,expectedRevision:1},fake('coordination')),{code:'invalid_document_read_pin'});
});
test('trace consults only active context and cannot authorize a write',async()=>{
 const r=await runContinuityReview(request,fake('coordination'));
 assert.equal(r.writeAuthorized,false);assert.equal(r.readOnly,true);
 await assert.rejects(runContinuityReview({...request,routing:{}},fake('coordination')),{code:'invalid_continuity_request'});
});
