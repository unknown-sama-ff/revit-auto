// Bilingual (Chinese + English) semantic & keyword tool discovery for revit-auto.
// Allows small local models and low-token sessions (local/facade/compact) to find any
// hidden or visible tool with natural Chinese/English queries without bloating tools/list.

const SYNONYM_MAP = [
  { terms: ['墙', '墙体', '砌体', '剪力墙', 'wall', 'walls'], tags: ['wall', 'architecture', 'cad', 'topology', 'search', 'geometry', 'audit', 'plan'] },
  { terms: ['门', '窗', '门窗', '洞口', 'door', 'window', 'opening'], tags: ['opening', 'door', 'window', 'architecture', 'audit', 'code_check', 'support_access'] },
  { terms: ['梁', '柱', '板', '基础', '承台', '结构', 'beam', 'column', 'slab', 'foundation', 'structure', 'structural'], tags: ['structural', 'structure', 'cad', 'concrete', 'analytical', 'end_contact', 'rebar'] },
  { terms: ['钢筋', '配筋', '箍筋', 'rebar', 'reinforcement', 'stirrup'], tags: ['rebar', 'structure'] },
  { terms: ['楼梯', '栏杆', '坡道', 'stair', 'stairs', 'railing', 'ramp'], tags: ['stair', 'stairs', 'cad', 'solve_stairs'] },
  { terms: ['暖通', '风管', '水管', '给排水', '电气', '桥架', '线管', '喷淋', '机电', '管综', 'mep', 'duct', 'pipe', 'tray', 'conduit', 'hvac', 'plumbing', 'electrical'], tags: ['mep', 'coordination', 'electrical', 'connector', 'flow', 'disconnects', 'clash', 'reroute'] },
  { terms: ['碰撞', '冲突', '避让', '净高', '净空', '穿墙', '套管', 'clash', 'collision', 'clearance', 'headroom', 'penetration'], tags: ['collision', 'clash', 'reroute', 'crossing', 'penetration', 'coordination', 'code_check', 'gb'] },
  { terms: ['出图', '图纸', '布图', '视口', '图框', '标注', '标记', '详图', '剖面', 'sheet', 'viewport', 'drawing', 'tag', 'dimension', 'planimetry', 'annotation'], tags: ['sheet', 'drawing', 'view', 'pack_plan', 'layout', 'datum', 'section'] },
  { terms: ['工程量', '算量', '清单', '造价', '预算', '对账', '材工机', 'gb50500', 'boq', 'quantity', 'quantities', 'budget', 'takeoff'], tags: ['boq', 'budget', 'quantities', 'material', 'concrete', 'model_review'] },
  { terms: ['cad', 'dwg', 'dxf', '看图', '审图', '零遗漏', '遗漏', '图元', '底图'], tags: ['cad', 'completeness_diff', 'preflight', 'model_review', 'query', 'profile', 'links'] },
  { terms: ['ifc', 'ids', 'openbim', '交付'], tags: ['ifc', 'deliver', 'validate_ids', 'delivery', 'readiness'] },
  { terms: ['pdf', '矢量', '图纸质量', '明细表', 'schedule'], tags: ['pdf', 'schedule', 'read_schedule', 'qa', 'data'] },
  { terms: ['excel', 'xlsx', '表格', 'csv', '参数表', '导入', '导出'], tags: ['excel', 'table', 'parameter_table', 'import', 'boq', 'export'] },
  { terms: ['点云', '扫描', '逆向', 'las', 'ply', 'point', 'cloud', 'scan'], tags: ['point_cloud'] },
  { terms: ['族', 'rfa', '样板', 'rte', '类型', 'family', 'families', 'template', 'type'], tags: ['family', 'families', 'template_kit', 'type', 'local'] },
  { terms: ['规范', '合规', '无障碍', '疏散', '采光', '国标', 'code', 'compliance', 'accessibility', 'egress'], tags: ['gb', 'code_check', 'support_access', 'audit', 'delivery'] },
  { terms: ['对比', '快照', '差异', '变更', '版本', 'diff', 'snapshot', 'compare', 'changes'], tags: ['snapshot', 'diff', 'changes', 'version_diff', 'revision_diff'] },
  { terms: ['关系', '连接', '剪切', '宿主', '邻近', '测量', '体积', '面积', '法向', 'relation', 'relations', 'measure', 'geometry', 'volume', 'dependencies'], tags: ['geometry', 'inspect', 'relations', 'measure', 'dependencies', 'connector'] },
  { terms: ['地形', '场地', 'landxml', 'toposolid', 'terrain', 'site'], tags: ['landxml', 'toposolid'] },
  { terms: ['进度', '4d', '工期', 'msproject', 'wbs'], tags: ['4d_link', 'schedule'] },
  { terms: ['bcf', '合模', '联邦', '链接', '基点', '测量点', 'federation', 'link', 'links'], tags: ['bcf', 'federation', 'links', 'coordination'] },
  { terms: ['数', '统计', '查询', '搜索', '查找', '列出', 'count', 'find', 'search', 'list', 'query'], tags: ['search', 'context', 'inspect', 'boq', 'cad'] },
  { terms: ['龙骨', '隔墙', '吊顶', '附着', '裁剪', '墙角', '写入', '创建', '修改', '删除', '新建', 'create', 'write', 'edit', 'plan', 'commit', 'framing', 'crop'], tags: ['plan', 'operations', 'workflow'] },
  { terms: ['工作集', '中心', '释放', '借用', 'workset', 'workshared', 'relinquish'], tags: ['workshared', 'relinquish', 'selection', 'validate_ids'] },
  { terms: ['健康', '状态', '实例', '切换', '幂等', '隔离', '记忆', 'health', 'target', 'repair', 'idempotency'], tags: ['bridge', 'health', 'target', 'repair_memory'] },
  { terms: ['截图', '视图', '导出图片', '视觉', 'screenshot', 'image', 'view', 'visual', 'qa'], tags: ['view', 'visual', 'inspect_region', 'export_image', 'qa_bundle'] },
  { terms: ['广联达', 'gfc', 'gtj'], tags: ['gfc', 'export'] },
];

