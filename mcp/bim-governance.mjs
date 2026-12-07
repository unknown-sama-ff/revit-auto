const fields = Object.freeze({
  batch_rename_elements:'elementIds find replace prefix suffix renumber',
  align_viewports:'sheetId viewportIds referenceViewportId targetXmm targetYmm anchor axis',
  delete_unplaced_views:'viewIds whitelistViewIds',
  wipe_empty_tags:'tagIds',
  tag_elements_batch:'viewId elementIds category tagTypeId',
  duplicate_view:'viewId name mode',
  duplicate_schedule:'scheduleId name',
  delete_schedule:'scheduleId',
  create_revision:'description revisionDate issuedBy issuedTo',
  create_array:'viewId elementId mode count grouped total vectorMm centerMm axis angleDegrees',
  cleanup_cad_links:'elementIds',
  override_element_graphics:'viewId elementIds parameterName groups projectionFillColor cutFillColor projectionLineColor cutLineColor transparency clearOverrides',
  manage_selection_filter:'action name elementIds',
  transfer_parameters:'pairs mappings',
  create_workset:'name',
  rename_workset:'worksetId name',
  set_active_workset:'worksetId',
  set_element_workset:'worksetId elementIds',
  delete_workset:'worksetId'
});
export const bimOperationNames = Object.freeze(Object.keys(fields));
const positiveId = x => Number.isSafeInteger(x) && x > 0;
const has = (x,k) => Object.hasOwn(x,k);
function fail(message) { throw Object.assign(new Error(message), {code:'invalid_bim_operation'}); }
export function validateBimOperation(op, count) {
  const allowed = new Set(['operationType','id','dependencies',...fields[op.operationType].split(' ')]);
  for (const [key,value] of Object.entries(op)) {
    if (!allowed.has(key)) fail('Unexpected field: '+key);
    if (key.endsWith('Ids')) {
      const allowEmpty = key==='whitelistViewIds' || (key==='elementIds' && op.operationType==='manage_selection_filter');
      if (!Array.isArray(value) || (!allowEmpty && value.length===0) || value.length>500 ||
        !value.every(positiveId) || new Set(value).size!==value.length) fail('Invalid reviewed ID list: '+key);
    } else if (key==='worksetId') {
      if (!Number.isInteger(value) || value < 0 || value > 2147483647) fail('Invalid worksetId.');
    } else if (key.endsWith('Id') && !positiveId(value)) fail('Explicit positive ID required: '+key);
  }
  const required={
    batch_rename_elements:['elementIds'],
    align_viewports:['sheetId','viewportIds'],
    delete_unplaced_views:['viewIds'],
    wipe_empty_tags:['tagIds'],
    tag_elements_batch:['viewId'],
    duplicate_view:['viewId','name'],
    duplicate_schedule:['scheduleId','name'],
    delete_schedule:['scheduleId'],
    create_revision:['description'],
    create_array:['viewId','elementId','mode','count'],
    cleanup_cad_links:['elementIds'],
    override_element_graphics:['viewId','elementIds'],
    manage_selection_filter:['action','name'],
    transfer_parameters:['pairs','mappings'],
    create_workset:['name'],
    rename_workset:['worksetId','name'],
    set_active_workset:['worksetId'],
    set_element_workset:['worksetId','elementIds'],
    delete_workset:['worksetId']
  }[op.operationType];
  if (required.some(k=>!has(op,k) || op[k]===null)) fail('Missing a required reviewed field: '+required.join(', '));
  if (op.operationType==='set_active_workset' && count!==1) fail('set_active_workset must be a standalone plan.');
}
