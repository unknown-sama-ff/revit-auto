// A read-only screen for L3 elevation intervals. Never emits a Revit write.
export function continuousElevationWindow(input) {
  const {sections, anchors, minClearanceMm=2200, separationMm=25, takeoutMm, originalElevationMm} = input ?? {};
  const finite = v => typeof v === 'number' && Number.isFinite(v);
  const hold = reason => ({status:'hold',reason});
  if (!Array.isArray(sections) || sections.length<1 || sections.length>100 ||
      !Array.isArray(anchors) || anchors.length!==2 ||
      ![minClearanceMm,separationMm,takeoutMm,originalElevationMm].every(finite) ||
      minClearanceMm<2200 || separationMm<0 || takeoutMm<=0)
    return hold('missing_route_constraints');
  if (sections.some(s=>!s || !s.nativeEnvelopeVerified || !s.cadContinuityVerified ||
      typeof s.service!=='string' || !s.service.trim() || s.service!==sections[0].service ||
      ![s.floorTopMm,s.ceilingBottomMm,s.heightMm].every(finite) || s.heightMm<=0 ||
      (s.obstacleTopMm!==null && !finite(s.obstacleTopMm))))
    return hold('missing_verified_envelope_or_service');
  if (anchors.some(a=>!a || !a.externalConnectionVerified || !finite(a.availableMm) || a.availableMm<0))
    return hold('missing_fixed_anchor_evidence');
  const minimum=Math.max(...sections.map(s=>Math.max(s.floorTopMm+minClearanceMm,
    s.obstacleTopMm===null?-Infinity:s.obstacleTopMm+separationMm)));
  const ceilingMaximum=Math.min(...sections.map(s=>s.ceilingBottomMm-s.heightMm-separationMm));
  // A 45° transition advances one millimeter per millimeter of rise, in addition to measured takeout stock.
  const stockRise=Math.min(...anchors.map(a=>a.availableMm-takeoutMm));
  const elevationMm=Math.max(minimum,originalElevationMm);
  const maximum=Math.min(ceilingMaximum,originalElevationMm+stockRise);
  const evidence={minimumBottomMm:minimum,maximumBottomMm:maximum,ceilingMaximumBottomMm:ceilingMaximum,
    anchorRiseCapacityMm:stockRise,requiredRiseMm:elevationMm-originalElevationMm};
  if (elevationMm>maximum) return {...hold(elevationMm>ceilingMaximum?'insufficient_vertical_window':'insufficient_anchor_stock'),evidence};
  return {status:'candidate',elevationMm,evidence,requiresNative:['fitting_takeout','reciprocal_connections','solid_clash','headroom','no_warnings']};
}
export function computeTrayOffset45Budget(input) {
  const finite = x => typeof x === 'number' && Number.isFinite(x);
  const hold = reason => ({status:'hold', reason});
  if (!input || input.sameServiceVerified !== true || input.protectedEndpointsVerified !== true ||
      input.sourceRouteVerified !== true) return hold('missing_route_evidence');
  const { gapMm, riseMm, left, right, stockFloorMm=800 } = input;
  const validSide = side => side && [side.borrowableMm, side.elbowTakeoutMm, side.retainedStraightMm]
    .every(finite) && side.borrowableMm >= 0 && side.elbowTakeoutMm > 0 && side.retainedStraightMm >= 0;
  if (![gapMm, riseMm, stockFloorMm].every(finite) || gapMm <= 0 || Math.abs(riseMm) < 0.1 ||
      stockFloorMm < 800 || !validSide(left) || !validSide(right))
    return hold('invalid_or_missing_measured_stock');
  const startLeadMm = Math.max(stockFloorMm, left.elbowTakeoutMm + left.retainedStraightMm);
  const endLeadMm = Math.max(stockFloorMm, right.elbowTakeoutMm + right.retainedStraightMm);
  const transitionAdvanceMm = Math.abs(riseMm);
  const minSpanMm = startLeadMm + transitionAdvanceMm + endLeadMm;
  const totalBorrowMm = Math.max(0, minSpanMm - gapMm);
  if (totalBorrowMm > left.borrowableMm + right.borrowableMm)
    return {...hold('insufficient_contiguous_stock'), minSpanMm, totalBorrowMm};
  const borrowLeftMm = Math.min(left.borrowableMm, Math.max(totalBorrowMm - right.borrowableMm, totalBorrowMm / 2));
  return {status:'candidate', minSpanMm, totalBorrowMm, startLeadMm, endLeadMm, transitionAdvanceMm,
    transitionLengthMm:Math.SQRT2*transitionAdvanceMm, borrowLeftMm, borrowRightMm:totalBorrowMm-borrowLeftMm,
    requiresNativeChecks:['fitting_geometry','full_solid_collision','linked_floor_clearance','unchanged_outer_connections','bidirectional_connections','zero_warnings']};
}

