// Progressive-enhancement MCP Apps (`io.modelcontextprotocol/ui`) for collision review
// and CAD-vs-model completeness reconciliation.
// Self-contained single-file HTML (zero external network/CDN assets, DOM-safe textContent only).
// Hosts without MCP Apps support ignore `_meta.ui` and keep receiving standard JSON tool output.

export const MCP_APP_MIME_TYPE = 'text/html;profile=mcp-app';
export const COLLISION_VIEWER_URI = 'ui://revit-auto/collision-viewer';
export const COMPLETENESS_VIEWER_URI = 'ui://revit-auto/completeness-viewer';

export const QA_APP_TOOL_UI = Object.freeze({
  'revit.collision.check': COLLISION_VIEWER_URI,
  'revit.cad.completeness_diff': COMPLETENESS_VIEWER_URI,
});

export function getAppResourceUri(logicalName) {
  return Object.hasOwn(QA_APP_TOOL_UI, logicalName) ? QA_APP_TOOL_UI[logicalName] : null;
}

const SHARED_STYLE = `
  :root {
    color-scheme: dark;
    --bg: #0d0f14;
    --card: #13161e;
    --control: #1a1e29;
    --hover: #222838;
    --border: rgba(218, 228, 255, 0.14);
    --text: #f2f2f5;
    --sub: #c4c4ce;
    --muted: #8a8a98;
    --accent: #2b6ce6;
    --accent-sky: #669df6;
    --ok: #50a37b;
    --ok-bg: rgba(80, 163, 123, 0.15);
    --warn: #fbbc04;
    --warn-bg: rgba(251, 188, 4, 0.15);
    --danger: #ea4335;
    --danger-bg: rgba(234, 67, 53, 0.15);
    --radius: 8px;
  }
  *, *::before, *::after { box-sizing: border-box; }
  html, body { margin: 0; padding: 0; background: var(--bg); color: var(--text); font-family: "Segoe UI Variable Text", "Segoe UI", "Microsoft YaHei UI", system-ui, sans-serif; font-size: 13px; line-height: 1.5; }
  .shell { max-width: 1180px; margin: 0 auto; padding: 14px; display: flex; flex-direction: column; gap: 12px; }
  .header { display: flex; flex-wrap: wrap; justify-content: space-between; align-items: center; gap: 8px; }
  h1 { margin: 0; font-size: 16px; font-weight: 600; }
  .chips { display: flex; flex-wrap: wrap; gap: 6px; }
  .chip { display: inline-flex; align-items: center; gap: 5px; padding: 3px 9px; border-radius: 999px; border: 1px solid var(--border); background: var(--control); font-size: 12px; font-variant-numeric: tabular-nums; }
  .chip.danger { border-color: rgba(234, 67, 53, 0.45); background: var(--danger-bg); color: #ff9c94; }
  .chip.warn { border-color: rgba(251, 188, 4, 0.45); background: var(--warn-bg); color: #ffd966; }
  .chip.ok { border-color: rgba(80, 163, 123, 0.45); background: var(--ok-bg); color: #7ed4ab; }
  .toolbar { display: flex; flex-wrap: wrap; gap: 8px; align-items: center; justify-content: space-between; }
  .filters { display: flex; flex-wrap: wrap; gap: 6px; }
  .btn { cursor: pointer; border: 1px solid var(--border); background: var(--control); color: var(--text); border-radius: 6px; padding: 5px 10px; font-size: 12px; }
  .btn:hover { background: var(--hover); }
  .btn.active { border-color: var(--accent-sky); background: rgba(43, 108, 230, 0.25); color: #dbeafe; }
  .btn.primary { border-color: var(--accent); background: var(--accent); color: #fff; }
  .btn.primary:hover { background: #3b7ef6; }
  .btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .search { background: var(--control); border: 1px solid var(--border); color: var(--text); border-radius: 6px; padding: 5px 10px; font-size: 12px; min-width: 190px; }
  .table-wrap { border: 1px solid var(--border); border-radius: var(--radius); overflow-x: auto; background: var(--card); }
  table { width: 100%; border-collapse: collapse; min-width: 600px; }
  th, td { text-align: left; padding: 8px 10px; border-bottom: 1px solid rgba(218, 228, 255, 0.08); vertical-align: top; }
  th { font-size: 12px; color: var(--sub); background: var(--control); position: sticky; top: 0; }
  tr:last-child td { border-bottom: 0; }
  .mono { font-family: "Cascadia Code", Consolas, monospace; font-size: 12px; }
  .pill { display: inline-block; padding: 1px 7px; border-radius: 999px; font-size: 11px; border: 1px solid var(--border); background: var(--control); white-space: nowrap; }
  .pill.hard, .pill.missing, .pill.blocker { border-color: rgba(234, 67, 53, 0.45); background: var(--danger-bg); color: #ff9c94; }
  .pill.candidate, .pill.mismatch, .pill.duplicate, .pill.ambiguous, .pill.warn { border-color: rgba(251, 188, 4, 0.45); background: var(--warn-bg); color: #ffd966; }
  .pill.matched, .pill.registered, .pill.ok { border-color: rgba(80, 163, 123, 0.45); background: var(--ok-bg); color: #7ed4ab; }
  .pager { display: flex; align-items: center; justify-content: space-between; font-size: 12px; color: var(--muted); gap: 8px; }
  .empty { padding: 24px; text-align: center; color: var(--muted); }
  .notice { font-size: 12px; color: var(--muted); padding: 6px 10px; border-left: 3px solid var(--accent-sky); background: var(--card); border-radius: 4px; }
`;

