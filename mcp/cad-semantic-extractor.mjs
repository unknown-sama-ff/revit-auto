import { readCadGeometrySource, writeNewArtifact } from './local-files.mjs';
import { cadBlockName, collectCadXrefs, decodeHatchBoundary, readLeader } from './cad-dxf-evidence.mjs';

import { buildExpectedScopeLedger, scopeFloorKey } from './cad-expected-scope.mjs';
import { parseCodeDimensions, validFloorQuantities } from './cad-scope-matching.mjs';

const FOUNDATION_PRIMITIVE_FIELDS = {
  CIRCLE: ['p', 'r'],
  INSERT: ['p', 'b', 's', 'r', 'a', 'effectiveBlockName', 'effectiveNameSource', 'dynamicProperties'],
  LINE: ['p1', 'p2'],
  LWPOLYLINE: ['pts', 'c', 'b']
};

function foundationPrimitiveEvidence(record, src, layer, type) {
  const evidence = { src, layer, type, handle: typeof record.h === 'string' ? record.h : null };
  if (typeof record.fb === 'string') evidence.sourceBlock = record.fb;
  for (const key of FOUNDATION_PRIMITIVE_FIELDS[type]) {
    if (Object.hasOwn(record, key)) evidence[key] = record[key];
  }
  return evidence;
}

