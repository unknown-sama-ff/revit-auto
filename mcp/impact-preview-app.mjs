// MCP Apps interactive Impact Preview (ui://revit-auto/impact-preview)
// Renders revit_plan_create rehearsal payloads and allows excluding individual operations
// by requesting a fresh revit_plan_create rehearsal (never mutating an approved planId).

export const IMPACT_PREVIEW_URI = 'ui://revit-auto/impact-preview';
export const IMPACT_PREVIEW_MIME_TYPE = 'text/html;profile=mcp-app';

const DESTRUCTIVE_OPS = new Set([
  'delete_element', 'rollback_ai_batch', 'purge_unused_elements',
  'split_multilayer_wall', 'split_multilayer_floor', 'split_floor_loops',
  'split_by_level', 'rectangularize_walls'
]);

export function buildImpactPreviewPayload(planResponse, originalOperations = []) {
  const ops = Array.isArray(originalOperations) ? originalOperations : [];
  const rows = ops.map((op, index) => {
    const operationType = op?.operationType ?? 'unknown';
    const targetIds = [];
    for (const key of ['elementId', 'targetId', 'hostElementId', 'wallId', 'floorId', 'viewId', 'sheetId', 'viewportId']) {
      if (Number.isSafeInteger(op?.[key])) targetIds.push(op[key]);
    }
    for (const key of ['elementIds', 'ids', 'viewIds', 'sheetIds', 'wallIds', 'floorIds']) {
      if (Array.isArray(op?.[key])) {
        for (const id of op[key]) if (Number.isSafeInteger(id)) targetIds.push(id);
      }
    }
    return {
      index,
      operationType,
      destructive: DESTRUCTIVE_OPS.has(operationType),
      targetIds: [...new Set(targetIds)],
      hasUniqueIdGuard: Boolean(op?.identity || op?.expectedUniqueId || op?.expectedUniqueIds),
      summary: op?.name || op?.parameter || op?.groupKey || operationType
    };
  });

  return {
    schemaVersion: 1,
    planId: planResponse?.planId ?? null,
    documentIdentity: planResponse?.documentIdentity ?? null,
    documentRevision: planResponse?.documentRevision ?? null,
    summary: planResponse?.summary ?? null,
    totalOperations: rows.length,
    destructiveCount: rows.filter(r => r.destructive).length,
    guardedCount: rows.filter(r => r.hasUniqueIdGuard).length,
    rows,
    rehearsalContract: 'Excluding any row requires a fresh revit_plan_create call; an existing planId is never applied to a narrowed operation list.'
  };
}

export function narrowPlanOperations(operations, excludedIndices = []) {
  if (!Array.isArray(operations)) throw Object.assign(new Error('operations must be an array.'), { code: 'invalid_impact_preview' });
  const excluded = new Set(
    (Array.isArray(excludedIndices) ? excludedIndices : []).filter(n => Number.isInteger(n) && n >= 0 && n < operations.length)
  );
  const kept = operations.filter((_, idx) => !excluded.has(idx));
  if (kept.length === 0)
    throw Object.assign(new Error('Cannot narrow a plan to zero operations; cancel the plan instead.'), { code: 'empty_narrowed_plan' });
  return {
    keptOperations: kept,
    excludedIndices: [...excluded].sort((a, b) => a - b),
    requiresFreshRehearsal: excluded.size > 0
  };
}