export function renderCollisionViewerHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>Revit-Auto 碰撞与净距审查</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
<div class="shell" id="app">
  <div class="header">
    <h1>碰撞与净距审查视图</h1>
    <div class="chips" id="chips"></div>
  </div>
  <div class="notice" id="notice">等待碰撞检查结果（支持支持 MCP Apps 的图形客户端自动渲染）。</div>
  <div class="toolbar">
    <div class="filters" id="filters">
      <button class="btn active" data-kind="all">全部</button>
      <button class="btn" data-kind="hard">硬碰撞</button>
      <button class="btn" data-kind="candidate">净距候选</button>
      <button class="btn" data-kind="registered">已登记穿越</button>
      <button class="btn" data-kind="unknown">未知几何</button>
    </div>
    <div style="display:flex;gap:6px;flex-wrap:wrap;align-items:center;">
      <input class="search" id="search" type="search" placeholder="筛选构件 ID / 类别 / 说明…" />
      <button class="btn primary" id="bcfBtn" disabled>导出 BCF</button>
    </div>
  </div>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>分类</th>
          <th>构件 A</th>
          <th>构件 B / 链接</th>
          <th>交叠 / 净距</th>
          <th>说明</th>
          <th>操作</th>
        </tr>
      </thead>
      <tbody id="tbody"><tr><td colspan="6" class="empty">暂无碰撞数据</td></tr></tbody>
    </table>
  </div>
  <div class="pager">
    <span id="pagerInfo">0 条</span>
    <div style="display:flex;gap:6px;">
      <button class="btn" id="prevBtn" disabled>上一页</button>
      <button class="btn" id="nextBtn" disabled>下一页</button>
    </div>
  </div>