function cleanCadText(raw) {
  if (typeof raw !== 'string') return '';
  return raw
    .replace(/\\P/g, ' ')
    .replace(/\\~/g, ' ')
    .replace(/\{\\[^;]*;|\\[A-Za-z][^;]*;/g, '')
    .replace(/[{}]/g, '')
    .replace(/%%[uUcCdDpP]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function classifyOpeningCode(code, description = '') {
  const upper = cleanCadText(String(code || '').normalize('NFKC')).toUpperCase();
  const dims = parseCodeDimensions(upper);
  const prefix = dims?.prefix || (upper.match(/^[A-Z\u4e00-\u9fa5]+/)?.[0] ?? 'OTHER');
  let category = 'other';
  let fireRating = null;
  let materialClass = 'standard';

  if (/^FJM/.test(prefix)) {
    category = 'fire_shutter';
    fireRating = '特级/甲级防火卷帘';
    materialClass = 'fire_shutter_steel';
  } else if (/^GFMJ|^FM甲/.test(prefix)) {
    category = 'fire_door';
    fireRating = '甲级';
    materialClass = 'steel_fire_door';
  } else if (/^GFMY|^FM乙/.test(prefix)) {
    category = 'fire_door';
    fireRating = '乙级';
    materialClass = 'steel_fire_door';
  } else if (/^GFMB|^FMB|^FM丙/.test(prefix)) {
    category = 'fire_door';
    fireRating = '丙级';
    materialClass = 'steel_fire_door';
  } else if (/^G?FM/.test(prefix)) {
    category = 'fire_door';
    fireRating = dims?.grade ? dims.grade+'级' : '防火门';
    materialClass = 'steel_fire_door';
  } else if (/^MLC|^MC/.test(prefix)) {
    category = 'door_window_combo';
    materialClass = 'aluminum_glass_combo';
  } else if (/^MQ/.test(prefix)) {
    category = 'curtain_wall';
    materialClass = 'curtain_wall_glass';
  } else if (/^GM/.test(prefix)) {
    category = 'steel_door';
    materialClass = 'steel_door';
  } else if (/^LM/.test(prefix)) {
    category = 'aluminum_glass_door';
    materialClass = 'aluminum_glass';
  } else if (/^M|^TM|^DM|^CM|^BM|^ZM/.test(prefix)) {
    category = 'door';
    materialClass = 'wood_or_composite_door';
  } else if (/^LBY|^BY/.test(prefix)) {
    category = 'louver';
    materialClass = 'aluminum_louver';
  } else if (/^FCJ/.test(prefix)) {
    category = 'fire_window';
    fireRating = '甲级';
    materialClass = 'fire_rated_glass';
  } else if (/^FCY/.test(prefix)) {
    category = 'fire_window';
    fireRating = '乙级';
    materialClass = 'fire_rated_glass';
  } else if (/^FC/.test(prefix)) {
    category = 'fire_window';
    fireRating = '防火窗';
    materialClass = 'fire_rated_glass';
  } else if (/^C|^LC|^GC|^TC|^PC|^GDC/.test(prefix)) {
    category = 'window';
    materialClass = 'aluminum_lowe_window';
  }

  if (category === 'window') {
    if (/防火窗|fire[ -]rated/i.test(description)) {
      category = 'fire_window';
      fireRating = description.match(/[甲乙丙]级/u)?.[0] ?? '防火窗';
      materialClass = 'fire_rated_glass';
    } else if (/百叶|louv[er]/i.test(description)) {
      category = 'louver';
      materialClass = 'aluminum_louver';
    } else if (/平开窗|casement/i.test(description) || prefix === 'PC') {
      category = 'casement_window';
    } else if (/固定窗|fixed/i.test(description) || prefix === 'GDC') {
      category = 'fixed_window';
    }
  } else if (category === 'door' || category === 'steel_door') {
    if (/防火卷帘|fire shutter/i.test(description)) {
      category = 'fire_shutter';
      fireRating = description.match(/[甲乙丙]级/u)?.[0] ?? '防火卷帘';
      materialClass = 'fire_shutter_steel';
    } else if (/防火门|fire[ -]rated/i.test(description)) {
      category = 'fire_door';
      fireRating = description.match(/[甲乙丙]级/u)?.[0] ?? '防火门';
      materialClass = 'steel_fire_door';
    } else if (/钢质门|钢门|steel door/i.test(description)) {
      category = 'steel_door';
      materialClass = 'steel_door';
    }
  }

  const isDoorLike = ['door', 'fire_door', 'steel_door', 'aluminum_glass_door'].includes(category);
  const expectedLeafMode = isDoorLike && dims
    ? (dims.widthMm >= 1400 ? 'double' : 'single')
    : null;

  return {
    code: dims?.code ?? upper,
    prefix,
    category,
    fireRating,
    materialClass,
    widthMm: dims?.widthMm ?? null,
    heightMm: dims?.heightMm ?? null,
    expectedLeafMode
  };
}

const MATERIAL_PATTERNS = [
  { key: 'terracotta_fluted', label: '槽板陶板', regex: /槽板陶板|竖纹陶板/ },
  { key: 'terracotta_flat', label: '平板陶板/陶板', regex: /(?:平板)?陶板(?!幕墙图层)/ },
  { key: 'aluminum_panel', label: '氟碳铝单板/铝板', regex: /铝单板|铝板(?!压顶)/ },
  { key: 'parapet_coping', label: '金属压顶/女儿墙压顶', regex: /铝单板压顶|铝板压顶|女儿墙压顶|墙压顶/ },
  { key: 'exterior_paint', label: '外墙涂料/真石漆', regex: /外墙.*涂料|质感涂料|深灰色涂料|浅灰色涂料|真石漆/ },
  { key: 'granite_stone', label: '花岗岩/石材', regex: /花岗岩|干挂石材|荔枝面石材|毛面石材/ },
  { key: 'curtain_wall_glass', label: '玻璃幕墙/Low-E玻璃', regex: /玻璃幕墙|Low-E|中空玻璃|防火玻璃/i },
  { key: 'perforated_metal', label: '穿孔板/格栅/百叶', regex: /穿孔板|金属格栅|钢格栅|铝合金百叶|百叶/ },
  { key: 'led_display', label: 'LED显示屏', regex: /显示屏|LED/i }
];

const ROOM_CORE_PATTERN = '(?:门厅|大厅|大堂|前室|合用前室|防烟前室|消防前室|走廊|过道|走道|内廊|中庭|楼梯间|电梯厅|候梯厅|办公室|会议室|接待室|档案室|资料室|教室|实验室|多功能厅|报告厅|阶梯教室|阅览室|图书馆|机房|消防控制室|中控室|值班室|警卫室|门卫室|弱电间|强电间|配电室|配电间|设备间|水泵房|风机房|管井|风井|电井|水井|暖井|管道井|卫生间|男卫|女卫|茶水间|储藏室|库房|工具间|洁具间|开水间|休息室|更衣室|淋浴间|阳台|露台|设备平台|车库|人防|商业|展示厅|展厅|展廊|创客空间|活动室|排练厅|音乐厅|美术室|准备室|仪器室|药品室)';
const ROOM_PREFIX_PATTERN = '(?:[B\\d]{1,2}F)?(?:屋面|地下|非机动|消防|无障碍|公共|多功能|学术|创客|机器人|物理|化学|生物|木工|计算机|网络|信息|空调|制冷|排烟|新风|变配电|强电|弱电|电梯|男|女){0,2}';
const ROOM_NAME_REGEX = new RegExp(`^${ROOM_PREFIX_PATTERN}${ROOM_CORE_PATTERN}(?:\\d{1,2}|[A-Z])?$`);

function extractElevationCallout(text, layer) {
  // Match explicit ±0.000, signed/unsigned 3-decimal building elevations (-0.020, 9.900, +17.000), or 标高 callouts.
  if (text.length > 48) return null;
  const m = /(?:标高\s*[:：]?\s*)?([±+\-−]?\s*\d{1,3}\.\d{3})(?:\s*[mM米])?(?:\s*[（(]\s*(建|结|建筑|结构)\s*[）)])?/.exec(text);
  if (!m) return null;
  // Require either a sign/标高/建/结 marker, or a standalone concise elevation label (<= 16 chars) to avoid matching arbitrary coordinates.
  const hasExplicitCue = /标高|±|[（(]\s*(?:建|结|建筑|结构)\s*[）)]|^[+\-−]\d/.test(text) || /标高|elev|level/i.test(layer);
  if (!hasExplicitCue && text.length > 12) return null;
  const numStr = m[1].replace(/\s+/g, '').replace('−', '-').replace('±', '');
  const valueM = Number(numStr);
  if (!Number.isFinite(valueM) || valueM < -50 || valueM > 500) return null;
  const tag = m[2] || '';
  const kind = /结/.test(tag) || /struct|结/i.test(layer)
    ? 'struct'
    : (/建/.test(tag) || /arch|建/i.test(layer) ? 'arch' : 'unknown');
  return { valueM: Number(valueM.toFixed(3)), valueMm: Math.round(valueM * 1000), kind };
}

function extractHeightCallout(text) {
  if (text.length > 60) return null;
  const patterns = [
    { kind: 'curb', regex: /(?:反坎|翻边|止水坎)[^0-9厚宽]{0,8}(?:高度|净高|高|H\s*=)\s*(\d+(?:\.\d+)?)\s*(mm|MM|m|M|米)?|上翻\s*(?:高度|高|H\s*=)?\s*(\d+(?:\.\d+)?)\s*(mm|MM|m|M|米)?/ },
    { kind: 'guardrail', regex: /(?:栏杆|护栏)[^0-9厚宽]{0,8}(?:高度|净高|高|H\s*=)\s*(\d+(?:\.\d+)?)\s*(mm|MM|m|M|米)?/ },
    { kind: 'parapet', regex: /(?:女儿墙)[^0-9厚宽]{0,8}(?:高度|净高|高|H\s*=)\s*(\d+(?:\.\d+)?)\s*(mm|MM|m|M|米)?/ }
  ];
  for (const p of patterns) {
    const m = p.regex.exec(text);
    if (!m) continue;
    const rawStr = m[1] ?? m[3];
    const unitStr = m[2] ?? m[4] ?? '';
    const raw = Number(rawStr);
    if (!Number.isFinite(raw) || raw <= 0) continue;
    const unit = unitStr.toLowerCase();
    const heightMm = (unit === 'm' || unit === '米' || (!unit && raw <= 5)) ? Math.round(raw * 1000) : Math.round(raw);
    if (heightMm >= 50 && heightMm <= 3000) return { kind: p.kind, heightMm };
  }
  return null;
}

const sillCallout = /(?:窗台高(?:度)?|窗台标高|台高|离地(?:高度)?|下口标高|底标高|立樘(?:高度)?|sill(?:\s*height)?)\s*[=:：为]?\s*(\+?\d+(?:\.\d+)?\s*(?:mm|m|毫米|米)?)/i;

function parseSillHeight(value) {
  const match = /^\+?(\d+(?:\.\d+)?)\s*(mm|m|毫米|米)?$/i.exec(value?.trim() ?? '');
  if (!match) return null;
  const raw = Number(match[1]);
  const mm = /^(?:m|米)$/i.test(match[2]) || (!match[2] && raw <= 10) ? raw * 1000 : raw;
  return mm <= 4000 ? Math.round(mm) : null;
}

export function openingSillCallout(text) {
  return parseSillHeight(sillCallout.exec(cleanCadText(text))?.[1]);
}

function detailSillHeights(textRecords) {
  const heights = new Map();
  const labels = textRecords.filter(record => parseCodeDimensions(record.text.toUpperCase()));
  for (const note of textRecords) {
    const height = openingSillCallout(note.text);
    if (height === null) continue;
    const inlineCodes = note.text.match(/[A-Z]+[甲乙丙]?[\s_-]*\d{4,5}(?:-[A-Z0-9]+)?/gi) ?? [];
    const nearby = inlineCodes.length ? inlineCodes : labels.filter(label =>
      label.src === note.src && Math.hypot(label.x - note.x, label.y - note.y) <= 800
    ).map(label => label.text);
    const codes = new Set(nearby.map(code => classifyOpeningCode(code)).filter(tag =>
      tag.widthMm !== null && /window|combo|louver|curtain_wall/.test(tag.category)
    ).map(tag => tag.code));
    if (codes.size !== 1) continue;
    const code = codes.values().next().value;
    if (!heights.has(code)) heights.set(code, new Set());
    heights.get(code).add(height);
  }
  return heights;
}

const SCHEDULE_TITLE_RE = /门表|窗表|门窗表|防火卷帘表|百叶表/;
const isConciseScheduleTitle = text =>
  typeof text === 'string' && text.length <= 24 && !/[。；;]$/.test(text) && SCHEDULE_TITLE_RE.test(text);

function medianNum(vals) {
  if (!vals.length) return 0;
  const s = [...vals].sort((a, b) => a - b);
  const mid = Math.floor(s.length / 2);
  return s.length % 2 ? s[mid] : (s[mid - 1] + s[mid]) / 2;
}

function parseScheduleRow(t, rowItems, cols) {
  const { totCol, sizeCol, sillCol, typeCol, noteCol, floorCols } = cols;
  // Adjacent quantity columns can be much closer than a text width. Assign
  // each numeric cell to only its nearest header. Never choose by input order.
  const columns = [...floorCols, ...(totCol ? [totCol] : [])];
  const quantityCells = new Map(columns.map(c => [c, []]));
  let ambiguousCells = false;
  const isFloorDash = text => /^[-—－–\/]$/.test(text);
  for (const c of rowItems) {
    const isNum = /^\d+$/.test(c.text);
    const isDash = isFloorDash(c.text);
    if ((!isNum && !isDash) || !columns.length) continue;
    const distances = columns.map(col => Math.abs(c.x - col.x));
    const closest = Math.min(...distances);
    const col = columns[distances.indexOf(closest)];
    if (isDash && col === totCol) continue;
    if (closest >= (col === totCol ? 700 : 260)) continue;
    if (distances.indexOf(closest) !== distances.lastIndexOf(closest)) {
      ambiguousCells = true;
      continue;
    }
    quantityCells.get(col).push(c);
  }
  const totals = quantityCells.get(totCol) ?? [];
  const totCell = totals.length === 1 ? totals[0] : null;
  const sizeCell = sizeCol
    ? rowItems.find(c => Math.abs(c.x - sizeCol.x) < 1200 && /\d+\s*[xX×\*]\s*\d+/.test(c.text))
    : rowItems.find(c => /\d{3,5}\s*[xX×\*]\s*\d{3,5}/.test(c.text));
  const sillCell = sillCol
    ? rowItems.find(c => Math.abs(c.x - sillCol.x) < 900 && /^\+?\d+(?:\.\d+)?\s*(?:mm|m)?$/i.test(c.text))
    : null;
  const typeCell = typeCol
    ? rowItems.find(c => Math.abs(c.x - typeCol.x) < 1200 && c.text !== '-' && c.text.length >= 2)
    : null;
  const noteCell = noteCol
    ? rowItems.find(c => Math.abs(c.x - noteCol.x) < 2500 && c.text !== '-' && c.text.length >= 2)
    : null;
  let perFloorQty = null;
  const floorQuantities = [];
  if (floorCols.length > 0) {
    const floorMap = {};
    for (const fc of floorCols) {
      const cells = quantityCells.get(fc);
      const cell = cells.length === 1 ? cells[0] : null;
      const cellQty = cell ? (isFloorDash(cell.text) ? 0 : Number(cell.text)) : null;
      floorQuantities.push({
        floorKey: scopeFloorKey(fc.text),
        columnHandle: fc.handle,
        columnCoordinates: fc.coordinates,
        quantity: cellQty,
        quantityHandle: cell?.handle,
        quantityCoordinates: cell?.coordinates
      });
      if (cellQty !== null && cellQty > 0) {
        floorMap[fc.text.toUpperCase()] = cellQty;
      }
    }
    if (Object.keys(floorMap).length > 0) perFloorQty = floorMap;
  }
  const rowText = rowItems.map(c => c.text).join(' ');
  const cls = classifyOpeningCode(t.text, rowText);
  const sillHeightMm = parseSillHeight(sillCell?.text) ?? openingSillCallout(rowText);
  let widthMm = cls.widthMm;
  let heightMm = cls.heightMm;
  if (sizeCell) {
    const sm = /(\d{3,5})\s*[xX×\*]\s*(\d{3,5})/.exec(sizeCell.text);
    if (sm) {
      widthMm = Number(sm[1]);
      heightMm = Number(sm[2]);
    }
  }
  const qty = totCell ? Number(totCell.text) : 0;
  const entry = {
    ...cls,
    widthMm,
    heightMm,
    sillHeightMm,
    ...(perFloorQty ? { perFloorQty } : {}),
    ...(typeCell ? { typeNote: typeCell.text } : {}),
    ...(noteCell ? { notes: noteCell.text } : {}),
    expectedLeafMode: ['door', 'fire_door', 'steel_door', 'aluminum_glass_door'].includes(cls.category) && widthMm
      ? (widthMm >= 1400 ? 'double' : 'single')
      : cls.expectedLeafMode,
    scheduleQty: qty
  };
  const quantityIssue = ambiguousCells || totals.length !== 1
    ? 'schedule_total_unverified'
    : (floorQuantities.length && !validFloorQuantities(floorQuantities, qty)
      ? 'schedule_floor_quantities_unverified'
      : null);
  const scheduleRow = {
    src: t.src,
    code: entry.code,
    handle: t.handle,
    coordinates: t.coordinates,
    quantity: totCell ? qty : null,
    quantityHandle: totCell?.handle,
    quantityCoordinates: totCell?.coordinates,
    ...(floorQuantities.length ? { floorQuantities } : {}),
    quantityIssue
  };
  return { entry, scheduleRow, qty, hasSize: Boolean(sizeCell), hasTotal: Boolean(totCell), floorValid: !quantityIssue };
}

function parseScheduleTables(textRecords) {
  const headers = textRecords
    .filter(t => t.text === '设计编号' || t.text === '门窗编号' || t.text === '编号')
    .sort((a, b) => String(a.src).localeCompare(String(b.src)) || b.y - a.y || a.x - b.x);
  const tables = [];
  const codeMap = new Map();
  const scheduleRows = [];
  const claimedCodeItems = new Set();
  const templates = [];

  for (const hdr of headers) {
    // Stop vertically stacked tables before the next lower table header/title in the same column.
    const lowerHeaders = headers.filter(other =>
      other !== hdr && other.src === hdr.src &&
      Math.abs(other.x - hdr.x) <= 2000 && other.y < hdr.y - 300
    );
    const nextLower = lowerHeaders.length
      ? lowerHeaders.reduce((best, cur) => (cur.y > best.y ? cur : best))
      : null;
    let minY = hdr.y - 35000;
    if (nextLower) {
      const lowerTitles = textRecords.filter(t =>
        t.src === hdr.src && t.x >= hdr.x - 1500 && t.x <= hdr.x + 17000 &&
        t.y > nextLower.y && t.y <= nextLower.y + 1500 && isConciseScheduleTitle(t.text)
      );
      const lowerTop = lowerTitles.length
        ? Math.max(...lowerTitles.map(t => t.y))
        : nextLower.y + 200;
      minY = Math.max(minY, lowerTop - 100);
    }

    const sub = textRecords.filter(t =>
      t.src === hdr.src && t.x >= hdr.x - 1500 && t.x <= hdr.x + 17000 &&
      t.y >= minY && t.y <= hdr.y + 2000
    );
    const headerBand = sub.filter(t => Math.abs(t.y - hdr.y) < 450);
    const totCol = headerBand.find(t => /^总计$|^合计$|^总数$|^数量$/.test(t.text)) ?? sub.find(t => /^总计$|^合计$|^总数$|^数量$/.test(t.text));
    const sizeCol = headerBand.find(t => /洞口尺寸|卷帘尺寸|规格尺寸/.test(t.text)) ?? sub.find(t => /洞口尺寸|卷帘尺寸|规格尺寸/.test(t.text));
    if (hdr.text === '编号' && !totCol && !sizeCol) continue;
    const sillCol = headerBand.find(t => /窗台高|窗台标高|窗台高度|台高|离地高|离地高度|底标高|下口标高|立樘|sill/i.test(t.text))
      ?? sub.find(t => /窗台高|窗台标高|窗台高度|台高|离地高|离地高度|底标高|下口标高|立樘|sill/i.test(t.text));
    const typeCol = headerBand.find(t => /^类型$|^门窗类型$|^形式$/.test(t.text));
    const noteCol = headerBand.find(t => /^备注$|^说明$/.test(t.text));
    const floorCols = headerBand
      .filter(t => t.x > hdr.x + 1200 && (!totCol || t.x < totCol.x - 150) &&
        /^(?:B[1-9]\d*|[1-9]\d{0,2}F|RF|MEZZ|MRF)$/u.test(scopeFloorKey(t.text)))
      .sort((a, b) => a.x - b.x);
    const titleCandidates = sub
      .filter(t => t.y >= hdr.y - 100 && t.y <= hdr.y + 2000 && isConciseScheduleTitle(t.text))
      .sort((a, b) => Math.abs(a.y - hdr.y) - Math.abs(b.y - hdr.y));
    const titleObj = titleCandidates[0] ?? null;

    const rows = [];
    const matchedCodeXs = [];
    const matchedRowYs = [];
    let totalQty = 0;

    for (const t of sub) {
      if (Math.abs(t.x - hdr.x) > 900 || t.y >= hdr.y - 150) continue;
      if (!parseCodeDimensions(t.text.toUpperCase())) continue;
      const rowItems = sub.filter(c => Math.abs(c.y - t.y) < 180);
      const parsed = parseScheduleRow(t, rowItems, { totCol, sizeCol, sillCol, typeCol, noteCol, floorCols });
      claimedCodeItems.add(t);
      matchedCodeXs.push(t.x);
      matchedRowYs.push(t.y);
      totalQty += parsed.qty;
      rows.push(parsed.entry);
      scheduleRows.push(parsed.scheduleRow);
      const existing = codeMap.get(parsed.entry.code);
      if (!existing || parsed.qty > existing.scheduleQty) codeMap.set(parsed.entry.code, parsed.entry);
    }

    if (rows.length > 0) {
      const title = titleObj?.text || '未命名门窗表';
      tables.push({
        title,
        anchor: { x: hdr.x, y: hdr.y },
        typeCount: rows.length,
        totalQuantity: totalQty
      });
      if (totCol) {
        templates.push({
          src: hdr.src,
          title,
          hdrX: hdr.x,
          hdrY: hdr.y,
          codeOffsetX: medianNum(matchedCodeXs.map(x => x - hdr.x)),
          minY: Math.min(...matchedRowYs),
          maxY: Math.max(...matchedRowYs),
          totCol,
          sizeCol,
          sillCol,
          typeCol,
          noteCol,
          floorCols
        });
      }
    }
  }

  // Detect headerless side-by-side continuation columns (续栏) that share a
  // parsed table's exact column geometry and pass floor-sum verification.
  if (templates.length > 0) {
    const bySrc = new Map();
    for (const tpl of templates) {
      if (!bySrc.has(tpl.src)) bySrc.set(tpl.src, []);
      bySrc.get(tpl.src).push(tpl);
    }
    for (const [src, srcTemplates] of bySrc.entries()) {
      const srcTexts = textRecords.filter(t => t.src === src);
      const unclaimed = srcTexts.filter(t => !claimedCodeItems.has(t) && parseCodeDimensions(t.text.toUpperCase()));
      if (unclaimed.length < 2) continue;

      // Group unclaimed opening-code cells into vertical X columns (±600 mm)
      const sortedByX = [...unclaimed].sort((a, b) => a.x - b.x || b.y - a.y);
      const xGroups = [];
      for (const item of sortedByX) {
        const last = xGroups.at(-1);
        if (last && Math.abs(item.x - last.anchorX) <= 600) {
          last.items.push(item);
          last.anchorX = medianNum(last.items.map(x => x.x));
        } else {
          xGroups.push({ anchorX: item.x, items: [item] });
        }
      }

      for (const grp of xGroups) {
        if (grp.items.length < 2) continue;
        // Deduplicate rows at the same Y (<180 mm) and sort top-to-bottom
        const byY = [...grp.items].sort((a, b) => b.y - a.y || a.x - b.x);
        const rowsInCol = [];
        for (const item of byY) {
          if (!rowsInCol.length || Math.abs(rowsInCol.at(-1).y - item.y) >= 180) {
            rowsInCol.push(item);
          }
        }
        if (rowsInCol.length < 2) continue;

        const dys = [];
        for (let i = 1; i < rowsInCol.length; i++) dys.push(rowsInCol[i - 1].y - rowsInCol[i].y);
        const medDy = medianNum(dys);
        if (medDy < 150 || medDy > 1500) continue;

        // Split into contiguous vertical blocks if separated by a large gap
        const splitGap = Math.max(2500, medDy * 4);
        const blocks = [[rowsInCol[0]]];
        for (let i = 1; i < rowsInCol.length; i++) {
          if (rowsInCol[i - 1].y - rowsInCol[i].y > splitGap) blocks.push([rowsInCol[i]]);
          else blocks.at(-1).push(rowsInCol[i]);
        }

        for (const block of blocks) {
          if (block.length < 2) continue;
          const colX = medianNum(block.map(r => r.x));
          const blockTop = block[0].y;
          const blockBot = block.at(-1).y;
          const bandTexts = srcTexts.filter(t =>
            t.x >= colX - 1200 && t.x <= colX + 17500 &&
            t.y >= blockBot - 250 && t.y <= blockTop + 250
          );

          // Evaluate each template on this source by column offset projection + floor-sum agreement
          let best = null;
          for (const tpl of srcTemplates) {
            const projHdrX = colX - tpl.codeOffsetX;
            const shiftCol = c => (c ? { ...c, x: projHdrX + (c.x - tpl.hdrX) } : null);
            const projCols = {
              totCol: shiftCol(tpl.totCol),
              sizeCol: shiftCol(tpl.sizeCol),
              sillCol: shiftCol(tpl.sillCol),
              typeCol: shiftCol(tpl.typeCol),
              noteCol: shiftCol(tpl.noteCol),
              floorCols: tpl.floorCols.map(shiftCol)
            };
            const parsedRows = block.map(t => {
              const rowItems = bandTexts.filter(c => Math.abs(c.y - t.y) < 180);
              return { t, parsed: parseScheduleRow(t, rowItems, projCols) };
            });
            const withSizeAndTot = parsedRows.filter(x => x.parsed.hasSize && x.parsed.hasTotal).length;
            const validCount = parsedRows.filter(x => x.parsed.floorValid && x.parsed.hasTotal).length;
            const ratio = withSizeAndTot / block.length;
            const validRatio = validCount / block.length;
            if (withSizeAndTot < 2 || ratio < 0.7 || (tpl.floorCols.length > 0 && (validCount < 2 || validRatio < 0.6))) continue;
            // Prefer highest valid count, then matching category family (e.g. 窗表 for C/LBY/FC rows), then closest distance
            const dist = Math.hypot(colX - tpl.hdrX, (blockTop + blockBot) / 2 - tpl.hdrY);
            const windowish = parsedRows.filter(x => /window|louver/.test(x.parsed.entry.category)).length > block.length / 2;
            const doorish = parsedRows.filter(x => /door/.test(x.parsed.entry.category)).length > block.length / 2;
            const titleBonus = (windowish && /窗表/.test(tpl.title)) || (doorish && /门表/.test(tpl.title)) ? 1 : 0;
            if (!best || validCount > best.validCount ||
                (validCount === best.validCount && titleBonus > best.titleBonus) ||
                (validCount === best.validCount && titleBonus === best.titleBonus && dist < best.dist)) {
              best = { tpl, parsedRows, validCount, titleBonus, dist, projHdrX };
            }
          }

          if (!best) continue;
          let totalQty = 0;
          const entries = [];
          for (const { t, parsed } of best.parsedRows) {
            if (claimedCodeItems.has(t)) continue;
            claimedCodeItems.add(t);
            totalQty += parsed.qty;
            entries.push(parsed.entry);
            scheduleRows.push(parsed.scheduleRow);
            const existing = codeMap.get(parsed.entry.code);
            if (!existing || parsed.qty > existing.scheduleQty) codeMap.set(parsed.entry.code, parsed.entry);
          }
          if (entries.length > 0) {
            tables.push({
              title: `${best.tpl.title}（续）`,
              anchor: { x: Math.round(best.projHdrX), y: Math.round(blockTop) },
              isContinuation: true,
              typeCount: entries.length,
              totalQuantity: totalQty
            });
          }
        }
      }
    }
  }

  return { tables, scheduleCodes: codeMap, scheduleRows };
}

export async function extractCadSemantics(input) {
  const sources = [];
  if (typeof input.geometryJsonlPath === 'string' && input.geometryJsonlPath.trim()) {
    sources.push({ label: 'primary', path: input.geometryJsonlPath.trim() });
  }
  if (Array.isArray(input.geometryJsonlPaths)) {
    for (const item of input.geometryJsonlPaths) {
      if (typeof item === 'string' && item.trim()) {
        sources.push({ label: item.split(/[\\/]/).pop() || 'cad', path: item.trim() });
      } else if (item && typeof item === 'object' && typeof item.path === 'string' && item.path.trim()) {
        sources.push({ label: item.label || item.path.split(/[\\/]/).pop() || 'cad', path: item.path.trim() });
      }
    }
  }
  if (sources.length === 0 && !Array.isArray(input.primitives)) {
    throw Object.assign(new Error('Provide geometryJsonlPath, geometryJsonlPaths, or primitives.'), { code: 'invalid_cad_semantic_input' });
  }

  const allRecords = [];
  const sourceStats = [];
  if (Array.isArray(input.primitives)) {
    for (const p of input.primitives) allRecords.push({ ...p, __src: p.__src ?? 'inline' });
    sourceStats.push({ label: 'inline', recordCount: input.primitives.length });
  }
  for (const src of sources) {
    const drawing = await readCadGeometrySource(src.path);
    for (const obj of drawing.records) {
      allRecords.push({ ...obj, __src: src.label });
    }
    sourceStats.push({
      label: src.label,
      path: src.path,
      recordCount: drawing.records.length,
      ...(drawing.partCount ? { sharded: true, partCount: drawing.partCount } : {})
    });
  }

  const textRecords = [];
  const planInsertTagCounts = new Map();
  const planInsertWidths = new Map();
  const guardrailVectorLayers = new Map();
  const parapetCallouts = [];
  const guardrailCallouts = [];
  const windowGuardrailCallouts = [];
  const heightCallouts = [];
  const elevationCallouts = [];
  const materialCallouts = new Map();
  const concreteGrades = new Map();
  const steelGrades = new Set();
  const steelSections = new Set();
  const slabThicknesses = new Set();
  const structuralSpecialNotes = new Set();
  const roomLabels = [];
  const pileEntities = [];
  const foundationCapEntities = [];
  const steelBeamEntities = [];
  const dropSlabEntities = [];
  const leaders = [], hatches = [], xrefRecords = [], dynamicBlocks = [];

  for (const rec of allRecords) {
    const t = rec.t || rec.type;
    const layer = String(rec.l || rec.layer || '0');
    const srcLabel = rec.__src;
    const identity = { src: srcLabel, layer, handle: rec.h ?? rec.handle ?? null };
    if (t === 'XREF') {
      xrefRecords.push(rec);
      continue;
    }
    if (t === 'HATCH' || t === 'DXF_RAW' && rec.entityType === 'HATCH') {
      hatches.push({ ...identity, ...decodeHatchBoundary(rec) });
      continue;
    }
    if (['LEADER', 'MLEADER', 'MULTILEADER'].includes(t)) {
      const leader = readLeader(rec);
      leaders.push({ ...identity, type: t, ...leader });
      // The 340 annotation may also have its own TEXT/MTEXT record. Preserve
      // explicit links rather than creating a second text or a second room.
      continue;
    }
    const blockName = t === 'INSERT' ? cadBlockName(rec) : '';
    if (t === 'INSERT' && typeof rec.effectiveBlockName === 'string' &&
        rec.effectiveBlockName.trim() && rec.effectiveNameSource !== 'blockDefinition') {
      dynamicBlocks.push({ ...identity, blockName: rec.b ?? rec.blockName, effectiveBlockName: blockName,
        effectiveNameSource: rec.effectiveNameSource ?? null,
        dynamicProperties: Array.isArray(rec.dynamicProperties) ? rec.dynamicProperties.slice(0, 32) : [] });
    }

    // Layer-driven geometric cues
    if (/栏杆|扶手|railing|balustrade/i.test(layer) && (t === 'LINE' || t === 'LWPOLYLINE' || t === 'POLYLINE')) {
      guardrailVectorLayers.set(layer, (guardrailVectorLayers.get(layer) || 0) + 1);
    }
    if ((/^pile|桩/i.test(layer) || /^pile|桩/i.test(blockName)) && (t === 'CIRCLE' || t === 'INSERT' || t === 'LWPOLYLINE')) {
      pileEntities.push(foundationPrimitiveEvidence(rec, srcLabel, layer, t));
    }
    if ((/^base_de|^base_dash|承台|独基|基础/i.test(layer) || /^base_de|^base_dash|承台|独基|基础/i.test(blockName)) &&
        (t === 'LWPOLYLINE' || t === 'LINE' || t === 'INSERT')) {
      foundationCapEntities.push(foundationPrimitiveEvidence(rec, srcLabel, layer, t));
    }
    if (/beam_steel|钢梁|钢结构/i.test(layer) && (t === 'LINE' || t === 'LWPOLYLINE')) {
      steelBeamEntities.push({ src: srcLabel, layer, type: t });
    }
    if (/降板|drop/i.test(layer)) {
      dropSlabEntities.push({ src: srcLabel, layer, type: t });
    }

    // Plan INSERT attributes (doors/windows/louvers/fire-doors/curtain-walls)
    if (t === 'INSERT') {
      const attrs = rec.a ?? rec.attributes;
      const values = Array.isArray(attrs)
        ? attrs.filter(a => a?.visible !== false).map(a => a?.val ?? a?.value ?? '') : [];
      // One occurrence per INSERT. A specific instance code outranks a generic
      // definition; when attributes do not identify an opening, try the true name.
      for (const value of [...values, blockName]) {
        const val = cleanCadText(String(value));
        const tag = classifyOpeningCode(val);
        if (tag.widthMm !== null) {
          planInsertTagCounts.set(tag.code, (planInsertTagCounts.get(tag.code) || 0) + 1);
          const measured = Math.round(Math.abs(rec.s?.[0] ?? 0));
          if (measured >= 300 && measured <= 20000) {
            if (!planInsertWidths.has(tag.code)) planInsertWidths.set(tag.code, new Set());
            planInsertWidths.get(tag.code).add(measured);
          }
          break;
        }
      }
    }

    // Text / MText semantic extraction
    if (t === 'TEXT' || t === 'MTEXT') {
      const text = cleanCadText(String(rec.v ?? rec.s ?? rec.text ?? ''));
      if (!text) continue;
      const x = Math.round(rec.p?.[0] ?? 0);
      const y = Math.round(rec.p?.[1] ?? 0);
      textRecords.push({ src: srcLabel, layer, text, x, y, handle:identity.handle,
        coordinates:Number.isFinite(rec.p?.[0]) && Number.isFinite(rec.p?.[1]) ? {xMm:rec.p[0],yMm:rec.p[1]} : null });

      // Guardrails vs Parapets
      if (/护窗栏杆/.test(text)) {
        windowGuardrailCallouts.push({ src: srcLabel, text, x, y });
      } else if (/金属栏杆|玻璃栏杆|防护栏杆|栏杆高/.test(text)) {
        guardrailCallouts.push({ src: srcLabel, text, x, y });
      }
      if (/女儿墙压顶|铝单板压顶|铝板压顶|混凝土翻边|女儿墙/.test(text) && text.length <= 40) {
        parapetCallouts.push({ src: srcLabel, text, x, y });
      }
      const hc = extractHeightCallout(text);
      if (hc) {
        heightCallouts.push({ src: srcLabel, layer, ...hc, text, x, y });
      }
      const ec = extractElevationCallout(text, layer);
      if (ec) {
        elevationCallouts.push({ src: srcLabel, layer, ...ec, text, x, y });
      }

      // Facade Material Callouts
      for (const mp of MATERIAL_PATTERNS) {
        if (mp.regex.test(text) && text.length <= 60) {
          if (!materialCallouts.has(mp.key)) {
            materialCallouts.set(mp.key, { key: mp.key, label: mp.label, count: 0, samples: [] });
          }
          const entry = materialCallouts.get(mp.key);
          entry.count++;
          if (entry.samples.length < 6 && !entry.samples.includes(text)) entry.samples.push(text);
        }
      }

      // Structural grades, steel specs, slab thicknesses, special notes
      const cgMatches = text.match(/\bC[23456][05]\b/g);
      if (cgMatches) {
        for (const g of cgMatches) concreteGrades.set(g, (concreteGrades.get(g) || 0) + 1);
      }
      const sgMatches = text.match(/\bQ(?:235|345|355|390|420)[A-E]?\b/g);
      if (sgMatches) sgMatches.forEach(s => steelGrades.add(s));
      const hSec = text.match(/\b(?:H|HN|HW|HM|□|B)\s*\d{2,4}\s*[xX×\*]\s*\d{2,4}(?:\s*[xX×\*]\s*\d{1,3}){1,2}\b/g);
      if (hSec) hSec.forEach(s => steelSections.add(s.replace(/\s+/g, '')));
      const thMatches = text.match(/\b[hH]\s*=\s*\d{2,4}\b/g);
      if (thMatches) thMatches.forEach(s => slabThicknesses.add(s.replace(/\s+/g, '').toLowerCase()));
      if (/不小于\s*C50|大于\s*60\s*%|钻孔灌注桩|桩基承台|抗浮|叠合楼板|看台板|悬挑楼梯|底板结构标高/.test(text) && text.length <= 120) {
        structuralSpecialNotes.add(text);
      }

      // Room labels (clean short Chinese room titles)
      const cleanedRoom = text.replace(/\s+/g, '');
      if (cleanedRoom.length <= 16 && ROOM_NAME_REGEX.test(cleanedRoom)) {
        const hasPosition = Array.isArray(rec.p) && Number.isFinite(rec.p[0]) && Number.isFinite(rec.p[1]);
        roomLabels.push({
          src: srcLabel,
          layer,
          handle: typeof rec.h === 'string' ? rec.h : null,
          name: cleanedRoom,
          x: hasPosition ? rec.p[0] : null,
          y: hasPosition ? rec.p[1] : null
        });
      }
    }
  }

  // Merge Schedule Tables + Plan INSERT tags into unified opening inventory
  const { tables: scheduleTables, scheduleCodes, scheduleRows } = parseScheduleTables(textRecords);
  const detailSills = detailSillHeights(textRecords);
  const aliasesByCode = new Map();
  const planWidthsByCode = new Map();
  for (const [code, widths] of planInsertWidths) {
    const tag = classifyOpeningCode(code);
    const drawn = widths.size === 1 ? [...widths][0] : null;
    if (scheduleCodes.has(code) || !drawn || Math.abs(tag.widthMm / 10 - drawn) > 2) continue;
    planWidthsByCode.set(code, drawn);
    const suffix = /(-[0-9A-Z]+)$/.exec(code)?.[1] ?? '';
    const candidate = tag.prefix + String(Math.round(drawn / 100)).padStart(2, '0') +
      String(tag.heightMm / 100).padStart(2, '0') + suffix;
    const scheduled = scheduleCodes.get(candidate);
    if (scheduled?.widthMm !== drawn || scheduled.heightMm !== tag.heightMm || scheduled.category !== tag.category) continue;
    const count = (planInsertTagCounts.get(candidate) ?? 0) + planInsertTagCounts.get(code);
    planInsertTagCounts.set(candidate, count);
    planInsertTagCounts.delete(code);
    if (!aliasesByCode.has(candidate)) aliasesByCode.set(candidate, []);
    aliasesByCode.get(candidate).push(code);
  }
  const allOpeningCodes = new Set([...scheduleCodes.keys(), ...planInsertTagCounts.keys(), ...detailSills.keys()]);
  const openingInventory = [];
  const openingCategoryTotals = {};

  for (const code of [...allOpeningCodes].sort()) {
    const sched = scheduleCodes.get(code);
    const planCount = planInsertTagCounts.get(code) || 0;
    const base = sched || classifyOpeningCode(code);
    const widthMm = planWidthsByCode.get(code) ?? base.widthMm;
    const effectiveQty = Math.max(base.scheduleQty || 0, planCount);
    openingInventory.push({
      code: base.code,
      category: base.category,
      fireRating: base.fireRating,
      materialClass: base.materialClass,
      widthMm,
      heightMm: base.heightMm,
      sillHeightMm: base.sillHeightMm ?? (detailSills.get(code)?.size === 1 ? [...detailSills.get(code)][0] : null),
      ...(aliasesByCode.has(code) && { aliases: aliasesByCode.get(code) }),
      ...(base.perFloorQty ? { perFloorQty: base.perFloorQty } : {}),
      ...(base.typeNote ? { typeNote: base.typeNote } : {}),
      ...(base.notes ? { notes: base.notes } : {}),
      expectedLeafMode: base.expectedLeafMode,
      scheduleQty: base.scheduleQty || 0,
      planInsertCount: planCount
    });
    if (!openingCategoryTotals[base.category]) {
      openingCategoryTotals[base.category] = { distinctTypes: 0, scheduleQty: 0, planInsertCount: 0, effectiveQty: 0 };
    }
    openingCategoryTotals[base.category].distinctTypes++;
    openingCategoryTotals[base.category].scheduleQty += (base.scheduleQty || 0);
    openingCategoryTotals[base.category].planInsertCount += planCount;
    openingCategoryTotals[base.category].effectiveQty += effectiveQty;
  }

  const doubleLeafDoorTypes = openingInventory.filter(o => o.expectedLeafMode === 'double');
  const fireDoorTypes = openingInventory.filter(o => o.category === 'fire_door');
  const fireShutterTypes = openingInventory.filter(o => o.category === 'fire_shutter');
  const louverTypes = openingInventory.filter(o => o.category === 'louver');
  const doorWindowCombos = openingInventory.filter(o => o.category === 'door_window_combo');

  // Build commercial modeling requirements checklist automatically from CAD evidence
  const commercialRequirements = [];
  if (guardrailCallouts.length > 0 || guardrailVectorLayers.size > 0) {
    commercialRequirements.push({
      id: 'guardrails_vs_parapets',
      priority: 'P0',
      summary: `检测到 ${guardrailCallouts.length} 处显式栏杆标注与 ${parapetCallouts.length} 处女儿墙/压顶标注；严禁将阳台/露台/屋面设备区金属栏杆简化为实墙，须逐处按立面核对并建为 >=1100mm 深灰金属栏杆。`
    });
  }
  if (materialCallouts.size > 0) {
    commercialRequirements.push({
      id: 'multi_material_facade_and_realistic_sync',
      priority: 'P0',
      summary: `检测到 ${materialCallouts.size} 类外立面装饰做法（${[...materialCallouts.values()].map(m => m.label).join('、')}）；须使用复合层外墙（set_compound_layers）并开启 create_material(syncAppearanceAsset=true) 或 set_material_appearance，避免外墙白块漏赋与真实模式失色。`
    });
  }
  if (pileEntities.length > 0 || foundationCapEntities.length > 0) {
    commercialRequirements.push({
      id: 'structural_foundations_and_slabs',
      priority: 'P0',
      summary: `桩相关图层命中 ${pileEntities.length} 条图元，承台/基础相关图层命中 ${foundationCapEntities.length} 条图元。先按桩位图图框、图块定义及基础详图核对构件数量和定位，再创建核实的 OST_StructuralFoundation，并将主体结构楼板设为 structural=true。`
    });
  }
  if (fireDoorTypes.length > 0 || doubleLeafDoorTypes.length > 0 || louverTypes.length > 0 || fireShutterTypes.length > 0) {
    commercialRequirements.push({
      id: 'door_window_schedule_fidelity',
      priority: 'P1',
      summary: `门窗语义清单含防火门 ${openingCategoryTotals.fire_door?.effectiveQty || 0} 樘、宽度>=1400mm双开门型 ${doubleLeafDoorTypes.length} 种、铝合金百叶 ${openingCategoryTotals.louver?.effectiveQty || 0} 樘、防火卷帘 ${openingCategoryTotals.fire_shutter?.effectiveQty || 0} 樘、门连窗 ${openingCategoryTotals.door_window_combo?.effectiveQty || 0} 樘；严禁全部混用单一单扇门/玻璃固定窗族。`
    });
  }
  if (steelBeamEntities.length > 0 || steelSections.size > 0) {
    commercialRequirements.push({
      id: 'steel_framing_members',
      priority: 'P1',
      summary: `结构图检测到钢梁实体 ${steelBeamEntities.length} 处（截面：${[...steelSections].slice(0, 6).join('、') || '见图纸'}，钢号：${[...steelGrades].join('/') || 'Q345/Q355'}）；须与混凝土梁分材质/分族建模。`
    });
  }
  if (roomLabels.length > 0) {
    commercialRequirements.push({
      id: 'architectural_rooms',
      priority: 'P1',
      summary: `识别到 ${roomLabels.length} 个室内房间名称标注；须在建筑封口后调用 create_room 放置真实房间对象以便面积与工程量统计。`
    });
  }

  const locatedRoomLabels = roomLabels.filter(label => label.x !== null);
  const report = {
    status: 'cad_semantics_extracted',
    readOnly: !input.outputJsonPath,
    sources: sourceStats,
    totalRecordsScanned: allRecords.length,
    expectedScopeLedger: buildExpectedScopeLedger({
      primitives:allRecords, scheduleRows,
      coordinateFrame:input.scopeOptions?.coordinateFrame, frames:input.scopeOptions?.frames,
      elevationCallout:extractElevationCallout,
      isRoomLabel:name=>ROOM_NAME_REGEX.test(name),
      openingCode:value=>parseCodeDimensions(cleanCadText(String(value ?? '')).toUpperCase())?.code
    }),
    totalTextsScanned: textRecords.length,
    xrefs: collectCadXrefs(xrefRecords),
    dynamicBlocks: { count: dynamicBlocks.length, samples: dynamicBlocks.slice(0, 20) },
    leaders: { count: leaders.length, reviewCount: leaders.filter(x => x.requiresReview).length,
      samples: leaders.slice(0, 30) },
    hatches: { count: hatches.length, reviewCount: hatches.filter(x => x.status === 'review').length,
      samples: hatches.slice(0, 30).map(({ loops, ...row }) => ({ ...row, loopCount: loops.length })) },
    openings: {
      scheduleTables,
      categoryTotals: openingCategoryTotals,
      distinctCodeCount: openingInventory.length,
      doubleLeafDoorTypeCount: doubleLeafDoorTypes.length,
      fireDoorTypeCount: fireDoorTypes.length,
      fireShutterTypeCount: fireShutterTypes.length,
      louverTypeCount: louverTypes.length,
      doorWindowComboCount: doorWindowCombos.length,
      inventory: openingInventory
    },
    guardrailsAndParapets: {
      guardrailVectorLayers: Object.fromEntries(guardrailVectorLayers),
      guardrailCalloutCount: guardrailCallouts.length,
      guardrailCallouts: guardrailCallouts.slice(0, 80),
      windowGuardrailCalloutCount: windowGuardrailCallouts.length,
      parapetCalloutCount: parapetCallouts.length,
      parapetCallouts: parapetCallouts.slice(0, 80),
      heightCalloutCount: heightCallouts.length,
      heightCallouts: heightCallouts.slice(0, 80)
    },
    elevations: {
      calloutCount: elevationCallouts.length,
      distinctValuesM: [...new Set(elevationCallouts.map(e => e.valueM))].sort((a, b) => a - b),
      distinctValuesMm: [...new Set(elevationCallouts.map(e => e.valueMm))].sort((a, b) => a - b),
      sampleCallouts: elevationCallouts.slice(0, 100),
      sampleCalloutsTruncated: elevationCallouts.length > 100
    },
    facadeMaterials: {
      detectedMaterialCount: materialCallouts.size,
      materials: [...materialCallouts.values()].sort((a, b) => b.count - a.count)
    },
    structure: {
      concreteGrades: Object.fromEntries([...concreteGrades.entries()].sort((a, b) => b[1] - a[1])),
      steelGrades: [...steelGrades].sort(),
      steelSections: [...steelSections].sort(),
      slabThicknesses: [...slabThicknesses].sort(),
      pileEntityCount: pileEntities.length,
      foundationCapEntityCount: foundationCapEntities.length,
      steelBeamEntityCount: steelBeamEntities.length,
      dropSlabEntityCount: dropSlabEntities.length,
      specialNotes: [...structuralSpecialNotes].slice(0, 30)
    },
    rooms: {
      detectedLabelCount: roomLabels.length,
      locatedLabelCount: locatedRoomLabels.length,
      missingPositionCount: roomLabels.length - locatedRoomLabels.length,
      distinctRoomNames: [...new Set(roomLabels.map(r => r.name))].sort(),
      sampleLocations: locatedRoomLabels.slice(0, 100),
      sampleLocationsTruncated: locatedRoomLabels.length > 100
    },
    commercialRequirements
  };

  let outputJsonPath = null;
  if (typeof input.outputJsonPath === 'string' && input.outputJsonPath.trim()) {
    const artifact = {
      ...report,
      leaders: { ...report.leaders, records: leaders },
      dynamicBlocks: { ...report.dynamicBlocks, records: dynamicBlocks },
      hatches: { ...report.hatches, records: hatches },
      elevations: { ...report.elevations, callouts: elevationCallouts },
      rooms: { ...report.rooms, labels: roomLabels },
      structure: { ...report.structure, pilePrimitives: pileEntities, foundationCapPrimitives: foundationCapEntities }
    };
    outputJsonPath = await writeNewArtifact(input.outputJsonPath.trim(), JSON.stringify(artifact, null, 2), '.json');
  }
  return { ...report, outputJsonPath };
}
