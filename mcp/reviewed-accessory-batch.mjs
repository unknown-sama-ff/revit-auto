import {buildMepR19RoutingOperations} from './cad-mep-stage.mjs';
// Eligibility is not native acceptance; the caller must still preview, commit and read back.
export function planReviewedInlineAccessories(rows) {
  if (!Array.isArray(rows) || rows.length > 100) throw Error('invalid_batch_size');
  const groups=[], holds=[], seen=new Set();
  const key=r=>JSON.stringify([r?.mepCurveId,r?.position?.xMm,r?.position?.yMm,r?.position?.zMm]);
  const keys=rows.map(key), duplicates=new Set(keys.filter((k,i)=>keys.indexOf(k)!==i));
  for(const r of rows){
    const cause=!r || !Number.isSafeInteger(r.mepCurveId)||r.mepCurveId<=0 || !Number.isSafeInteger(r.symbolId)||r.symbolId<=0 ? 'invalid_native_ids'
      : !['xMm','yMm','zMm'].every(k=>Number.isFinite(r.position?.[k])) ? 'station_unverified'
      : duplicates.has(key(r)) ? 'duplicate_station'
      : !r.evidenceRef?.trim?.() || !r.systemType || r.systemType!==r.symbolSystemType ? 'system_or_design_unverified'
      : r.portCount!==2 || !(r.faceToFaceMm>0) || !Number.isFinite(r.faceToFaceMm) || !Number.isFinite(r.availableStockMm) || r.availableStockMm<=r.faceToFaceMm ? 'insufficient_inline_stock'
      : !['coordination','certified'].includes(r.productStatus) || (r.requireCertified!==false && (r.productStatus!=='certified'||!r.productEvidence?.trim?.())) ? 'product_unverified' : null;
    if(cause){holds.push({station:key(r),cause});continue;}
    const [operation]=buildMepR19RoutingOperations({inlineAccessories:[{mepCurveId:r.mepCurveId,symbolId:r.symbolId,position:r.position,id:'inline_'+(groups.length+1)}]});
    groups.push({operation,evidenceRef:r.evidenceRef,productStatus:r.productStatus});
  }
  return {groups,holds};
}
