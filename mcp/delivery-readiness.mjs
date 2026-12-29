import {z} from 'zod';
import {ifcIdsReceiptSchema} from './ifc-ids-validator.mjs';
import {pdfQaReceiptSchema} from './pdf-qa.mjs';
import {zeroOmissionBundle,evaluateZeroOmission} from './zero-omission-gate.mjs';

const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const mm = z.number().min(-1e7).max(1e7);
const hash = z.string().regex(/^[a-f0-9]{64}$/);
const pin = z.string().regex(/^[a-f0-9]{32,64}$/);
const limits = z.object({
  maxHardClashes:z.literal(0).optional(), maxWarnings:count.optional(), minHeadroomMm:mm.min(2200).optional(),
  maxOpenEnds:count.optional(), maxIslands:count.optional(), maxOneWay:z.literal(0).optional(),
  maxInventoryMissing:count.optional(), maxBoqMissing:count.optional(), maxDrawingReview:count.optional(),
  maxBoqHealthBlockers:z.literal(0).optional(), maxBoqMissingHost:z.literal(0).optional(),
  maxBridgeRecentFailures:count.max(64).optional()
}).strict();
const envelope = {
  sha256:hash, revision:count, scopeDigest:pin, complete:z.boolean(),
  partial:z.boolean().optional(), coverageComplete:z.boolean().optional()
};
const receipt = metrics=>z.object({...envelope, ...metrics}).strict().optional();
const covered = {checked:count, expected:count};
const boqHealthFields = {
  missingHostCount:count.optional(), zeroQuantityCount:count.optional(), openingAreaUncalibrated:count.optional(),
  healthWarnings:count.optional(), healthBlockers:count.optional()
};
const boqHealthMetrics = new Set(['missing_host','zero_quantity_bodies','opening_area_uncalibrated','health_warnings','health_blockers']);
const evidence = z.object({
  clashes:receipt({...covered, hardClashes:count, warnings:count}),
  clearance:receipt({...covered, lowestMm:mm.optional()}),
  mep:receipt({...covered, openEnds:count, islands:count, oneWay:count}),
  ifc:receipt({...covered, identityCovered:count, identityConflicts:count,
    schema:z.enum(['IFC4','IFC2X3']), inventoryScope:z.enum(['allDisciplines','legacy'])}),
  boq:receipt({...covered, missing:count, inventoryScope:z.enum(['allDisciplines','legacy']), ...boqHealthFields}),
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
export const modelingModeGuide = `
### 阶段交付与正式签发
- 收尾调用 revit_cad_completeness_diff：同版次输入 CAD 预期台账与原生构造复核。fast 自动汇总阶段漏项与构造风险，不阻塞底模；precision 必须提交同范围、同版次完整度证据，无未处置 P0、无未核项目才允许正式签发。
- fast：先完成主结构、主围护、常规门窗及房间边界，做基础硬碰检查。非红线歧义按推荐方案落模并记台账，不反复打断。推迟多轮 PNG 轴号消叠压、特种族逐毫米法向微调与端部深审。仅独立检查点偏好已开启且阶段健康门禁通过时可自动先校验备份再原位保存；不是每笔写入都保存。快速底模不得正式签发。
- precision：同一模型重新读取修订并确认精细模式、领取新开工凭证，沿用底模与台账，不重建。如独立检查点偏好已明确授权两个模式（modeScope=fast_and_precision）且阶段健康门禁通过，可先备份再原位保存；旧版开关仅授权快速模式，否则须本次明确授权。签发前以 revit_delivery_readiness 传 modelingMode=precision 和同版次 precisionClosure，核查全量碰撞及原生警告清零、特种族贴合、端部和构造深审、全套实图消叠压、BOQ 与 IFC4 原生 ID 逐件一一对账。证据缺失或未通过不签发。
- MEP 在独立深化协调开关允许时，快速档受控自协调，精细档深化协调；档位不改变独立偏好。检查点另须无原生警告、无未登记硬碰、无未解释删除及有效可写文档。体检仅汇总证据，不代替审批。
`;

// Separate same-revision closure receipt: zero applicable families is valid
// when explicitly checked. A zero sheet count cannot prove visual review.
const reviewed = z.object({...covered, defects:count}).strict();
const precisionClosure = receipt({
  specialFamilyFit:reviewed, endpointConstruction:reviewed,
  sheetVisual:reviewed, matchedUniqueIds:count, unmatchedIds:count, duplicateIds:count
});
export const readinessInputShape = {scopeDigest:pin, revision:count, evidence:evidence.optional(), thresholds:limits.optional(),
  modelingMode:z.enum(['fast','precision']).optional(), precisionClosure, pdfQa:pdfQaReceiptSchema.optional(), idsAudit:ifcIdsReceiptSchema.optional(), completeness:zeroOmissionBundle.optional()};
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
function tests(key,e,t,precision) {
  switch(key) {
    case 'clashes':return [['hard_clashes',e.hardClashes,'<=',t.maxHardClashes,'Blocker'],['warnings',e.warnings,'<=',t.maxWarnings,'Blocker']];
    case 'clearance':return e.lowestMm===undefined?[]:[['minimum_mm',e.lowestMm,'>=',t.minHeadroomMm,'Blocker']];
    case 'mep':return [['one_way',e.oneWay,'<=',t.maxOneWay,'Blocker'],['open_ends',e.openEnds,'<=',t.maxOpenEnds,'Warning'],['islands',e.islands,'<=',t.maxIslands,'Warning']];
    case 'ifc':return [['missing_identity',e.expected-e.identityCovered,'<=',t.maxInventoryMissing,'Blocker'],
      ['identity_conflicts',e.identityConflicts,'<=',0,'Blocker']];
    case 'boq': {
      const hard=precision?'Blocker':'Warning';
      return [['missing_quantities',e.missing,'<=',t.maxBoqMissing,'Warning'],
        ['missing_host',e.missingHostCount,'<=',t.maxBoqMissingHost,hard],
        ['zero_quantity_bodies',e.zeroQuantityCount,'<=',0,hard],
        ['opening_area_uncalibrated',e.openingAreaUncalibrated,'<=',0,'Warning'],
        ['health_warnings',e.healthWarnings,'<=',0,'Warning'],
        ['health_blockers',e.healthBlockers,'<=',t.maxBoqHealthBlockers,hard]
      ].filter(([,value])=>value!==undefined);
    }
    case 'drawing':return [['out_of_bounds',e.outOfBounds,'<=',0,'Blocker'],['overlaps',e.overlaps,'<=',0,'Blocker'],
      ['awaiting_review',e.awaitingReview,'<=',t.maxDrawingReview,'Warning']];
    case 'bridge':return [['recent_failures',e.bridge.recentFailures,'<=',t.maxBridgeRecentFailures,'Warning']];
  }
}
function assess(key,e,scopeDigest,revision,thresholds,precision) {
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
    if(e.checked>e.expected || (key==='ifc'&&e.identityCovered>e.checked) ||
      (key==='boq'&&[e.missing,e.missingHostCount,e.zeroQuantityCount].some(n=>n!==undefined&&n>e.checked)) ||
      (key==='clearance'&&e.checked===0&&e.lowestMm!==undefined))
      return unknown('inconsistent_counts');
    if((key==='ifc'&&e.schema!=='IFC4') || (['ifc','boq'].includes(key)&&e.inventoryScope!=='allDisciplines'))
      return unknown('insufficient_discipline_or_ifc_scope');
  }
  // Missing export coverage or cooperative partial scans can never pass as complete.
  const complete = e.complete && e.partial !== true && e.coverageComplete !== false &&
    (key==='bridge'||(e.expected>0&&e.checked===e.expected)) &&
    (key!=='clearance'||e.lowestMm!==undefined);
  const checks=tests(key,e,thresholds,precision).filter(([name])=>complete || name!=='missing_identity').map(([metric,value,op,limit,onFailure])=>({
    metric,value,op,limit,status:(op==='>='?value>=limit:value<=limit)?'Pass':onFailure
  }));
  const gapCount=key==='bridge'?0:e.expected-e.checked;
  const failed=checks.filter(x=>x.status!=='Pass');
  const status=failed.some(x=>x.status==='Blocker')?'Blocker':!complete?'unknown':failed.length?'Warning':'Pass';
  return {...base,status,reason:!complete?'incomplete_coverage':null,gapCount,
    checks:checks.map(c=>!complete&&c.status==='Pass'?{...c,status:'unverified'}:c)};
}
function assessClosure(c,scopeDigest,revision,e) {
  const row={key:'precisionClosure',label:'精细签发复核',source:'precisionClosure',
    evidenceRef:c?.sha256??null,gapCount:null,checks:[]};
  if(!c || c.scopeDigest!==scopeDigest || c.revision!==revision)
    return {...row,status:'unknown',reason:c?'scope_or_revision_mismatch':'missing_evidence'};
  const checks=['specialFamilyFit','endpointConstruction','sheetVisual'].map(metric=>{
    const {checked,expected,defects}=c[metric];
    const full=checked===expected && (metric!=='sheetVisual' || (expected>0 && expected===e.drawing?.expected));
    return {metric,value:defects,op:'<=',limit:0,status:defects?'Blocker':full?'Pass':'unknown'};
  });
  const exact=c.matchedUniqueIds>0 && c.matchedUniqueIds===e.ifc?.expected && c.matchedUniqueIds===e.boq?.expected;
  checks.push({metric:'boq_ifc4_identity_discrepancies',value:c.unmatchedIds+c.duplicateIds,op:'<=',limit:0,
    status:c.unmatchedIds || c.duplicateIds || !exact?'Blocker':'Pass'});
  const status=checks.some(t=>t.status==='Blocker')?'Blocker':
    !c.complete || checks.some(t=>t.status==='unknown')?'unknown':'Pass';
  return {...row,checks,status,reason:status==='unknown'?'incomplete_coverage':null,gapCount:status==='Pass'?0:null};
}

function assessPdf(pdf) {
  const base={key:'pdfQa',label:'PDF 矢量纸面复核',source:'revit_pdf_qa.deliveryReceipt',evidenceRef:pdf.sha256,
    gapCount:null,checks:[]};
  const c=pdf.counts;
  if(c && (c.severeTextOverlaps>c.textOverlaps || (pdf.pageCount!==undefined&&c.blankPages>pdf.pageCount)))
    return {...base,status:'unknown',reason:'inconsistent_counts'};
  if(pdf.verdict==='partial')return {...base,status:'unknown',reason:'incomplete_pdf_coverage'};
  if(!c||!pdf.pageCount){
    return {...base,status:pdf.verdict==='findings'?'Warning':'unknown',reason:'missing_pdf_quality_counts'};
  }
  const checks=[
    ['blank_pages',c.blankPages,'Blocker'],['out_of_frame_texts',c.outOfFrameTexts,'Blocker'],
    ['severe_text_overlaps',c.severeTextOverlaps,'Blocker'],
    ['other_text_overlaps',c.textOverlaps-c.severeTextOverlaps,'Warning'],
    ['fonts',c.fontWarnings,'Warning'],['expected_notes',c.noteWarnings,'Warning'],
  ].map(([metric,value,severity])=>({metric,value,op:'<=',limit:0,status:value?severity:'Pass'}));
  const hasFindings=checks.some(x=>x.status!=='Pass');
  if((pdf.verdict==='clean')===hasFindings)return {...base,status:'unknown',reason:'inconsistent_pdf_verdict'};
  const status=checks.some(x=>x.status==='Blocker')?'Blocker':hasFindings?'Warning':'Pass';
  return {...base,checks,status,reason:null,gapCount:0};
}

function assessIds(ids){
  const base={key:'idsAudit',label:'IFC / IDS 交付校核',source:'revit_ifc_validate_ids.deliveryReceipt',
    evidenceRef:ids.ifcSha256,idsEvidenceRef:ids.idsSha256,gapCount:null,checks:[]};
  const {specificationCount,passedSpecifications,failedSpecifications,partialSpecifications,applicableEntities,failedEntities,verdict}=ids;
  const unknown=reason=>({...base,status:'unknown',reason});
  const counted=BigInt(passedSpecifications)+BigInt(failedSpecifications)+BigInt(partialSpecifications);
  if(counted>BigInt(specificationCount)||failedEntities>applicableEntities||
     (failedEntities>0 && verdict==='pass')||
     (verdict==='fail')!==(failedSpecifications>0)||
     (verdict==='pass'&&partialSpecifications>0))return unknown('inconsistent_ids_counts_or_verdict');
  if(verdict==='partial')return unknown('incomplete_ids_coverage');
  if(verdict==='pass'&&passedSpecifications===0)return unknown('no_verified_ids_specification');
  const status=verdict==='fail'?'Blocker':'Pass';
  return {...base,status,gapCount:partialSpecifications,reason:partialSpecifications?'incomplete_ids_coverage':null,
    checks:[{metric:'failed_specifications',value:failedSpecifications,op:'<=',limit:0,status}]};
}

export function deliveryReadiness(args) {
  const parsed=input.safeParse(args);
  if(!parsed.success)throw Object.assign(new Error('Invalid delivery evidence or thresholds; use redacted digests and the documented bounded receipt fields.'),{code:'invalid_readiness_input'});
  const {scopeDigest,revision,evidence:receipts={},thresholds:custom}=parsed.data;
  const {modelingMode,precisionClosure:closure}=parsed.data;
  const precision=modelingMode==='precision';
  const hasBoqHealth=Object.keys(boqHealthFields).some(key=>receipts.boq?.[key]!==undefined) ||
    custom?.maxBoqHealthBlockers!==undefined || custom?.maxBoqMissingHost!==undefined;
  const thresholds={...defaults,...(hasBoqHealth?{maxBoqHealthBlockers:0,maxBoqMissingHost:0}:{}),...custom};
  if(modelingMode) thresholds.maxWarnings=0;
  if(precision) Object.assign(thresholds,{maxDrawingReview:0,maxInventoryMissing:0,maxBoqMissing:0});
  const items=Object.keys(refs).map(key=>assess(key,receipts[key],scopeDigest,revision,thresholds,precision));
  const completeness=parsed.data.completeness
    ? evaluateZeroOmission({...parsed.data.completeness,scopeDigest,revision,modelingMode:modelingMode??'precision'})
    : null;
  if (precision) items.push(assessClosure(closure,scopeDigest,revision,receipts),{
    key:'zeroOmission',label:'防漏建完整度与构造',source:'revit_cad_completeness_diff',
    status:completeness?.status??'unknown',reason:!completeness?'missing_completeness_evidence':completeness.verified?null:'incomplete_coverage',
    evidenceRef:null,gapCount:completeness?.uncertainties.length??null,
    checks:completeness?[{metric:'unresolved_omissions',value:completeness.unresolvedOmissionCount,op:'<=',limit:0,
      status:completeness.unresolvedOmissionCount?'Blocker':completeness.verified?'Pass':'unknown'}]:[],
  });
  if(parsed.data.pdfQa) items.push(assessPdf(parsed.data.pdfQa));
  if(parsed.data.idsAudit) items.push(assessIds(parsed.data.idsAudit));
  const totals={Blocker:0,Warning:0,Pass:0,unknown:0};
  for(const item of items)totals[item.status]++;
  const status=totals.Blocker?'Blocker':totals.unknown?'unknown':totals.Warning?'Warning':'Pass';
  const markdown=['| 检查 | 结论 | 发现 / 待审原因 | 未核覆盖 | 原始回执 SHA-256 |','|---|---|---|---:|---|',
    ...items.map(i=>{
      const findings=i.checks.filter(c=>c.status==='Blocker'||c.status==='Warning'||(i.key==='boq'&&boqHealthMetrics.has(c.metric)))
        .map(c=>c.metric+' '+c.value+' ('+c.op+' '+c.limit+(c.status==='unverified'?'; unverified':'')+')').join(', ');
      return '| '+[i.label,i.status,[findings,i.reason].filter(Boolean).join('; ')||'—',i.gapCount??'—',i.evidenceRef??'—'].join(' | ')+' |';
    })].join('\n');
  return {schemaVersion:1,readOnly:true,modelAccess:false,status,ready:status==='Pass',revision,thresholds,totals,items,markdown,
    formalIssueReady:precision && status==='Pass',readyForIssue:precision && status==='Pass',
    ...(completeness?{completeness}:{}),
    ...(modelingMode==='fast'?{stageOmissions:completeness??{title:'阶段漏项与构造风险清单',status:'unknown',blocking:false,verified:false,reason:'missing_completeness_evidence'}}:{}),
    evidenceBoundary:'caller_supplied_receipt_summaries_not_authenticated_or_rerun'};
}