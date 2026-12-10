/** Bounded Z alternatives from measured envelopes; never permits model writes. */
export function verticalCrossingBands({centerMm,heightMm,obstacleBottomMm,obstacleTopMm,floorTopMm,ceilingBottomMm,clearanceMm=2200,separationMm=25,maxShiftMm=300}) {
  const inputs=[centerMm,heightMm,obstacleBottomMm,obstacleTopMm,floorTopMm,ceilingBottomMm,clearanceMm,separationMm,maxShiftMm];
  if (!inputs.every(Number.isFinite)||heightMm<=0||obstacleTopMm<obstacleBottomMm||floorTopMm>=ceilingBottomMm||clearanceMm<2200||separationMm<0||maxShiftMm<0||maxShiftMm>300) throw new TypeError('invalid_measured_crossing_envelopes');
  const h=heightMm/2, lo=Math.max(floorTopMm+clearanceMm+h,centerMm-maxShiftMm), hi=Math.min(ceilingBottomMm-h-separationMm,centerMm+maxShiftMm);
  const upper=Math.max(lo,obstacleTopMm+h+separationMm), lower=Math.min(hi,obstacleBottomMm-h-separationMm);
  return {floorLimitedCenterMm:lo,ceilingLimitedCenterMm:hi, upper:upper<=hi?[upper,hi]:null,lower:lower>=lo?[lo,lower]:null};
}
/** Offset fit with eligible native straight stock supplied separately per preserved far end. */
export function offsetStockFit({gapMm,borrowBeforeMm=0,borrowAfterMm=0,shiftMm,angle,straightReserveMm}) {
  const inputs=[gapMm,borrowBeforeMm,borrowAfterMm,shiftMm,straightReserveMm];
  if(!inputs.every(Number.isFinite)||gapMm<0||borrowBeforeMm<0||borrowAfterMm<0||straightReserveMm<0||!shiftMm||![45,90].includes(angle)) throw new TypeError('invalid_crossing_stock');
  const minimum=2*straightReserveMm+(angle===45?Math.abs(shiftMm):0);
  const available=gapMm+borrowBeforeMm+borrowAfterMm;
  return {fits:available>=minimum,minimumMm:minimum,availableMm:available,deficitMm:Math.max(0,minimum-available),reviewOnly:true};
}
