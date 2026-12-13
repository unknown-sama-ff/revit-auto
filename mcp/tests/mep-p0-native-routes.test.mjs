import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import {validateOperations,validateSprinklerDeferral} from '../workflows.mjs';

test('sprinkler deferral never applies to default plans, mismatched owners or arbitrary split coordinates',()=>{
  const cut={xMm:2,yMm:3,zMm:5},end={xMm:5,yMm:9,zMm:1};
  const c=point=>({domain:'DomainPiping',shape:'Round',toleranceMm:0.1,point:{...point}});
  const ops=Array.from({length:13},()=>({}));
  ops[0]={operationType:'break_mep_curve',elementId:12,id:'split',breakPoint:cut};
  ops[1]={operationType:'create_pipe',id:'arm'};
  ops[5]={operationType:'create_pipe',id:'drop',end};
  ops[6]={operationType:'create_family_instance',id:'head'};
  ops[7]={operationType:'create_fitting',fittingType:'tee',firstElementId:12,secondElementId:'@split',thirdElementId:'@arm',
    firstConnector:c(cut),secondConnector:c(cut),thirdConnector:c(cut)};
  ops[12]={operationType:'connect_elements',firstElementId:'@drop',secondElementId:'@head',firstConnector:c(end),secondConnector:c(end)};
  const gate={sourcePipeId:12,sprinklerProbeOnly:true};
  for(const other of [undefined,false,true,{anchorElementIds:[12,13]}])assert.equal(validateSprinklerDeferral(ops,other),false);
  assert.equal(validateSprinklerDeferral(ops,gate),true);
  assert.throws(()=>validateSprinklerDeferral(ops,{...gate,sprinklerProbeOnly:false}),/exact reviewed/);
  assert.throws(()=>validateSprinklerDeferral(ops,{...gate,sourcePipeId:13}),/exact reviewed/);
  for(const [index,side] of [[7,'first'],[7,'second'],[7,'third'],[12,'second']]){
    const changed=structuredClone(ops);
    changed[index][side+'Connector'].point.xMm+=0.01;
    assert.throws(()=>validateSprinklerDeferral(changed,gate),/exact reviewed/);
  }
});

test('under-duct sprinkler first article is isolated, scope-pinned and must roll back even after a successful check',async()=>{
  const read=path=>fs.readFile(new URL(path,import.meta.url),'utf8');
  const [native,router,schema]=await Promise.all([read('../../v27/MepRouteTransactionGate.cs'),read('../../v27/RevitCommandRouter.cs'),read('../revit-custom.mjs')]);
  assert.match(schema,/sprinklerProbeOnly:z\.literal\(true\)/);
  const probe=native.slice(native.indexOf('private static Snapshot ReadSprinklerProbe'),native.indexOf('internal sealed record TrayRegistration'));
  for(const check of ['ops.Count!=13','MEPSystemClassification.FireProtectWet','OST_Sprinklers','ProbeOuterSeal','Peers(c).SequenceEqual(old.Peers)','MepCoordinationExecutionGuard.Verify','sprinkler_probe_unreviewed_delta','sprinkler_probe_passed_rollback_required'])
    assert.ok(probe.includes(check),check);
  assert.doesNotMatch(probe,/\.Assimilate\(|\.Commit\(|\.Save\(|\.Delete\(/);
  assert.match(native,/if\(s\.Probe is \{\} test\)return VerifySprinklerProbe/);
  assert.match(probe,/if\(test\.CommitReviewed\)[\s\S]*?modified\.ToHashSet\(\)\.SetEquals\(test\.Audit\.Keys\)/);
  assert.match(probe,/!Wave2SprinklerRules\.HasReviewedWitnessOwners\(system.Id,owners,currentOwners\[id\]/);
  assert.match(probe,/NativeOpaqueFingerprint\(candidate\)[\s\S]*?housekeeping\.Add/);
  assert.match(probe,/if\(!SameWitness\(id\)\)return true;[\s\S]*?StableHousekeeping\(seal,NativeOpaqueFingerprint\(el\)/);
  assert.match(probe,/internal_categoryless_metadata=test\.Housekeeping/);
  assert.match(probe,/new ElementIdSetFilter\(nativeWitnessIds\)[\s\S]*?native.UniqueId==system.Identity[\s\S]*?native.GetDependentElements\(exactWitnesses\)[\s\S]*?child!=native.Id/);
  const rule=await read('../../v27/Wave2SprinklerRules.cs');
  assert.match(rule,/before.Count > 0 && before.SequenceEqual\(after\)/);
  assert.match(probe,/throw new BridgeException\("sprinkler_probe_passed_rollback_required"/);
  assert.match(router,/MepRouteTransactionGate\.Verify\([\s\S]*?group\.Assimilate\(\)[\s\S]*?group\.RollBack\(\)[\s\S]*?rolledBack = group\.GetStatus\(\) == TransactionStatus\.RolledBack/);
});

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

test('cold-route native fitting insulation stays in collision and clearance scope',async()=>{
  const read=p=>fs.readFile(new URL(p,import.meta.url),'utf8');
  const [route,quality]=await Promise.all([read('../../v27/DomesticColdRouteGuard.cs'),read('../../v27/MepCoordinationExecutionGuard.cs')]);
  assert.match(route,/nativeAdded[\s\S]*?GetInsulationIds\(d,i.HostElementId\)\.Contains\(i.Id\)/);
  assert.match(route,/Verify\(d, freshRouteIds\.Concat\(ownedWraps\)[\s\S]*?verifiedPipeFittingWrapIds:fittingWraps/);
  assert.match(quality,/verifiedPipeFittingWrapIds\?\.Contains\(id.Value\)!=true[\s\S]*?!ids.Contains\(insulationHost\)[\s\S]*?OST_PipeFitting[\s\S]*?!InsulationLiningBase.GetInsulationIds\(doc,insulationHost\)\.Contains\(id\)/);
  assert.match(quality,/other.Id==insulationHost[\s\S]*?hard_collision:[\s\S]*?clearance_below_limit:/);
});
