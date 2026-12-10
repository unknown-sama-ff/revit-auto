
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {validateOperations} from '../workflows.mjs';
import {mepAuthoringFeatures,validWatchedTrayFittingTypeIds} from '../mep-authoring-input.mjs';
import {callRevit} from '../bridge.mjs';
const ra={operationType:'generate_parametric_family',geometryKind:'autonomous_coordination_device',autonomous:true,
 connectorKind:'none',familyName:'RA_Gen_Coordination',saveRfaPath:'X:\\Sample\\RA_Gen_Coordination.rfa',
 widthMm:120,depthMm:160,heightMm:180,loadIntoProject:false};
test('autonomous family requires bounded independent RFA and correct bridge feature',()=>{
 assert.doesNotThrow(()=>validateOperations([ra]));
 assert.doesNotThrow(()=>validateOperations([{...ra,mountDatum:'wall_back_bottom'}]));
 assert.throws(()=>validateOperations([{...ra,mountDatum:'sideways'}]));
 assert.ok(mepAuthoringFeatures([ra]).includes('autonomous-coordination-family-v1'));
 for(const b of [{autonomous:false},{loadIntoProject:true},{familyName:'Default'},{saveRfaPath:'X:\\..\\RA_Gen_Coordination.rfa'},{diameterMm:20}])
   assert.throws(()=>validateOperations([{...ra,...b}]));
});
const rollback={operationType:'rollback_ai_batch',batchId:'1'.repeat(32)};
test('batch rollback forbids alternate element IDs, grouping and combined plans',async()=>{
 assert.doesNotThrow(()=>validateOperations([rollback]));
 assert.throws(()=>validateOperations([{...rollback,elementId:12}]));
 assert.ok(mepAuthoringFeatures([rollback]).includes('ai-batch-ledger-v1'));
 await assert.rejects(callRevit('revit.plan.create',{operations:[rollback],executionMode:'group_isolated'}),e=>e.code==='operation_requires_atomic');
 await assert.rejects(callRevit('revit.plan.create',{operations:[rollback,rollback]}),e=>e.code==='operation_requires_atomic');
});
test('QA actions are capability gated but do not use model issue elements',()=>{
 assert.deepEqual(mepAuthoringFeatures([{operationType:'place_qa_issue_markers'}]),['qa-coordination-view-v1']);
});


const executorInputs = [
 {operationType:'split_and_offset_mep_run',elementId:5,startDistMm:1000,endDistMm:6500,offsetZMm:-80,minClearanceMm:2220},
 {operationType:'connect_duct_terminal_branch',hostDuctId:15,terminalId:16,terminalConnectorId:0,branchWidthMm:300,branchHeightMm:200,transitionLengthMm:200,minClearanceMm:2200}
];
test('executor operations are discovered, explicit and individually bounded',async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const {native036Features}=await import('../native-036-input.mjs');
 for(const op of executorInputs){
   assert.doesNotThrow(()=>validateOperations([op]));
   for(const change of [{minClearanceMm:2199},{ignoreClash:true}])assert.throws(()=>validateOperations([{...op,...change}]));
 }
 assert.deepEqual(native036Features(executorInputs),['mep-coordination-executors-v1']);
 assert.throws(()=>validateOperations(executorInputs),/standalone atomic/);
 assert.throws(()=>validateOperations([{...executorInputs[0],offsetZMm:-301}]));
 assert.throws(()=>validateOperations([{...executorInputs[0],endDistMm:1030}]));
 assert.throws(()=>validateOperations([{...executorInputs[1],terminalId:15}]));
});
test('bridge rejects mixed, grouped and unpinned coordination writes before transport',async()=>{
 const {callRevit}=await import('../bridge.mjs');
 for(const change of [{executionMode:'group_isolated'},{operations:executorInputs},{expectedRevision:undefined},{documentIdentity:''}])
   await assert.rejects(callRevit('revit.plan.create',{documentIdentity:'synthetic',expectedRevision:0,operations:[executorInputs[0]],...change}),e=>e.code==='unsafe_coordination_execution');
});

