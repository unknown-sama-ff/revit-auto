import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {validateOperations} from '../workflows.mjs';

const elbow = {fittingId:12,segmentSideConnectorId:0,outsideDirection:{x:1,y:0,z:0}};
const normal={operationType:'create_pipe',id:'offset',pipeTypeId:11,systemTypeId:15,
  levelId:4,diameterMm:80,start:{xMm:10,yMm:0,zMm:0},end:{xMm:10,yMm:240,zMm:180}};
const withProof={...normal,elbowTakeoutPreflight:{start:elbow,end:{...elbow,fittingId:13}}};

test('selected native elbow witnesses pin both explicit physical ends',()=>{
  assert.deepEqual(validateOperations([withProof]),[withProof]);
  assert.deepEqual(validateOperations([normal]),[normal]);
  for(const a of [{...elbow,fittingId:'@fitting'}, {...elbow,segmentSideConnectorId:-1},
    {...elbow,outsideDirection:{x:0,y:0,z:0}}, {...elbow,outsideDirection:{x:Infinity,y:0,z:0}},
    {...elbow,outsideDirection:{x:1,y:0,z:0,ignored:9}}])
    assert.throws(()=>validateOperations([{...normal,elbowTakeoutPreflight:{start:a,end:elbow}}]),/elbowTakeoutPreflight/);
  assert.throws(()=>validateOperations([{...normal,elbowTakeoutPreflight:{start:elbow}}]),/elbowTakeoutPreflight/);
});
test('native split rejects sentinel IDs and verifies physical ports before a receipt can be built',async()=>{
  const service=await fs.readFile(new URL('../../v27/MepAdvancedRoutingService.cs',import.meta.url),'utf8');
  const standalone=service.slice(service.indexOf('private static OperationReceipt ExecuteBreakCurve'),service.indexOf('private static (MEPCurve First'));
  assert.match(standalone,/BreakAndVerify\(doc, curveEl, pt\)[\s\S]+verifiedOpenEnds = 2/);
  assert.match(service,/RequireSplitIds\(originalId.Value, newId.Value\)[\s\S]+firstCut\[0\].IsConnected[\s\S]+PhysicalPeerOwners\(c\).SequenceEqual/);
  assert.match(service,/private static OperationReceipt ExecuteInsertInlineAccessory[\s\S]+BreakAndVerify\(doc, curveEl, pt\)/);
});
