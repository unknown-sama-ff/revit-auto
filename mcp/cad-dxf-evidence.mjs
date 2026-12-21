// Read-only DXF evidence. Never resolve, probe or open an XREF path.
export function cadBlockName(record) {
  for (const field of ['effectiveBlockName', 'blockName', 'b']) {
    const name = record?.[field];
    if (typeof name === 'string' && name.trim()) return name.trim();
  }
  return '';
}

// Block-table resolution flags describe this drawing, not current external file availability.
export function collectCadXrefs(...sources) {
  const rows = new Map();
  for (const source of sources) {
    if (!Array.isArray(source)) continue;
    for (const record of source) {
      if (!record || (record.t && record.t !== 'XREF')) continue;
      const blockName = cadBlockName(record);
      if (!blockName) continue;
      const flags = Number.isInteger(record.flags) && record.flags >= 0 ? record.flags : null;
      const xrefPath = typeof record.xrefPath === 'string' ? record.xrefPath : '';
      const resolutionStatus = flags === null ? 'unknown' : flags & 32 ? 'resolved' : 'unresolved';
      const row = { blockName, flags, xrefPath, resolutionStatus };
      if (record.__src) row.src = record.__src;
      rows.set(JSON.stringify(row), row);
    }
  }
  return [...rows.values()];
}

const isPoint = value => Array.isArray(value) && (value.length === 2 || value.length === 3)
  && value.every(Number.isFinite);

export function readLeader(record) {
  const lines = record.leaderLines ?? (record.pts ? [record.pts] : []);
  const paths = Array.isArray(lines)
    ? lines.filter(points => Array.isArray(points) && points.length >= 2 && points.every(isPoint)) : [];
  const anchor = paths[0]?.[0] ?? (isPoint(record.p) ? record.p : null);
  const text = record.v ?? record.text;
  return {
    paths, anchor, text: typeof text === 'string' ? text : '',
    textPoint: isPoint(record.textPoint) ? record.textPoint : null,
    annotationHandle: record.annotationHandle || null,
    requiresReview: !!record.readError || !paths.length || paths.length !== lines.length ||
      typeof text !== 'string' || !text.trim()
  };
}

// AutoLISP entget joins DXF coordinate tuples (10,20,30 etc.). Keep angles
// in radians and points in the original OCS. Never interpret a partial loop
// as a solved polygon; missing/unsupported boundaries stay review evidence.
export function decodeHatchBoundary(input) {
  const groups = Array.isArray(input) ? input : input?.numericGroups;
  let pos = 0;
  const invalid = reason => ({ status: 'review', reason, groupIndex: pos, loops: [] });
  if (!Array.isArray(groups) || !groups.length) return invalid('missing-groups');
  if (groups.length > 250000) return invalid('group-limit');
  const check = (ok, message) => { if (!ok) throw new Error(message); };
  const peek = () => groups[pos]?.[0];
  const take = code => {
    check(peek() === code && Array.isArray(groups[pos]) && groups[pos].length === 2, 'expected-group-' + code);
    return groups[pos++][1];
  };
  const number = code => {
    const value = take(code);
    check(Number.isFinite(value), 'invalid-number');
    return value;
  };
  const count = (code, min = 0, max = groups.length) => {
    const n = number(code);
    check(Number.isInteger(n) && n >= min && n <= max, 'invalid-count-' + code);
    return n;
  };
  const point = code => {
    const value = take(code);
    check(isPoint(value), 'invalid-point');
    return value;
  };
  const flag = code => count(code, 0, 1) === 1;
  const polyline = () => {
    const hasBulges = flag(72);
    const closed = flag(73);
    const size = count(93, 2);
    const vertices = [];
    for (let i = 0; i < size; i++) {
      const p = point(10);
      const bulge = hasBulges && peek() === 42 ? number(42) : 0;
      vertices.push({ point: p, bulge });
    }
    return { type: 'polyline', closed, vertices };
  };
  const edge = () => {
    const kind = number(72);
    if (kind === 1) return { type: 'line', start: point(10), end: point(11) };
    if (kind === 2 || kind === 3) {
      const center = point(10);
      const majorAxis = kind === 3 ? point(11) : null;
      const size = number(40);
      check(size > 0 && (!majorAxis || size <= 1 && Math.hypot(...majorAxis) > 0), 'invalid-radius-or-ratio');
      return {
        ...(majorAxis ? { type: 'ellipse', majorAxis, ratio: size } : { type: 'arc', radius: size }),
        center, startAngle: number(50), endAngle: number(51), counterClockwise: flag(73)
      };
    }
    throw new Error('unsupported-edge');
  };
  try {
    pos = groups.findIndex(pair => pair?.[0] === 91 || pair?.[0] === 92);
    if (pos < 0) return invalid('missing-boundary');
    const expected = peek() === 91 ? count(91, 1) : null;
    const loops = [];
    while (peek() === 92) {
      const flags = count(92, 0, 65535);
      if (flags & 2) loops.push({ flags, ...polyline() });
      else {
        const size = count(93, 1);
        const edges = [];
        for (let i = 0; i < size; i++) edges.push(edge());
        loops.push({ flags, type: 'edges', edges });
      }
      // Numeric-only sidecars omit the 330 entity names after this count.
      if (peek() === 97) {
        const references = count(97, 0, 2147483647);
        for (let i = 0; i < references && peek() === 330; ++i) take(330);
      }
    }
    check(loops.length > 0 && (expected === null || loops.length === expected), 'loop-count-mismatch');
    check(pos === groups.length || peek() === 75, 'unexpected-boundary-group');
    return { status: 'decoded', loops };
  } catch (err) {
    return invalid(err.message);
  }
}
