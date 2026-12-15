import {z} from 'zod';

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const mm = z.number().min(-1e7).max(1e7);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const pin = z.string().regex(/^[a-f0-9]{32,64}$/);
const limits = z.object({
  maxHardClashes:z.literal(0).optional(), maxWarnings:count.optional(), minHeadroomMm:mm.min(2200).optional(),
  maxOpenEnds:count.optional(), maxIslands:count.optional(), maxOneWay:z.literal(0).optional(),
  maxInventoryMissing:count.optional(), maxBoqMissing:count.optional(), maxDrawingReview:count.optional(),
  maxBridgeRecentFailures:count.max(64).optional()
}).strict();
const envelope = {sha256:hash, revision:count, scopeDigest:pin, complete:z.boolean()};
const receipt = metrics=>z.object({...envelope, ...metrics}).strict().optional();
const covered = {checked:count, expected:count};
const evidence = z.object({
  clashes:receipt({...covered, hardClashes:count, warnings:count}),
  clearance:receipt({...covered, lowestMm:mm.optional()}),
  mep:receipt({...covered, openEnds:count, islands:count, oneWay:count}),
  ifc:receipt({...covered, identityCovered:count, identityConflicts:count,
    schema:z.enum(['IFC4','IFC2X3']), inventoryScope:z.enum(['allDisciplines','legacy'])}),
  boq:receipt({...covered, missing:count, inventoryScope:z.enum(['allDisciplines','legacy'])}),
  drawing:receipt({...covered, awaitingReview:count, overlaps:count, outOfBounds:count}),
  bridge: z.object({sha256:hash, complete:z.boolean(), schemaVersion:z.literal(1),
    readOnly:z.literal(true), scope:z.literal('current-core-completed-authenticated-commands'),
    loadedVersion:z.string().regex(/^\d{1,4}\.\d{1,4}\.\d{1,4}$/),
    hotReloadHostAvailable:z.boolean(),hotReloadReady:z.boolean(),
    bridge:z.object({completed:count, failed:count, recentSampleCount:count.max(64),
      recentFailures:count.max(64), recentMaxDurationMs:count,
      lastErrorCategory:z.string().max(120).optional(),lastErrorUtc:z.string().max(64).optional()}).strict()
  }).strict().optional()
}).strict();
export const readinessInputShape = {scopeDigest:pin, revision:count, evidence:evidence.optional(), thresholds:limits.optional()};
const input = z.object(readinessInputShape).strict();
const defaults = {maxHardClashes:0,maxWarnings:0,minHeadroomMm:2200,maxOpenEnds:0,maxIslands:0,maxOneWay:0,
  maxInventoryMissing:0,maxBoqMissing:0,maxDrawingReview:0,maxBridgeRecentFailures:0};