export function renderImpactPreviewHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Revit-Auto 写入影响预览</title>
<style>
  :root { color-scheme: dark; --bg:#0d1117; --card:#161b22; --border:#30363d; --text:#e6edf3; --muted:#8b949e; --accent:#58a6ff; --danger:#f85149; --ok:#3fb950; }
  body { margin:0; padding:16px; font-family: system-ui, -apple-system, "Segoe UI", sans-serif; background:var(--bg); color:var(--text); font-size:13px; }
  .header { display:flex; justify-content:space-between; align-items:center; gap:12px; margin-bottom:12px; }
  .badge { display:inline-block; padding:2px 8px; border-radius:999px; font-size:11px; border:1px solid var(--border); background:var(--card); }
  .badge.danger { border-color:var(--danger); color:var(--danger); }
  .badge.ok { border-color:var(--ok); color:var(--ok); }
  table { width:100%; border-collapse:collapse; background:var(--card); border:1px solid var(--border); border-radius:8px; overflow:hidden; }
  th, td { text-align:left; padding:8px 10px; border-bottom:1px solid var(--border); }
  th { color:var(--muted); font-weight:600; font-size:12px; }
  .actions { display:flex; justify-content:space-between; align-items:center; margin-top:12px; gap:8px; }
  button { padding:7px 14px; border-radius:6px; border:1px solid var(--border); background:#21262d; color:var(--text); cursor:pointer; font-weight:600; }
  button.primary { background:var(--accent); color:#0d1117; border-color:var(--accent); }
  button:disabled { opacity:.45; cursor:not-allowed; }
  .note { color:var(--muted); font-size:12px; margin-top:8px; }
</style>
</head>
<body>
  <div class="header">
    <div>
      <strong>Revit-Auto 写入影响预览</strong>
      <span id="planMeta" class="badge">等待预演数据</span>
    </div>
    <div id="stats"></div>
  </div>
  <table>
    <thead><tr><th style="width:36px;">保留</th><th>#</th><th>操作类型</th><th>目标构件 ID</th><th>身份守卫</th><th>摘要</th></tr></thead>
    <tbody id="rows"><tr><td colspan="6" style="color:var(--muted);">尚未加载预演结果</td></tr></tbody>
  </table>
  <div class="actions">
    <span id="status" class="note">取消勾选任意行后，必须重新生成新预演计划（新 planId），绝不复用旧批准令牌。</span>
    <div>
      <button id="rehearseBtn" disabled>按所选重新预演</button>
      <button id="confirmBtn" class="primary" disabled>确认当前预演计划</button>
    </div>
  </div>
<script>
(function () {
  let state = { payload: null, excluded: new Set() };
  function render() {
    const p = state.payload;
    const tbody = document.getElementById('rows');
    const meta = document.getElementById('planMeta');
    const stats = document.getElementById('stats');
    const rehearseBtn = document.getElementById('rehearseBtn');
    const confirmBtn = document.getElementById('confirmBtn');
    if (!p || !Array.isArray(p.rows)) return;
    meta.textContent = 'Plan ' + (p.planId || '-') + ' · Rev ' + (p.documentRevision ?? '-');
    stats.innerHTML = '<span class="badge">共 ' + p.totalOperations + ' 项</span> ' +
      (p.destructiveCount ? '<span class="badge danger">破坏性 ' + p.destructiveCount + '</span> ' : '') +
      '<span class="badge ok">UniqueId 保护 ' + p.guardedCount + '</span>';
    tbody.innerHTML = '';
    for (const r of p.rows) {
      const tr = document.createElement('tr');
      const checked = !state.excluded.has(r.index);
      tr.innerHTML =
        '<td><input type="checkbox" data-idx="' + r.index + '"' + (checked ? ' checked' : '') + ' /></td>' +
        '<td>' + r.index + '</td>' +
        '<td>' + r.operationType + (r.destructive ? ' <span class="badge danger">破坏性</span>' : '') + '</td>' +
        '<td>' + (r.targetIds.length ? r.targetIds.join(', ') : '—') + '</td>' +
        '<td>' + (r.hasUniqueIdGuard ? '✓ UniqueId' : '未指定') + '</td>' +
        '<td>' + String(r.summary || '') + '</td>';
      tbody.appendChild(tr);
    }
    tbody.querySelectorAll('input[type=checkbox]').forEach(cb => {
      cb.addEventListener('change', () => {
        const idx = Number(cb.dataset.idx);
        if (cb.checked) state.excluded.delete(idx); else state.excluded.add(idx);
        updateButtons();
      });
    });
    updateButtons();
  }
  function updateButtons() {
    const p = state.payload;
    const rehearseBtn = document.getElementById('rehearseBtn');
    const confirmBtn = document.getElementById('confirmBtn');
    const keptCount = (p?.rows?.length || 0) - state.excluded.size;
    rehearseBtn.disabled = state.excluded.size === 0 || keptCount === 0;
    confirmBtn.disabled = !p?.planId || state.excluded.size > 0;
  }
  window.addEventListener('message', ev => {
    const data = ev.data;
    if (data && data.method === 'ui/notifications/tool-result' && data.params?.impactPreview) {
      state = { payload: data.params.impactPreview, excluded: new Set() };
      render();
    }
  });
  document.getElementById('rehearseBtn').addEventListener('click', () => {
    window.parent.postMessage({
      jsonrpc: '2.0',
      method: 'ui/request-narrow-rehearsal',
      params: { planId: state.payload?.planId, excludedIndices: [...state.excluded].sort((a, b) => a - b) }
    }, '*');
  });
  document.getElementById('confirmBtn').addEventListener('click', () => {
    window.parent.postMessage({
      jsonrpc: '2.0',
      method: 'ui/request-confirm-plan',
      params: { planId: state.payload?.planId }
    }, '*');
  });
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
})();
</script>
</body>
</html>`;
}

export function registerImpactPreviewApp(server) {
  server.registerResource(
    'impact-preview-app',
    IMPACT_PREVIEW_URI,
    {
      title: 'Revit-Auto Interactive Impact Preview',
      description: 'Interactive MCP App for inspecting and narrowing revit_plan_create operations before confirmation.',
      mimeType: IMPACT_PREVIEW_MIME_TYPE
    },
    async uri => ({
      contents: [{
        uri: uri.href,
        mimeType: IMPACT_PREVIEW_MIME_TYPE,
        text: renderImpactPreviewHtml()
      }]
    })
  );
}
