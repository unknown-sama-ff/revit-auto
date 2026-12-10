const lanes = Object.freeze(['electrical', 'duct', 'water']);
const finite = (value, name) => {
  if (!Number.isFinite(value) || Math.abs(value) > 1e7) throw new TypeError(`${name} must be a bounded finite millimeter value`);
  return value;
};
const size = (value, name, min = 0, max = 5000) => {
  finite(value, name);
  if (value < min || value > max) throw new RangeError(`${name} must be within [${min}, ${max}] mm`);
  return value;
};

/** Conservative vertical stacking only; no measured-route or code-compliance claims. */
export function planMepElevationZoning({zones, minClearanceMm = 2200, structureReserveMm = 25, interLayerGapMm = 25} = {}) {
  size(minClearanceMm, 'minClearanceMm', 2200);
  size(structureReserveMm, 'structureReserveMm', 0, 2000);
  size(interLayerGapMm, 'interLayerGapMm', 0, 2000);
  if (!Array.isArray(zones) || zones.length < 1 || zones.length > 100) throw new RangeError('Expected 1..100 zones');
  const keys = new Set();
  const rows = zones.map(({key, floorTopMm, structuralUndersidesMm, runs}) => {
    if (typeof key !== 'string' || !key.trim() || key.length > 80 || keys.has(key)) throw new TypeError('Expected unique zone key');
    keys.add(key);
    finite(floorTopMm, 'floorTopMm');
    if (!Array.isArray(structuralUndersidesMm) || !structuralUndersidesMm.length || structuralUndersidesMm.length > 100) throw new RangeError('Expected 1..100 verified structure heights');
    const ceilingMm = Math.min(...structuralUndersidesMm.map(value => finite(value, 'structuralUndersidesMm')));
    if (ceilingMm <= floorTopMm) throw new RangeError('Structural underside must be above floor top on the same datum');
    if (!Array.isArray(runs) || !runs.length || runs.length > 100) throw new RangeError('Expected 1..100 service envelopes');
    const envelopes = new Map();
    for (const {discipline, outsideHeightMm, allowanceAboveMm = 0, allowanceBelowMm = 0} of runs) {
      if (!lanes.includes(discipline)) throw new TypeError('Unknown discipline');
      const height = size(outsideHeightMm, 'outsideHeightMm', 1);
      const above = size(allowanceAboveMm, 'allowanceAboveMm', 0, 2000);
      const below = size(allowanceBelowMm, 'allowanceBelowMm', 0, 2000);
      const total = height + above + below;
      const group = envelopes.get(discipline) ?? {total: 0, runs: []};
      group.total = Math.max(group.total, total);
      group.runs.push({height, above, below});
      envelopes.set(discipline, group);
    }
    let nextTop = ceilingMm - structureReserveMm;
    const stack = lanes.flatMap(discipline => {
      if (!envelopes.has(discipline)) return [];
      const {total, runs: items} = envelopes.get(discipline);
      const topMm = nextTop;
      const bottomMm = topMm - total;
      nextTop = bottomMm - interLayerGapMm;
      return [{discipline, topMm, bottomMm, occupiedHeightMm: total, suggestedRuns: items.map(({height, above, below}) => ({
        outsideHeightMm: height, allowanceAboveMm: above, allowanceBelowMm: below,
        outsideTopMm: topMm - above, outsideBottomMm: topMm - above - height, centerMm: topMm - above - height / 2,
      }))}];
    });
    const headroomMm = stack.at(-1).bottomMm - floorTopMm;
    const shortfallMm = Math.max(0, minClearanceMm - headroomMm);
    return {key, floorTopMm, ceilingMm, headroomMm, shortfallMm, status: shortfallMm > 1e-7 ? 'insufficient_vertical_space' : 'review_candidate',
      layers: shortfallMm > 1e-7 ? [] : stack};
  });
  return {readOnly: true, minClearanceMm, structureReserveMm, interLayerGapMm, zones: rows,
    nextChecks: ['native_solid_and_floor_probe', 'horizontal_clearance_and_bend_takeout', 'CAD_system_and_gravity_slope', 'RFI_before_deviation']};
}
