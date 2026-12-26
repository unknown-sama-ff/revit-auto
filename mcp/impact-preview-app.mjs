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
<meta name="color-scheme" content="dark" />
<title>Revit-Auto 写入影响预览</title>
<style>
  :root {
    color-scheme: dark;
    --bg-canvas: #0d0f14;
    --bg-card: #13161e;
    --bg-control: #1a1e29;
    --bg-hover: #222838;
    --bg-disabled: #11141c;
    --border-subtle: rgba(218, 228, 255, 0.16);
    --border-card: rgba(218, 228, 255, 0.10);
    --text-primary: #f2f2f5;
    --text-secondary: #c4c4ce;
    --text-muted: #8a8a98;
    --accent-primary: #2b6ce6;
    --accent-primary-hover: #3b7ef6;
    --accent-sky: #669df6;
    --accent-soft: rgba(66, 133, 244, 0.18);
    --status-ok: #50a37b;
    --status-ok-bg: rgba(80, 163, 123, 0.14);
    --status-warn: #fbbc04;
    --status-warn-bg: rgba(251, 188, 4, 0.14);
    --status-danger: #ea4335;
    --status-danger-bg: rgba(234, 67, 53, 0.14);
    --space-1: 4px;
    --space-2: 8px;
    --space-3: 12px;
    --space-4: 16px;
    --space-6: 24px;
    --radius-sm: 4px;
    --radius-md: 6px;
    --radius-lg: 10px;
    --radius-pill: 999px;
    --text-xs: 12px;
    --text-sm: 13px;
    --text-base: 14px;
    --text-lg: 16px;
    --text-xl: 20px;
    --control-h-sm: 28px;
    --control-h-md: 32px;
    --control-h-lg: 36px;
    --scrollbar-thumb: rgba(148, 163, 184, 0.36);
    --scrollbar-track: transparent;
    accent-color: var(--accent-sky);
    scrollbar-color: var(--scrollbar-thumb) var(--scrollbar-track);
  }

  *, *::before, *::after { box-sizing: border-box; }

  html {
    font-size: 16px;
    background: var(--bg-canvas);
  }

  body {
    margin: 0;
    padding: var(--space-4);
    font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, -apple-system, sans-serif;
    background: var(--bg-canvas);
    color: var(--text-primary);
    font-size: var(--text-base);
    line-height: 1.5;
    min-block-size: 100dvh;
  }

  .app-shell {
    max-inline-size: 1200px;
    margin-inline: auto;
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
    min-inline-size: 0;
  }

  .visually-hidden:where(:not(:focus-within, :active)) {
    position: absolute !important;
    clip-path: inset(50%) !important;
    overflow: hidden !important;
    inline-size: 1px !important;
    block-size: 1px !important;
    margin: -1px !important;
    padding: 0 !important;
    border: 0 !important;
    white-space: nowrap !important;
  }

  .app-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-3);
    min-inline-size: 0;
  }

  .title-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    min-inline-size: 0;
  }

  h1 {
    margin: 0;
    font-size: var(--text-xl);
    font-weight: 600;
    line-height: 1.3;
    color: var(--text-primary);
    white-space: nowrap;
    flex-shrink: 0;
  }

  main {
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
    min-inline-size: 0;
  }

  .stats-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    min-inline-size: 0;
  }

  .badge {
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    padding: 2px var(--space-2);
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    line-height: 1.4;
    border: 1px solid var(--border-card);
    background: var(--bg-control);
    color: var(--text-secondary);
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .badge.mono {
    font-family: "Cascadia Code", Consolas, "Microsoft YaHei UI", monospace;
  }

  .badge.danger {
    border-color: rgba(234, 67, 53, 0.45);
    background: var(--status-danger-bg);
    color: #ff8a80;
  }

  .badge.ok {
    border-color: rgba(80, 163, 123, 0.45);
    background: var(--status-ok-bg);
    color: #79cfa4;
  }

  .badge.warn {
    border-color: rgba(251, 188, 4, 0.45);
    background: var(--status-warn-bg);
    color: #ffd666;
  }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-2);
    min-inline-size: 0;
  }

  .filter-bar {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
    padding: var(--space-1);
    border-radius: var(--radius-lg);
    border: 1px solid var(--border-card);
    background: var(--bg-card);
    max-inline-size: 100%;
  }

  .filter-btn {
    min-block-size: var(--control-h-sm);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-secondary);
    font-size: var(--text-xs);
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
    font-variant-numeric: tabular-nums;
  }

  .filter-btn:hover {
    background: var(--bg-control);
    color: var(--text-primary);
  }

  .filter-btn[aria-pressed="true"] {
    background: var(--accent-soft);
    border-color: rgba(102, 157, 246, 0.45);
    color: var(--text-primary);
    font-weight: 600;
  }

  .selection-summary {
    font-size: var(--text-xs);
    color: var(--text-muted);
    font-variant-numeric: tabular-nums;
    white-space: nowrap;
  }

  .table-wrap {
    inline-size: 100%;
    max-inline-size: 100%;
    max-block-size: min(520px, 68dvh);
    overflow: auto;
    border-radius: var(--radius-lg);
    border: 1px solid var(--border-card);
    background: var(--bg-card);
    container-type: inline-size;
    container-name: preview-table;
    min-inline-size: 0;
  }

  @supports not (scrollbar-color: auto) {
    .table-wrap { scrollbar-width: auto; }
    .table-wrap::-webkit-scrollbar { width: 8px; height: 8px; }
    .table-wrap::-webkit-scrollbar-thumb { background: var(--scrollbar-thumb); border-radius: 4px; }
    .table-wrap::-webkit-scrollbar-track { background: var(--scrollbar-track); }
  }

  .data-table {
    inline-size: 100%;
    border-collapse: separate;
    border-spacing: 0;
    font-size: var(--text-sm);
  }

  .data-table thead th {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
    background: var(--bg-control);
    color: var(--text-muted);
    font-weight: 600;
    font-size: var(--text-xs);
    text-align: left;
    padding: var(--space-2) var(--space-3);
    border-bottom: 1px solid var(--border-subtle);
    white-space: nowrap;
  }

  .data-table td {
    text-align: left;
    padding: var(--space-2) var(--space-3);
    border-bottom: 1px solid var(--border-card);
    color: var(--text-primary);
    vertical-align: middle;
  }

  .data-table tbody tr:last-child td {
    border-bottom: none;
  }

  .data-table tbody tr:hover td {
    background: rgba(34, 40, 56, 0.45);
  }

  .data-table tbody tr.row-excluded td {
    opacity: 0.48;
  }

  .data-table tbody tr.row-excluded .op-name,
  .data-table tbody tr.row-excluded .summary-text {
    text-decoration: line-through;
  }

  .data-table th.check-cell,
  .data-table td.check-cell {
    inline-size: 48px;
    text-align: center;
  }

  .data-table th.num-cell,
  .data-table td.num-cell {
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-family: "Cascadia Code", Consolas, monospace;
    color: var(--text-muted);
    white-space: nowrap;
  }

  .op-cell {
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
  }

  .op-name {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: var(--text-sm);
    color: var(--text-primary);
    word-break: break-word;
  }

  .ids-cell {
    font-family: "Cascadia Code", Consolas, monospace;
    font-size: var(--text-xs);
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
    display: inline-flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-1);
  }

  .ids-toggle {
    padding: 0 var(--space-2);
    min-block-size: 24px;
    border-radius: var(--radius-sm);
    border: 1px solid var(--border-subtle);
    background: var(--bg-control);
    color: var(--accent-sky);
    font-size: var(--text-xs);
    font-family: inherit;
    cursor: pointer;
  }

  .ids-toggle:hover {
    background: var(--bg-hover);
  }

  .summary-text {
    color: var(--text-secondary);
    word-break: break-word;
  }

  .empty-cell {
    text-align: center;
    padding: var(--space-6) var(--space-4);
    color: var(--text-muted);
    font-size: var(--text-sm);
  }

  .check-label {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-inline-size: 28px;
    min-block-size: 28px;
    cursor: pointer;
  }

  input[type="checkbox"] {
    inline-size: 16px;
    block-size: 16px;
    margin: 0;
    cursor: pointer;
  }

  .app-footer {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: var(--space-3);
    min-inline-size: 0;
  }

  .note {
    color: var(--text-muted);
    font-size: var(--text-xs);
    margin: 0;
    flex: 1 1 260px;
    min-inline-size: 0;
  }

  .btn-group {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: var(--space-2);
    flex-shrink: 0;
  }

  .btn {
    min-block-size: var(--control-h-lg);
    padding: 0 var(--space-4);
    border-radius: var(--radius-md);
    border: 1px solid var(--border-subtle);
    background: var(--bg-control);
    color: var(--text-secondary);
    font-family: inherit;
    font-size: var(--text-sm);
    font-weight: 500;
    cursor: pointer;
    white-space: nowrap;
  }

  .btn:hover:not(:disabled) {
    background: var(--bg-hover);
    color: var(--text-primary);
  }

  .btn.primary {
    background: var(--accent-primary);
    border-color: rgba(102, 157, 246, 0.45);
    color: #ffffff;
    font-weight: 600;
  }

  .btn.primary:hover:not(:disabled) {
    background: var(--accent-primary-hover);
  }

  .btn:disabled {
    background: var(--bg-disabled);
    border-color: var(--border-card);
    color: var(--text-muted);
    opacity: 0.48;
    cursor: not-allowed;
  }

  :where(button, input, .table-wrap):focus-visible {
    outline: 2px solid var(--accent-sky);
    outline-offset: 2px;
  }

  @container preview-table (width < 560px) {
    .table-wrap {
      border: none;
      background: transparent;
      max-block-size: none;
      overflow: visible;
    }

    .data-table,
    .data-table tbody,
    .data-table tr,
    .data-table td {
      display: block;
      inline-size: 100%;
    }

    .data-table thead {
      display: none;
    }

    .data-table tbody {
      display: flex;
      flex-direction: column;
      gap: var(--space-3);
    }

    .data-table tbody tr {
      border: 1px solid var(--border-card);
      border-radius: var(--radius-lg);
      background: var(--bg-card);
      padding: var(--space-3);
    }

    .data-table tbody tr.empty-row td {
      border: none;
      padding: var(--space-4);
    }

    .data-table td {
      display: flex;
      justify-content: space-between;
      align-items: center;
      gap: var(--space-3);
      padding: var(--space-1) 0;
      border-bottom: 1px solid rgba(218, 228, 255, 0.06);
      text-align: right;
    }

    .data-table td:last-child {
      border-bottom: none;
    }

    .data-table td::before {
      content: attr(data-label);
      color: var(--text-muted);
      font-size: var(--text-xs);
      font-weight: 600;
      text-align: left;
      flex-shrink: 0;
    }

    .data-table td.empty-cell::before {
      display: none;
    }

    .data-table td.check-cell {
      inline-size: 100%;
      text-align: right;
    }
  }

  @media (max-width: 600px), (pointer: coarse) {
    .btn,
    .filter-btn {
      min-block-size: 44px;
    }

    .check-label {
      min-inline-size: 44px;
      min-block-size: 44px;
    }

    input[type="checkbox"] {
      appearance: none;
      -webkit-appearance: none;
      inline-size: 44px;
      block-size: 44px;
      display: inline-grid;
      place-items: center;
      background: transparent;
      border: none;
      border-radius: var(--radius-md);
    }

    input[type="checkbox"]::before {
      content: "";
      inline-size: 18px;
      block-size: 18px;
      border-radius: var(--radius-sm);
      border: 1.5px solid var(--border-subtle);
      background: var(--bg-control);
      display: block;
    }

    input[type="checkbox"]:checked::before {
      content: "✓";
      display: grid;
      place-items: center;
      font-size: 12px;
      font-weight: 700;
      color: #ffffff;
      background: var(--accent-primary);
      border-color: var(--accent-sky);
    }

    input[type="checkbox"]:indeterminate::before {
      content: "−";
      display: grid;
      place-items: center;
      font-size: 13px;
      font-weight: 700;
      color: #ffffff;
      background: var(--accent-primary);
      border-color: var(--accent-sky);
    }

    .ids-toggle {
      min-inline-size: 44px;
      min-block-size: 44px;
    }

    .btn-group {
      inline-size: 100%;
    }

    .btn-group .btn {
      flex: 1 1 auto;
    }
  }
