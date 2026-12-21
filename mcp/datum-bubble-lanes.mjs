/** Plan datum-head lanes in measured sheet coordinates; this does not edit datum geometry. */
export function planDatumBubbleLanes({ frame, heads, obstacles = [], gapMm = 2, writeScope } = {}) {
  const rect = (r) => ['minX','minY','maxX','maxY'].every(k => Number.isFinite(r?.[k])) &&
    r.minX < r.maxX && r.minY < r.maxY;
  if (!rect(frame) || !Array.isArray(heads) || heads.length > 500 ||
      !Array.isArray(obstacles) || obstacles.length > 2000 || obstacles.some(o => !rect(o?.box)) ||
      !Number.isFinite(gapMm) || gapMm < 0) throw new Error('Invalid datum layout geometry');
  const ids = new Set();
  for (const h of heads) {
    if (!h || typeof h.id !== 'string' || !h.id.trim() || ids.has(h.id) ||
        !rect(h.box) || !['x','y'].includes(h.along) ||
        (h.datumAxis!==undefined && !['x','y'].includes(h.datumAxis)) ||
        !Array.isArray(h.offsetsMm) || h.offsetsMm.length > 32 ||
        !h.offsetsMm.every(Number.isFinite) ||
        (h.priority !== undefined && !Number.isFinite(h.priority))) throw new Error('Invalid datum head');
    ids.add(h.id);
  }
  const inside = b => b.minX >= frame.minX && b.maxX <= frame.maxX &&
    b.minY >= frame.minY && b.maxY <= frame.maxY;
  const conflict = (a,b) => a.minX < b.maxX+gapMm && b.minX < a.maxX+gapMm &&
    a.minY < b.maxY+gapMm && b.minY < a.maxY+gapMm;
  const fixed = obstacles.map((o,i) => ({id:o.id ?? 'obstacle:'+i, box:o.box}));
  const cmp = (a,b) => a.id < b.id ? -1 : Number(a.id > b.id);
  const movable = heads.filter(h=>h.offsetsMm.length).sort((a,b)=>(b.priority??0)-(a.priority??0)||cmp(a,b));
  const unresolved = [], planned = [];
  // Keep every original head reserved until it has a provably safe destination.
  const reserved = new Map(heads.map(h => [h.id, h.box]));
  for (const h of [...movable,...heads.filter(h=>!h.offsetsMm.length).sort(cmp)]) {
    const choices = [...new Set(h.offsetsMm.length ? h.offsetsMm : [0])]
      .sort((a,b)=>Math.abs(a)-Math.abs(b)||a-b);
    const blockers = new Set();
    let chosen;
    for (const deltaMm of choices) {
      const dx = h.along === 'x' ? deltaMm : 0, dy = h.along === 'y' ? deltaMm : 0;
      const box = {minX:h.box.minX+dx,maxX:h.box.maxX+dx,minY:h.box.minY+dy,maxY:h.box.maxY+dy};
      if (!inside(box)) { blockers.add('layout_boundary'); continue; }
      const seen = [...fixed,...Array.from(reserved,([id,box])=>({id,box,head:true}))]
        .filter(o=>!(o.head&&o.id===h.id)&&conflict(o.box,box));
      if (seen.length) { seen.forEach(o=>blockers.add(o.id)); continue; }
      chosen = {id:h.id,deltaMm,along:h.along,box,...(h.datumAxis?{datumAxis:h.datumAxis}:{})};
      break;
    }
    if (chosen) { reserved.set(h.id,chosen.box); planned.push(chosen); }
    else unresolved.push({id:h.id,originalBox:{...h.box},blockers:[...blockers].sort(),reason:'no_safe_lane'});
  }
  const result={planned,unresolved,complete:unresolved.length===0,requiresNativeReadback:true};
  if (writeScope!==undefined) result.draft=datumWriteDraft(writeScope,result);
  return result;
}

