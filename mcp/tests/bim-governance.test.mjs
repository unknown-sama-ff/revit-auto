import test from 'node:test';
import assert from 'node:assert/strict';
import {bimOperationNames} from '../bim-governance.mjs';
import {OPERATIONS,validateOperations} from '../workflows.mjs';

test('BIM governance operations use the existing preview contract, not dynamic execution',()=>{
  assert.equal(bimOperationNames.length,19);
  assert.equal(new Set(bimOperationNames).size,19);
  for(const name of bimOperationNames) assert.ok(OPERATIONS.has(name));
  assert.throws(()=>validateOperations([{operationType:'send_code_to_revit'}]),/Unsupported/);
  const samples=[
    {operationType:'batch_rename_elements',elementIds:[1,2],renumber:{start:3,width:2},prefix:'A'},
    {operationType:'align_viewports',sheetId:3,viewportIds:[4,5],axis:'y',targetYmm:20},
    {operationType:'delete_unplaced_views',viewIds:[6],whitelistViewIds:[]},
    {operationType:'wipe_empty_tags',tagIds:[7]},
    {operationType:'tag_elements_batch',viewId:8,category:'OST_Doors'},
    {operationType:'duplicate_view',viewId:9,name:'Copy',mode:'AsDependent'},
    {operationType:'duplicate_schedule',scheduleId:10,name:'Schedule copy'},
    {operationType:'delete_schedule',scheduleId:11},
    {operationType:'create_revision',description:'Reviewed'},
    {operationType:'create_array',viewId:12,elementId:13,count:3,mode:'linear',vectorMm:[500,0,0]},
    {operationType:'cleanup_cad_links',elementIds:[14]},
    {operationType:'override_element_graphics',viewId:15,elementIds:[16],projectionLineColor:'#88ffaa'},
    {operationType:'manage_selection_filter',name:'Set',action:'update',elementIds:[]},
    {operationType:'transfer_parameters',pairs:[{sourceElementId:17,targetElementId:18}],mappings:[{sourceParameter:'A',targetParameter:'B'}]},
    {operationType:'create_workset',name:'Group'},
    {operationType:'rename_workset',worksetId:0,name:'Renamed'},
    {operationType:'set_active_workset',worksetId:0},
    {operationType:'set_element_workset',worksetId:0,elementIds:[19]},
    {operationType:'delete_workset',worksetId:20}
  ];
  for(const sample of samples) assert.doesNotThrow(()=>validateOperations([sample]),sample.operationType);
});

test('explicit scopes and session isolation fail closed',()=>{
  const bad=[
    [{operationType:'cleanup_cad_links',elementIds:[11,11]}],
    [{operationType:'delete_unplaced_views',viewIds:[],deleteAll:true}],
    [{operationType:'delete_schedule',scheduleId:1,includeDependents:true}],
    [{operationType:'wipe_empty_tags',tagIds:[1],viewId:1}],
    [{operationType:'create_workset',name:'Example',sync:true}],
    [{operationType:'delete_workset',worksetId:1,autoCheckout:true}],
    [{operationType:'duplicate_view',viewId:2,name:'Example',id:'copy'},{operationType:'delete_unplaced_views',viewIds:['@copy']}],
    [{operationType:'set_active_workset',worksetId:1},{operationType:'rename_workset',worksetId:1,name:'A'}]
  ];
  for(const input of bad) assert.throws(()=>validateOperations(input));
});