function tokenize(text) {
  const lower = String(text ?? '').toLowerCase().trim();
  if (!lower) return [];
  const asciiTokens = lower.match(/[a-z0-9_.-]+/g) ?? [];
  const cjkRuns = lower.match(/[\u4e00-\u9fff]+/g) ?? [];
  const tokens = new Set(asciiTokens);
  for (const run of cjkRuns) {
    tokens.add(run);
    for (let i = 0; i < run.length; i++) {
      if (i + 2 <= run.length) tokens.add(run.slice(i, i + 2));
      if (i + 3 <= run.length) tokens.add(run.slice(i, i + 3));
    }
  }
  return [...tokens];
}

function expandTags(queryLower, tokens) {
  const expanded = new Set(tokens);
  for (const entry of SYNONYM_MAP) {
    if (entry.terms.some(term => queryLower.includes(term))) {
      for (const tag of entry.tags) expanded.add(tag);
    }
  }
  return expanded;
}

export function conciseDescription(description, maxLen = 140) {
  const raw = String(description ?? '').replace(/\s*\[Logical API:[^\]]+\]\s*$/i, '').replace(/\s+/g, ' ').trim();
  if (raw.length <= maxLen) return raw;
  const firstSentence = raw.match(/^[^。！？!?.]+(?:[。！？!?.]|$)/)?.[0]?.trim();
  if (firstSentence && firstSentence.length >= 20 && firstSentence.length <= maxLen) return firstSentence;
  return raw.slice(0, maxLen - 1).trimEnd() + '…';
}

export function searchToolEntries(entries, query, { limit = 5, groupFilter = null } = {}) {
  const q = String(query ?? '').trim();
  if (!q) {
    throw Object.assign(new Error('search requires a non-empty query string.'), { code: 'invalid_search_query' });
  }
  const qLower = q.toLowerCase();
  const tokens = tokenize(qLower);
  const expanded = expandTags(qLower, tokens);
  const maxLimit = Math.max(1, Math.min(20, Number(limit) || 5));

  const scored = [];
  for (const t of entries) {
    if (groupFilter && t.group !== groupFilter) continue;
    const exposed = String(t.exposedName ?? '').toLowerCase();
    const logical = String(t.name ?? '').toLowerCase();
    const group = String(t.group ?? '').toLowerCase();
    const title = String(t.title ?? '').toLowerCase();
    const desc = String(t.description ?? '').toLowerCase();

    let score = 0;
    if (exposed === qLower || logical === qLower) score += 100;
    if (exposed.includes(qLower) || logical.includes(qLower)) score += 45;
    if (title.includes(qLower)) score += 30;
    if (desc.includes(qLower)) score += 18;

    for (const tok of tokens) {
      if (tok.length < 2) continue;
      if (exposed.includes(tok) || logical.includes(tok)) score += 18;
      else if (group === tok) score += 14;
      else if (title.includes(tok)) score += 10;
      else if (desc.includes(tok)) score += 5;
    }

    for (const tag of expanded) {
      if (tokens.includes(tag)) continue;
      if (exposed.includes(tag) || logical.includes(tag)) score += 10;
      else if (group === tag) score += 9;
      else if (title.includes(tag)) score += 6;
      else if (desc.includes(tag)) score += 2;
    }

    if (score > 0) {
      scored.push({
        score,
        name: t.exposedName,
        logicalName: t.name,
        group: t.group,
        visible: Boolean(t.registration?.enabled),
        readOnly: Boolean(t.annotations?.readOnlyHint),
        title: t.title ?? null,
        summary: conciseDescription(t.description, 120),
        schemaUri: `revit-custom://contract/tools/${t.exposedName}`,
      });
    }
  }

  scored.sort((a, b) => b.score - a.score || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    query: q,
    totalMatches: scored.length,
    matches: scored.slice(0, maxLimit).map(({ score: _score, ...rest }) => rest),
    hint: 'Use revit_describe_tool(name) or read schemaUri for full parameters, then invoke via revit_call_tool or activate its group via revit_toolsets.',
  };
}