// Only translate displacements measured in the native view frame. A rotated
// sheet/viewport cannot be treated as the native view by inference.
function datumWriteDraft(scope,result) {
  if (scope?.coordinateSpace!=='view_origin_right_up_paper_mm' || !Array.isArray(scope.items) ||
      scope.truncated!==false || !Number.isSafeInteger(scope.documentRevision) || scope.documentRevision<0 ||
      typeof scope.documentIdentity!=='string' || !scope.documentIdentity.trim())
    throw new Error('Complete, pinned native view evidence is required.');
  if (!result.complete) return {operations:[],reason:'unresolved_heads'};
  const items=new Map(scope.items.map(item=>[item.elementId+':'+item.end,item]));
  if (items.size!==scope.items.length) throw new Error('Duplicate native datum evidence.');
  const operations=[];
  for (const candidate of result.planned) {
    if (!candidate.deltaMm) continue;
    const item=items.get(candidate.id);
    if (!item || item.visibility!=='bubble_enabled' || item.leader || item.curveCount!==1)
      throw new Error('Select a visible straight datum without a leader, using id elementId:end.');
    operations.push({operationType:'move_datum_bubble',id:'datum'+(operations.length+1),
      viewId:scope.viewId,elementId:item.elementId,end:item.end,expectedScale:scope.scale,
      expectedExtent:item.extent,expectedXMm:item.displayedStraightCurveEndpoint?.xMm,
      expectedYMm:item.displayedStraightCurveEndpoint?.yMm,along:candidate.datumAxis??candidate.along,
      ...(candidate.datumAxis && candidate.datumAxis!==candidate.along ?
        {deltaMm:0,staggerMm:candidate.deltaMm} : {deltaMm:candidate.deltaMm})});
  }
  validateDatumBubblePlan(operations);
  return {documentIdentity:scope.documentIdentity,expectedRevision:scope.documentRevision,
    executionMode:'atomic',operations,requiresRenderedReview:true};
}

/** Strict native operation contract. Position and displacement are in unrotated view paper mm. */
export function validateDatumBubblePlan(rows) {
  if (!rows.some(op=>op?.operationType==='move_datum_bubble')) return;
  const allowed = new Set(['operationType','id','viewId','elementId','end','expectedScale',
    'expectedExtent','expectedXMm','expectedYMm','along','deltaMm','staggerMm','expectedGridStaggerMm','bayLeftGridId','bayRightGridId']);
  const ids = new Set();
  const positiveId = id => Number.isSafeInteger(id) && id>0;
  if (rows.length>64) throw new Error('At most 64 datum ends may move per plan.');
  for (const item of rows) {
    const bay=item!=null && typeof item==='object' && ('bayLeftGridId' in item || 'bayRightGridId' in item);
    if (item?.operationType!=='move_datum_bubble' || Object.keys(item).some(k=>!allowed.has(k)) ||
        !positiveId(item.viewId) || !positiveId(item.elementId) || item.elementId===item.viewId ||
        ![0,1].includes(item.end) || !positiveId(item.expectedScale) || item.expectedScale>24000 ||
        !['Model','ViewSpecific'].includes(item.expectedExtent) || !['x','y'].includes(item.along) ||
        ![item.expectedXMm,item.expectedYMm].every(n=>Number.isFinite(n)&&Math.abs(n)<=1e8) ||
        ('staggerMm' in item && (!Number.isFinite(item.staggerMm) || Math.abs(item.staggerMm)<0.1 || Math.abs(item.staggerMm)>40)) ||
        ('expectedGridStaggerMm' in item && (bay || item.expectedExtent!=='ViewSpecific' || item.staggerMm==null ||
          !Number.isFinite(item.expectedGridStaggerMm) || Math.abs(item.expectedGridStaggerMm)<0.1 ||
          Math.abs(item.expectedGridStaggerMm)>40 || item.deltaMm===0 && Math.abs(item.expectedGridStaggerMm-item.staggerMm)<0.1)) ||
        !Number.isFinite(item.deltaMm) || (Math.abs(item.deltaMm)<0.1 && !(item.deltaMm===0 && item.staggerMm!=null)) || Math.abs(item.deltaMm)>(bay?250:40) ||
        item.bayLeftGridId!==rows[0].bayLeftGridId || item.bayRightGridId!==rows[0].bayRightGridId ||
        (bay && (!positiveId(item.bayLeftGridId) || !positiveId(item.bayRightGridId) ||
          new Set([item.viewId,item.elementId,item.bayLeftGridId,item.bayRightGridId]).size!==4 ||
          item.along!=='x'|| item.expectedExtent!=='ViewSpecific' || item.staggerMm==null || Math.abs(item.deltaMm)<0.1)) ||
        ids.has(item.elementId) || item.viewId!==rows[0].viewId || item.expectedScale!==rows[0].expectedScale)
      throw new Error('Invalid datum bubble plan: one view, distinct datums, exact end/scale/extent and signed paper lane required.');
    ids.add(item.elementId);
  }
}
