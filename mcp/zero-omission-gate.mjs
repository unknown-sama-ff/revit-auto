
import { z } from 'zod';
import { analyzeCadCompletenessDiff } from './cad-completeness-diff.mjs';
import { renderCompletenessReview } from './completeness-review.mjs';

const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const mm = z.number().finite().min(-32e6).max(32e6);
const scopePin = z.string().regex(/^[a-f0-9]{32,64}$/);
const docPin = z.string().regex(/^[a-f0-9]{32,64}$/);
const boundedReport = z.record(z.string().max(128), z.unknown());
const xy = z.object({xMm:mm,yMm:mm}).strict();

const bounds = z.object({minXMm:mm,minYMm:mm,maxXMm:mm,maxYMm:mm}).strict();
export const cadScopeOptionsSchema = z.object({
  coordinateFrame:z.literal('revit-internal-mm').optional(),
  frames:z.array(z.object({
    id:z.string().min(1).max(128),source:z.string().max(250).optional(),
    boundsMm:bounds, floorKey:z.string().min(1).max(120).optional(),offsetMm:xy.optional(),
    elevationMm:mm.optional(),elevationHandle:z.string().regex(/^[a-f0-9]{1,32}$/i).optional(),
  }).strict()).max(500).optional(),
}).strict();
const polygon = z.array(xy).min(3).max(1024);
export const nativeCompletenessOptionsSchema = z.object({
  scopeDigest:scopePin.optional(),firstFloorLevelId:count.min(1).optional(),
  wallContactBatchToken:z.string().regex(/^[a-f0-9]{32}$/).optional(),
  wallContactBatchOffset:count.max(12000).optional(),
  floorCoverageThreshold:z.number().positive().max(1).optional(),
  offsetToleranceMm:z.number().min(0).max(20).optional(),
  footprint:z.array(z.object({outer:polygon}).strict()).max(128).optional(),
  exclusions:z.array(z.object({kind:z.enum(['pilotis','courtyard','stairs','shaft']),
    basis:z.string().trim().min(10).max(512),outer:polygon}).strict()).max(128).optional(),
}).strict();
const issueCode = z.string().regex(/^[A-Za-z0-9_]{1,100}$/);
const constructionExemption = z.object({
  issueCode, elementId:count.min(1), coordinates:xy,
  reasonCategory:z.enum(['approved_offset','intentional_open_end','approved_gap']),
  cadHandles:z.array(z.string().regex(/^[A-Fa-f0-9]{1,32}$/)).min(1).max(32),
  basis:z.string().trim().min(10).max(512),
  measuredMm:mm.optional()
}).strict();
export const zeroOmissionBundle = z.object({
  documentIdentity:docPin, expectedScopeLedger:boundedReport,
  nativeReadback:boundedReport, exemptions:z.array(boundedReport).max(10000).optional(),
  constructionExemptions:z.array(constructionExemption).max(10000).optional(),
}).strict();
export const zeroOmissionInputShape = {
  scopeDigest:scopePin, revision:count, ...zeroOmissionBundle.shape,
  modelingMode:z.enum(['fast','precision']).optional(),
};