</style>
</head>
<body>
  <div class="app-shell">
    <header class="app-header">
      <div class="title-group">
        <h1 id="preview-title">Revit-Auto 写入影响预览</h1>
        <span id="planMeta" class="badge mono">等待预演数据</span>
      </div>
      <div id="stats" class="stats-group" aria-live="polite"></div>
    </header>

    <main>
      <div class="toolbar">
        <div class="filter-bar" role="group" aria-label="筛选操作项">
          <button type="button" class="filter-btn" data-filter="all" aria-pressed="true">全部</button>
          <button type="button" class="filter-btn" data-filter="destructive" aria-pressed="false">仅破坏性</button>
          <button type="button" class="filter-btn" data-filter="guarded" aria-pressed="false">有守卫</button>
          <button type="button" class="filter-btn" data-filter="excluded" aria-pressed="false">已排除</button>
        </div>
        <span id="selectionSummary" class="selection-summary" aria-live="polite">未加载预演计划</span>
      </div>

      <div class="table-wrap" tabindex="0" role="region" aria-labelledby="preview-title">
        <table class="data-table">
          <caption class="visually-hidden">写入计划影响明细表</caption>
          <thead>
            <tr>
              <th scope="col" class="check-cell">
                <label class="check-label" title="全选 / 取消当前视图">
                  <input type="checkbox" id="selectAll" aria-label="全选或取消全选当前列表项" disabled />
                </label>
              </th>
              <th scope="col" class="num-cell">#</th>
              <th scope="col">操作类型</th>
              <th scope="col">目标构件 ID</th>
              <th scope="col">身份守卫</th>
              <th scope="col">摘要</th>
            </tr>
          </thead>
          <tbody id="rows">
            <tr class="empty-row"><td colspan="6" class="empty-cell">尚未加载预演结果</td></tr>
          </tbody>
        </table>
      </div>
    </main>

    <footer class="app-footer">
      <p id="status" class="note" aria-live="polite">取消勾选任意行后，必须重新生成新预演计划（新 planId），绝不复用旧批准令牌。</p>
      <div class="btn-group">
        <button type="button" id="rehearseBtn" class="btn" disabled>按所选重新预演</button>
        <button type="button" id="confirmBtn" class="btn primary" disabled>确认当前预演计划</button>
      </div>
    </footer>
  </div>
