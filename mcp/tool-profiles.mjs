
import {z} from 'zod';
import {compareToolNames} from './tool-annotations.mjs';
import {conciseDescription,searchToolEntries} from './tool-finder.mjs';
import {
  EXPERIMENTAL_ENV,
  EXPERIMENTAL_TOOL_NAMES,
  assertNoExperimentalOverlap,
  decorateExperimentalConfig,
  isExperimentalEnabled,
  isExperimentalToolBlocked,
} from './experimental-gate.mjs';

// Each logical name is deliberately assigned once. Registration and the stdio
// contract tests reject drift in either direction.
const groupMembers = {
  core: ['revit.bridge.health', 'revit.target.list', 'revit.target.switch', 'revit.context.get', 'revit.file.info', 'revit.inspect', 'revit.modeling.kickoff.request', 'revit.modeling.kickoff.status', 'revit.operations.list', 'revit.plan.cancel', 'revit.plan.confirm', 'revit.plan.create', 'revit.plan.get', 'revit.search', 'revit.workflow.list'],
  cad: ['revit.cad.profile', 'revit.cad.query', 'revit.cad.cluster_text', 'revit.cad.completeness_diff', 'revit.cad.model_review', 'revit.cad.align_structure', 'revit.cad.build_pipeline', 'revit.cad.diff_plan', 'revit.cad.mapping_draft', 'revit.cad.orchestrate_multistory', 'revit.cad.preflight', 'revit.cad.preflight_window', 'revit.cad.revision_diff', 'revit.cad.safe_batch.preview', 'revit.cad.semantic_extract', 'revit.cad.solve_stairs', 'revit.cad.solve_topology', 'revit.cad.trace_index', 'revit.cad.vertical_alignment', 'revit.links.cad_geometry'],
  architecture: ['revit.geometry.priority_join_plan', 'revit.families.audit', 'revit.family.inspect', 'revit.family.library.get', 'revit.ifc.to_bim_plan', 'revit.landxml.toposolid_plan', 'revit.local.family.scan', 'revit.point_cloud.plan', 'revit.point_cloud.sample', 'revit.room.get', 'revit.room.topology', 'revit.room.lighting.preview', 'revit.template_kit', 'revit.type.resolve'],
  structure: ['revit.rebar.audit', 'revit.rebar.plan', 'revit.stairs.connections', 'revit.structural.analytical_audit', 'revit.structural.end_contact', 'revit.structural.horizontal_framing_plan', 'revit.structural.roof_framing_plan'],
  mep: ['revit.connector.resolve', 'revit.flow.diagnose', 'revit.mep.autoconnect_plan', 'revit.mep.clash_resolve_plan', 'revit.mep.connectivity_acceptance', 'revit.mep.continuous_elevation.review', 'revit.mep.crossing_stock.preflight', 'revit.mep.crossing.scan', 'revit.mep.delivery_wave.review', 'revit.mep.disconnects', 'revit.mep.duct_terminal_adapter_plan', 'revit.mep.elevation_zoning.plan', 'revit.mep.fixture_connect_plan', 'revit.mep.local_offset_certify', 'revit.mep.penetration_collision_split', 'revit.mep.reroute_plan', 'revit.mep.service_identification.plan', 'revit.mep.service_palette.plan', 'revit.mep.system_balance', 'revit.mep.topology.review', 'revit.mep.tray_adaptive_angle.review', 'revit.mep.tray_horizontal_detour.review', 'revit.mep.visual_topology.review'],
  coordination: ['revit.bcf.exchange', 'revit.coordination.continuity_corridor', 'revit.coordination.continuity_review', 'revit.coordination.fabrication_register', 'revit.coordination.port_led_tray_preflight', 'revit.coordination.route_preflight', 'revit.coordination.system_islands', 'revit.coordination.wave2_audit', 'revit.federation.audit'],
  drawing: ['revit.drawing.audit', 'revit.drawing.coordination_sections_plan', 'revit.drawing.coordination_sheet_index_plan', 'revit.drawing.datum_bubble_plan', 'revit.drawing.datum_layout_evidence', 'revit.drawing.plan', 'revit.drawing.sheet_note_plan', 'revit.drawing.source', 'revit.drawing.tiled_plan', 'revit.sheet_set.export', 'revit.sheet_set.plan', 'revit.sheet.layout', 'revit.sheet.pack_plan', 'revit.view.inspect_region', 'revit.view.export_image', 'revit.view.export_images', 'revit.view.get', 'revit.view.navigate'],
  audit: ['revit.audit.run', 'revit.audit.support_access', 'revit.changes.get', 'revit.collision.check', 'revit.document.batch', 'revit.document.version_diff', 'revit.electrical.audit', 'revit.element.dependencies', 'revit.element.storage_schemas', 'revit.gb.code_check', 'revit.geometry.inspect', 'revit.geometry.support_top_faces', 'revit.links.elements', 'revit.links.list', 'revit.links.vertical_probe', 'revit.model.outliers', 'revit.model.snapshot_diff', 'revit.saved.verify', 'revit.selection.validate_ids', 'revit.visual.qa_bundle', 'revit.visual.repair_plan'],
  delivery: ['revit.budget.compare', 'revit.deliver.ifc', 'revit.excel.table', 'revit.ifc.inspect', 'revit.ifc.validate_ids', 'revit.pdf.qa', 'revit.pdf.read_schedule', 'revit.boq.export', 'revit.boq.extract', 'revit.delivery.export', 'revit.delivery.penetrations', 'revit.delivery.readiness', 'revit.export.dwg', 'revit.export.families', 'revit.export.ifc', 'revit.export.mesh_json', 'revit.material.quantities', 'revit.parameter_table.export', 'revit.schedule.4d_link', 'revit.schedule.data'],
  lifecycle: ['revit.lifecycle.checkpoint_get', 'revit.lifecycle.checkpoint_preference_set', 'revit.lifecycle.checkpoint_prepare', 'revit.lifecycle.checkpoint_save_once', 'revit.lifecycle.get', 'revit.lifecycle.open_saved_copy_once', 'revit.lifecycle.post_exit_once', 'revit.lifecycle.prepare', 'revit.lifecycle.save_once', 'revit.lifecycle.stop', 'revit.lifecycle.verify_scope'],
  admin: ['revit.ai.batch.list', 'revit.api.help', 'revit.call_tool', 'revit.describe_tool', 'revit.import.commit', 'revit.import.preview', 'revit.parameter_import.preview', 'revit.repair_memory', 'revit.toolsets', 'revit.workflow.run', 'revit.workshared.relinquish'],
};
export const TOOL_GROUPS = Object.freeze(Object.keys(groupMembers));
export const TOOL_GROUP_BY_NAME = Object.freeze(Object.fromEntries(
  Object.entries(groupMembers).flatMap(([group,names]) => names.map(name => [name,group])),
));
if (Object.values(groupMembers).flat().length !== Object.keys(TOOL_GROUP_BY_NAME).length)
  throw new Error('Duplicate logical tool membership.');