const number = n => Number.isFinite(n) ? n : undefined;
const point = p => {
  if (!p || typeof p !== 'object') return null;
  const xMm=number(p.xMm??p.x),yMm=number(p.yMm??p.y),zMm=number(p.zMm??p.z);
  return xMm===undefined||yMm===undefined?null:{xMm,yMm,...(zMm===undefined?{}:{zMm})};
};
const boxes = b => {
  if (!b || typeof b !== 'object') return null;
  const lo=point(b.min??{xMm:b.minXMm,yMm:b.minYMm}),hi=point(b.max??{xMm:b.maxXMm,yMm:b.maxYMm});
  return lo&&hi&&lo.xMm<=hi.xMm&&lo.yMm<=hi.yMm?{min:lo,max:hi}:null;
};
const floorLabel = s => typeof s==='string' && /^(?:\d{1,3}F|B\d{1,3}|RF|MRF|MEZZ)$/u.test(s)?s:null;
const ids = values => Array.isArray(values)?values.filter(id=>Number.isSafeInteger(id)&&id>0):[];
const measureKeys=['measuredMm','missingAreaM2','excessAreaM2','coverage','gapLengthMm','eaveDeltaMm','ridgeDeltaMm'];
function issueSummary(issue,layer){
  const p=point(issue.coordinates)??point(issue.pointMm)??point(issue.point);
  const boundsMm=boxes(issue.coordinates)??boxes(issue.bounds??issue.boundsMm)??boxes(issue.boundingBoxMm)??
    boxes(issue.uncoveredBounds?.[0]);
  return {
    layer, code:issueCode.safeParse(issue.code).success?issue.code:'unverified_evidence',
    severity:issue.severity==='P0'?'P0':'unknown',
    ...(typeof issue.reason==='string'&&/^[a-z0-9_]{1,120}$/.test(issue.reason)?{reason:issue.reason}:{}),
    elementId:Number.isSafeInteger(issue.elementId)?issue.elementId:null,
    relatedId:Number.isSafeInteger(issue.relatedId)?issue.relatedId:null,
    ...(typeof issue.scopeId==='string'&&/^[A-Za-z0-9_:.-]{1,128}$/.test(issue.scopeId)?{scopeId:issue.scopeId}:{}),
    ...(typeof issue.kind==='string'&&/^[A-Za-z0-9_]{1,64}$/.test(issue.kind)?{kind:issue.kind}:{}),
    ...(floorLabel(issue.floorKey)?{floorKey:issue.floorKey}:{}),
    ...(issue.kind==='opening'?{
      openingCode:typeof issue.openingCode==='string'&&/^[A-Za-z]{1,8}[甲乙丙]?\d{2,6}[甲乙丙]?(?:-[a-zA-Z0-9]{1,12})?$/u.test(issue.openingCode)?issue.openingCode:null,
      expected:Number.isSafeInteger(issue.expected)?issue.expected:null,
      actual:Number.isSafeInteger(issue.actual)?issue.actual:null,
      ...(Array.isArray(issue.floorCounts)?{floorCounts:issue.floorCounts.map(f=>({
        floorKey:floorLabel(f.floorKey),expected:f.expected,actual:f.actual,difference:f.difference,
        elementIds:ids(f.elementIds)}))}:{}),
    }:{}),
    ...(Array.isArray(issue.elementIds)?{elementIds:ids(issue.elementIds)}:{}),
    ...(point(issue.gapStart)&&point(issue.gapEnd)?{gapStart:point(issue.gapStart),gapEnd:point(issue.gapEnd)}:{}),
    ...(Array.isArray(issue.cadHandles)?{cadHandles:issue.cadHandles.filter(v=>typeof v==='string'&&/^[A-Fa-f0-9]{1,32}$/.test(v)).slice(0,32)}:{}),
    coordinates:p,boundsMm,
    ...Object.fromEntries(measureKeys.filter(k=>number(issue[k])!==undefined).map(k=>[k,issue[k]])),
  };
}
const exemptionKind = code => {
  if (code === 'OPENING_OFFSET_3D' || code === 'OPENING_OFFSET_2D') return 'approved_offset';
  if (code === 'WALL_ISOLATED') return 'intentional_open_end';
  if (code === 'WALL_END_GAP') return 'approved_gap';
  return null;
};
const validExemption = (issue, e) => {
  if (!issue.coordinates || issue.elementId!==e.elementId || issue.code!==e.issueCode ||
      exemptionKind(issue.code)!==e.reasonCategory ||
      Math.hypot(issue.coordinates.xMm-e.coordinates.xMm,issue.coordinates.yMm-e.coordinates.yMm)>2) return false;
  if (e.reasonCategory==='approved_offset')
    return e.measuredMm!==undefined && issue.measuredMm!==undefined && Math.abs(e.measuredMm-issue.measuredMm)<=0.5;
  return true;
};
export function evaluateZeroOmission(raw) {
  const parsed=z.object(zeroOmissionInputShape).strict().safeParse(raw);
  if (!parsed.success) throw Object.assign(new Error('Invalid zero-omission bundle or document pin.'),{code:'invalid_completeness_input'});
  const {scopeDigest,revision,documentIdentity,expectedScopeLedger,nativeReadback:receipt,exemptions,
    constructionExemptions=[],modelingMode='precision'}=parsed.data;
  const nativeReadback=receipt.completenessAudit??receipt;
  const wrapperConflict=receipt!==nativeReadback && (receipt.documentIdentity!==documentIdentity ||
    receipt.documentRevision!==revision || (receipt.revision!==undefined && receipt.revision!==revision) ||
    (receipt.scopeDigest!==undefined && receipt.scopeDigest!==scopeDigest) ||
    (receipt.auditCoverage!==undefined && receipt.auditCoverage?.completeness!==true) ||
    (receipt.auditScope!==undefined && !['full','completeness'].includes(receipt.auditScope)));
  const stageOnly=modelingMode==='fast';
  const findings=[],uncertainties=[],waived=[];
  let coverageSummary=null,levelBindings=[],matchedByKind={};
  const notVerified = (code,layer) => uncertainties.push(issueSummary({code},layer));
  // A stale or differently scoped model audit cannot authorize issue even
  // if all of its reported counts were zero.
  if (wrapperConflict || nativeReadback.documentIdentity!==documentIdentity ||
      (nativeReadback.documentRevision??nativeReadback.revision)!==revision ||
      (nativeReadback.revision!==undefined && nativeReadback.revision!==revision) ||
      nativeReadback.scopeDigest!==scopeDigest) {
    notVerified('scope_or_revision_mismatch','native');
  } else {
    if (nativeReadback.verified!==true || nativeReadback.complete!==true || !Array.isArray(nativeReadback.issues) ||
        !nativeReadback.coverage || typeof nativeReadback.coverage!=='object' || Array.isArray(nativeReadback.coverage))
      notVerified('incomplete_construction_evidence','native');
    // Old native receipts have no manifestVersion and cannot carry side proofs.
    // V2 combines vertical and side candidates under a single cursor and must carry both proof arrays.
    const sideProofFields=['hostId','branchId','u0','u1','z0','z1','areaM2'];
    const sideProofMap=values=>{
      if (!Array.isArray(values)) return null;
      const map=new Map();
      for (const p of values) {
        if (!p || typeof p!=='object' || Array.isArray(p) ||
            Object.keys(p).length!==sideProofFields.length || sideProofFields.some(k=>!Object.hasOwn(p,k)) ||
            !Number.isSafeInteger(p.hostId) || p.hostId<=0 || !Number.isSafeInteger(p.branchId) || p.branchId<=0 ||
            p.hostId===p.branchId || ![p.u0,p.u1,p.z0,p.z1,p.areaM2].every(Number.isFinite) ||
            p.u1-p.u0<=2 || p.z1-p.z0<=2 || p.areaM2<=0 ||
            !Number.isFinite((p.u1-p.u0)*(p.z1-p.z0)) ||
            Math.abs((p.u1-p.u0)*(p.z1-p.z0)/1e6-p.areaM2)>1e-6) return null;
        const key=p.hostId+':'+p.branchId;
        if (map.has(key)) return null;
        map.set(key,p);
      }
      return map;
    };
    if (nativeReadback.wallContactBatch!==undefined) {
      const b=nativeReadback.wallContactBatch;
      let invalid=!b || b.complete!==true || b.status!=='complete' || b.documentIdentity!==documentIdentity ||
          b.revision!==revision || !Number.isSafeInteger(b.total) || b.total<0 || b.total>12000 ||
          b.next!==b.total || !/^[a-f0-9]{32}$/i.test(b.token??'') || !/^[a-f0-9]{64}$/i.test(b.manifestHash??'') ||
          !Array.isArray(b.unverified) || b.unverified.length!==0 || !Array.isArray(b.contacts) || b.contacts.length>b.total;
      if (!invalid) {
        if (b.manifestVersion===2) {
          const side=sideProofMap(b.sideContacts), top=sideProofMap(nativeReadback.wallSideContinuations);
          invalid=!side || !top || side.size!==top.size || b.contacts.length+side.size>b.total ||
            [...side].some(([key,p])=>!top.has(key)||sideProofFields.some(k=>p[k]!==top.get(key)[k]));
        } else {
          invalid=Object.hasOwn(b,'manifestVersion') || Object.hasOwn(b,'sideContacts') ||
            Object.hasOwn(nativeReadback,'wallSideContinuations');
        }
      }
      if(invalid) notVerified('incomplete_native_wall_contact_batch','native');
    } else if (Object.hasOwn(nativeReadback,'wallSideContinuations')) {
      notVerified('incomplete_native_wall_contact_batch','native');
    }
    const remainingExemptions=new Set(constructionExemptions);
    const nativeIssues=Array.isArray(nativeReadback.issues)?nativeReadback.issues:[];

    const coverage=nativeReadback.coverage;
    if (coverage && typeof coverage==='object'){
      const {expectedM2,coveredM2,ratio,threshold,meetsThreshold,uncoveredBounds}=coverage;
      const numeric=[expectedM2,coveredM2,ratio,threshold].every(Number.isFinite)
        && expectedM2>0 && coveredM2>=0 && coveredM2<=expectedM2+1e-6 && ratio>=0 && ratio<=1
        && threshold>0 && threshold<=1 && Math.abs(ratio-coveredM2/expectedM2)<1e-6;
      const locations=Array.isArray(uncoveredBounds)?uncoveredBounds.map(boxes):[];
      if (!numeric || meetsThreshold!==(ratio+1e-12>=threshold) ||
          !Array.isArray(uncoveredBounds) || locations.some(b=>!b) ||
          (ratio===1 && locations.length>0) || (ratio<1-1e-9 && !locations.length))
        notVerified('inconsistent_floor_coverage','native');
      else coverageSummary={expectedM2,coveredM2,uncoveredM2:Math.max(0,expectedM2-coveredM2),ratio,threshold,
        meetsThreshold,locationCount:locations.length,uncoveredBounds:locations};
      if (numeric && ratio+1e-12<threshold && !nativeIssues.some(i=>i?.severity==='P0'&&i?.code==='FLOOR_COVERAGE_LOW')){
        findings.push(issueSummary({severity:'P0',code:'FLOOR_COVERAGE_LOW',bounds:locations.find(Boolean)},'native'));
      }
    }

    for (const item of nativeIssues) {
      if (!item || typeof item!=='object') {notVerified('malformed_construction_evidence','native'); continue;}
      const normalized=issueSummary(item,'native');
      if (normalized.severity==='unknown') { uncertainties.push(normalized); continue; }
      const candidates=[...remainingExemptions].filter(e=>validExemption(normalized,e));
      if(candidates.length===1){waived.push({...normalized,reasonCategory:candidates[0].reasonCategory});remainingExemptions.delete(candidates[0]);}
      else findings.push(normalized);
    }
    if (remainingExemptions.size) notVerified('unmatched_or_duplicate_construction_exemption','native');
    // Review both valid comparisons and known omissions from a partially
    // observed audit. Unknown observations never promote a pass.
    const diff=analyzeCadCompletenessDiff({expectedScopeLedger,nativeReadback,exemptions:exemptions??[]});
    if (!diff.unverified.some(item=>['scope_digest_mismatch','missing_scope_ledger','unregistered_coordinate_frame'].includes(item.code))) {
      levelBindings=diff.levelBindings.filter(row=>floorLabel(row.floorKey)&&Number.isSafeInteger(row.levelId)).map(row=>({
        ...row,elevationMm:number(row.elevationMm)??null}));
      for(const row of diff.matched) matchedByKind[row.kind]=(matchedByKind[row.kind]??0)+1;
    }
    if (diff.documentIdentity!==documentIdentity || (diff.documentRevision??diff.revision)!==revision ||
        diff.verified!==true) notVerified('incomplete_cad_comparison','cad');
    for (const item of diff.unresolvedOmissions??[]) findings.push(issueSummary({...item,severity:'P0'},'cad'));
    for (const item of diff.unverified??[]) uncertainties.push(issueSummary(item,'cad'));
    for (const item of diff.exempted??[]) waived.push({...issueSummary(item,'cad'),
      reasonCategory:typeof item.exemption?.reasonCategory==='string'&&/^[a-z_]{1,64}$/.test(item.exemption.reasonCategory)?item.exemption.reasonCategory:null});
  }
  const status=findings.length?'Blocker':uncertainties.length?'unknown':'Pass';
  const {reviewGroups,markdown}=renderCompletenessReview({findings,uncertainties,waived,
    stageOnly,revision,coverageSummary,levelBindings,matchedByKind});
  return {schemaVersion:1,readOnly:true,scopeDigest,revision,modelingMode,
    title:stageOnly?'阶段漏项与构造风险清单':'防漏建签发核验',
    status,blocking:!stageOnly&&status!=='Pass',readyForIssue:!stageOnly&&status==='Pass',
    verified:uncertainties.length===0,unresolvedOmissionCount:findings.length,
    findings,uncertainties,waived,reviewGroups,coverageSummary,levelBindings,matchedByKind,markdown,
    evidenceBoundary:'read_only_same_revision_evidence_not_a_model_write_or_issue_approval'};
}