test('wall registration is explicit, independently identified and only transferable vertically',async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const valid={...executorInputs[0],wallRegistration:'REG-001',wallLinkId:42,wallElementId:43};
 assert.doesNotThrow(()=>validateOperations([valid]));
 for(const patch of [{wallElementId:undefined},{offsetLateralMm:5},{wallLinkId:0},{wallRegistration:'REG/001'}])
  assert.throws(()=>validateOperations([{...valid,...patch}]));
});

test('bottom aligned reduction requires stock and its own loaded feature',async()=>{
 const {validateOperations}=await import('../workflows.mjs'),{native036Features}=await import('../native-036-input.mjs');
 const op={operationType:'split_and_reduce_duct_run',elementId:5,startDistMm:500,endDistMm:2500,transitionLengthMm:400,widthMm:500,heightMm:250,minClearanceMm:2200};
 assert.doesNotThrow(()=>validateOperations([op]));
 assert.throws(()=>validateOperations([{...op,endDistMm:1000}]));
 assert.deepEqual(native036Features([op]),['mep-bottom-aligned-duct-reduction-v1']);
});
test('coordination devices require singleton groups and explicit wall evidence',async()=>{
 const {validateOperations}=await import('../workflows.mjs'),{callRevit}=await import('../bridge.mjs');
 const op={operationType:'create_family_instance',symbolId:5,levelId:6,point:{xMm:1,yMm:2,zMm:3},coordinationDeviceKind:'wall',coordinationHost:{linkInstanceId:4,linkedWallId:9},parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault'}};
 assert.doesNotThrow(()=>validateOperations([op]));
 assert.throws(()=>validateOperations([{...op,coordinationHost:{linkInstanceId:4}}]));
 await assert.rejects(callRevit('revit.plan.create',{documentIdentity:'sample',expectedRevision:0,operations:[op]}),e=>e.code==='device_requires_isolation');
 const repeated=[{...op,groupKey:'x'},{...op,groupKey:'x'}];
 await assert.rejects(callRevit('revit.plan.create',{documentIdentity:'sample',expectedRevision:0,executionMode:'group_isolated',operations:repeated}),e=>e.code==='device_requires_isolation');
});

test('sleeve native-symbol activation is an independently gated exact no-placement operation',async()=>{
 const {validateOperations}=await import('../workflows.mjs'), {native036Features}=await import('../native-036-input.mjs'),{callRevit}=await import('../bridge.mjs');
 const op={operationType:'activate_coordination_sleeve_symbol',symbolId:6};
 assert.doesNotThrow(()=>validateOperations([op]));
 assert.throws(()=>validateOperations([{...op,autoPlace:true}]));
 assert.deepEqual(native036Features([op]),['sleeve-native-symbol-activation-v1']);
 await assert.rejects(callRevit('revit.plan.create',{operations:[op],documentIdentity:'fixture',expectedRevision:0,executionMode:'group_isolated'}),e=>e.code==='sleeve_activation_requires_pin');
});

test('same-face search accepts only an explicit registered low-wall device',()=>{
 const op={operationType:'create_family_instance',symbolId:9,levelId:1,point:{xMm:0,yMm:0,zMm:500},coordinationDeviceKind:'wall',coordinationHost:{linkInstanceId:2,linkedWallId:3,searchAlongFace:true},parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault: wall_panel'}};
 assert.doesNotThrow(()=>validateOperations([op]));
 for(const searchAlongFace of [false,null,1,'yes'])assert.throws(()=>validateOperations([{...op,coordinationHost:{...op.coordinationHost,searchAlongFace}}]));
 assert.throws(()=>validateOperations([{...op,parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault'}}]));
});

test('wall hydrant DN65 is a single fixed inlet on a flush envelope',()=>{
 const op={...ra,connectorKind:'wall_hydrant_dn65',mountDatum:'wall_back_bottom'};
 assert.doesNotThrow(()=>validateOperations([op]));
 for(const invalid of [{depthMm:69},{widthMm:69},{mountDatum:undefined},{diameterMm:80},{systemType:'DomesticColdWater'}])
   assert.throws(()=>validateOperations([{...op,...invalid}]));
});

test('hydrant replacement is exact and cannot combine with along-face search',()=>{
 const op={operationType:'create_family_instance',symbolId:9,levelId:1,point:{xMm:0,yMm:0,zMm:500},coordinationDeviceKind:'wall',coordinationHost:{linkInstanceId:2,linkedWallId:3},parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault: wall_hydrant'},replaceElementId:7};
 assert.doesNotThrow(()=>validateOperations([op]));
 for(const invalid of [{replaceElementId:0},{coordinationDeviceKind:undefined},{coordinationHost:{...op.coordinationHost,searchAlongFace:true}},{parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault: wall_panel'}}])
   assert.throws(()=>validateOperations([{...op,...invalid}]));
});

test('DN65 cabinet inlet orientation is explicit and bounded',()=>{
 const op={...ra,connectorKind:'wall_hydrant_dn65',mountDatum:'wall_back_bottom'};
 for(const inletFace of ['bottom','top','left','right'])assert.doesNotThrow(()=>validateOperations([{...op,inletFace}]));
 for(const change of [{inletFace:'back'},{inletFace:'left',heightMm:69},{inletFace:'top',connectorKind:'none'}])
   assert.throws(()=>validateOperations([{...op,...change}]));
});

test('explicit DN65 side inlet height preserves end clearances',()=>{
 const op={...ra,connectorKind:'wall_hydrant_dn65',mountDatum:'wall_back_bottom',inletFace:'right',heightMm:1600,inletHeightMm:1380};
 assert.doesNotThrow(()=>validateOperations([op]));
 for(const change of [{inletHeightMm:34.99},{inletHeightMm:1565.01},{inletFace:'top'},{inletHeightMm:'1380'}])
   assert.throws(()=>validateOperations([{...op,...change}]));
});

test('Chinese coordination family and explicit legacy artifact binding',()=>{const familyName='RA_自建_明装消火栓箱_DN65';assert.doesNotThrow(()=>validateOperations([{...ra,familyName,saveRfaPath:ra.saveRfaPath.replace(ra.familyName,familyName)}]));assert.throws(()=>validateOperations([{...ra,familyName}]));});

import {applyFamilyNameDefault,coordinationFamilyName} from '../mep-authoring-input.mjs';
test('new family defaults only use verified roles and dimensions',()=>{assert.equal(applyFamilyNameDefault(ra),ra);assert.equal(coordinationFamilyName('parkingLight','300x150'),'RA_自建_车位协调灯具_300x150');assert.equal(applyFamilyNameDefault({...ra,familyName:undefined}).familyName,'RA_自建_协调设备_120x160x180');assert.throws(()=>coordinationFamilyName('panel','..'));});

test('Explicit watched cable tray fitting IDs reject duplicates and out-of-range IDs',()=>{
 assert.equal(validWatchedTrayFittingTypeIds([11,22]),true);
 for(const value of [[],[0],[-1],[1.5],[11,11],[Number.MAX_SAFE_INTEGER+1],[1,2,3,4,5,6,7,8,9]])
   assert.equal(validWatchedTrayFittingTypeIds(value),false);
});

test('A 22.5-degree duct offset may join one guarded atomic tray route without opening ordinary batches',()=>{
 const shift={operationType:'split_and_offset_mep_run',elementId:5,startDistMm:700,endDistMm:4400,offsetZMm:250,angleDegrees:22.5,minClearanceMm:2200};
 const tray={operationType:'create_cable_tray',cableTrayTypeId:10,levelId:11,start:{xMm:0,yMm:0,zMm:0},end:{xMm:3200,yMm:0,zMm:0},widthMm:600,heightMm:200};
 assert.doesNotThrow(()=>validateOperations([shift]));
 assert.throws(()=>validateOperations([{...shift,endDistMm:1400}]));
 assert.throws(()=>validateOperations([{...shift,offsetLateralMm:25}]));
 assert.throws(()=>validateOperations([shift,tray]),/standalone atomic/);
 assert.doesNotThrow(()=>validateOperations([shift,tray],{mepRouteGate:true}));
});
test('native flush exhaust seat refuses resizing, same owner and below-gate clearance',async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const o={operationType:'connect_duct_terminal_branch',hostDuctId:111,terminalId:222,terminalConnectorId:1,connectionMode:'flush_native',minClearanceMm:2200};
 assert.doesNotThrow(()=>validateOperations([o]));
 for(const x of [{terminalId:111},{minClearanceMm:2199},{branchWidthMm:50}])assert.throws(()=>validateOperations([{...o,...x}]));
});