export const TOOL_PROFILES = Object.freeze({
  local: Object.freeze(['core']),
  core: Object.freeze(['core']),
  cad_modeling: Object.freeze(['core','cad','architecture','structure']),
  mep_coord: Object.freeze(['core','mep','coordination']),
  audit_delivery: Object.freeze(['core','audit','drawing','delivery']),
  full: TOOL_GROUPS,
});
export const LOCAL_ESSENTIAL_TOOLS = Object.freeze([
  'revit.bridge.health',
  'revit.context.get',
  'revit.search',
  'revit.inspect',
  'revit.plan.create',
  'revit.plan.confirm',
  'revit.plan.cancel',
  'revit.plan.get',
  'revit.toolsets',
  'revit.describe_tool',
  'revit.call_tool',
]);
const LOCAL_ESSENTIAL_SET = new Set(LOCAL_ESSENTIAL_TOOLS);
const controls = new Set(['revit.toolsets','revit.describe_tool','revit.call_tool']);
const fail = (code,message) => { throw Object.assign(new Error(message),{code}); };
const groupsFor = name => {
  if (!Object.hasOwn(TOOL_PROFILES,name)) fail('unknown_tool_profile', 'Unknown tool profile: '+name);
  return new Set(TOOL_PROFILES[name]);
};
const group = name => {
  if (!TOOL_GROUPS.includes(name)) fail('unknown_tool_group','Unknown tool group: '+name);
  return name;
};
export function parseToolProfileConfig(argv=[],env={}) {
  let cli;
  for (let i=0; i<argv.length; i++) {
    const token=argv[i];
    if (token!=='--profile' && !token.startsWith('--profile='))
      fail('invalid_tool_profile_option','Unknown MCP startup option: '+token);
    if (cli!==undefined) fail('invalid_tool_profile_option','Specify --profile only once.');
    cli=token==='--profile' ? argv[++i] : token.slice('--profile='.length);
    if (!cli || cli.startsWith('--')) fail('invalid_tool_profile_option','--profile needs a profile name.');
    groupsFor(cli);
  }
  const requestedProfile=cli ?? env.REVIT_AUTO_TOOL_PROFILE;
  const selection=requestedProfile ?? 'full';
  const initial=selection.includes(',') || (!Object.hasOwn(TOOL_PROFILES,selection) && TOOL_GROUPS.includes(selection))
    ? new Set(['core',...selection.split(',').map(s=>group(s.trim()))]) : groupsFor(selection);
  const explicitMode=env.REVIT_AUTO_SCHEMA_MODE;
  const mode=(explicitMode !== undefined && String(explicitMode).trim() !== '')
    ? String(explicitMode).trim()
    : requestedProfile == null ? 'facade' : (selection === 'local' ? 'local' : 'direct');
  if (!['direct','facade','compact','local'].includes(mode))
    fail('unknown_tool_schema_mode','Expected direct, facade, compact, or local schema mode.');
  return {initial,mode};
}

