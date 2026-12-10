import test from 'node:test';import assert from 'node:assert/strict';
import {palettePlan,serviceMatches} from '../mep-service-palette.mjs';
test('palette exact views and multi-condition rules, unproven classes not invented',()=>{
 const category='OST_PipeCurves',parameterName='RBS_SYSTEM_NAME_PARAM',args={viewIds:[1,2],classes:{hydrant:[{categories:[category],rules:[{parameterName,evaluator:'contains',value:'hydrant'},{parameterName,evaluator:'equals',value:'Fire A'}]}]}};
 const p=palettePlan(args);assert.equal(p.operations.length,2);assert.ok(p.missing.includes('smoke'));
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