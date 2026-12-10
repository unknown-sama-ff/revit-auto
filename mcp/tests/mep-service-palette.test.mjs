import test from 'node:test';import assert from 'node:assert/strict';
import {palettePlan,serviceMatches} from '../mep-service-palette.mjs';
test('palette exact views and multi-condition rules, unproven classes not invented',()=>{
 const category='OST_PipeCurves',parameterName='RBS_SYSTEM_NAME_PARAM',args={viewIds:[1,2],classes:{hydrant:[{categories:[category],rules:[{parameterName,evaluator:'contains',value:'hydrant'},{parameterName,evaluator:'equals',value:'Fire A'}]}]}};
 const p=palettePlan(args);assert.equal(p.operations.length,2);assert.match(p.operations[0].filterName,/^机电分色/);assert.ok(p.missing.includes('smoke'));
 assert.deepEqual(serviceMatches(p.operations,{category,values:{[parameterName]:'Fire A'}}),['hydrant']);
 assert.throws(()=>palettePlan({...args,viewIds:[2,2]}));
});
test('verified MEP service presets automatically include fittings/accessories with both solid-fill colors',()=>{
 const request={viewIds:[1],classes:Object.fromEntries([['hydrant','OST_PipeCurves'],['smoke','OST_DuctCurves'],['weakTray','OST_CableTray']].map(([name,category])=>[name,[{categories:[category],rules:[{parameterName:'ALL_MODEL_INSTANCE_COMMENTS',evaluator:'equals',value:name}]}]]))};
 const p=palettePlan(request).operations;
 assert.deepEqual(p[0].categories,['OST_PipeCurves','OST_PipeFitting','OST_PipeAccessory']);
 assert.deepEqual(p[1].categories,['OST_DuctCurves','OST_DuctFitting','OST_DuctAccessory']);
 assert.deepEqual(p[2].categories,['OST_CableTray','OST_CableTrayFitting']);
 for(const op of p){assert.deepEqual(op.cutColor,op.surfaceColor);assert.deepEqual(op.cutLineColor,op.surfaceColor);}
 assert.deepEqual(serviceMatches(p,{category:'OST_DuctFitting',values:{ALL_MODEL_INSTANCE_COMMENTS:'smoke'}}),['smoke']);
 request.classes.smoke[0].categories=['OST_PipeCurves'];
 assert.throws(()=>palettePlan(request),/cross MEP disciplines/);
});

import {serviceIdentificationPlan} from '../mep-service-palette.mjs';
test('new tray gets verified Chinese service label without changing physical system',()=>{
 const create={operationType:'create_cable_tray',id:'tray1',start:{xMm:0,yMm:0,zMm:3200},end:{xMm:6000,yMm:0,zMm:3200},cableTrayTypeId:81,levelId:1,widthMm:300,heightMm:100};
 assert.equal(serviceIdentificationPlan({create,service:'fireTray'})[1].value,'消防桥架');
 assert.equal(serviceIdentificationPlan({create,service:'powerTray',explicitLabel:'EL POWER'})[1].value,'EL POWER');
 assert.throws(()=>serviceIdentificationPlan({create,service:'sprinkler'}));
});

test('native continuity palette covers straight/fittings and keeps sleeve filter scoped', async()=>{
 const {continuityPalettePlan,serviceMatches}=await import('../mep-service-palette.mjs');
 const ops=continuityPalettePlan([42],['powerTray','fireTray']);
 const row=(category,value)=>({category,values:{ALL_MODEL_INSTANCE_COMMENTS:value}});
 for(const cat of ['OST_CableTray','OST_CableTrayFitting']){
  assert.deepEqual(serviceMatches(ops,row(cat,'保留原说明 RA-SERVICE:powerTray;')),['powerTray']);
 }
 assert.deepEqual(serviceMatches(ops,row('OST_GenericModel','Sleeve registration: TEST RA-SERVICE:fireTray;')),['fireTray']);
 assert.deepEqual(serviceMatches(ops,row('OST_GenericModel','legacy component RA-SERVICE:fireTray;')),[]);
 assert.deepEqual(serviceMatches(ops,row('OST_CableTray','RA-SERVICE:powerTrayExtra;')),[]);
});

test('vertical pressure corner requires positive, independent takeout witness and >=2.20m', async()=>{
 const {validateOperations}=await import('../workflows.mjs');
 const a={operationType:'bridge_mep_crossing_gap',firstElementId:111,firstConnectorId:1,secondElementId:222,secondConnectorId:0,strategy:'vertical_corner',reviewedRouteRef:'synthetic',minClearanceMm:2200,elbowWitnessId:333};
 assert.doesNotThrow(()=>validateOperations([a]));
 for(const edit of [{elbowWitnessId:0},{elbowWitnessId:111},{minClearanceMm:2199}])assert.throws(()=>validateOperations([{...a,...edit}]));
});

test('connected terminal palette is category-scoped and exact on native system names',async()=>{
 const {connectedExhaustTerminalPalette,serviceMatches}=await import('../mep-service-palette.mjs');
 const o=connectedExhaustTerminalPalette([42],['Exhaust Verified 2']);
 assert.deepEqual(serviceMatches(o,{category:'OST_DuctTerminal',values:{RBS_SYSTEM_NAME_PARAM:'Exhaust Verified 2'}}),['smoke']);
 assert.deepEqual(serviceMatches(o,{category:'OST_DuctTerminal',values:{RBS_SYSTEM_NAME_PARAM:'Exhaust Verified 22'}}),[]);
 assert.deepEqual(serviceMatches(o,{category:'OST_DuctCurves',values:{RBS_SYSTEM_NAME_PARAM:'Exhaust Verified 2'}}),[]);
 assert.throws(()=>connectedExhaustTerminalPalette([42],['']));
});