export const toolsetsSchema=z.strictObject({
  action:z.enum(['list','activate','deactivate','profile','reset','search']),
  group:z.string().min(1).max(50).optional(),
  profile:z.string().min(1).max(50).optional(),
  query:z.string().trim().min(1).max(160).optional(),
  limit:z.number().int().min(1).max(20).optional(),
}).superRefine((args,ctx)=>{
  if(args.action==='search'){
    if(args.query===undefined || args.profile!==undefined)
      ctx.addIssue({code:'custom',message:'search requires query (with optional group/limit) and forbids profile.'});
    return;
  }
  if(args.query!==undefined || args.limit!==undefined){
    ctx.addIssue({code:'custom',message:'query and limit are only valid with action="search".'});
    return;
  }
  const wantsGroup=['activate','deactivate'].includes(args.action);
  if(wantsGroup!==(args.group!==undefined) || (args.action==='profile')!==(args.profile!==undefined))
    ctx.addIssue({code:'custom',message:'Supply only the group or profile required by this action.'});
});
export const describeToolSchema=z.strictObject({name:z.string().min(1).max(160)});
export const callToolSchema=describeToolSchema.extend({arguments:z.record(z.string(),z.unknown()).optional()});

export function strictToolSchema(shape) {
  return typeof shape?.safeParse==='function' ? (typeof shape.strict==='function' ? shape.strict() : shape) : z.strictObject(shape);
}

