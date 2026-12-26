// Standalone offline interactive HTML BOQ Cost Dashboard
// Follows DESIGN.md (Obsidian Liquid Prism tokens + Track B table rules) and Modern Web Guidance
// (responsive-table @container stacking + sortable-table invoker commands with fallback).

const ESCAPE_MAP = {
  '&': '&amp;',
  '<': '&lt;',
  '>': '&gt;',
  '"': '&quot;',
  "'": '&#39;'
};

function esc(value) {
  return String(value ?? '').replace(/[&<>"']/g, ch => ESCAPE_MAP[ch]);
}

function fmtMoney(value, currency = 'CNY') {
  const n = Number(value ?? 0);
  const formatted = Number.isFinite(n)
    ? n.toLocaleString('zh-CN', { minimumFractionDigits: 2, maximumFractionDigits: 2 })
    : '0.00';
  const symbol = currency === 'CNY' || currency === 'RMB' ? '¥' : currency === 'USD' ? '$' : `${currency} `;
  return `${symbol}${formatted}`;
}

function fmtNum(value, maxFrac = 4) {
  const n = Number(value ?? 0);
  if (!Number.isFinite(n)) return '0';
  return n.toLocaleString('zh-CN', { minimumFractionDigits: 0, maximumFractionDigits: maxFrac });
}

function fmtPct(ratio, digits = 1) {
  const n = Number(ratio ?? 0) * 100;
  if (!Number.isFinite(n)) return '0.0%';
  return `${n.toFixed(digits)}%`;
}

function confidenceBadge(item) {
  if (!item.matched) {
    if (item.unpricedReason === 'ambiguous_pricing_rules') return { label: '冲突待核', cls: 'badge-danger' };
    if (item.unpricedReason === 'below_confidence_threshold') return { label: '低置信 TBD', cls: 'badge-warn' };
    return { label: '未套价 TBD', cls: 'badge-warn' };
  }
  if (item.confidenceLevel === 'high') return { label: `高置信 ${fmtPct(item.matchConfidence, 0)}`, cls: 'badge-ok' };
  if (item.confidenceLevel === 'medium') return { label: `中置信 ${fmtPct(item.matchConfidence, 0)}`, cls: 'badge-info' };
  return { label: `低置信 ${fmtPct(item.matchConfidence, 0)}`, cls: 'badge-warn' };
}

function renderHorizontalBars(entries, { emptyText = '暂无可展示数据', accentPalette } = {}) {
  const colors = accentPalette ?? ['#2b6ce6', '#50a37b', '#669df6', '#fbbc04', '#a78bfa', '#38bdf8'];
  if (!Array.isArray(entries) || entries.length === 0) {
    return `<p class="empty-note">${esc(emptyText)}</p>`;
  }
  const maxVal = Math.max(...entries.map(e => Number(e.value) || 0), 1);

  const rows = entries.map((e, idx) => {
    const val = Math.max(0, Number(e.value) || 0);
    const pct = Math.max(val > 0 ? 2 : 0, Math.min(100, (val / maxVal) * 100));
    const fill = colors[idx % colors.length];
    return `
      <li class="hbar-row">
        <span class="hbar-label" title="${esc(e.label)}">${esc(e.label)}</span>
        <span class="hbar-track" aria-hidden="true"><span class="hbar-fill" style="inline-size:${pct.toFixed(1)}%;background:${fill}"></span></span>
        <span class="hbar-value num">${esc(e.valueText)}</span>
      </li>`;
  }).join('');

  return `<ul class="hbar-list" aria-label="数据条形分布">${rows}</ul>`;
}

function renderStackedCompositionSvg(segments) {
  const valid = segments.filter(s => Number(s.value) > 0);
  const total = valid.reduce((sum, s) => sum + Number(s.value), 0);
  if (total <= 0) {
    return '<p class="empty-note">暂无费用构成数据</p>';
  }
  const width = 520;
  let offset = 0;
  const rects = valid.map(seg => {
    const segW = Math.max(3, (Number(seg.value) / total) * width);
    const x = offset;
    offset += segW;
    return `<rect x="${x.toFixed(1)}" y="0" width="${Math.min(segW, width - x).toFixed(1)}" height="12" rx="2" fill="${seg.color}"><title>${esc(seg.label)}: ${esc(seg.valueText)}</title></rect>`;
  }).join('');

  const legend = valid.map(seg => {
    const pct = ((Number(seg.value) / total) * 100).toFixed(1);
    return `<li class="legend-item">
      <span class="legend-dot" style="background:${seg.color}" aria-hidden="true"></span>
      <span class="legend-name">${esc(seg.label)}</span>
      <span class="legend-val num">${esc(seg.valueText)}</span>
      <span class="legend-pct num">${pct}%</span>
    </li>`;
  }).join('');

  return `
    <svg class="stack-svg" viewBox="0 0 ${width} 12" preserveAspectRatio="none" role="img" aria-label="费用构成比例条">${rects}</svg>
    <ul class="legend-list">${legend}</ul>`;
}

/**
 * Render a self-contained offline HTML5 BOQ Cost Estimation Dashboard.
 */
export function renderBoqDashboardHtml({
  boqData = {},
  costEstimate,
  scopeComparison = null,
  healthCheck = null,
  title,
  generatedAtUtc = new Date().toISOString()
} = {}) {
  const est = costEstimate ?? {};
  const currency = est.currency || 'CNY';
  const items = Array.isArray(est.items) ? est.items : [];
  const unpricedItems = Array.isArray(est.unpricedItems) ? est.unpricedItems : [];
  const analytics = est.analytics ?? {};
  const byDiscipline = Array.isArray(analytics.byDiscipline) ? analytics.byDiscipline : [];
  const topDrivers = Array.isArray(analytics.topCostDrivers) ? analytics.topCostDrivers : [];
  const breakdown = analytics.costBreakdown ?? {};
  const ci = analytics.confidenceInterval ?? null;
  const assumptions = Array.isArray(analytics.assumptions) ? analytics.assumptions : [];
  const exclusions = Array.isArray(analytics.exclusions) ? analytics.exclusions : [];
  const region = est.regionModifiers ?? null;

  const docTitle = title || boqData?.documentTitle || '未命名 Revit 模型';
  const disciplines = [...new Set(items.map(it => it.discipline).filter(Boolean))];
  const coveragePct = fmtPct(est.coverageRatio ?? 0, 1);

  const disciplineSvg = renderHorizontalBars(
    byDiscipline.map(d => ({
      label: d.discipline,
      value: d.directCost,
      valueText: `${fmtMoney(d.directCost, currency)} (${Number(d.sharePct ?? 0).toFixed(1)}%)`
    })),
    { emptyText: '暂无已套价的专业造价数据' }
  );

  const compositionSegments = breakdown.hasComponentSplit
    ? [
        { label: '材料费', value: breakdown.materialTotal ?? 0, valueText: fmtMoney(breakdown.materialTotal ?? 0, currency), color: '#50a37b' },
        { label: '人工费', value: breakdown.laborTotal ?? 0, valueText: fmtMoney(breakdown.laborTotal ?? 0, currency), color: '#2b6ce6' },
        { label: '机械费', value: breakdown.equipmentTotal ?? 0, valueText: fmtMoney(breakdown.equipmentTotal ?? 0, currency), color: '#fbbc04' },
        { label: '综合单价项', value: breakdown.unsplitCompositeTotal ?? 0, valueText: fmtMoney(breakdown.unsplitCompositeTotal ?? 0, currency), color: '#669df6' }
      ]
    : [
        { label: '直接费', value: est.directCost ?? 0, valueText: fmtMoney(est.directCost ?? 0, currency), color: '#2b6ce6' },
        ...(est.indirectAmount !== undefined
          ? [
              { label: '间接费/管理费', value: est.indirectAmount ?? 0, valueText: fmtMoney(est.indirectAmount ?? 0, currency), color: '#669df6' },
              { label: '利润', value: est.profitAmount ?? 0, valueText: fmtMoney(est.profitAmount ?? 0, currency), color: '#50a37b' }
            ]
          : [{ label: '规费/管理费与利润', value: est.markupAmount ?? 0, valueText: fmtMoney(est.markupAmount ?? 0, currency), color: '#50a37b' }]),
        { label: '税金', value: est.taxAmount ?? 0, valueText: fmtMoney(est.taxAmount ?? 0, currency), color: '#fbbc04' }
      ];

  const compositionTitle = breakdown.hasComponentSplit ? '直接费材 / 工 / 机结构' : '总造价费用构成';
  const compositionSvg = renderStackedCompositionSvg(compositionSegments);

  const driversSvg = renderHorizontalBars(
    topDrivers.map(d => ({
      label: d.label,
      value: d.lineTotal,
      valueText: `${fmtMoney(d.lineTotal, currency)} (${Number(d.shareOfDirectPct ?? 0).toFixed(1)}%)`
    })),
    { emptyText: '暂无已套价的成本驱动项', accentPalette: ['#669df6', '#2b6ce6', '#50a37b', '#fbbc04', '#a78bfa'] }
  );

  const tableRowsHtml = items.map((it, idx) => {
    const badge = confidenceBadge(it);
    const familyType = [it.familyName, it.typeName].filter(Boolean).join(' / ') || it.categoryName || '—';
    const searchIndex = [
      it.quotaCode, it.boqCode, it.projectName, it.discipline, it.level,
      it.categoryName, it.familyName, it.typeName, it.material, it.notes
    ].filter(Boolean).join(' ').toLowerCase();
    const statusKey = it.matched ? 'priced' : 'unpriced';
    const confVal = it.matched ? Number(it.matchConfidence ?? 1) : -1;
    return `
      <tr data-discipline="${esc(it.discipline)}" data-status="${statusKey}" data-search="${esc(searchIndex)}">
        <th scope="row" class="col-item">
          <div class="item-title">${esc(it.projectName || it.categoryName || familyType)}</div>
          <div class="item-sub">${esc(familyType)}${it.material ? ` · ${esc(it.material)}` : ''}${it.boqCode || it.quotaCode ? ` · <span class="mono">${esc(it.boqCode || it.quotaCode)}</span>` : ''}</div>
        </th>
        <td data-label="专业">${esc(it.discipline)}</td>
        <td data-label="楼层">${esc(it.level)}</td>
        <td data-label="含损耗工程量" class="num-cell" data-value="${Number(it.adjustedQty ?? 0)}">${esc(fmtNum(it.adjustedQty, 4))} <span class="unit">${esc(it.unit)}</span></td>
        <td data-label="调整综合单价" class="num-cell" data-value="${it.matched ? Number(it.unitPrice ?? 0) : -1}">${it.matched ? esc(fmtMoney(it.unitPrice, currency)) : '<span class="muted">TBD</span>'}</td>
        <td data-label="合价" class="num-cell strong-num" data-value="${it.matched ? Number(it.lineTotal ?? 0) : -1}">${it.matched ? esc(fmtMoney(it.lineTotal, currency)) : '<span class="muted">TBD</span>'}</td>
        <td data-label="匹配状态" data-value="${confVal}"><span class="badge ${badge.cls}">${esc(badge.label)}</span></td>
        <td data-label="备注" class="col-note">${esc(it.notes || (it.matched ? '已套价' : '待人工复核'))}</td>
      </tr>`;
  }).join('');

  const tbdCardsHtml = unpricedItems.length > 0
    ? unpricedItems.map(it => {
        const familyType = [it.familyName, it.typeName].filter(Boolean).join(' / ');
        const candidateHint = it.nearestCandidate
          ? `最近候选：${it.nearestCandidate.projectName || it.nearestCandidate.quotaCode || '未命名规则'}（单价 ${fmtMoney(it.nearestCandidate.unitPrice, currency)}，置信度 ${fmtPct(it.nearestCandidate.matchConfidence, 0)}）`
          : Array.isArray(it.conflictingCandidates) && it.conflictingCandidates.length > 0
            ? `冲突候选：${it.conflictingCandidates.map(c => `${c.projectName || c.quotaCode || '规则'}(${fmtMoney(c.unitPrice, currency)})`).join(' / ')}`
            : '';
        return `<li class="tbd-card">
          <div class="tbd-head">
            <span class="tbd-name">${esc(it.categoryName || '未分类构件')} · ${esc(familyType || it.material || '无规格')}</span>
            <span class="badge ${it.unpricedReason === 'ambiguous_pricing_rules' ? 'badge-danger' : 'badge-warn'}">${esc(it.discipline)} / ${esc(it.level)}</span>
          </div>
          <div class="tbd-meta">工程量：<span class="num">${esc(fmtNum(it.baseQty, 4))} ${esc(it.unit)}</span> · ${esc(it.notes || '需人工补充单价')}</div>
          ${candidateHint ? `<div class="tbd-hint">${esc(candidateHint)}</div>` : ''}
        </li>`;
      }).join('')
    : '<li class="tbd-empty">所有清单子项均已完成套价，无待核 TBD 项。</li>';

  const disciplinePillsHtml = [
    '<button type="button" class="pill is-active" data-filter-discipline="all" aria-pressed="true">全部专业</button>',
    ...disciplines.map(d => `<button type="button" class="pill" data-filter-discipline="${esc(d)}" aria-pressed="false">${esc(d)}</button>`)
  ].join('');

  const healthSummaryText = healthCheck?.summary
    ? `BOQ 体检状态：${healthCheck.summary.status || 'unknown'}（告警 ${healthCheck.summary.healthWarnings ?? healthCheck.summary.warningCount ?? 0}，阻断 ${healthCheck.summary.healthBlockers ?? healthCheck.summary.blockerCount ?? 0}）`
    : null;
  const scopeSummaryText = scopeComparison
    ? `CAD 应建实建对账：${scopeComparison.status}（差异 ${scopeComparison.mismatchCount ?? 0}，未知 ${scopeComparison.unknownCount ?? 0}）`
    : null;

  const regionBanner = region
    ? `地区调差：${region.region || region.regionCode || '自定义'}（材 ×${region.material} / 工 ×${region.labor} / 机 ×${region.equipment}${region.composite != null ? ` / 综合 ×${region.composite}` : ''}）`
    : '地区调差：未启用（基准价）';

  const indirectLabel = est.indirectAmount !== undefined
    ? `间接费 ${fmtPct(est.indirectRate)} + 利润 ${fmtPct(est.profitRate)}`
    : `管理费与利润 ${fmtPct(est.markupRate)}`;

  return `<!DOCTYPE html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<meta name="color-scheme" content="dark light" />
<title>${esc(docTitle)} — Revit-Auto 工程造价看板</title>
<style>
  :root {
    color-scheme: dark;
    --bg-canvas: #0d0f14;
    --bg-card: #13161e;
    --bg-control: #1a1e29;
    --bg-hover: #222838;
    --border-subtle: rgba(218, 228, 255, 0.14);
    --border-card: rgba(218, 228, 255, 0.10);
    --text-primary: #f2f2f5;
    --text-secondary: #c4c4ce;
    --text-muted: #8a8a98;
    --accent-primary: #2b6ce6;
    --accent-primary-hover: #3b7ef6;
    --accent-sky: #669df6;
    --accent-soft: rgba(43, 108, 230, 0.18);
    --status-ok: #50a37b;
    --status-ok-bg: rgba(80, 163, 123, 0.16);
    --status-warn: #fbbc04;
    --status-warn-bg: rgba(251, 188, 4, 0.16);
    --status-danger: #ea4335;
    --status-danger-bg: rgba(234, 67, 53, 0.16);
    --space-1: 4px;
    --space-2: 8px;
    --space-3: 12px;
    --space-4: 16px;
    --space-5: 20px;
    --space-6: 24px;
    --space-8: 32px;
    --radius-sm: 4px;
    --radius-md: 6px;
    --radius-lg: 10px;
    --radius-pill: 999px;
    --text-xs: 12px;
    --text-sm: 13px;
    --text-base: 14px;
    --text-lg: 16px;
    --text-xl: 20px;
    --control-h-md: 32px;
    --control-h-lg: 36px;
    --font-sans: "Inter", "PingFang SC", "Microsoft YaHei", "Noto Sans SC", system-ui, sans-serif;
    --font-mono: "JetBrains Mono", "Cascadia Code", ui-monospace, monospace;
  }

  *, *::before, *::after { box-sizing: border-box; }

  html { font-size: 16px; }

  body {
    margin: 0;
    background: var(--bg-canvas);
    color: var(--text-primary);
    font-family: var(--font-sans);
    font-size: var(--text-base);
    line-height: 1.5;
    -webkit-font-smoothing: antialiased;
  }

  .page {
    max-inline-size: 1280px;
    margin-inline: auto;
    padding: var(--space-6) var(--space-4) var(--space-8);
    display: flex;
    flex-direction: column;
    gap: var(--space-4);
  }

  .header {
    display: flex;
    flex-wrap: wrap;
    align-items: flex-start;
    justify-content: space-between;
    gap: var(--space-4);
    padding: var(--space-4) var(--space-5);
    background: var(--bg-card);
    border: 1px solid var(--border-card);
    border-radius: var(--radius-lg);
  }

  .header-main { min-inline-size: 0; flex: 1 1 320px; }

  .eyebrow {
    font-size: var(--text-xs);
    color: var(--accent-sky);
    letter-spacing: 0.04em;
    margin: 0 0 var(--space-1);
    white-space: nowrap;
  }

  h1 {
    margin: 0;
    font-size: var(--text-xl);
    font-weight: 600;
    line-height: 1.3;
    color: var(--text-primary);
    overflow-wrap: anywhere;
  }

  .meta-line {
    margin: var(--space-2) 0 0;
    font-size: var(--text-xs);
    color: var(--text-muted);
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2) var(--space-4);
  }

  .header-actions {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex-shrink: 0;
  }

  .btn-primary {
    min-block-size: var(--control-h-lg);
    padding: 0 var(--space-4);
    border-radius: var(--radius-md);
    border: 1px solid transparent;
    background: var(--accent-primary);
    color: #ffffff;
    font: 500 var(--text-base)/1 var(--font-sans);
    cursor: pointer;
    white-space: nowrap;
  }
  .btn-primary:hover { background: var(--accent-primary-hover); }
  .btn-primary:focus-visible, .pill:focus-visible, .search-input:focus-visible, .sort-btn:focus-visible {
    outline: 2px solid var(--accent-sky);
    outline-offset: 2px;
  }

  .kpi-grid {
    display: grid;
    grid-template-columns: repeat(4, minmax(0, 1fr));
    gap: var(--space-3);
  }

  .kpi-card {
    background: var(--bg-card);
    border: 1px solid var(--border-card);
    border-radius: var(--radius-lg);
    padding: var(--space-4);
    min-inline-size: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .kpi-label {
    font-size: var(--text-xs);
    color: var(--text-muted);
  }

  .kpi-value {
    font-size: var(--text-xl);
    font-weight: 600;
    color: var(--text-primary);
    font-variant-numeric: tabular-nums;
    line-height: 1.25;
  }

  .kpi-value.accent { color: var(--accent-sky); }

  .kpi-sub {
    font-size: var(--text-xs);
    color: var(--text-secondary);
    font-variant-numeric: tabular-nums;
  }

  .progress-track {
    inline-size: 100%;
    block-size: 6px;
    border-radius: var(--radius-pill);
    background: var(--bg-control);
    overflow: hidden;
  }
  .progress-fill {
    block-size: 100%;
    background: var(--status-ok);
    border-radius: var(--radius-pill);
  }
  .progress-fill.warn { background: var(--status-warn); }

  .charts-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
  }

  .card {
    background: var(--bg-card);
    border: 1px solid var(--border-card);
    border-radius: var(--radius-lg);
    padding: var(--space-4);
    min-inline-size: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }

  .card-title {
    margin: 0;
    font-size: var(--text-lg);
    font-weight: 600;
    color: var(--text-primary);
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-2);
  }

  .card-sub {
    font-size: var(--text-xs);
    font-weight: 400;
    color: var(--text-muted);
  }

  .stack-svg {
    inline-size: 100%;
    block-size: 12px;
    border-radius: var(--radius-sm);
    display: block;
  }

  .hbar-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-3);
  }
  .hbar-row {
    display: grid;
    grid-template-columns: minmax(96px, 148px) minmax(80px, 1fr) auto;
    align-items: center;
    gap: var(--space-3);
    min-inline-size: 0;
  }
  .hbar-label {
    font-size: var(--text-sm);
    color: var(--text-secondary);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .hbar-track {
    inline-size: 100%;
    block-size: 10px;
    border-radius: var(--radius-sm);
    background: var(--bg-control);
    overflow: hidden;
  }
  .hbar-fill {
    display: block;
    block-size: 100%;
    border-radius: var(--radius-sm);
  }
  .hbar-value {
    font-size: var(--text-xs);
    color: var(--text-primary);
    min-inline-size: 140px;
  }

  .legend-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }
  .legend-item {
    display: flex;
    align-items: center;
    gap: var(--space-3);
    font-size: var(--text-sm);
    min-inline-size: 0;
  }
  .legend-dot { inline-size: 8px; block-size: 8px; border-radius: var(--radius-pill); flex-shrink: 0; }
  .legend-name { color: var(--text-secondary); flex: 1 1 auto; min-inline-size: 0; }
  .legend-val { color: var(--text-primary); font-family: var(--font-mono); }
  .legend-pct { color: var(--text-muted); font-family: var(--font-mono); min-inline-size: 48px; text-align: right; }

  .toolbar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    justify-content: space-between;
    gap: var(--space-3);
  }

  .pill-group {
    display: flex;
    flex-wrap: wrap;
    gap: var(--space-2);
    padding: var(--space-1);
    background: var(--bg-canvas);
    border: 1px solid var(--border-card);
    border-radius: var(--radius-lg);
  }

  .pill {
    min-block-size: var(--control-h-md);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    border: 1px solid transparent;
    background: transparent;
    color: var(--text-secondary);
    font: 500 var(--text-sm)/1 var(--font-sans);
    cursor: pointer;
    white-space: nowrap;
  }
  .pill:hover { background: var(--bg-hover); color: var(--text-primary); }
  .pill.is-active {
    background: var(--bg-control);
    border-color: var(--border-subtle);
    color: var(--text-primary);
  }

  .search-wrap {
    display: flex;
    align-items: center;
    gap: var(--space-2);
    flex: 0 1 280px;
    min-inline-size: 200px;
  }

  .search-input {
    inline-size: 100%;
    min-block-size: var(--control-h-md);
    padding: 0 var(--space-3);
    border-radius: var(--radius-md);
    border: 1px solid var(--border-subtle);
    background: var(--bg-control);
    color: var(--text-primary);
    font: 400 var(--text-sm)/1.4 var(--font-sans);
  }
  .search-input::placeholder { color: var(--text-muted); }

  .table-wrapper {
    overflow-x: auto;
    max-inline-size: 100%;
    border: 1px solid var(--border-card);
    border-radius: var(--radius-lg);
    container-type: inline-size;
  }

  table {
    inline-size: 100%;
    min-inline-size: 760px;
    border-collapse: separate;
    border-spacing: 0;
    font-size: var(--text-sm);
  }

  caption {
    text-align: left;
    padding: var(--space-3) var(--space-4);
    font-size: var(--text-xs);
    color: var(--text-muted);
    background: var(--bg-card);
    border-bottom: 1px solid var(--border-card);
  }

  thead {
    position: sticky;
    inset-block-start: 0;
    z-index: 2;
  }

  thead th {
    background: var(--bg-control);
    color: var(--text-muted);
    font-size: var(--text-xs);
    font-weight: 600;
    text-align: left;
    padding: var(--space-3) var(--space-3);
    border-bottom: 1px solid var(--border-subtle);
    white-space: nowrap;
  }

  thead th:has(> button) { padding: 0; }

  .sort-btn {
    inline-size: 100%;
    min-block-size: 36px;
    padding: var(--space-2) var(--space-3);
    border: 0;
    background: transparent;
    color: inherit;
    font: inherit;
    display: inline-flex;
    align-items: center;
    gap: var(--space-1);
    cursor: pointer;
    text-align: left;
  }
  thead th.num-cell .sort-btn { justify-content: flex-end; }
  .sort-btn:hover { color: var(--text-primary); background: var(--bg-hover); }

  .sort-icon {
    display: inline-block;
    inline-size: 12px;
    text-align: center;
    opacity: 0.45;
  }
  th[aria-sort="ascending"] .sort-icon::after { content: "▲"; opacity: 1; color: var(--accent-sky); }
  th[aria-sort="descending"] .sort-icon::after { content: "▼"; opacity: 1; color: var(--accent-sky); }
  th:not([aria-sort]) .sort-icon::after { content: "⇅"; }

  tbody th, tbody td {
    padding: var(--space-3) var(--space-3);
    border-bottom: 1px solid var(--border-card);
    vertical-align: top;
    text-align: left;
    color: var(--text-secondary);
  }
  tbody tr:hover { background: var(--bg-hover); }
  tbody tr[hidden] { display: none; }

  .col-item { min-inline-size: 200px; font-weight: 400; }
  .item-title { color: var(--text-primary); font-weight: 500; }
  .item-sub { font-size: var(--text-xs); color: var(--text-muted); margin-top: var(--space-1); }
  .col-note { max-inline-size: 240px; font-size: var(--text-xs); color: var(--text-muted); }

  table th.num-cell, table td.num-cell, .num {
    text-align: right;
    font-variant-numeric: tabular-nums;
    font-family: var(--font-mono);
    white-space: nowrap;
  }
  .strong-num { color: var(--text-primary); font-weight: 600; }
  .mono { font-family: var(--font-mono); }
  .unit { font-family: var(--font-sans); font-size: var(--text-xs); color: var(--text-muted); }
  .muted { color: var(--text-muted); }

  .badge {
    display: inline-flex;
    align-items: center;
    padding: 2px var(--space-2);
    border-radius: var(--radius-sm);
    font-size: var(--text-xs);
    font-weight: 500;
    white-space: nowrap;
  }
  .badge-ok { background: var(--status-ok-bg); color: var(--status-ok); }
  .badge-info { background: var(--accent-soft); color: var(--accent-sky); }
  .badge-warn { background: var(--status-warn-bg); color: var(--status-warn); }
  .badge-danger { background: var(--status-danger-bg); color: var(--status-danger); }

  .bottom-grid {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    gap: var(--space-3);
  }

  .tbd-list, .plain-list {
    list-style: none;
    margin: 0;
    padding: 0;
    display: flex;
    flex-direction: column;
    gap: var(--space-2);
  }

  .tbd-card {
    padding: var(--space-3);
    background: var(--bg-control);
    border: 1px solid var(--border-card);
    border-radius: var(--radius-md);
    display: flex;
    flex-direction: column;
    gap: var(--space-1);
  }
  .tbd-head { display: flex; flex-wrap: wrap; align-items: center; justify-content: space-between; gap: var(--space-2); }
  .tbd-name { font-size: var(--text-sm); font-weight: 500; color: var(--text-primary); }
  .tbd-meta { font-size: var(--text-xs); color: var(--text-secondary); }
  .tbd-hint { font-size: var(--text-xs); color: var(--accent-sky); }
  .tbd-empty, .empty-note { margin: 0; font-size: var(--text-sm); color: var(--text-muted); }

  .plain-list li {
    font-size: var(--text-sm);
    color: var(--text-secondary);
    padding-inline-start: var(--space-3);
    position: relative;
  }
  .plain-list li::before {
    content: "";
    position: absolute;
    inset-inline-start: 0;
    inset-block-start: 8px;
    inline-size: 6px;
    block-size: 6px;
    border-radius: var(--radius-pill);
    background: var(--accent-sky);
  }

  .sr-only {
    position: absolute;
    inline-size: 1px;
    block-size: 1px;
    clip-path: inset(50%);
    overflow: hidden;
    white-space: nowrap;
  }

  @media (max-width: 1024px) {
    .kpi-grid { grid-template-columns: repeat(2, minmax(0, 1fr)); }
    .charts-grid, .bottom-grid { grid-template-columns: 1fr; }
  }

  @media (max-width: 576px) {
    .page { padding: var(--space-4) var(--space-3) var(--space-6); }
    .kpi-grid { grid-template-columns: 1fr; }
    .hbar-row { grid-template-columns: minmax(0, 1fr) auto; row-gap: var(--space-1); }
    .hbar-track { grid-column: 1 / -1; order: 3; }
    .hbar-value { min-inline-size: 0; }
  }

  @media (pointer: coarse) {
    .pill, .btn-primary, .search-input, .sort-btn { min-block-size: 44px; }
  }

  @container (width < 560px) {
    table { min-inline-size: 0; }
    table, caption, thead, tbody, tr, th, td { display: block; inline-size: 100%; }
    thead { display: none; }
    tbody tr {
      margin: var(--space-2);
      padding: var(--space-3);
      background: var(--bg-control);
      border: 1px solid var(--border-card);
      border-radius: var(--radius-md);
    }
    tbody th, tbody td {
      padding: var(--space-1) 0;
      border-bottom: 0;
      display: flex;
      justify-content: space-between;
      align-items: baseline;
      gap: var(--space-3);
      text-align: right;
    }
    tbody th.col-item {
      display: block;
      text-align: left;
      padding-bottom: var(--space-2);
      margin-bottom: var(--space-2);
      border-bottom: 1px solid var(--border-card);
    }
    tbody td::before {
      content: attr(data-label);
      color: var(--text-muted);
      font-size: var(--text-xs);
      font-family: var(--font-sans);
      text-align: left;
      flex-shrink: 0;
    }
    .col-note { max-inline-size: none; }
  }

  @media print {
    :root {
      color-scheme: light;
      --bg-canvas: #ffffff;
      --bg-card: #ffffff;
      --bg-control: #f8fafc;
      --bg-hover: #f8fafc;
      --border-subtle: #cbd5e1;
      --border-card: #e2e8f0;
      --text-primary: #0f172a;
      --text-secondary: #334155;
      --text-muted: #64748b;
      --accent-sky: #1d4ed8;
    }
    body { background: #ffffff; color: #0f172a; }
    .header-actions, .toolbar { display: none !important; }
    .page { max-inline-size: none; padding: 0; }
    .card, .kpi-card, .header { break-inside: avoid; }
    .table-wrapper { overflow: visible; }
    table { min-inline-size: 0; font-size: 12px; }
    tbody tr[hidden] { display: table-row; }
  }
</style>
</head>
<body>
  <main class="page">
    <header class="header">
      <div class="header-main">
        <p class="eyebrow">REVIT-AUTO · BOQ 造价分析看板</p>
        <h1>${esc(docTitle)}</h1>
        <div class="meta-line">
          <span>生成时间：<span class="mono">${esc(generatedAtUtc.replace('T', ' ').slice(0, 19))} UTC</span></span>
          <span>币种：<span class="mono">${esc(currency)}</span></span>
          <span>${esc(regionBanner)}</span>
          ${healthSummaryText ? `<span>${esc(healthSummaryText)}</span>` : ''}
          ${scopeSummaryText ? `<span>${esc(scopeSummaryText)}</span>` : ''}
        </div>
      </div>
      <div class="header-actions">
        <button type="button" class="btn-primary" id="print-report-btn">打印 / 导出 PDF</button>
      </div>
    </header>

    <section class="kpi-grid" aria-label="核心造价指标">
      <article class="kpi-card">
        <span class="kpi-label">造价估算总计</span>
        <span class="kpi-value accent">${esc(fmtMoney(est.grandTotal ?? 0, currency))}</span>
        <span class="kpi-sub">${analytics.costPerM2 != null ? `单方造价 ${esc(fmtMoney(analytics.costPerM2, currency))}/m²（按 ${esc(fmtNum(analytics.grossFloorAreaM2, 2))} m²）` : ci ? `${ci.estimateClass === 'detailed' ? '详细估算' : '初步估算'} 90% 区间 ${esc(fmtMoney(ci.ci90.low, currency))} ~ ${esc(fmtMoney(ci.ci90.high, currency))}` : '含税费估算总额'}</span>
      </article>
      <article class="kpi-card">
        <span class="kpi-label">直接费小计</span>
        <span class="kpi-value">${esc(fmtMoney(est.directCost ?? 0, currency))}</span>
        <span class="kpi-sub">${esc(indirectLabel)}：${esc(fmtMoney(est.markupAmount ?? 0, currency))}</span>
      </article>
      <article class="kpi-card">
        <span class="kpi-label">税金（税率 ${esc(fmtPct(est.taxRate ?? 0, 1))}）</span>
        <span class="kpi-value">${esc(fmtMoney(est.taxAmount ?? 0, currency))}</span>
        <span class="kpi-sub">税前合计：${esc(fmtMoney(est.preTaxTotal ?? 0, currency))}</span>
      </article>
      <article class="kpi-card">
        <span class="kpi-label">定额套价覆盖率</span>
        <span class="kpi-value">${esc(coveragePct)}</span>
        <div class="progress-track" aria-hidden="true">
          <div class="progress-fill ${unpricedItems.length > 0 ? 'warn' : ''}" style="inline-size:${Math.max(0, Math.min(100, Math.round((est.coverageRatio ?? 0) * 100)))}%"></div>
        </div>
        <span class="kpi-sub">已套价 ${esc(est.pricedRowCount ?? 0)} / ${esc(est.totalRowCount ?? 0)} 项${unpricedItems.length > 0 ? `（${unpricedItems.length} 项待核 TBD）` : '（全覆盖）'}</span>
      </article>
    </section>

    <section class="charts-grid" aria-label="造价可视化分布">
      <article class="card">
        <h2 class="card-title">按专业直接费分布 <span class="card-sub">${byDiscipline.length} 个专业</span></h2>
        ${disciplineSvg}
      </article>
      <article class="card">
        <h2 class="card-title">${esc(compositionTitle)} <span class="card-sub">占比汇总</span></h2>
        ${compositionSvg}
      </article>
      <article class="card" style="grid-column: 1 / -1;">
        <h2 class="card-title">Top 5 成本驱动项 <span class="card-sub">占直接费比例</span></h2>
        ${driversSvg}
      </article>
    </section>

    <section class="card" aria-label="工程量与造价明细清单">
      <h2 class="card-title">工程量计价明细表 <span class="card-sub" id="visible-count-label">共 ${items.length} 项</span></h2>
      <div class="toolbar">
        <div class="pill-group" role="group" aria-label="按专业筛选">
          ${disciplinePillsHtml}
        </div>
        <div class="pill-group" role="group" aria-label="按套价状态筛选">
          <button type="button" class="pill is-active" data-filter-status="all" aria-pressed="true">全部 (${items.length})</button>
          <button type="button" class="pill" data-filter-status="priced" aria-pressed="false">已套价 (${est.pricedRowCount ?? 0})</button>
          <button type="button" class="pill" data-filter-status="unpriced" aria-pressed="false">待核 TBD (${unpricedItems.length})</button>
        </div>
        <div class="search-wrap">
          <label class="sr-only" for="boq-search">搜索构件、定额编码或材质</label>
          <input id="boq-search" class="search-input" type="search" placeholder="搜索构件、编码、材质或备注..." autocomplete="off" />
        </div>
      </div>

      <div tabindex="0" role="region" aria-labelledby="boq-table-caption" class="table-wrapper">
        <table id="boq-items-table">
          <caption id="boq-table-caption">清单计价明细（点击表头可排序，未套价项标注为 TBD 且不计入总价）</caption>
          <thead>
            <tr>
              <th scope="col" data-type="text"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">构件 / 清单项目<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col" data-type="text"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">专业<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col" data-type="text"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">楼层<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col" class="num-cell" data-type="number"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">含损耗工程量<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col" class="num-cell" data-type="number"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">调整综合单价<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col" class="num-cell" data-type="number"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">合价<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col" data-type="number"><button type="button" class="sort-btn" commandfor="boq-items-table" command="--sort" aria-description="可排序">匹配置信度<span class="sort-icon" aria-hidden="true"></span></button></th>
              <th scope="col">备注</th>
            </tr>
          </thead>
          <tbody>
            ${tableRowsHtml || '<tr><td colspan="8" class="empty-note">当前无清单明细数据。</td></tr>'}
          </tbody>
        </table>
      </div>
      <div id="table-status-live" class="sr-only" role="status"></div>
    </section>

    <section class="bottom-grid" aria-label="人工复核与假设说明">
      <article class="card">
        <h2 class="card-title">待人工复核清单（TBD） <span class="card-sub">${unpricedItems.length} 项</span></h2>
        <ul class="tbd-list">${tbdCardsHtml}</ul>
      </article>
      <article class="card">
        <h2 class="card-title">估算假设、调差依据与边界声明</h2>
        <ul class="plain-list">
          ${assumptions.map(a => `<li>${esc(a)}</li>`).join('') || '<li>按 Revit 原生提取工程量及所提供计价规则计算。</li>'}
          ${exclusions.map(e => `<li>不包含 / 风险提示：${esc(e)}</li>`).join('')}
        </ul>
      </article>
    </section>
  </main>

<script>
(() => {
  const table = document.getElementById('boq-items-table');
  const tbody = table?.tBodies?.[0];
  const liveStatus = document.getElementById('table-status-live');
  const visibleLabel = document.getElementById('visible-count-label');
  const searchInput = document.getElementById('boq-search');
  const printBtn = document.getElementById('print-report-btn');

  if (printBtn) {
    printBtn.addEventListener('click', () => window.print());
  }

  let activeDiscipline = 'all';
  let activeStatus = 'all';
  let searchQuery = '';

  const collator = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });

  function applyFilters() {
    if (!tbody) return;
    let shown = 0;
    const rows = [...tbody.rows];
    for (const row of rows) {
      if (!row.dataset.status) continue;
      const matchDisc = activeDiscipline === 'all' || row.dataset.discipline === activeDiscipline;
      const matchStat = activeStatus === 'all' || row.dataset.status === activeStatus;
      const matchText = !searchQuery || (row.dataset.search || '').includes(searchQuery);
      const visible = matchDisc && matchStat && matchText;
      row.hidden = !visible;
      if (visible) shown++;
    }
    if (visibleLabel) visibleLabel.textContent = '显示 ' + shown + ' / ' + rows.length + ' 项';
  }

  for (const btn of document.querySelectorAll('[data-filter-discipline]')) {
    btn.addEventListener('click', () => {
      activeDiscipline = btn.dataset.filterDiscipline || 'all';
      for (const b of document.querySelectorAll('[data-filter-discipline]')) {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      applyFilters();
    });
  }

  for (const btn of document.querySelectorAll('[data-filter-status]')) {
    btn.addEventListener('click', () => {
      activeStatus = btn.dataset.filterStatus || 'all';
      for (const b of document.querySelectorAll('[data-filter-status]')) {
        const active = b === btn;
        b.classList.toggle('is-active', active);
        b.setAttribute('aria-pressed', String(active));
      }
      applyFilters();
    });
  }

  if (searchInput) {
    searchInput.addEventListener('input', () => {
      searchQuery = searchInput.value.trim().toLowerCase();
      applyFilters();
    });
  }

  function sortBy(button) {
    if (!table || !tbody) return;
    const th = button.closest('th');
    if (!th) return;
    const direction = th.getAttribute('aria-sort') === 'ascending' ? 'descending' : 'ascending';
    for (const header of table.tHead.rows[0].cells) header.removeAttribute('aria-sort');
    th.setAttribute('aria-sort', direction);

    const colIdx = th.cellIndex;
    const type = th.dataset.type || 'text';
    const factor = direction === 'ascending' ? 1 : -1;
    const rows = [...tbody.rows].filter(r => r.cells.length > colIdx);
    const keyed = rows.map(row => {
      const cell = row.cells[colIdx];
      const raw = cell.dataset.value !== undefined ? cell.dataset.value : cell.textContent.trim();
      return { row, val: type === 'number' ? Number(raw) : raw };
    });
    keyed.sort((a, b) => factor * (type === 'number' ? a.val - b.val : collator.compare(a.val, b.val)));

    const move = typeof tbody.moveBefore === 'function'
      ? (row) => tbody.moveBefore(row, null)
      : (row) => tbody.appendChild(row);
    for (const entry of keyed) move(entry.row);

    if (liveStatus) {
      liveStatus.textContent = '已按 ' + button.textContent.trim() + (direction === 'ascending' ? ' 升序' : ' 降序') + ' 排列，共 ' + keyed.length + ' 项';
    }
  }

  if (table) {
    table.addEventListener('command', (event) => {
      if (event.command === '--sort' && event.source) sortBy(event.source);
    });
    if (!('commandForElement' in HTMLButtonElement.prototype)) {
      for (const button of table.tHead.querySelectorAll('button[command="--sort"]')) {
        button.addEventListener('click', () => sortBy(button));
      }
    }
  }
})();
</script>
</body>
</html>`;
}