</div>
<script>
(() => {
  const PAGE_SIZE = 50;
  let state = { payload: null, rows: [], kind: 'all', query: '', page: 0 };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  };
  function parseToolResult(params) {
    if (params && params.structuredContent && typeof params.structuredContent === 'object') return params.structuredContent;
    const text = params && Array.isArray(params.content)
      ? (params.content.find(c => c && c.type === 'text' && typeof c.text === 'string') || {}).text
      : null;
    if (text) {
      try { return JSON.parse(text); } catch { return { rawText: text }; }
    }
    return params || null;
  }
  function pushBucket(out, list, kind, label) {
    if (!Array.isArray(list)) return;
    for (const item of list) {
      if (!item || typeof item !== 'object') continue;
      out.push({
        kind,
        label,
        aId: item.firstElementId ?? item.elementAId ?? item.sourceId ?? item.elementId ?? '',
        aCat: item.firstCategory ?? item.categoryA ?? '',
        bId: item.secondElementId ?? item.elementBId ?? item.targetId ?? item.linkElementId ?? '',
        bCat: item.secondCategory ?? item.categoryB ?? (item.linkName || ''),
        metric: item.overlapVolumeMm3 != null ? item.overlapVolumeMm3 + ' mm3'
          : item.clearanceMm != null ? item.clearanceMm + ' mm'
          : item.distanceMm != null ? item.distanceMm + ' mm'
          : item.penetrationDepthMm != null ? item.penetrationDepthMm + ' mm' : '—',
        note: item.reason ?? item.classification ?? item.status ?? item.message ?? ''
      });
    }
  }
  function extractRows(data) {
    const rows = [];
    if (!data || typeof data !== 'object') return rows;
    pushBucket(rows, data.hardClashes || data.solidIntersections || data.intersections, 'hard', '硬碰撞');
    pushBucket(rows, data.clearanceCandidates || data.boundingBoxCandidates || data.candidates, 'candidate', '净距候选');
    pushBucket(rows, data.registeredPenetrations || data.penetrations, 'registered', '已登记穿越');
    pushBucket(rows, data.unknownGeometry || data.skippedElements || data.unknown, 'unknown', '未知几何');
    if (rows.length === 0 && Array.isArray(data.clashes)) pushBucket(rows, data.clashes, 'hard', '碰撞');
    return rows;
  }
  function filteredRows() {
    const q = state.query.trim().toLowerCase();
    return state.rows.filter(r => {
      if (state.kind !== 'all' && r.kind !== state.kind) return false;
      if (!q) return true;
      return [r.label, r.aId, r.aCat, r.bId, r.bCat, r.metric, r.note].join(' ').toLowerCase().includes(q);
    });
  }
  function callHostTool(name, args, btn, doneLabel) {
    if (btn) btn.disabled = true;
    window.parent.postMessage({
      jsonrpc: '2.0',
      id: Date.now() + Math.random(),
      method: 'tools/call',
      params: { name, arguments: args }
    }, '*');
    if (btn) {
      btn.textContent = doneLabel;
      setTimeout(() => { btn.disabled = false; }, 1200);
    }
  }
  function render() {
    const counts = { all: state.rows.length, hard: 0, candidate: 0, registered: 0, unknown: 0 };
    for (const r of state.rows) counts[r.kind] = (counts[r.kind] || 0) + 1;
    const chips = document.getElementById('chips');
    chips.replaceChildren(
      el('span', 'chip', '总计 ' + counts.all),
      el('span', 'chip ' + (counts.hard > 0 ? 'danger' : 'ok'), '硬碰撞 ' + counts.hard),
      el('span', 'chip ' + (counts.candidate > 0 ? 'warn' : ''), '净距候选 ' + counts.candidate),
      el('span', 'chip ok', '已登记 ' + counts.registered),
      el('span', 'chip ' + (counts.unknown > 0 ? 'warn' : ''), '未知 ' + counts.unknown)
    );
    document.getElementById('bcfBtn').disabled = !state.payload || state.rows.length === 0;
    const list = filteredRows();
    const maxPage = Math.max(0, Math.ceil(list.length / PAGE_SIZE) - 1);
    if (state.page > maxPage) state.page = maxPage;
    const slice = list.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
    const tbody = document.getElementById('tbody');
    if (slice.length === 0) {
      const tr = el('tr');
      const td = el('td', 'empty', '当前筛选下无记录');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.replaceChildren(tr);
    } else {
      const frag = document.createDocumentFragment();
      for (const r of slice) {
        const tr = el('tr');
        const tdKind = el('td');
        tdKind.appendChild(el('span', 'pill ' + r.kind, r.label));
        const tdA = el('td', 'mono', [r.aId, r.aCat].filter(Boolean).join(' ') || '—');
        const tdB = el('td', 'mono', [r.bId, r.bCat].filter(Boolean).join(' ') || '—');
        const tdMetric = el('td', 'mono', r.metric);
        const tdNote = el('td', '', r.note || '—');
        const tdOp = el('td');
        const targetId = Number(r.aId);
        if (Number.isSafeInteger(targetId) && targetId > 0) {
          const btn = el('button', 'btn', '检查构件');
          btn.addEventListener('click', () => {
            callHostTool('revit_inspect', {
              documentIdentity: state.payload?.documentIdentity,
              expectedRevision: state.payload?.documentRevision,
              elementIds: [targetId]
            }, btn, '已请求');
          });
          tdOp.appendChild(btn);
        }
        tr.append(tdKind, tdA, tdB, tdMetric, tdNote, tdOp);
        frag.appendChild(tr);
      }
      tbody.replaceChildren(frag);
    }
    document.getElementById('pagerInfo').textContent =
      '显示 ' + slice.length + ' / 共 ' + list.length + ' 条（第 ' + (state.page + 1) + ' / ' + (maxPage + 1) + ' 页）';
    document.getElementById('prevBtn').disabled = state.page <= 0;
    document.getElementById('nextBtn').disabled = state.page >= maxPage;
    document.querySelectorAll('#filters .btn').forEach(b => b.classList.toggle('active', b.dataset.kind === state.kind));
  }
  document.getElementById('filters').addEventListener('click', ev => {
    const btn = ev.target.closest('button[data-kind]');
    if (!btn) return;
    state.kind = btn.dataset.kind;
    state.page = 0;
    render();
  });
  document.getElementById('search').addEventListener('input', ev => {
    state.query = ev.target.value || '';
    state.page = 0;
    render();
  });
  document.getElementById('prevBtn').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); render(); });
  document.getElementById('nextBtn').addEventListener('click', () => { state.page += 1; render(); });
  document.getElementById('bcfBtn').addEventListener('click', ev => {
    callHostTool('revit_bcf_exchange', { action: 'export_clashes', collisionResult: state.payload }, ev.currentTarget, '已触发导出');
  });
  window.addEventListener('message', ev => {
    const msg = ev.data;
    if (!msg || typeof msg !== 'object') return;
    if (msg.method === 'ui/notifications/tool-result') {
      const parsed = parseToolResult(msg.params);
      state.payload = parsed;
      state.rows = extractRows(parsed);
      state.page = 0;
      const truncated = parsed && parsed.truncated === true ? '（注意：结果已截断，不可视为全量无碰撞）' : '';
      document.getElementById('notice').textContent =
        '文档修订：' + (parsed?.documentRevision ?? '未知') + ' · 共解析 ' + state.rows.length + ' 条记录' + truncated;
      render();
    }
  });
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
})();
</script>
</body>
</html>`;
}

export function renderCompletenessViewerHtml() {
  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark" />
<title>Revit-Auto 防漏建对账视图</title>
<style>${SHARED_STYLE}</style>
</head>
<body>
<div class="shell">
  <div class="header">
    <h1>CAD 应建范围 vs 模型完整度对账</h1>
    <div class="chips" id="chips"></div>
  </div>
  <div class="notice" id="notice">等待 revit_cad_completeness_diff 对账结果。</div>
  <div class="toolbar">
    <div class="filters" id="filters">
      <button class="btn active" data-status="all">全部</button>
      <button class="btn" data-status="missing">漏建</button>
      <button class="btn" data-status="mismatch">规格不符</button>
      <button class="btn" data-status="duplicate">重复</button>
      <button class="btn" data-status="ambiguous">存疑</button>
      <button class="btn" data-status="matched">已匹配</button>
    </div>
    <input class="search" id="search" type="search" placeholder="筛选楼层 / 专业 / 句柄 / 编号…" />
  </div>
  <div class="table-wrap">
    <table>
      <thead>
        <tr>
          <th>状态</th>
          <th>专业 / 类别</th>
          <th>楼层</th>
          <th>CAD 证据 / 规格</th>
          <th>Revit 回读</th>
          <th>差量说明</th>
        </tr>
      </thead>
      <tbody id="tbody"><tr><td colspan="6" class="empty">暂无对账数据</td></tr></tbody>
    </table>
  </div>
  <div class="pager">
    <span id="pagerInfo">0 条</span>
    <div style="display:flex;gap:6px;">
      <button class="btn" id="prevBtn" disabled>上一页</button>
      <button class="btn" id="nextBtn" disabled>下一页</button>
    </div>
  </div>
</div>
<script>
(() => {
  const PAGE_SIZE = 50;
  let state = { payload: null, rows: [], status: 'all', query: '', page: 0 };
  const el = (tag, cls, text) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (text != null) n.textContent = String(text);
    return n;
  };
  function parseToolResult(params) {
    if (params && params.structuredContent && typeof params.structuredContent === 'object') return params.structuredContent;
    const text = params && Array.isArray(params.content)
      ? (params.content.find(c => c && c.type === 'text' && typeof c.text === 'string') || {}).text
      : null;
    if (text) {
      try { return JSON.parse(text); } catch { return { rawText: text }; }
    }
    return params || null;
  }
  function pushItems(out, items, status, label) {
    if (!Array.isArray(items)) return;
    for (const it of items) {
      if (!it || typeof it !== 'object') continue;
      out.push({
        status,
        label,
        category: [it.discipline, it.category].filter(Boolean).join(' / ') || '—',
        level: it.level ?? it.storey ?? '—',
        cad: it.cadHandle ?? it.sourceKey ?? it.expectedSpec ?? it.spec ?? '—',
        revit: it.elementId != null ? '#' + it.elementId : (it.actualSpec ?? '—'),
        reason: it.reason ?? it.note ?? it.message ?? ''
      });
    }
  }
  function extractRows(data) {
    const out = [];
    if (!data || typeof data !== 'object') return out;
    pushItems(out, data.missing || data.omissions || data.stageOmissions, 'missing', '漏建');
    pushItems(out, data.mismatches || data.typeMismatches || data.dimensionMismatches, 'mismatch', '规格不符');
    pushItems(out, data.duplicates, 'duplicate', '重复');
    pushItems(out, data.ambiguous || data.unresolved, 'ambiguous', '存疑');
    pushItems(out, data.matched, 'matched', '已匹配');
    if (out.length === 0 && Array.isArray(data.items)) {
      for (const it of data.items) {
        const s = String(it?.status || 'ambiguous').toLowerCase();
        const norm = ['missing', 'mismatch', 'duplicate', 'matched'].includes(s) ? s : 'ambiguous';
        pushItems(out, [it], norm, norm === 'missing' ? '漏建' : norm === 'mismatch' ? '规格不符' : norm === 'duplicate' ? '重复' : norm === 'matched' ? '已匹配' : '存疑');
      }
    }
    return out;
  }
  function filteredRows() {
    const q = state.query.trim().toLowerCase();
    return state.rows.filter(r => {
      if (state.status !== 'all' && r.status !== state.status) return false;
      if (!q) return true;
      return [r.label, r.category, r.level, r.cad, r.revit, r.reason].join(' ').toLowerCase().includes(q);
    });
  }
  function render() {
    const c = { all: state.rows.length, missing: 0, mismatch: 0, duplicate: 0, ambiguous: 0, matched: 0 };
    for (const r of state.rows) c[r.status] = (c[r.status] || 0) + 1;
    document.getElementById('chips').replaceChildren(
      el('span', 'chip', '总计 ' + c.all),
      el('span', 'chip ' + (c.missing > 0 ? 'danger' : 'ok'), '漏建 ' + c.missing),
      el('span', 'chip ' + (c.mismatch > 0 ? 'warn' : ''), '规格不符 ' + c.mismatch),
      el('span', 'chip ' + (c.duplicate > 0 ? 'warn' : ''), '重复 ' + c.duplicate),
      el('span', 'chip ' + (c.ambiguous > 0 ? 'warn' : ''), '存疑 ' + c.ambiguous),
      el('span', 'chip ok', '已匹配 ' + c.matched)
    );
    const list = filteredRows();
    const maxPage = Math.max(0, Math.ceil(list.length / PAGE_SIZE) - 1);
    if (state.page > maxPage) state.page = maxPage;
    const slice = list.slice(state.page * PAGE_SIZE, (state.page + 1) * PAGE_SIZE);
    const tbody = document.getElementById('tbody');
    if (slice.length === 0) {
      const tr = el('tr');
      const td = el('td', 'empty', '当前筛选下无记录');
      td.colSpan = 6;
      tr.appendChild(td);
      tbody.replaceChildren(tr);
    } else {
      const frag = document.createDocumentFragment();
      for (const r of slice) {
        const tr = el('tr');
        const tdS = el('td');
        tdS.appendChild(el('span', 'pill ' + r.status, r.label));
        tr.append(tdS, el('td', '', r.category), el('td', 'mono', r.level), el('td', 'mono', r.cad), el('td', 'mono', r.revit), el('td', '', r.reason || '—'));
        frag.appendChild(tr);
      }
      tbody.replaceChildren(frag);
    }
    document.getElementById('pagerInfo').textContent =
      '显示 ' + slice.length + ' / 共 ' + list.length + ' 条（第 ' + (state.page + 1) + ' / ' + (maxPage + 1) + ' 页）';
    document.getElementById('prevBtn').disabled = state.page <= 0;
    document.getElementById('nextBtn').disabled = state.page >= maxPage;
    document.querySelectorAll('#filters .btn').forEach(b => b.classList.toggle('active', b.dataset.status === state.status));
  }
  document.getElementById('filters').addEventListener('click', ev => {
    const btn = ev.target.closest('button[data-status]');
    if (!btn) return;
    state.status = btn.dataset.status;
    state.page = 0;
    render();
  });
  document.getElementById('search').addEventListener('input', ev => { state.query = ev.target.value || ''; state.page = 0; render(); });
  document.getElementById('prevBtn').addEventListener('click', () => { state.page = Math.max(0, state.page - 1); render(); });
  document.getElementById('nextBtn').addEventListener('click', () => { state.page += 1; render(); });
  window.addEventListener('message', ev => {
    const msg = ev.data;
    if (msg && msg.method === 'ui/notifications/tool-result') {
      const parsed = parseToolResult(msg.params);
      state.payload = parsed;
      state.rows = extractRows(parsed);
      state.page = 0;
      document.getElementById('notice').textContent =
        '对账结论：' + (parsed?.verdict ?? parsed?.status ?? '已完成') + ' · 共 ' + state.rows.length + ' 项';
      render();
    }
  });
  window.parent.postMessage({ jsonrpc: '2.0', method: 'ui/notifications/initialized', params: {} }, '*');
})();
</script>
</body>
</html>`;
}

export function registerQaViewerApps(server) {
  server.registerResource(
    'collision-viewer-app',
    COLLISION_VIEWER_URI,
    {
      title: 'Revit-Auto 碰撞与净距审查视图',
      description: 'Self-contained interactive MCP App for inspecting revit_collision_check findings and exporting BCF.',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async uri => ({
      contents: [{ uri: uri.href, mimeType: MCP_APP_MIME_TYPE, text: renderCollisionViewerHtml() }],
    }),
  );

  server.registerResource(
    'completeness-viewer-app',
    COMPLETENESS_VIEWER_URI,
    {
      title: 'Revit-Auto 防漏建对账视图',
      description: 'Self-contained interactive MCP App for inspecting revit_cad_completeness_diff results.',
      mimeType: MCP_APP_MIME_TYPE,
    },
    async uri => ({
      contents: [{ uri: uri.href, mimeType: MCP_APP_MIME_TYPE, text: renderCompletenessViewerHtml() }],
    }),
  );
}
