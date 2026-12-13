import { screenSupportStations } from './support-station-screen.mjs';
import { planReviewedInlineAccessories } from './reviewed-accessory-batch.mjs';
import { planSystemInsulation } from './cad-mep-stage.mjs';
const reference = x => typeof x === 'string' && x.trim().length > 0 && x.length <= 160;
const portKey = x => typeof x === 'string' && /^[1-9]\d*:\d+$/.test(x) && x.split(':').every(p=>Number.isSafeInteger(Number(p)));
const candidateKinds = new Set(['sprinkler_riser','branch_junction','pipe_bridge','duct_cap','tray_bridge']);
const boundaryKinds = new Set(['east_zone_boundary','tower_riser_boundary']);
export function terminalCloseoutReview(rows) {
 if (!Array.isArray(rows) || rows.length > 512) throw new Error('invalid_closeout_scope');
 const counts = new Map(), result = {reviewOnly:true,ready:[],boundaries:[],holds:[]};
 for(const r of rows) if(portKey(r?.port)) counts.set(r.port,(counts.get(r.port)??0)+1);
 for(const r of rows){
  const port = r?.port;
  const issue = !portKey(port) ? 'invalid_native_port'
    : counts.get(port)>1 ? 'duplicate_port'
    : r.liveOpenVerified!==true ? 'native_open_state_unverified'
    : !reference(r.cadRef) ? 'cad_evidence_missing'
    : boundaryKinds.has(r.kind) ? (r.destinationVerified===true?null:'boundary_destination_unproved')
    : !candidateKinds.has(r.kind) ? 'endpoint_role_unproved'
    : r.topologyVerified!==true ? 'topology_unproved'
    : r.kind==='sprinkler_riser' && r.existingTerminalAbsent!==true ? 'sprinkler_duplicate_or_unknown'
    : r.kind==='duct_cap' && r.cadTerminalVerified!==true ? 'end_cap_role_unproved'
    : r.systemVerified!==true ? 'system_unproved'
    : r.completeSolidCheck!==true || r.nonRegisteredClashes!==0 ? 'collision_not_cleared'
    : !Number.isFinite(r.netClearanceMm) || r.netClearanceMm<2200 ? 'headroom_not_cleared'
    : null;
  if(issue){result.holds.push({port:portKey(port)?port:null,cause:issue});continue;}
  const destination=boundaryKinds.has(r.kind)?result.boundaries:result.ready;
  destination.push({port,kind:r.kind,cadRef:r.cadRef});
 }
 return result;
}
export function reviewDeliveryWave({kind, rows, policy}) {
 switch(kind) {
  case 'terminal': return terminalCloseoutReview(rows);
  case 'accessory': return {...planReviewedInlineAccessories(rows),reviewOnly:true};
  case 'support': return {...screenSupportStations(rows),reviewOnly:true};
  case 'insulation': return {...planSystemInsulation(rows,policy),reviewOnly:true};
  default: throw new Error('unknown_delivery_review_kind');
 }
}
