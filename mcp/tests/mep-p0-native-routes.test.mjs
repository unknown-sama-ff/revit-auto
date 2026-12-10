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
test('atomic route gate verifies implicit fittings and refuses unidentified derived changes',async()=>{
  const native=await fs.readFile(new URL('../../v27/MepRouteTransactionGate.cs',import.meta.url),'utf8');
  assert.match(native,/derivedAdded\.IntersectWith\(reached\)/);
  assert.match(native,/p\.Length==1 && \(proposed\.Contains\(p\[0\]\.Item1\)\|\|approvedAnchors\.Contains\(p\[0\]\)\)/);
  assert.match(native,/fresh\.UnionWith\(derivedAdded\)[\s\S]+MepCoordinationExecutionGuard\.Verify\(d,fresh/);
  assert.match(native,/v\.ViewType==ViewType\.SystemBrowser/);
  assert.match(native,/before==Fingerprint\(v\)/);
  assert.match(native,/unexpectedAdded=badAdded\.Select\(Info\).*unexpectedModified=badModified\.Select\(Info\)/);
});
test('opaque dependent effects require same native ownership and immutable public fingerprint', async()=>{
  const native=await fs.readFile(new URL('../../v27/MepRouteTransactionGate.cs',import.meta.url),'utf8');
  assert.match(native,/root\.GetDependentElements\(null\)/);
  assert.match(native,/e\.GetType\(\)!=typeof\(Element\).*e\.Category is not null/);
  assert.match(native,/GetEntitySchemaGuids\(\)\.Count!=0/);
  assert.doesNotMatch(native,/\b(e|raw|root)\.Parameters\b|\.StorageType\b/);
  assert.match(native,/e\.LevelId!=ElementId\.InvalidElementId/);
  assert.match(native,/physical\?\.Any\(\)==true/);
  assert.match(native,/e\.UniqueId,e\.Name, workset=e\.WorksetId\.IntegerValue/);
  assert.match(native,/before\.Fingerprint==after\.Fingerprint&&before\.Owners\.SequenceEqual\(after\.Owners\)/);
  assert.match(native,/includeBranch && c\.ConnectorType==ConnectorType\.Curve/);
  assert.match(native,/PhysicalPorts\(element,true\);[\s\S]+ports\.Any\(q=>Peers\(q\)\.Length!=1\)/);
});
test('guarded wet junction preserves exact system membership and proof-scopes center lines',async()=>{
  const native=await fs.readFile(new URL('../../v27/MepRouteTransactionGate.cs',import.meta.url),'utf8');
  assert.match(native,/PipeCenterDependents\(d,removed\)/);
  assert.match(native,/reviewed\.Systems\.SelectMany\(x=>x\.Members\)\.Except\(s\.Removed\)\.Concat\(fresh\)/);
  assert.match(native,/expected\.SetEquals\(wetAfter\.Members\)/);
  assert.match(native,/WetNeighborFingerprint\(element\)!=seal/);
  assert.match(native,/Unexpected native route effects; the group will roll back/);
});
test('native route systems require original typed service and include network, terminal and base membership',async()=>{
  const native=await fs.readFile(new URL('../../v27/MepRouteTransactionGate.cs',import.meta.url),'utf8');
  assert.match(native,/m\.DuctNetwork,s\.DuctSystemTypes/);
  assert.match(native,/p\.PipingNetwork,s\.PipeSystemTypes/);
  assert.match(native,/allowedType\.Contains\(system\.GetTypeId\(\)\.Value\)/);
  assert.match(native,/runs\.Concat\(system\.Elements[\s\S]+\.Concat\(system\.BaseEquipment/);
  assert.match(native,/members\.All\(x=>scope\.Contains\(x\.Id\.Value\)\)/);
  assert.match(native,/unexpectedDeleted\.Length!=0/);
});