function abbreviateZodField(field) {
  let cur = field;
  for (let i = 0; i < 6 && cur; i++) {
    const type = cur?._zod?.def?.type ?? cur?.type;
    if (type === 'optional' || type === 'default' || type === 'nullable') {
      cur = cur._zod?.def?.innerType ?? cur.unwrap?.();
      continue;
    }
    if (type === 'string' || type === 'enum' || type === 'literal') return z.string().optional();
    if (type === 'number' || type === 'int') return z.number().optional();
    if (type === 'boolean') return z.boolean().optional();
    if (type === 'array') return z.array(z.unknown()).optional();
    break;
  }
  return z.unknown().optional();
}

function buildCompactInputSchema(fullSchema, { maxProps = 12 } = {}) {
  const rawShape = fullSchema?.shape ?? fullSchema?._zod?.def?.shape;
  if (!rawShape || typeof rawShape !== 'object') return z.object({}).passthrough();
  const keys = Object.keys(rawShape);
  if (keys.length === 0) return z.strictObject({});
  const shallow = {};
  for (const key of keys.slice(0, maxProps)) {
    shallow[key] = abbreviateZodField(rawShape[key]);
  }
  return z.object(shallow).passthrough();
}

function buildAdvertisedConfig(t, mode) {
  if (mode !== 'local' && mode !== 'compact') return t.config;
  const maxDesc = mode === 'local' ? 110 : 130;
  const maxProps = mode === 'local' ? 6 : 10;
  const compactDesc = conciseDescription(t.description, maxDesc);
  const compactInput = buildCompactInputSchema(t.inputSchema, { maxProps });
  const { outputSchema: _omitOut, ...restConfig } = t.config ?? {};
  return {
    ...restConfig,
    description: compactDesc,
    inputSchema: compactInput,
  };
}