// Read-only symmetric four-bend dogleg screen. Distances are stock-centerline
// stations; the native executor must independently verify the swept solids.
export function computeTrayHorizontalDetour(input) {
  const hold = reason => ({status:'hold',reason});
  const finite = value => typeof value === 'number' && Number.isFinite(value);
  if (!input || input.sameServiceVerified !== true || input.sourceRouteVerified !== true ||
      input.protectedEndpointsVerified !== true) return hold('missing_route_evidence');
  const {spanMm, offsetMm, crossStartMm, crossEndMm, trayWidthMm,
    measuredTakeoutMm, retainedStraightMm, transverseObstacleEdgeMm,
    elevationMm, trayHeightMm, floorTopMm, ceilingBottomMm,
    separationMm=25, minClearanceMm=2200} = input;
  if (![spanMm,offsetMm,crossStartMm,crossEndMm,trayWidthMm,measuredTakeoutMm,retainedStraightMm,
    transverseObstacleEdgeMm,elevationMm,trayHeightMm,floorTopMm,ceilingBottomMm,
    separationMm,minClearanceMm].every(finite) || spanMm<=0 || Math.abs(offsetMm)<0.1 ||
    crossStartMm<0 || crossEndMm<=crossStartMm || crossEndMm>spanMm ||
    trayWidthMm<=0 || trayHeightMm<=0 || measuredTakeoutMm<=0 || retainedStraightMm<0 ||
    transverseObstacleEdgeMm<0 || separationMm<0 || minClearanceMm<2200)
    return hold('invalid_or_missing_measured_stock');
  const absOffset=Math.abs(offsetMm), halfWidth=trayWidthMm/2;
  if (absOffset < transverseObstacleEdgeMm+halfWidth+separationMm)
    return hold('insufficient_transverse_window');
  const bottom=elevationMm-trayHeightMm/2, top=elevationMm+trayHeightMm/2;
  if (bottom-floorTopMm < minClearanceMm || ceilingBottomMm-top < separationMm)
    return hold('insufficient_vertical_window');
  const diagonal=Math.SQRT2*absOffset;
  if (diagonal<2*measuredTakeoutMm+retainedStraightMm)
    return hold('insufficient_diagonal_stock');
  // Keep both turns and the tray width clear of the obstacle station interval.
  const setback=halfWidth+separationMm+measuredTakeoutMm;
  const runStart=crossStartMm-setback, runEnd=crossEndMm+setback;
  const depart=runStart-absOffset, returnEnd=runEnd+absOffset;
  const lead=measuredTakeoutMm+retainedStraightMm;
  if (depart<lead || spanMm-returnEnd<lead) return hold('insufficient_contiguous_stock');
  return {status:'candidate', elevationMm, floorClearanceMm:bottom-floorTopMm,
    waypoints:[[0,0],[depart,0],[runStart,offsetMm],[runEnd,offsetMm],[returnEnd,0],[spanMm,0]]
      .map(([stationMm,lateralMm])=>({stationMm,lateralMm})),
    requiresNativeChecks:['fitting_geometry','full_solid_collision','linked_floor_clearance',
      'unchanged_outer_connections','bidirectional_connections','zero_warnings']};
}
