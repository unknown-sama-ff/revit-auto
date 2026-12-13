// Read-only screening of reviewed support stations. Never an installation design.
export function screenSupportStations(rows) {
  if (!Array.isArray(rows) || rows.length > 10000) throw Error('invalid station list');
  const seen = new Set(), candidates = [], holds = [];
  const pos = n => Number.isFinite(n) && n > 0;
  for (const r of rows) {
    if (!r || !Number.isSafeInteger(r.stationId) || r.stationId <= 0 || seen.has(r.stationId)) throw Error('invalid or duplicate station');
    seen.add(r.stationId);
    const reasons = [];
    if (!['combined','seismic'].includes(r.kind)) reasons.push('support_kind_unknown');
    for (const key of ['anchorDetail','loadReview','sectionDetail','spacingReference']) {
      if (typeof r[key] !== 'string' || !r[key].trim()) reasons.push(key);
    }
    if (!pos(r.maxSpacingMm) || !pos(r.actualSpacingMm) || r.actualSpacingMm > r.maxSpacingMm) reasons.push('spacing');
    if (!Number.isFinite(r.bottomZMm) || !Number.isFinite(r.floorTopZMm) || r.bottomZMm-r.floorTopZMm < 2200) reasons.push('headroom');
    if (r.structuralAnchorVerified !== true || r.lightsChecked !== true || r.completeSolidCheck !== true || r.hardClashes !== 0) reasons.push('geometry_unverified');
    if (!Array.isArray(r.sectionLengthsMm) || !r.sectionLengthsMm.length || !r.sectionLengthsMm.every(pos) || !Number.isSafeInteger(r.anchorCount) || r.anchorCount <= 0) reasons.push('boq_incomplete');
    if (reasons.length) holds.push({stationId:r.stationId,reasons});
    else candidates.push({stationId:r.stationId,name:r.kind==='seismic'?'RA_自建_抗震支架':'RA_自建_综合支吊架',steelLengthM:r.sectionLengthsMm.reduce((a,b)=>a+b,0)/1000,anchorCount:r.anchorCount});
  }
  return {candidates,holds,estimatedSteelM:candidates.reduce((a,b)=>a+b.steelLengthM,0),estimatedAnchors:candidates.reduce((a,b)=>a+b.anchorCount,0),installedBoq:false};
}

/**
 * Derive coordination stations on one measured straight corridor. Offsets are
 * chainages; caller splits at direction changes and supplies required offsets
 * beside fittings and on either side of penetrations. No family/write operations.
 */
export function planSupportChainages({lengthMm, requiredOffsetsMm = [], maxGravityMm,
  duty, diameterMm, ductAreaM2, sideSpacingMm, longitudinalSpacingMm}) {
  const positive = n => Number.isFinite(n) && n > 0;
  if (!positive(lengthMm) || lengthMm > 1e6 || !positive(maxGravityMm) || maxGravityMm > 3500 ||
      !Array.isArray(requiredOffsetsMm) || requiredOffsetsMm.length > 500 ||
      requiredOffsetsMm.some(n => !Number.isFinite(n) || n < 0 || n > lengthMm))
    throw Error('invalid reviewed support chainage');
  if (!['fire','smoke','main_tray','other'].includes(duty) ||
      (duty === 'fire' && !positive(diameterMm)) || (duty === 'smoke' && !positive(ductAreaM2)) ||
      [sideSpacingMm,longitudinalSpacingMm].some(n => n !== undefined && !positive(n)))
    throw Error('missing support system dimensions or invalid spacing');
  const eligible = duty === 'main_tray' || (duty === 'fire' && diameterMm >= 65)
    || (duty === 'smoke' && ductAreaM2 >= .38);
  const stations = new Map();
  function add(x, tag) {
    if (!stations.has(x)) stations.set(x, new Set());
    stations.get(x).add(tag);
  }
  function subdivide(a,b,max,tag) {
    const n = Math.ceil((b-a)/max);
    if (!Number.isFinite(n) || n > 5000 || stations.size+n > 10000)
      throw Error('support chainage cap exceeded');
    for (let i = 1; i < n; i++) add(a + (b-a)*i/n,tag);
  }
  // Ends are review stations, not automatic anchors. Required offsets stay exact.
  const anchors = [...new Set([0,lengthMm,...requiredOffsetsMm])].sort((a,b)=>a-b);
  anchors.forEach(x=>add(x,requiredOffsetsMm.includes(x)?'required_gravity':'boundary_review'));
  for(let i=1;i<anchors.length;i++) subdivide(anchors[i-1],anchors[i],maxGravityMm,'gravity');
  if (eligible) for(const [limit,tag] of [
    [Math.min(12000,sideSpacingMm ?? 12000),'seismic_side'],
    [Math.min(24000,longitudinalSpacingMm ?? 24000),'seismic_longitudinal']
  ]) {
    add(0,tag); add(lengthMm,tag);
    subdivide(0,lengthMm,limit,tag);
  }
  return [...stations].sort(([a],[b])=>a-b).map(([chainageMm,tags])=>({chainageMm,tags:[...tags]}));
}

// Local X across corridor; the diagonal foot is on the outer face of the rod.
// This plans a coordination envelope only. Native contact + clash checks remain mandatory.
export function planLateralSeismicFrame({duty,ductAreaM2,diameterMm,outerWidthMm,
  wrappedBottomMm,soffitMm,floorTopMm,side,sideGapMm=65,dropMm=5}) {
  if (![outerWidthMm,wrappedBottomMm,soffitMm,floorTopMm,sideGapMm,dropMm].every(Number.isFinite) ||
    !['left','right'].includes(side) || sideGapMm<30 || sideGapMm>300 || dropMm<0 || dropMm>20 ||
    !(duty==='main_tray'||(duty==='smoke'&&Number.isFinite(ductAreaM2)&&ductAreaM2>=.38)||
       (duty==='fire'&&Number.isFinite(diameterMm)&&diameterMm>=65))) throw Error('unsupported lateral frame station');
  const widthMm=outerWidthMm+2*sideGapMm,depthMm=40,frameWidthMm=16;
  const bottomMm=wrappedBottomMm-depthMm-dropMm,heightMm=soffitMm-bottomMm;
  if (outerWidthMm<=0 || widthMm<200 || widthMm>6000 || heightMm<240 || heightMm>5000 ||
      bottomMm-floorTopMm<2200) throw Error('frame outside clearance or geometry limits');
  const rod=widthMm/2-frameWidthMm/2,run=heightMm-depthMm;
  return {familyName:'RA_自建_抗震支吊架',purpose:'协调占位，待厂家深化与锚栓承载复核',
    geometry:{geometryKind:'mep_support_frame',widthMm,heightMm,depthMm,frameWidthMm,seismicBrace:side},
    bottomMm,anchorOffsetsMm:[-rod,rod,(side==='left'?-1:1)*(rod+run)],requiresNativeProof:true};
}