<script>
(function () {
  const MAX_INLINE_IDS = 4;
  let state = { payload: null, excluded: new Set(), expandedIds: new Set(), filter: 'all' };

  function makeBadge(text, variant) {
    const span = document.createElement('span');
    span.className = 'badge' + (variant ? ' ' + variant : '');
    span.textContent = text;
    return span;
  }

  function getFilteredRows() {
    const rows = Array.isArray(state.payload?.rows) ? state.payload.rows : [];
    if (state.filter === 'destructive') return rows.filter(r => r.destructive);
    if (state.filter === 'guarded') return rows.filter(r => r.hasUniqueIdGuard);
    if (state.filter === 'excluded') return rows.filter(r => state.excluded.has(r.index));
    return rows;
  }

  function renderIdsCell(row) {
    const wrap = document.createElement('div');
    wrap.className = 'ids-cell';
    const ids = Array.isArray(row.targetIds) ? row.targetIds : [];
    if (ids.length === 0) {
      wrap.textContent = '—';
      return wrap;
    }
    const expanded = state.expandedIds.has(row.index);
    const visible = expanded ? ids : ids.slice(0, MAX_INLINE_IDS);
    const text = document.createElement('span');
    text.textContent = visible.join(', ');
    wrap.appendChild(text);
    if (ids.length > MAX_INLINE_IDS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'ids-toggle';
      btn.textContent = expanded ? '收起' : '+' + (ids.length - MAX_INLINE_IDS);
      btn.setAttribute('aria-expanded', String(expanded));
      btn.addEventListener('click', () => {
        if (state.expandedIds.has(row.index)) state.expandedIds.delete(row.index);
        else state.expandedIds.add(row.index);
        render();
      });
      wrap.appendChild(btn);
    }
    return wrap;
  }

  function updateControls() {
    const p = state.payload;
    const rows = Array.isArray(p?.rows) ? p.rows : [];
    const total = rows.length;
    const excludedCount = state.excluded.size;
    const keptCount = total - excludedCount;

    const rehearseBtn = document.getElementById('rehearseBtn');
    const confirmBtn = document.getElementById('confirmBtn');
    const summaryEl = document.getElementById('selectionSummary');
    const selectAll = document.getElementById('selectAll');

    rehearseBtn.disabled = excludedCount === 0 || keptCount === 0;
    confirmBtn.disabled = !p?.planId || excludedCount > 0;

    if (!p) {
      summaryEl.textContent = '未加载预演计划';
      selectAll.disabled = true;
      selectAll.checked = false;
      selectAll.indeterminate = false;
      return;
    }

    summaryEl.textContent = excludedCount > 0
      ? '已保留 ' + keptCount + ' / ' + total + ' 项（已排除 ' + excludedCount + ' 项，需重新预演）'
      : '已保留全部 ' + total + ' 项';

    const visibleRows = getFilteredRows();
    const visibleKept = visibleRows.filter(r => !state.excluded.has(r.index)).length;
    selectAll.disabled = visibleRows.length === 0;
    selectAll.checked = visibleRows.length > 0 && visibleKept === visibleRows.length;
    selectAll.indeterminate = visibleKept > 0 && visibleKept < visibleRows.length;
  }

  function render() {
    const p = state.payload;
    const tbody = document.getElementById('rows');
    const meta = document.getElementById('planMeta');
    const stats = document.getElementById('stats');

    document.querySelectorAll('.filter-btn').forEach(btn => {
      btn.setAttribute('aria-pressed', String(btn.dataset.filter === state.filter));
    });

    if (!p || !Array.isArray(p.rows)) {
      updateControls();
      return;
    }

    meta.textContent = 'Plan ' + (p.planId || '-') + ' · Rev ' + (p.documentRevision ?? '-');

    stats.replaceChildren(
      makeBadge('共 ' + p.totalOperations + ' 项'),
      ...(p.destructiveCount ? [makeBadge('破坏性 ' + p.destructiveCount, 'danger')] : []),
      makeBadge('UniqueId 保护 ' + p.guardedCount, p.guardedCount > 0 ? 'ok' : '')
    );

    const visibleRows = getFilteredRows();
    const frag = document.createDocumentFragment();

    if (visibleRows.length === 0) {
      const tr = document.createElement('tr');
      tr.className = 'empty-row';
      const td = document.createElement('td');
      td.colSpan = 6;
      td.className = 'empty-cell';
      td.textContent = '当前筛选条件下无匹配操作项';
      tr.appendChild(td);
      frag.appendChild(tr);
    } else {
      for (const r of visibleRows) {
        const checked = !state.excluded.has(r.index);
        const tr = document.createElement('tr');
        if (!checked) tr.className = 'row-excluded';

        const tdCheck = document.createElement('td');
        tdCheck.className = 'check-cell';
        tdCheck.dataset.label = '保留';
        const lbl = document.createElement('label');
        lbl.className = 'check-label';
        const cb = document.createElement('input');
        cb.type = 'checkbox';
        cb.checked = checked;
        cb.setAttribute('aria-label', '保留第 ' + r.index + ' 项 ' + String(r.operationType || ''));
        cb.addEventListener('change', () => {
          if (cb.checked) state.excluded.delete(r.index);
          else state.excluded.add(r.index);
          render();
        });
        lbl.appendChild(cb);
        tdCheck.appendChild(lbl);

        const tdIdx = document.createElement('td');
        tdIdx.className = 'num-cell';
        tdIdx.dataset.label = '序号';
        tdIdx.textContent = String(r.index);

        const tdOp = document.createElement('td');
        tdOp.dataset.label = '操作类型';
        const opWrap = document.createElement('div');
        opWrap.className = 'op-cell';
        const opName = document.createElement('span');
        opName.className = 'op-name';
        opName.textContent = String(r.operationType || '');
        opWrap.appendChild(opName);
        if (r.destructive) opWrap.appendChild(makeBadge('破坏性', 'danger'));
        tdOp.appendChild(opWrap);

        const tdIds = document.createElement('td');
        tdIds.dataset.label = '目标构件 ID';
        tdIds.appendChild(renderIdsCell(r));

        const tdGuard = document.createElement('td');
        tdGuard.dataset.label = '身份守卫';
        tdGuard.appendChild(makeBadge(r.hasUniqueIdGuard ? '✓ UniqueId' : '未指定', r.hasUniqueIdGuard ? 'ok' : 'warn'));

        const tdSummary = document.createElement('td');
        tdSummary.dataset.label = '摘要';
        const summarySpan = document.createElement('span');
        summarySpan.className = 'summary-text';
        summarySpan.textContent = String(r.summary || '—');
        tdSummary.appendChild(summarySpan);

        tr.append(tdCheck, tdIdx, tdOp, tdIds, tdGuard, tdSummary);
        frag.appendChild(tr);
      }
    }

    tbody.replaceChildren(frag);
    updateControls();
  }

  document.getElementById('selectAll').addEventListener('change', ev => {
    const visibleRows = getFilteredRows();
    const check = ev.target.checked;
    for (const r of visibleRows) {
      if (check) state.excluded.delete(r.index);
      else state.excluded.add(r.index);
    }
    render();
  });

  document.querySelectorAll('.filter-btn').forEach(btn => {
    btn.addEventListener('click', () => {
      state.filter = btn.dataset.filter || 'all';
      render();
    });
  });

  window.addEventListener('message', ev => {
    const data = ev.data;
    if (data && data.method === 'ui/notifications/tool-result' && data.params?.impactPreview) {
      state = { payload: data.params.impactPreview, excluded: new Set(), expandedIds: new Set(), filter: 'all' };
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