export function createToolProfileRegistry({initial,mode,env=process.env},onChanged) {
  const entries=new Map(), aliases=new Map();
  let active=new Set(initial);
  const experimentalList=new Set(EXPERIMENTAL_TOOL_NAMES);
  function add(name,tool) {
    const isExp=experimentalList.has(name);
    if (!isExp && !Object.hasOwn(TOOL_GROUP_BY_NAME,name)) fail('tool_group_missing','No explicit group for '+name);
    const exposedName=name.replaceAll('.','_');
    if (entries.has(name) || aliases.has(exposedName)) fail('duplicate_tool_name','Duplicate tool: '+name);
    const finalTool=isExp ? decorateExperimentalConfig(tool) : tool;
    const finalConfig=isExp && tool.config ? decorateExperimentalConfig(tool.config) : tool.config;
    entries.set(name,{...finalTool,...(finalConfig?{config:finalConfig}:{}),name,exposedName,experimental:isExp,group:isExp?'experimental':TOOL_GROUP_BY_NAME[name]});
    aliases.set(exposedName,name);
  }
  function entry(name) {
    const found=entries.get(name) ?? entries.get(aliases.get(name));
    if(!found) fail('tool_not_found','Unknown MCP tool: '+name);
    return found;
  }
  function sync(notify) {
    let changed=false;
    const expOn=isExperimentalEnabled(env);
    for(const t of entries.values()) {
      const enabled=t.experimental
        ? (expOn && mode!=='facade' && mode!=='local')
        : mode==='local'
          ? LOCAL_ESSENTIAL_SET.has(t.name)
          : (controls.has(t.name) || (mode==='facade' ? t.group==='core' : active.has(t.group)));
      if (t.registration && t.registration.enabled!==enabled) {
        // RegisteredTool.enabled is a public SDK field. Batch toggles and notify once.
        t.registration.enabled=enabled;
        changed=true;
      }
    }
    if(changed && notify) onChanged();
  }
  function snapshot() {
    const visible=[...entries.values()].filter(t=>t.registration?.enabled);
    return {schemaMode:mode,activeGroups:[...active],profiles:TOOL_PROFILES,
      experimentalEnabled:isExperimentalEnabled(env),
      experimentalToolCount:EXPERIMENTAL_TOOL_NAMES.length,
      groups:TOOL_GROUPS.map(name=>({name,count:[...entries.values()].filter(t=>t.group===name).length})),
      visibleToolCount:visible.length};
  }
  return {
    add,
    start(registerWithServer){
      assertNoExperimentalOverlap(Object.keys(TOOL_GROUP_BY_NAME), EXPERIMENTAL_TOOL_NAMES);
      for(const name of Object.keys(TOOL_GROUP_BY_NAME))
        if(!entries.has(name)) fail('tool_registration_missing','Tool group lists unregistered tool '+name);
      if(typeof registerWithServer==='function'){
        const ordered=[...entries.values()].sort((a,b)=>compareToolNames(a.exposedName,b.exposedName));
        const needsRuntimeStrictCheck = mode === 'local' || mode === 'compact';
        for(const t of ordered){
          const advertisedConfig = buildAdvertisedConfig(t, mode);
          const cb = !needsRuntimeStrictCheck ? t.callback : async (rawArgs, extra) => {
            const parsed = await t.inputSchema.safeParseAsync(rawArgs ?? {});
            if (!parsed.success) {
              return {
                content: [{ type: 'text', text: JSON.stringify({
                  code: 'invalid_tool_arguments',
                  message: parsed.error.message,
                  schemaHelpUri: `revit-custom://contract/tools/${t.exposedName}`,
                  hint: 'Call revit_describe_tool or read schemaHelpUri for exact arguments.',
                }) }],
                isError: true,
              };
            }
            return t.callback(parsed.data, extra);
          };
          t.registration=registerWithServer(t.exposedName,advertisedConfig,cb);
        }
      }
      sync(false);
    },
    manage(args){
      args=toolsetsSchema.parse(args);
      if(args.action==='search'){
        const groupFilter = args.group !== undefined ? group(args.group) : null;
        return searchToolEntries([...entries.values()], args.query, { limit: args.limit, groupFilter });
      }
      if(args.action==='profile') active=groupsFor(args.profile);
      if(args.action==='reset') active=new Set(initial);
      if(args.action==='activate') active.add(group(args.group));
      if(args.action==='deactivate'){
        const g=group(args.group);
        if(g==='core') fail('core_tool_group_required','The core tool group cannot be deactivated.');
        active.delete(g);
      }
      sync(true);
      return snapshot();
    },
    describe(name){
      const t=entry(name);
      return {logicalName:t.name,name:t.exposedName,group:t.group,visible:Boolean(t.registration?.enabled),
        schemaUri:`revit-custom://contract/tools/${t.exposedName}`,
        ...(t.title?{title:t.title}:{}),
        ...(t.experimental?{experimental:true}:{}),
        description:t.description,annotations:t.annotations,
        inputSchema:z.toJSONSchema(t.inputSchema,{io:'input'}),
        ...(t.outputSchema?{outputSchema:z.toJSONSchema(t.outputSchema,{io:'output'})}:{})};
    },
    async invoke(name,args,extra){
      if(isExperimentalToolBlocked(name,env))
        fail('experimental_tool_disabled',`Tool "${name}" is experimental and disabled. Set ${EXPERIMENTAL_ENV}=1 to enable.`);
      const t=entry(name);
      if(isExperimentalToolBlocked(t.name,env))
        fail('experimental_tool_disabled',`Tool "${t.name}" is experimental and disabled. Set ${EXPERIMENTAL_ENV}=1 to enable.`);
      if(controls.has(t.name)) fail('nested_tool_control_denied','Call tool controls directly, not through the facade.');
      const parsed=await t.inputSchema.safeParseAsync(args??{});
      if(!parsed.success) throw Object.assign(new Error(parsed.error.message),{
        code:'invalid_tool_arguments',
        details:{schemaHelpUri:`revit-custom://contract/tools/${t.exposedName}`}
      });
      const result=await t.callback(parsed.data,extra);
      if(!result.isError && t.outputSchema && !(await t.outputSchema.safeParseAsync(result.structuredContent)).success)
        fail('invalid_tool_output','The target did not return its declared structured output.');
      return result;
    },
  };
}