const refs = {
  clashes:['碰撞与警告','revit_collision_check + revit audit warning evidence'],
  clearance:['净高','revit_coordination_wave2_audit native headroom'],
  mep:['MEP 连通性','revit_mep_disconnects + revit_coordination_system_islands'],
  ifc:['IFC4 构件码','IFC4 RevitAuto_Identity inventory auditor'],
  boq:['全专业 BOQ','revit_boq_extract + coordination takeoff'],
  drawing:['二维出图','revit_drawing_audit + label layout review'],
  bridge:['桥接健康','revit_bridge_health']
};
function tests(key,e,t) {
  switch(key) {
    case 'clashes':return [['hard_clashes',e.hardClashes,'<=',t.maxHardClashes,'Blocker'],['warnings',e.warnings,'<=',t.maxWarnings,'Blocker']];
    case 'clearance':return e.lowestMm===undefined?[]:[['minimum_mm',e.lowestMm,'>=',t.minHeadroomMm,'Blocker']];
    case 'mep':return [['one_way',e.oneWay,'<=',t.maxOneWay,'Blocker'],['open_ends',e.openEnds,'<=',t.maxOpenEnds,'Warning'],['islands',e.islands,'<=',t.maxIslands,'Warning']];
    case 'ifc':return [['missing_identity',e.expected-e.identityCovered,'<=',t.maxInventoryMissing,'Blocker'],
      ['identity_conflicts',e.identityConflicts,'<=',0,'Blocker']];
    case 'boq':return [['missing_quantities',e.missing,'<=',t.maxBoqMissing,'Warning']];
    case 'drawing':return [['out_of_bounds',e.outOfBounds,'<=',0,'Blocker'],['overlaps',e.overlaps,'<=',0,'Blocker'],
      ['awaiting_review',e.awaitingReview,'<=',t.maxDrawingReview,'Warning']];
    case 'bridge':return [['recent_failures',e.bridge.recentFailures,'<=',t.maxBridgeRecentFailures,'Warning']];
  }
}
function assess(key,e,scopeDigest,revision,thresholds) {
  const [label,source]=refs[key];
  const base={key,label,source,evidenceRef:e?.sha256??null};
  const unknown=(reason,extra={})=>({...base,status:'unknown',reason,gapCount:null,checks:[],...extra});
  if(!e)return unknown('missing_evidence');
  if(key!=='bridge' && (e.scopeDigest!==scopeDigest||e.revision!==revision))return unknown('scope_or_revision_mismatch');
  if(key==='bridge') {
    const b=e.bridge;
    if(b.failed>b.completed||b.recentSampleCount>b.completed||b.recentFailures>b.recentSampleCount||b.recentFailures>b.failed)
      return unknown('inconsistent_counts');
    if(b.recentSampleCount===0)return unknown('no_completed_bridge_sample');
  } else {
    if(e.checked>e.expected || (key==='ifc'&&e.identityCovered>e.checked) || (key==='boq'&&e.missing>e.checked) ||
      (key==='clearance'&&e.checked===0&&e.lowestMm!==undefined))
      return unknown('inconsistent_counts');
    if((key==='ifc'&&e.schema!=='IFC4') || (['ifc','boq'].includes(key)&&e.inventoryScope!=='allDisciplines'))
      return unknown('insufficient_discipline_or_ifc_scope');
  }
  // Missing export coverage is only proven by a complete reconciliation; known
  // duplicate identities can still block a partial audit.
  const complete = e.complete && (key==='bridge'||(e.expected>0&&e.checked===e.expected)) &&
    (key!=='clearance'||e.lowestMm!==undefined);
  const checks=tests(key,e,thresholds).filter(([name])=>complete || name!=='missing_identity').map(([metric,value,op,limit,onFailure])=>({
    metric,value,op,limit,status:(op==='>='?value>=limit:value<=limit)?'Pass':onFailure
  }));
  const gapCount=key==='bridge'?0:e.expected-e.checked;
  const failed=checks.filter(x=>x.status!=='Pass');
  const status=failed.some(x=>x.status==='Blocker')?'Blocker':!complete?'unknown':failed.length?'Warning':'Pass';
  return {...base,status,reason:!complete?'incomplete_coverage':null,gapCount,
    checks:checks.map(c=>!complete&&c.status==='Pass'?{...c,status:'unverified'}:c)};
}
export function deliveryReadiness(args) {
  const parsed=input.safeParse(args);
  if(!parsed.success)throw Object.assign(new Error('Invalid delivery evidence or thresholds; use redacted digests and the documented bounded receipt fields.'),{code:'invalid_readiness_input'});
  const {scopeDigest,revision,evidence:receipts={},thresholds:custom}=parsed.data;
  const thresholds={...defaults,...custom};
  const items=Object.keys(refs).map(key=>assess(key,receipts[key],scopeDigest,revision,thresholds));
  const totals={Blocker:0,Warning:0,Pass:0,unknown:0};
  for(const item of items)totals[item.status]++;
  const status=totals.Blocker?'Blocker':totals.unknown?'unknown':totals.Warning?'Warning':'Pass';
  const markdown=['| 检查 | 结论 | 发现 / 待审原因 | 未核覆盖 | 原始回执 SHA-256 |','|---|---|---|---:|---|',
    ...items.map(i=>{
      const findings=i.checks.filter(c=>c.status==='Blocker'||c.status==='Warning')
        .map(c=>c.metric+' '+c.value+' ('+c.op+' '+c.limit+')').join(', ');
      return '| '+[i.label,i.status,[findings,i.reason].filter(Boolean).join('; ')||'—',i.gapCount??'—',i.evidenceRef??'—'].join(' | ')+' |';
    })].join('\n');
  return {schemaVersion:1,readOnly:true,modelAccess:false,status,ready:status==='Pass',revision,thresholds,totals,items,markdown,
    evidenceBoundary:'caller_supplied_receipt_summaries_not_authenticated_or_rerun'};
}