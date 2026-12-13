import {reviewPortLedTray, planPairedTrayStock} from './port-led-tray-preflight.mjs';
import {screenSupportStations} from './support-station-screen.mjs';

const id = x => Number.isSafeInteger(x) && x > 0;
const label = x => typeof x === 'string' && x.trim() === x && x.length > 0;
const requireThat = (ok, code) => { if (!ok) throw Error(code); };
const distinct = xs => xs.every(id) && new Set(xs).size === xs.length;
const evidence = (row, revision) => {
  const {kind, service, sources, data} = row;
  requireThat(label(service) && Array.isArray(sources) && sources.length > 0 &&
    sources.length <= 16 && sources.every(s => s?.service === service) &&
    distinct(sources.map(s => s.id)), 'source_service_conflict');
  const scope = (...ids) => requireThat(ids.length === sources.length && distinct(ids) &&
    ids.every(i => sources.some(s => s.id === i)), 'source_scope_mismatch');
  switch (kind) {
    case 'wet_drop': {
      scope(data.pipeId, data.referenceHeadId);
      requireThat(data.classification === 'FireProtectWet' && id(data.systemId) &&
        sources.every(s => s.systemId === data.systemId) && id(data.targetDuctId) &&
        !sources.some(s => s.id === data.targetDuctId) &&
        Number.isFinite(data.ductWidthMm) && data.ductWidthMm > 1200.000001 &&
        data.reciprocalFarEnds === 2, 'wet_route_unproven');
      const ids = data.auditWitnessIds ?? [];
      requireThat(Array.isArray(ids) && ids.length <= 32 && distinct(ids), 'invalid_witness_scope');
      // Witness ids request inspection, never permission to ignore a modified object.
      return {sprinklerProbeOnly:true, sourcePipeId:data.pipeId, referenceHeadId:data.referenceHeadId,
        targetDuctId:data.targetDuctId, ...(ids.length ? {auditWitnessIds:[...ids]} : {})};
    }
    case 'paired_borrow': {
      scope(data.anchorId, data.donorId);
      requireThat(data.reciprocalUnbranched === true && id(data.supportId) &&
        id(data.deckId) && id(data.linkId) && data.anchorVerified === true &&
        data.supportClashes === 0, 'support_reseat_unverified');
      const result = planPairedTrayStock(data);
      requireThat(result.estimatedFits && result.residualsMm.every(Number.isFinite), 'bend_stock_exhausted');
      return {...result,supportId:data.supportId,deckId:data.deckId,linkId:data.linkId};
    }
    case 'port_tee': {
      requireThat(data.fitting?.service === service && Array.isArray(data.legs),'tee_service_conflict');
      scope(...data.legs.map(l=>l.far.ownerId));
      return reviewPortLedTray({...data,revision});
    }
    case 'seismic_frame': {
      scope(data.runId);
      requireThat(data.kind === 'seismic' && ['left','right'].includes(data.braceSide) &&
        [data.heightMm,data.depthMm,data.widthMm].every(n=>Number.isFinite(n) && n>0) &&
        data.heightMm-data.depthMm >= 200 && data.widthMm <= data.depthMm &&
        data.bottomZMm-data.floorTopZMm >= row.clearanceMm, 'brace_envelope_invalid');
      const screen = screenSupportStations([data]);
      requireThat(!screen.holds.length, 'support_station_unverified');
      return {...screen.candidates[0],braceSide:data.braceSide,manufacturerReviewRequired:true};
    }
    default: throw Error('unknown_coordination_kind');
  }
};

// Read-only batch preflight, not a new write channel. Each proposal must still pass
// a native rollback probe and be re-planned on a fresh revision after a commit.
export function planCoordinationBatch({mode,documentIdentity,expectedRevision,minClearanceMm,rows}) {
  requireThat(mode === 'coordination' && label(documentIdentity) &&
    Number.isSafeInteger(expectedRevision) && expectedRevision >= 0 &&
    Number.isFinite(minClearanceMm) && minClearanceMm >= 2200 &&
    Array.isArray(rows) && rows.length > 0 && rows.length <= 100 &&
    rows.every(r=>label(r?.key)) && new Set(rows.map(r=>r.key)).size === rows.length,
    'invalid_coordination_batch');
  const revision={documentIdentity,expectedRevision};
  const used=new Set();
  const items=rows.map(row=>{
    const {key,kind}=row;
    try {
      requireThat(Number.isFinite(row.clearanceMm) && row.clearanceMm >= minClearanceMm &&
        row.clashes === 0 && row.warnings === 0 && row.oneWay === 0, 'coordination_quality_hold');
      const proposal=evidence(row,revision);
      const targets=row.sources.map(s=>s.id);
      if(kind==='paired_borrow')targets.push(row.data.supportId);
      requireThat(distinct(targets) && !targets.some(i=>used.has(i)), 'overlap_replan_required');
      targets.forEach(i=>used.add(i));
      return {key,kind,targets,proposal,status:'rollback_probe_required',executionMode:'atomic'};
    } catch(e) {
      return {key,kind,status:'hold',code:e instanceof TypeError?'invalid_evidence':e.message};
    }
  });
  return {...revision,minClearanceMm,items,nativeWriteAuthorized:false};
}
