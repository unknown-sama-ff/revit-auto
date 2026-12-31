import {readCadText, spreadsheetCsvCell, writeNewArtifact} from './local-files.mjs';
import {classifyOpeningCode, openingSillCallout} from './cad-semantic-extractor.mjs';
import {specialtyOpeningSourceKey} from './cad-opening-types.mjs';
import {extractPlanarOuterContours} from './cad-slab-roof-closure.mjs';
import {buildCadTopologyIR} from './cad-topology-ir.mjs';
import {emitRevitOperationsFromIR} from './cad-revit-emitter.mjs';
export {emitRevitOperationsFromIR};

const DEG = Math.PI / 180;
const OPENING_HOST_ANGLE = Math.acos(0.96);
const explicitOpeningTypes = new Set(['fire_shutter', 'fire_door', 'fire_window', 'curtain_wall', 'louver',
  'door_window_combo', 'steel_door', 'casement_window', 'fixed_window']);
const doorCategories = new Set(['door', 'double_leaf_door', 'fire_door', 'steel_door', 'aluminum_glass_door',
  'fire_shutter', 'door_window_combo']);
const windowCategories = new Set(['window', 'fixed_window', 'casement_window', 'fire_window', 'louver', 'curtain_wall']);

// Tile a closed measured outline with non-overlapping wall strips. The next
// rectangle must start at the first empty cell. Never return a partial tiling.
export function decomposeWallOutline(row, {widthMm,origin=[0,0],snapMm=1,toleranceMm=0.15}={}) {
  const reject=reason=>({segments:[],reason});
  const points=row?.pts, xy=p=>Array.isArray(p)&&Number.isFinite(p[0])&&Number.isFinite(p[1]);
  if (!Array.isArray(points)||points.length<4||points.length>64||!points.every(xy)||!xy(origin)
    || ![widthMm,snapMm,toleranceMm].every(Number.isFinite)||widthMm<=0||snapMm<=0||
    toleranceMm<0||toleranceMm>Math.min(2,snapMm/2)) return reject('invalid_input');
  if ([row.b,row.bulges].some(values=>values?.some?.(n=>n!==0))) return reject('curved_edge');
  const [a,b]=[points[0],points.at(-1)];
  if (!(row.c||row.closed)&&Math.hypot(a[0]-b[0],a[1]-b[1])>toleranceMm) return reject('open_outline');
  let maxSnapMm=0;
  const pts=points.map(p=>[0,1].map(i=>{
    const d=p[i]-origin[i],s=Math.round(d/snapMm)*snapMm;
    maxSnapMm=Math.max(maxSnapMm,Math.abs(d-s));
    return s;
  }));
  if (maxSnapMm>toleranceMm+1e-6) return reject('outside_tolerance');
  const edges=pts.map((p,i)=>[p,pts[(i+1)%pts.length]]);
  if (edges.some(([p,q])=>p[0]!==q[0]&&p[1]!==q[1])) return reject('non_orthogonal');
  const coords=i=>[...new Set(pts.map(p=>p[i]))].sort((l,r)=>l-r);
  const xs=coords(0),ys=coords(1), nx=xs.length-1, ny=ys.length-1;
  const area=Math.abs(edges.reduce((sum,[p,q])=>sum+(p[0]-q[0])*p[1],0));
  if (!area||nx*ny>512) return reject('degenerate_or_complex');
  const grid=new Uint8Array(nx*ny),segments=[];
  let filled=0,budget=4096;
  for (let j=0;j<ny;j++) for (let i=0;i<nx;i++) {
    if (edges.filter(([p,q])=>p[0]>xs[i]&&(p[1]>ys[j])!==(q[1]>ys[j])).length%2) {
      grid[j*nx+i]=1;
      filled+=(xs[i+1]-xs[i])*(ys[j+1]-ys[j]);
    }
  }
  if (Math.abs(filled-area)>0.01) return reject('inconsistent_area');
  function tile() {
    const k=grid.indexOf(1);
    if(k<0) return true;
    if(--budget<0) return false;
    const i=k%nx,j=Math.floor(k/nx),x=xs[i],y=ys[j],options=[];
    for(let u=i+1;u<=nx;u++) for(let v=j+1;v<=ny;v++) {
      const dx=xs[u]-x,dy=ys[v]-y;
      if(Math.min(dx,dy)!==widthMm) continue;
      const cells=[];
      for(let r=j;r<v;r++) for(let c=i;c<u;c++) cells.push(r*nx+c);
      if(cells.every(id=>grid[id])) options.push({dx,dy,cells});
    }
    for(const {dx,dy,cells} of options.sort((a,b)=>b.dx*b.dy-a.dx*a.dy)) {
      const [start,end]=dx>=dy?[[x,y+dy/2],[x+dx,y+dy/2]]:[[x+dx/2,y],[x+dx/2,y+dy]];
      for(const id of cells) grid[id]=0;
      segments.push({start,end,widthMm,lengthMm:Math.max(dx,dy)});
      if(tile()) return true;
      segments.pop();
      for(const id of cells) grid[id]=1;
    }
    return false;
  }
  return tile()?{segments,areaMm2:area,maxSnapMm:round3(maxSnapMm),reason:null}:reject('no_exact_cover');
}

// Compare the occupied area, not the vertex list: a T junction may have
// different collinear break points or a different partition into strips.
export function compareWallOutlines(row, other, {otherOrigin, ...options}={}) {
  const a=decomposeWallOutline(row,options);
  const b=decomposeWallOutline(other,{...options,origin:otherOrigin ?? options.origin});
  if (a.reason || b.reason) return {relation:'unresolved',reason:a.reason || b.reason};
  const bounds=({start:[x,y],end:[u,v],widthMm})=>{
    const dx=x===u?widthMm/2:0, dy=y===v?widthMm/2:0;
    return [x-dx,y-dy,u+dx,v+dy];
  };
  // Each successful decomposition has disjoint interiors, so intersections
  // of strip pairs can be added without double counting.
  const right=b.segments.map(bounds);
  let overlapMm2=0;
  for (const [x,y,u,v] of a.segments.map(bounds)) {
    for (const [l,d,r,t] of right) {
      overlapMm2+=Math.max(0,Math.min(u,r)-Math.max(x,l))*Math.max(0,Math.min(v,t)-Math.max(y,d));
    }
  }
  const onlyMm2=round3(Math.max(0,a.areaMm2-overlapMm2));
  const otherOnlyMm2=round3(Math.max(0,b.areaMm2-overlapMm2));
  const relation=!overlapMm2?'disjoint':!onlyMm2?(otherOnlyMm2?'contained':'equal'):!otherOnlyMm2?'contains':'partial';
  return {relation,onlyMm2,otherOnlyMm2,overlapMm2:round3(overlapMm2),maxSnapMm:Math.max(a.maxSnapMm,b.maxSnapMm)};
}

function round2(v) {
  return Math.round(v * 100) / 100;
}

function round3(v) {
  return Math.round(v * 1000) / 1000;
}

function hypot(dx, dy) {
  return Math.sqrt(dx * dx + dy * dy);
}

function normAngleRad(angle) {
  let a = angle % Math.PI;
  if (a < 0) a += Math.PI;
  if (Math.PI - a < 1e-6) a = 0;
  return a;
}

function angleDiffRad(a, b) {
  let d = Math.abs(normAngleRad(a) - normAngleRad(b));
  if (d > Math.PI / 2) d = Math.PI - d;
  return d;
}

function pointToSegDist(px, py, ax, ay, bx, by) {
  const dx = bx - ax;
  const dy = by - ay;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-9) return hypot(px - ax, py - ay);
  const t = Math.max(0, Math.min(1, ((px - ax) * dx + (py - ay) * dy) / len2));
  return hypot(px - (ax + t * dx), py - (ay + t * dy));
}

function intersectLines2D(a, b) {
  const d1x = a.x2 - a.x1;
  const d1y = a.y2 - a.y1;
  const d2x = b.x2 - b.x1;
  const d2y = b.y2 - b.y1;
  const denom = d1x * d2y - d1y * d2x;
  if (Math.abs(denom) < 1e-9) return null;
  const dx = b.x1 - a.x1;
  const dy = b.y1 - a.y1;
  const t = (dx * d2y - dy * d2x) / denom;
  const u = (dx * d1y - dy * d1x) / denom;
  const x = a.x1 + t * d1x;
  const y = a.y1 + t * d1y;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y, t, u };
}

function segmentInCrop(x1, y1, x2, y2, crop) {
  if (!crop) return true;
  const minX = crop.min.xMm;
  const minY = crop.min.yMm;
  const maxX = crop.max.xMm;
  const maxY = crop.max.yMm;
  if (Math.max(x1, x2) < minX || Math.min(x1, x2) > maxX || Math.max(y1, y2) < minY || Math.min(y1, y2) > maxY) {
    return false;
  }
  const dx = x2 - x1;
  const dy = y2 - y1;
  let t0 = 0;
  let t1 = 1;
  const p = [-dx, dx, -dy, dy];
  const q = [x1 - minX, maxX - x1, y1 - minY, maxY - y1];
  for (let i = 0; i < 4; i++) {
    if (Math.abs(p[i]) < 1e-12) {
      if (q[i] < 0) return false;
    } else {
      const t = q[i] / p[i];
      if (p[i] < 0) {
        if (t > t1) return false;
        if (t > t0) t0 = t;
      } else {
        if (t < t0) return false;
        if (t < t1) t1 = t;
      }
    }
  }
  return t0 <= t1;
}

function pointInBox(x, y, box, margin = 0) {
  return x >= box.min.xMm - margin && x <= box.max.xMm + margin && y >= box.min.yMm - margin && y <= box.max.yMm + margin;
}

function makeTransform(calibration) {
  if (!calibration) return p => ({ x: p[0], y: p[1] });
  const scale = calibration.scaleMmPerUnit ?? 1;
  const ox = calibration.origin?.x ?? 0;
  const oy = calibration.origin?.y ?? 0;
  const offX = calibration.offsetMm?.x ?? 0;
  const offY = calibration.offsetMm?.y ?? 0;
  const ySign = calibration.sourceYAxis === 'down' ? -1 : 1;
  const rad = (calibration.rotationDegrees ?? 0) * DEG;
  const cs = Math.cos(rad);
  const sn = Math.sin(rad);
  return p => {
    const x = (p[0] - ox) * scale;
    const y = (p[1] - oy) * scale * ySign;
    return {
      x: offX + x * cs - y * sn,
      y: offY + x * sn + y * cs
    };
  };
}

export async function loadGeometryPrimitives({ geometryJsonlPath, primitives } = {}) {
  if (Array.isArray(primitives)) return primitives;
  if (typeof geometryJsonlPath === 'string' && geometryJsonlPath.trim()) {
    const raw = await readCadText(geometryJsonlPath, '.jsonl');
    const out = [];
    const lines = raw.split(/\r?\n/u);
    for (const [index, line] of lines.entries()) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const incomplete = message => Object.assign(new Error(message + ' (line ' + (index + 1) + '). Re-extract before modeling.'), { code: 'cad_geometry_incomplete' });
      if (out.length >= 100000 || line.length > 1024 * 1024) throw incomplete('CAD geometry exceeds its record budget');
      let primitive;
      try {
        primitive = JSON.parse(trimmed);
      } catch {
        throw incomplete('Invalid CAD geometry JSON');
      }
      if (!primitive || typeof primitive !== 'object' || Array.isArray(primitive)) throw incomplete('Invalid CAD geometry record');
      out.push(primitive);
    }
    if (out.length === 0) throw Object.assign(new Error('CAD geometry extraction contains no records.'), { code: 'cad_geometry_incomplete' });
    return out;
  }
  throw new Error('Provide either geometryJsonlPath or primitives array.');
}

function fixOffAxisSegment(seg, fixOffAxisDegrees) {
  if (!fixOffAxisDegrees || fixOffAxisDegrees <= 0) return seg;
  const dx = seg.x2 - seg.x1;
  const dy = seg.y2 - seg.y1;
  const len = hypot(dx, dy);
  if (len < 1e-3) return seg;
  const tolRad = fixOffAxisDegrees * DEG;
  const ang = normAngleRad(Math.atan2(dy, dx));
  const midX = (seg.x1 + seg.x2) * 0.5;
  const midY = (seg.y1 + seg.y2) * 0.5;
  if (ang <= tolRad || Math.PI - ang <= tolRad) {
    const half = len * 0.5;
    return {
      ...seg,
      x1: midX - half,
      y1: midY,
      x2: midX + half,
      y2: midY,
      offAxisFixed: ang > 1e-5 && Math.PI - ang > 1e-5
    };
  }
  if (Math.abs(ang - Math.PI / 2) <= tolRad) {
    const half = len * 0.5;
    return {
      ...seg,
      x1: midX,
      y1: midY - half,
      x2: midX,
      y2: midY + half,
      offAxisFixed: Math.abs(ang - Math.PI / 2) > 1e-5
    };
  }
  return { ...seg, offAxisFixed: false };
}

function canonicalizeSegment(seg) {
  const dx = seg.x2 - seg.x1;
  const dy = seg.y2 - seg.y1;
  const len = hypot(dx, dy);
  if (len < 1e-3) return null;
  let { x1, y1, x2, y2 } = seg;
  if (x2 < x1 - 1e-6 || (Math.abs(x2 - x1) <= 1e-6 && y2 < y1)) {
    [x1, y1, x2, y2] = [x2, y2, x1, y1];
  }
  const ux = (x2 - x1) / len;
  const uy = (y2 - y1) / len;
  const angle = normAngleRad(Math.atan2(y2 - y1, x2 - x1));
  return { ...seg, x1, y1, x2, y2, len, ux, uy, angle };
}

function subtractIntervals(intervals, cutStart, cutEnd) {
  const out = [];
  for (const [a, b] of intervals) {
    if (cutEnd <= a + 0.5 || cutStart >= b - 0.5) {
      out.push([a, b]);
    } else {
      if (cutStart > a + 0.5) out.push([a, cutStart]);
      if (cutEnd < b - 0.5) out.push([cutEnd, b]);
    }
  }
  return out;
}

const layerMatcherCache = new WeakMap();

function getLayerMatcher(layerList) {
  let entry = layerMatcherCache.get(layerList);
  const sig = layerList.length + '\0' + layerList.join('\0');
  if (entry && entry.sig === sig) return entry;
  const exact = new Set();
  const regexes = [];
  for (const item of layerList) {
    if (typeof item !== 'string') continue;
    if (item.startsWith('/') && item.endsWith('/') && item.length > 2) {
      try {
        regexes.push(new RegExp(item.slice(1, -1), 'i'));
        continue;
      } catch {
        // Malformed regex token falls back safely to literal case-insensitive match.
      }
    }
    exact.add(item.toLowerCase());
  }
  entry = { sig, exact, regexes };
  layerMatcherCache.set(layerList, entry);
  return entry;
}

function matchLayer(layer, layerList) {
  if (!layerList || layerList.length === 0) return false;
  const { exact, regexes } = getLayerMatcher(layerList);
  const raw = String(layer || '');
  if (exact.has(raw.toLowerCase())) return true;
  for (let i = 0; i < regexes.length; i++) {
    if (regexes[i].test(raw)) return true;
  }
  return false;
}

function escapeSvgText(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

export function extractClosedRects(primitives, layerList, xform, crop, {
  minMm = 80, maxMm = 3000, requireRectangularContour = false
} = {}) {
  const rects = [];
  for (const prim of primitives) {
    const t = prim.t || prim.type;
    const layer = prim.l || prim.layer || '0';
    if (!matchLayer(layer, layerList)) continue;
    if (t === 'LWPOLYLINE' || t === 'POLYLINE') {
      if (requireRectangularContour && (prim.c === false || prim.closed === false ||
          (Array.isArray(prim.b) && prim.b.some(value => value !== 0)))) continue;
      const rawPts = prim.pts || [];
      if (rawPts.length < 4) continue;
      const pts = rawPts.map(xform);
      // Drop repeated closing vertex if present.
      if (pts.length >= 5 && hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 2) {
        pts.pop();
      }
      if (pts.length !== 4) continue;
      const xs = pts.map(p => p.x);
      const ys = pts.map(p => p.y);
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      const cx = (minX + maxX) * 0.5;
      const cy = (minY + maxY) * 0.5;
      if (crop && !pointInBox(cx, cy, crop)) continue;
      const e0x = pts[1].x - pts[0].x;
      const e0y = pts[1].y - pts[0].y;
      const e1x = pts[2].x - pts[1].x;
      const e1y = pts[2].y - pts[1].y;
      const w = hypot(e0x, e0y);
      const h = hypot(e1x, e1y);
      if (w < minMm || h < minMm || w > maxMm || h > maxMm) continue;
      const dot = Math.abs((e0x * e1x + e0y * e1y) / (w * h));
      if (dot > 0.08) continue;
      if (requireRectangularContour &&
          hypot(pts[3].x - pts[0].x - e1x, pts[3].y - pts[0].y - e1y) > 2) continue;
      const rot = normAngleRad(Math.atan2(e0y, e0x)) / DEG;
      const orthoRot = Math.abs(rot) <= 1 || Math.abs(rot - 90) <= 1 || Math.abs(rot - 180) <= 1 ? 0 : round2(rot);
      const widthMm = orthoRot === 0 ? Math.round(maxX - minX) : Math.round(w);
      const depthMm = orthoRot === 0 ? Math.round(maxY - minY) : Math.round(h);
      rects.push({
        cx: round2(cx),
        cy: round2(cy),
        widthMm,
        depthMm,
        halfX: (maxX - minX) * 0.5,
        halfY: (maxY - minY) * 0.5,
        rotationDegrees: orthoRot,
        layer,
        handle: prim.h || null,
        ...(typeof prim.fb === 'string' && prim.fb ? { sourceBlock: prim.fb } : {})
      });
    } else if (t === 'INSERT' && Array.isArray(prim.p) && Array.isArray(prim.s)) {
      const sx = Math.abs(Number(prim.s[0] ?? 0));
      const sy = Math.abs(Number(prim.s[1] ?? 0));
      if (sx < minMm || sy < minMm || sx > maxMm || sy > maxMm) continue;
      const pt = xform(prim.p);
      if (crop && !pointInBox(pt.x, pt.y, crop)) continue;
      const rotDegRaw = normAngleRad(Number(prim.r ?? 0)) / DEG;
      const ortho90 = Math.abs(rotDegRaw - 90) <= 1;
      const ortho0 = Math.abs(rotDegRaw) <= 1 || Math.abs(rotDegRaw - 180) <= 1;
      const orthoRot = (ortho0 || ortho90) ? 0 : round2(rotDegRaw);
      const widthMm = Math.round(ortho90 ? sy : sx);
      const depthMm = Math.round(ortho90 ? sx : sy);
      rects.push({
        cx: round2(pt.x),
        cy: round2(pt.y),
        widthMm,
        depthMm,
        halfX: widthMm * 0.5,
        halfY: depthMm * 0.5,
        rotationDegrees: orthoRot,
        layer,
        handle: prim.h || null,
        sourceBlock: typeof prim.b === 'string' && prim.b ? prim.b : undefined
      });
    }
  }
  // Deduplicate co-located column rectangles.
  const deduped = [];
  for (const r of rects) {
    if (!deduped.some(d => hypot(d.cx - r.cx, d.cy - r.cy) <= 30 && Math.abs(d.widthMm - r.widthMm) <= 20 && Math.abs(d.depthMm - r.depthMm) <= 20)) {
      deduped.push(r);
    }
  }
  return deduped;
}

function extractOpenings(primitives, openingLayers, kind, xform, crop, fixOffAxisDegrees) {
  if (!openingLayers || openingLayers.length === 0) return [];
  const openings = [];
  const rawSegs = [];
  const addLine = (from, to, layer, handle) => {
    const a = xform(from);
    const b = xform(to);
    if (!segmentInCrop(a.x, a.y, b.x, b.y, crop)) return;
    const fixed = canonicalizeSegment(fixOffAxisSegment({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, layer, handle }, fixOffAxisDegrees));
    if (fixed && fixed.len >= 350 && fixed.len <= 20000) rawSegs.push(fixed);
  };

  for (const prim of primitives) {
    const t = prim.t || prim.type;
    const layer = prim.l || prim.layer || '0';
    if (!matchLayer(layer, openingLayers)) continue;
    if (t === 'INSERT' && Array.isArray(prim.p)) {
      const pt = xform(prim.p);
      if (crop && !pointInBox(pt.x, pt.y, crop)) continue;
      const sx = Math.abs(prim.s?.[0] ?? 1);
      const sy = Math.abs(prim.s?.[1] ?? 1);
      const rotRad = Number(prim.r ?? 0);
      const axis = xform([prim.p[0] + Math.cos(rotRad), prim.p[1] + Math.sin(rotRad)]);
      const angle = normAngleRad(Math.atan2(axis.y - pt.y, axis.x - pt.x));
      const name = String(prim.b || '');
      const attributes = Array.isArray(prim.a) ? prim.a : [];
      const attrTag = attributes.map(at => classifyOpeningCode(at?.val ?? at?.value)).find(tag => tag.widthMm !== null);
      const nameCode = name.toUpperCase().match(/(?:^|[^A-Z0-9])([A-Z]{1,4}\d{4,5}(?:-[A-Z0-9]+)?)(?=$|[^A-Z0-9])/)?.[1];
      const tagCode = attrTag?.code ?? (classifyOpeningCode(nameCode).heightMm ? nameCode : null);
      const widthHint = classifyOpeningCode(tagCode).widthMm ?? inferWidthFromTag(tagCode || name) ??
        (sx >= 400 && sx <= 5000 ? Math.round(sx) : (sy >= 400 && sy <= 5000 ? Math.round(sy) : null));
      openings.push({
        kind,
        source: 'INSERT',
        blockName: name,
        tagCode,
        layer,
        handle: prim.h || null,
        cx: round2(pt.x),
        cy: round2(pt.y),
        widthMm: widthHint || (kind === 'door' ? 900 : 1500),
        ...(sx >= 300 && sx <= 20000 && { drawnWidthMm: sx * hypot(axis.x - pt.x, axis.y - pt.y) }),
        ...(sy >= 60 && sy <= 650 && { drawnDepthMm: sy * hypot(axis.x - pt.x, axis.y - pt.y) }),
        ...(Number.isFinite(prim.heightMm) && { heightMm: prim.heightMm }),
        ...(Number.isFinite(prim.sillHeightMm) && { sillHeightMm: prim.sillHeightMm }),
        angleRad: angle
      });
    } else if (t === 'LINE' && Array.isArray(prim.p1) && Array.isArray(prim.p2)) {
      addLine(prim.p1, prim.p2, layer, prim.h);
    } else if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(prim.pts)) {
      const count = prim.c === true || prim.closed === true ? prim.pts.length : prim.pts.length - 1;
      for (let i = 0; i < count; i++) {
        if (Math.abs(prim.b?.[i] ?? 0) < 1e-4) addLine(prim.pts[i], prim.pts[(i + 1) % prim.pts.length], layer, null);
      }
    } else if (t === 'ARC' && kind === 'door' && Array.isArray(prim.p) &&
        [prim.r, prim.a1, prim.a2].every(Number.isFinite)) {
      const sweep = ((prim.a2 - prim.a1) % (2 * Math.PI) + 2 * Math.PI) % (2 * Math.PI);
      if (sweep < 55 * DEG || sweep > 120 * DEG) continue;
      const hinge = xform(prim.p);
      for (const a of [prim.a1, prim.a2]) {
        const end = xform([prim.p[0] + prim.r * Math.cos(a), prim.p[1] + prim.r * Math.sin(a)]);
        const widthMm = hypot(end.x - hinge.x, end.y - hinge.y);
        if (widthMm < 500 || widthMm > 1800) continue;
        openings.push({ kind, layer, source: 'SWING_ARC', arcHandle: prim.h, cx: (hinge.x + end.x) / 2,
          cy: (hinge.y + end.y) / 2, widthMm, angleRad: normAngleRad(Math.atan2(end.y - hinge.y, end.x - hinge.x)) });
      }
    }
  }

  // Group parallel line-drawn window/door symbols into opening boxes (when not already covered by INSERT).
  const used = new Array(rawSegs.length).fill(false);
  for (let i = 0; i < rawSegs.length; i++) {
    if (used[i]) continue;
    const seed = rawSegs[i];
    const cluster = [seed];
    used[i] = true;
    for (let j = i + 1; j < rawSegs.length; j++) {
      if (used[j]) continue;
      const cand = rawSegs[j];
      if (angleDiffRad(seed.angle, cand.angle) > 3 * DEG) continue;
      const perp = Math.abs((cand.x1 - seed.x1) * (-seed.uy) + (cand.y1 - seed.y1) * seed.ux);
      if (perp > 360) continue;
      const u0 = (cand.x1 - seed.x1) * seed.ux + (cand.y1 - seed.y1) * seed.uy;
      const u1 = (cand.x2 - seed.x1) * seed.ux + (cand.y2 - seed.y1) * seed.uy;
      const ov = Math.min(seed.len, Math.max(u0, u1)) - Math.max(0, Math.min(u0, u1));
      if (ov >= Math.min(seed.len, cand.len) * 0.6) {
        cluster.push(cand);
        used[j] = true;
      }
    }
    if (cluster.length >= 2) {
      let minU = Infinity;
      let maxU = -Infinity;
      let sumV = 0;
      for (const s of cluster) {
        const u1 = (s.x1 - seed.x1) * seed.ux + (s.y1 - seed.y1) * seed.uy;
        const u2 = (s.x2 - seed.x1) * seed.ux + (s.y2 - seed.y1) * seed.uy;
        const v1 = (s.x1 - seed.x1) * (-seed.uy) + (s.y1 - seed.y1) * seed.ux;
        minU = Math.min(minU, u1, u2);
        maxU = Math.max(maxU, u1, u2);
        sumV += v1;
      }
      const midU = (minU + maxU) * 0.5;
      const midV = sumV / cluster.length;
      const cx = seed.x1 + midU * seed.ux - midV * seed.uy;
      const cy = seed.y1 + midU * seed.uy + midV * seed.ux;
      const widthMm = Math.round(maxU - minU);
      if (!openings.some(o => o.source === 'INSERT' && hypot(o.cx - cx, o.cy - cy) <= 250 &&
          angleDiffRad(o.angleRad, seed.angle) <= OPENING_HOST_ANGLE)) {
        openings.push({
          kind,
          source: 'LINE_SYMBOL',
          blockName: null,
          layer: seed.layer,
          handle: seed.handle,
          cx: round2(cx),
          cy: round2(cy),
          widthMm,
          angleRad: seed.angle
        });
      }
    }
  }
  return openings;
}

function wallOpeningSpans(pairedWalls, wallLines, thicknessRules) {
  const spans = [];
  const append = (a, b, rule, source) => {
    const span = canonicalizeSegment({ ...rule, x1: a.x, y1: a.y, x2: b.x, y2: b.y });
    if (!span || span.len < 300 || span.len > 20000) return;
    spans.push({ ...span, source, cx: (span.x1 + span.x2) / 2, cy: (span.y1 + span.y2) / 2 });
  };
  for (const left of pairedWalls) {
    for (const right of pairedWalls) {
      if (left.wallTypeId !== right.wallTypeId || angleDiffRad(left.angle, right.angle) > 2 * DEG) continue;
      const gap = wallAlong(left, right.x1, right.y1) - left.len;
      if (gap < 300 || gap > 20000 || Math.abs(wallAcross(left, right.x1, right.y1)) > 40) continue;
      append({ x: left.x2, y: left.y2 }, { x: right.x1, y: right.y1 }, left, 'WALL_BREAK');
    }
  }
  const jambs = wallLines.flatMap(line => {
    const rule = thicknessRules.find(r => Math.abs(r.cadWidthMm - line.len) <= (r.toleranceMm ?? 15));
    return rule ? [{ line, rule, x: (line.x1 + line.x2) / 2, y: (line.y1 + line.y2) / 2 }] : [];
  });
  for (const [i, a] of jambs.entries()) {
    for (let j = i + 1; j < jambs.length; j++) {
      const b = jambs[j];
      if (a.line.layer !== b.line.layer || a.rule !== b.rule ||
          angleDiffRad(a.line.angle, b.line.angle) > 2 * DEG ||
          Math.abs(wallAlong(a.line, b.x, b.y) - a.line.len / 2) > 35) continue;
      append(a, b, { layer: a.line.layer, wallTypeId: a.rule.wallTypeId, thicknessMm: a.rule.cadWidthMm,
        structural: a.rule.structural, priority: a.rule.priority }, 'WALL_JAMBS');
    }
  }
  return spans;
}

function matchOpeningSpan(opening, spans) {
  const choices = [];
  for (const span of spans) {
    const widthTolerance = Math.max(100, Math.min(250, opening.widthMm * 0.08));
    if (Math.abs(span.len - opening.widthMm) > widthTolerance ||
        (Number.isFinite(opening.angleRad) && angleDiffRad(opening.angleRad, span.angle) > OPENING_HOST_ANGLE)) continue;
    const along = Math.abs(wallAlong(span, opening.cx, opening.cy) - span.len / 2);
    const across = Math.abs(wallAcross(span, opening.cx, opening.cy));
    const text = opening.source === 'LABEL';
    const partOfCombo = opening.category === 'door_window_combo' && opening.source === 'INSERT' &&
      opening.drawnWidthMm <= opening.widthMm - 300;
    const offsetBlock = opening.source === 'INSERT' && opening.drawnWidthMm <= opening.widthMm - 300;
    if (across > (text ? 850 : 220) || along > (text || partOfCombo ? span.len / 2 : offsetBlock ? 450 : 240)) continue;
    const score = across + along + 2 * Math.abs(span.len - opening.widthMm) + (span.source === 'WALL_JAMBS' ? 0 : 50);
    choices.push({ span, score });
  }
  choices.sort((a, b) => a.score - b.score);
  const best = choices[0];
  if (!best) return null;
  if (opening.source === 'LABEL' && choices.some(({ span, score }) => score - best.score < 60 &&
      (hypot(span.cx - best.span.cx, span.cy - best.span.cy) > 100 || angleDiffRad(span.angle, best.span.angle) > 0.1))) return null;
  return best.span;
}

function openingAssembly(opening, openings) {
  if (!opening.tagCode || !['door_window_combo', 'steel_door', 'door'].includes(opening.category) ||
      !(opening.drawnWidthMm <= opening.widthMm - 300)) return null;
  const ux = Math.cos(opening.angleRad), uy = Math.sin(opening.angleRad);
  const pieces = [{ start: -opening.drawnWidthMm / 2, end: opening.drawnWidthMm / 2, opening }];
  for (const piece of openings) {
    if (piece === opening || (piece.tagCode && piece.tagCode !== opening.tagCode) ||
        angleDiffRad(opening.angleRad, piece.angleRad) > 3 * DEG) continue;
    const dx = piece.cx - opening.cx, dy = piece.cy - opening.cy;
    const station = dx * ux + dy * uy;
    const width = piece.drawnWidthMm ?? piece.widthMm;
    if (Math.abs(-dx * uy + dy * ux) <= 180 && width < opening.widthMm &&
        Math.abs(station) >= opening.drawnWidthMm / 2 - 150 && Math.abs(station) < opening.widthMm) {
      pieces.push({ start: station - width / 2, end: station + width / 2, opening: piece });
    }
  }
  pieces.sort((a, b) => a.start - b.start);
  for (const [i, first] of pieces.entries()) {
    let end = first.end;
    const members = [first.opening];
    for (const next of pieces.slice(i + 1)) {
      if (next.start > end + 100) break;
      if (next.end <= end) continue;
      end = next.end;
      members.push(next.opening);
      if (members.includes(opening) && Math.abs(end - first.start - opening.widthMm) <= 150) {
        const offset = (first.start + end) / 2;
        return { cx: opening.cx + offset * ux, cy: opening.cy + offset * uy, members };
      }
    }
  }
  return null;
}

function supportedOpeningSpan(opening, walls, columns, thicknessRules, assembly, glazingRow) {
  if (!opening.tagCode || opening.source !== 'INSERT' || !Number.isFinite(opening.angleRad)) return null;
  const ux = Math.cos(opening.angleRad), uy = Math.sin(opening.angleRad);
  const axis = { x1: opening.cx, y1: opening.cy, ux, uy };
  const half = opening.widthMm / 2;
  const ends = [-half, half].map(end => {
    const peers = walls.filter(wall => angleDiffRad(opening.angleRad, wall.angle) <= 5 * DEG)
      .filter(wall => {
        const points = [[wall.x1, wall.y1], [wall.x2, wall.y2]];
        return points.every(([x, y]) => Math.abs(wallAcross(axis, x, y)) <= 250) &&
          points.some(([x, y]) => Math.abs(wallAlong(axis, x, y) - end) <= 360) &&
          points.some(([x, y]) => (wallAlong(axis, x, y) - end) * Math.sign(end) >= 80);
      });
    const pier = columns.some(column => {
      const lateral = Math.abs(uy) * column.halfX + Math.abs(ux) * column.halfY;
      const axial = Math.abs(ux) * column.halfX + Math.abs(uy) * column.halfY;
      const edge = wallAlong(axis, column.cx, column.cy) - Math.sign(end) * axial;
      return Math.abs(wallAcross(axis, column.cx, column.cy)) <= lateral + 250 && Math.abs(end - edge) <= 320;
    });
    return { peers, pier };
  });
  const supports = ends.filter(end => end.peers.length || end.pier).length;
  if (!glazingRow && supports < (assembly ? 1 : 2)) return null;
  if (!assembly && Math.abs((opening.drawnWidthMm ?? 0) - opening.widthMm) > 200 &&
      !ends.every(end => end.peers.length)) return null;
  const measuredDepth = opening.drawnDepthMm ?? 200;
  const rule = thicknessRules.slice().sort((a, b) =>
    Math.abs(a.cadWidthMm - measuredDepth) - Math.abs(b.cadWidthMm - measuredDepth))[0];
  const peer = ends.flatMap(end => end.peers).find(wall => wall.wallTypeId && !wall.curtain);
  return canonicalizeSegment({
    x1: opening.cx - half * ux, y1: opening.cy - half * uy,
    x2: opening.cx + half * ux, y2: opening.cy + half * uy,
    cx: opening.cx, cy: opening.cy, source: assembly ? 'ASSEMBLED_OPENING' : glazingRow ? 'GLAZING_ROW' : 'JAMB_SUPPORTS',
    wallTypeId: peer?.wallTypeId ?? rule?.wallTypeId, thicknessMm: peer?.thicknessMm ?? rule?.cadWidthMm ?? 200,
    layer: peer?.layer ?? opening.layer
  });
}

function repeatedWindowSupports(opening, openings, columns, walls) {
  if (opening.source !== 'INSERT' || !opening.tagCode || opening.category !== 'window' ||
      Math.abs(opening.widthMm - (opening.drawnWidthMm ?? 0)) > 80) return false;
  const axis = { x1: opening.cx, y1: opening.cy, ux: Math.cos(opening.angleRad), uy: Math.sin(opening.angleRad) };
  const stations = openings.filter(peer => peer !== opening && peer.source === 'INSERT' &&
    peer.tagCode === opening.tagCode && Math.abs(peer.widthMm - peer.drawnWidthMm) <= 80 &&
    angleDiffRad(peer.angleRad, opening.angleRad) <= 2 * DEG &&
    Math.abs(wallAcross(axis, peer.cx, peer.cy)) <= 60
  ).map(peer => wallAlong(axis, peer.cx, peer.cy));
  // Bridge a repeated glazing row only where its two directions are backed
  // by façade piers or returns. Every recovered instance still has a CAD block.
  const extent = [-1, 1].map(sign => {
    let edge = 0;
    for (const station of stations.map(value => value * sign).filter(value => value > 0).sort((a, b) => a - b)) {
      const spacing = station - edge;
      if (spacing < opening.widthMm - 80) continue;
      if (spacing > opening.widthMm * 1.6) break;
      edge = station;
    }
    return edge;
  });
  if (extent[0] + extent[1] < opening.widthMm * 2) return false;
  const anchorStations = columns.filter(column =>
    Math.abs(wallAcross(axis, column.cx, column.cy)) <= Math.abs(axis.uy) * column.halfX + Math.abs(axis.ux) * column.halfY + 150
  ).map(column => wallAlong(axis, column.cx, column.cy));
  for (const wall of walls) {
    if (angleDiffRad(opening.angleRad, wall.angle) < 60 * DEG) continue;
    for (const [x, y] of [[wall.x1, wall.y1], [wall.x2, wall.y2]]) {
      if (Math.abs(wallAcross(axis, x, y)) <= 250) anchorStations.push(wallAlong(axis, x, y));
    }
  }
  return extent.every((edge, i) => anchorStations.some(station => {
    const directed = station * (i === 0 ? -1 : 1);
    return directed >= opening.widthMm / 2 - 100 && directed <= edge + opening.widthMm;
  }));
}

function openingEvidence(primitives, layerOpenings, spans, walls, columns, input, xform, crop) {
  const spec = opening => {
    const originalCode = opening.sourceTagCode ?? opening.tagCode;
    const tag = classifyOpeningCode(input.openingCodeAliases?.[originalCode] ?? originalCode);
    const row = input.openingDimensionsByCode?.[tag.code];
    const category = row?.category ?? tag.category;
    const kind = doorCategories.has(category) ? 'door' : windowCategories.has(category) ? 'window' :
      /WIN|窗/i.test(opening.blockName) ? 'window' : /DOR|DOOR|门/i.test(opening.blockName) ? 'door' : opening.kind;
    return { ...opening, ...(originalCode && { tagCode: tag.code, sourceTagCode: originalCode }),
      kind, category, symbolWidthMm: opening.symbolWidthMm ?? opening.widthMm,
      widthMm: row?.widthMm ?? tag.widthMm ?? opening.widthMm,
      heightMm: row?.heightMm ?? opening.heightMm ?? tag.heightMm, expectedLeafMode: row?.expectedLeafMode ?? tag.expectedLeafMode };
  };
  const labels = primitives.flatMap(prim => {
    if (!['TEXT', 'MTEXT'].includes(prim.t ?? prim.type) || !Array.isArray(prim.p)) return [];
    const value = String(prim.v ?? prim.text ?? '');
    const inlineSill = openingSillCallout(value);
    const tag = classifyOpeningCode(inlineSill === null ? value : value.split(/\s|[：:，,]/u)[0]);
    if (tag.widthMm === null) return [];
    const { x, y } = xform(prim.p);
    if (crop && !pointInBox(x, y, crop)) return [];
    return [spec({ source: 'LABEL', handle: prim.h, layer: prim.l ?? prim.layer, tagCode: tag.code,
      cx: x, cy: y, ...(inlineSill !== null && { sillHeightMm: inlineSill }) })];
  });
  const seen = new Set();
  const openings = [];
  const sameSymbol = (a, b) => hypot(a.cx - b.cx, a.cy - b.cy) <= 120 &&
    angleDiffRad(a.angleRad, b.angleRad) <= OPENING_HOST_ANGLE && Math.abs(a.widthMm - b.widthMm) <= 100;
  for (const raw of layerOpenings) {
    const opening = spec(raw);
    if ((opening.handle && seen.has(opening.handle)) || openings.some(o => sameSymbol(o, opening))) continue;
    if (opening.handle) seen.add(opening.handle);
    openings.push(opening);
  }
  // Match physical marks before reconstructing a standalone wall break. Each label is used once.
  const claims = new Set();
  for (const opening of openings) {
    const eligible = labels.filter(label => !claims.has(label) && (!opening.tagCode || opening.tagCode === label.tagCode) &&
      hypot(label.cx - opening.cx, label.cy - opening.cy) <= 1000 &&
      Math.abs(label.widthMm - opening.widthMm) <= Math.max(100, opening.widthMm * 0.08))
      .sort((a, b) => hypot(a.cx - opening.cx, a.cy - opening.cy) - hypot(b.cx - opening.cx, b.cy - opening.cy));
    if (!eligible.length) continue;
    const [closest, second] = eligible;
    if (second && second.tagCode !== closest.tagCode && !opening.tagCode &&
        hypot(second.cx - opening.cx, second.cy - opening.cy) - hypot(closest.cx - opening.cx, closest.cy - opening.cy) < 70) {
      opening.ambiguousSpecialtyTags = [...new Set(eligible.map(tag => tag.tagCode))];
      eligible.forEach(label => claims.add(label));
      continue;
    }
    claims.add(closest);
    Object.assign(opening, spec({ ...opening, tagCode: closest.tagCode, sourceTagCode: opening.sourceTagCode ?? closest.sourceTagCode,
      sillHeightMm: opening.sillHeightMm ?? closest.sillHeightMm }));
  }
  const snapped = [];
  const takenParts = new Set();
  const candidates = [...openings.filter(o => o.tagCode), ...openings.filter(o => !o.tagCode), ...labels.filter(label => !claims.has(label))];
  for (const opening of candidates) {
    if (takenParts.has(opening)) continue;
    const assembly = openingAssembly(opening, openings.filter(o => !takenParts.has(o)));
    const locatedOpening = assembly ? { ...opening, cx: assembly.cx, cy: assembly.cy } : opening;
    const span = matchOpeningSpan(locatedOpening, spans) ??
      supportedOpeningSpan(locatedOpening, walls, columns, input.wallThicknessRules ?? [], assembly,
        repeatedWindowSupports(opening, openings, columns, walls));
    if (!span && (opening.source === 'LABEL' || opening.source === 'SWING_ARC')) continue;
    const located = span ? { ...opening, cx: span.cx, cy: span.cy, angleRad: span.angle, wallSpan: span } : opening;
    const coincident = snapped.find(o => sameSymbol(o, located));
    if (coincident) {
      if (coincident.tagCode && located.tagCode && coincident.tagCode !== located.tagCode &&
          (coincident.source === located.source || coincident.source !== 'INSERT' && located.source !== 'LABEL')) {
        coincident.ambiguousSpecialtyTags = [...new Set([
          ...(coincident.ambiguousSpecialtyTags ?? [coincident.tagCode]), located.tagCode
        ])];
      }
      continue;
    }
    if (span && assembly) {
      assembly.members.forEach(part => takenParts.add(part));
      if (opening.category === 'door_window_combo' && /DOR|DOOR|门/i.test(opening.blockName)) {
        located.comboDoor = { x: opening.cx, y: opening.cy, widthMm: opening.drawnWidthMm };
      }
    }
    snapped.push(located);
  }
  return snapped;
}

function inferWidthFromTag(text) {
  const m = /(?:^|[^A-Za-z0-9])(?:M|FM|GM|C|LC|PC|TC|BYC|MC)(\d{2})(\d{2})/i.exec(text || '');
  if (!m) return null;
  const w = Number(m[1]) * 100;
  return w >= 500 && w <= 6000 ? w : null;
}

function pairDoubleLines(wallSegments, thicknessRules, minPairOverlapMm = 80) {
  // Sort rules thinner-first (unless explicit priority orders them) so conventional partitions
  // pair cleanly before wider basement/retaining walls up to 550mm+.
  const rules = [...thicknessRules]
    .map((r, idx) => ({
      cadWidthMm: Number(r.cadWidthMm),
      toleranceMm: Number(r.toleranceMm ?? 5),
      wallTypeId: r.wallTypeId,
      name: r.name || `Wall_${r.cadWidthMm}mm`,
      structural: Boolean(r.structural),
      priority: Number.isFinite(r.priority) ? Number(r.priority) : (r.structural ? 1000 : 0) + Number(r.cadWidthMm),
      layers: Array.isArray(r.layers) ? r.layers : (typeof r.layer === 'string' ? [r.layer] : null),
      ruleIndex: idx
    }))
    .sort((a, b) => a.cadWidthMm - b.cadWidthMm || a.ruleIndex - b.ruleIndex);

  const states = wallSegments.map((seg, idx) => ({
    idx,
    seg,
    remaining: [[0, seg.len]]
  }));

  const paired = [];
  const angleTolRad = 1.5 * DEG;
  const maxRuleWidth = Math.max(...rules.map(r => r.cadWidthMm + r.toleranceMm), 0);

  // Spatial grid bucket by cell size = max(1000, maxRuleWidth * 2) for O(N) lookup.
  const cellSize = Math.max(1000, maxRuleWidth * 2);
  const grid = new Map();
  const addToCell = (gx, gy, idx) => {
    const key = `${gx},${gy}`;
    let bucket = grid.get(key);
    if (!bucket) { bucket = []; grid.set(key, bucket); }
    bucket.push(idx);
  };
  for (const st of states) {
    const minGX = Math.floor((Math.min(st.seg.x1, st.seg.x2) - maxRuleWidth) / cellSize);
    const maxGX = Math.floor((Math.max(st.seg.x1, st.seg.x2) + maxRuleWidth) / cellSize);
    const minGY = Math.floor((Math.min(st.seg.y1, st.seg.y2) - maxRuleWidth) / cellSize);
    const maxGY = Math.floor((Math.max(st.seg.y1, st.seg.y2) + maxRuleWidth) / cellSize);
    for (let gx = minGX; gx <= maxGX; gx++) {
      for (let gy = minGY; gy <= maxGY; gy++) addToCell(gx, gy, st.idx);
    }
  }

  for (const rule of rules) {
    const minW = Math.max(10, rule.cadWidthMm - rule.toleranceMm);
    const maxW = rule.cadWidthMm + rule.toleranceMm;
    const candidates = [];

    const seenPair = new Set();
    for (const stA of states) {
      if (stA.remaining.length === 0) continue;
      if (rule.layers && !matchLayer(stA.seg.layer, rule.layers)) continue;
      const minGX = Math.floor((Math.min(stA.seg.x1, stA.seg.x2) - maxW) / cellSize);
      const maxGX = Math.floor((Math.max(stA.seg.x1, stA.seg.x2) + maxW) / cellSize);
      const minGY = Math.floor((Math.min(stA.seg.y1, stA.seg.y2) - maxW) / cellSize);
      const maxGY = Math.floor((Math.max(stA.seg.y1, stA.seg.y2) + maxW) / cellSize);
      for (let gx = minGX; gx <= maxGX; gx++) {
        for (let gy = minGY; gy <= maxGY; gy++) {
          const bucket = grid.get(`${gx},${gy}`);
          if (!bucket) continue;
          for (const bIdx of bucket) {
            if (bIdx <= stA.idx) continue;
            const pairKey = `${stA.idx}:${bIdx}`;
            if (seenPair.has(pairKey)) continue;
            seenPair.add(pairKey);
            const stB = states[bIdx];
            if (stB.remaining.length === 0) continue;
            if (rule.layers && !matchLayer(stB.seg.layer, rule.layers)) continue;
            if (angleDiffRad(stA.seg.angle, stB.seg.angle) > angleTolRad) continue;

            const ux = stA.seg.ux;
            const uy = stA.seg.uy;
            const nx = -uy;
            const ny = ux;
            const perpSigned = (stB.seg.x1 - stA.seg.x1) * nx + (stB.seg.y1 - stA.seg.y1) * ny;
            const perp = Math.abs(perpSigned);
            if (perp < minW || perp > maxW) continue;

            const bU0 = (stB.seg.x1 - stA.seg.x1) * ux + (stB.seg.y1 - stA.seg.y1) * uy;
            const bU1 = (stB.seg.x2 - stA.seg.x1) * ux + (stB.seg.y2 - stA.seg.y1) * uy;
            const bMin = Math.min(bU0, bU1);
            const bMax = Math.max(bU0, bU1);
            const ov0 = Math.max(0, bMin);
            const ov1 = Math.min(stA.seg.len, bMax);
            const ovLen = ov1 - ov0;
            if (ovLen < minPairOverlapMm) continue;

            candidates.push({
              aIdx: stA.idx,
              bIdx,
              perp,
              perpSigned,
              widthErr: Math.abs(perp - rule.cadWidthMm),
              ovLen,
              bU0,
              bU1
            });
          }
        }
      }
    }

    // Prefer exact width matches and longer overlaps first.
    candidates.sort((p, q) => p.widthErr - q.widthErr || q.ovLen - p.ovLen || p.aIdx - q.aIdx || p.bIdx - q.bIdx);

    for (const c of candidates) {
      const stA = states[c.aIdx];
      const stB = states[c.bIdx];
      if (stA.remaining.length === 0 || stB.remaining.length === 0) continue;
      const ux = stA.seg.ux;
      const uy = stA.seg.uy;
      const nx = -uy;
      const ny = ux;
      const bSign = c.bU1 >= c.bU0 ? 1 : -1;

      // Project stB's remaining intervals into stA's 1D u-space and intersect with stA.remaining.
      const bIntervalsInA = stB.remaining.map(([s, e]) => {
        const u0 = c.bU0 + bSign * s;
        const u1 = c.bU0 + bSign * e;
        return [Math.min(u0, u1), Math.max(u0, u1)];
      });

      const matchedSpans = [];
      for (const [a0, a1] of stA.remaining) {
        for (const [b0, b1] of bIntervalsInA) {
          const lo = Math.max(a0, b0);
          const hi = Math.min(a1, b1);
          if (hi - lo >= minPairOverlapMm) matchedSpans.push([lo, hi]);
        }
      }
      if (matchedSpans.length === 0) continue;

      for (const [lo, hi] of matchedSpans) {
        // Reject pairing across an intermediate parallel line (e.g., corridor or double shaft).
        const midU = (lo + hi) * 0.5;
        const midX = stA.seg.x1 + midU * ux + (c.perpSigned * 0.5) * nx;
        const midY = stA.seg.y1 + midU * uy + (c.perpSigned * 0.5) * ny;
        const cellBucket = grid.get(`${Math.floor(midX / cellSize)},${Math.floor(midY / cellSize)}`) || [];
        let blocked = false;
        for (const otherIdx of cellBucket) {
          if (otherIdx === c.aIdx || otherIdx === c.bIdx) continue;
          const o = states[otherIdx].seg;
          if (rule.layers && !matchLayer(o.layer, rule.layers)) continue;
          if (angleDiffRad(o.angle, stA.seg.angle) > angleTolRad) continue;
          const oPerp = (o.x1 - stA.seg.x1) * nx + (o.y1 - stA.seg.y1) * ny;
          const frac = oPerp / c.perpSigned;
          if (frac <= 0.12 || frac >= 0.88) continue;
          const ou0 = (o.x1 - stA.seg.x1) * ux + (o.y1 - stA.seg.y1) * uy;
          const ou1 = (o.x2 - stA.seg.x1) * ux + (o.y2 - stA.seg.y1) * uy;
          const oOv = Math.min(hi, Math.max(ou0, ou1)) - Math.max(lo, Math.min(ou0, ou1));
          if (oOv >= (hi - lo) * 0.45) {
            blocked = true;
            break;
          }
        }
        if (blocked) continue;

        const halfOffset = c.perpSigned * 0.5;
        const x1 = stA.seg.x1 + lo * ux + halfOffset * nx;
        const y1 = stA.seg.y1 + lo * uy + halfOffset * ny;
        const x2 = stA.seg.x1 + hi * ux + halfOffset * nx;
        const y2 = stA.seg.y1 + hi * uy + halfOffset * ny;

        stA.remaining = subtractIntervals(stA.remaining, lo, hi);
        const bLo = bSign > 0 ? lo - c.bU0 : c.bU0 - hi;
        const bHi = bSign > 0 ? hi - c.bU0 : c.bU0 - lo;
        stB.remaining = subtractIntervals(stB.remaining, Math.min(bLo, bHi), Math.max(bLo, bHi));

        const canon = canonicalizeSegment({
          x1, y1, x2, y2,
          thicknessMm: rule.cadWidthMm,
          measuredThicknessMm: round2(c.perp),
          wallTypeId: rule.wallTypeId,
          wallTypeName: rule.name,
          structural: rule.structural,
          priority: rule.priority,
          layer: stA.seg.layer,
          sourceHandles: [stA.seg.handle, stB.seg.handle].filter(Boolean)
        });
        if (canon) paired.push(canon);
      }
    }
  }

  return paired;
}

function mergeCollinearWalls(walls, { bridgeGapRangeMm = [0, 1500], noBridgeZones = [], bridgeMode = 'bimify_range',
  columns = [], openings = [], bridgeWideOpeningGaps = false, collinearToleranceMm } = {}) {
  if (walls.length <= 1) return walls.map(w => ({ ...w }));
  const [minGap, maxGap] = bridgeGapRangeMm;
  const groups = [];

  for (const w of walls) {
    let targetGroup = null;
    for (const g of groups) {
      if (g.wallTypeId !== w.wallTypeId || g.thicknessMm !== w.thicknessMm || g.structural !== w.structural) continue;
      if (angleDiffRad(g.angle, w.angle) > 1.5 * DEG) continue;
      const perp = Math.abs((w.x1 - g.ox) * (-g.uy) + (w.y1 - g.oy) * g.ux);
      const limit = collinearToleranceMm ?? Math.max(15, w.thicknessMm * 0.15);
      if (perp <= limit && (collinearToleranceMm === undefined ||
          Math.abs((w.x2 - g.ox) * -g.uy + (w.y2 - g.oy) * g.ux) <= limit)) {
        targetGroup = g;
        break;
      }
    }
    if (!targetGroup) {
      targetGroup = {
        wallTypeId: w.wallTypeId,
        wallTypeName: w.wallTypeName,
        thicknessMm: w.thicknessMm,
        structural: w.structural,
        priority: w.priority,
        layer: w.layer,
        angle: w.angle,
        ox: w.x1,
        oy: w.y1,
        ux: w.ux,
        uy: w.uy,
        items: []
      };
      groups.push(targetGroup);
    }
    targetGroup.items.push(w);
  }

  const merged = [];
  for (const g of groups) {
    const intervals = g.items.map(w => {
      const u1 = (w.x1 - g.ox) * g.ux + (w.y1 - g.oy) * g.uy;
      const u2 = (w.x2 - g.ox) * g.ux + (w.y2 - g.oy) * g.uy;
      const v = ((w.x1 - g.ox) * (-g.uy) + (w.y1 - g.oy) * g.ux + (w.x2 - g.ox) * (-g.uy) + (w.y2 - g.oy) * g.ux) * 0.5;
      return { u0: Math.min(u1, u2), u1: Math.max(u1, u2), v, len: w.len, handles: w.sourceHandles || [], measuredThicknessMm: w.measuredThicknessMm };
    }).sort((a, b) => a.u0 - b.u0 || a.u1 - b.u1);

    const acc = [];
    for (const cur of intervals) {
      if (acc.length === 0) {
        acc.push({ ...cur, weight: cur.len });
        continue;
      }
      const prev = acc[acc.length - 1];
      const gap = cur.u0 - prev.u1;
      let shouldBridge = gap <= 2;
      if (!shouldBridge && gap >= minGap && (gap <= maxGap || bridgeWideOpeningGaps)) {
        const midU = (prev.u1 + cur.u0) * 0.5;
        const midX = g.ox + midU * g.ux - prev.v * g.uy;
        const midY = g.oy + midU * g.uy + prev.v * g.ux;
        const blockedByNoBridge = noBridgeZones.some(z => pointInBox(midX, midY, z));
        if (!blockedByNoBridge) {
          if (gap > maxGap) {
            shouldBridge = openings.some(o => {
              const tolerance = Math.max(150, Math.min(300, o.widthMm * 0.15));
              const dx = o.cx - midX;
              const dy = o.cy - midY;
              return Math.abs(gap - o.widthMm) <= tolerance &&
                angleDiffRad(o.angleRad, g.angle) <= OPENING_HOST_ANGLE &&
                Math.abs(dx * g.ux + dy * g.uy) <= tolerance &&
                Math.abs(-dx * g.uy + dy * g.ux) <= Math.max(250, g.thicknessMm * 1.1) &&
                !['curtain_wall', 'fire_shutter'].includes(classifyOpeningCode(o.tagCode).category);
            });
          } else if (bridgeMode === 'bimify_range') {
            shouldBridge = true;
          } else {
            // Evidence-only mode: bridge only when a door/window/column sits inside the gap.
            const hasOpening = openings.some(o => pointToSegDist(o.cx, o.cy, g.ox + prev.u1 * g.ux - prev.v * g.uy, g.oy + prev.u1 * g.uy + prev.v * g.ux, g.ox + cur.u0 * g.ux - prev.v * g.uy, g.oy + cur.u0 * g.uy + prev.v * g.ux) <= g.thicknessMm + 180);
            const hasCol = columns.some(c => pointToSegDist(c.cx, c.cy, g.ox + prev.u1 * g.ux - prev.v * g.uy, g.oy + prev.u1 * g.uy + prev.v * g.ux, g.ox + cur.u0 * g.ux - prev.v * g.uy, g.oy + cur.u0 * g.uy + prev.v * g.ux) <= Math.max(c.halfX, c.halfY) + g.thicknessMm);
            shouldBridge = hasOpening || hasCol || gap <= g.thicknessMm + 40;
          }
        }
      }
      if (shouldBridge) {
        const wSum = prev.weight + cur.len;
        prev.v = (prev.v * prev.weight + cur.v * cur.len) / wSum;
        prev.u1 = Math.max(prev.u1, cur.u1);
        prev.weight = wSum;
        prev.handles = [...new Set([...prev.handles, ...cur.handles])];
      } else {
        acc.push({ ...cur, weight: cur.len });
      }
    }

    for (const item of acc) {
      const x1 = g.ox + item.u0 * g.ux - item.v * g.uy;
      const y1 = g.oy + item.u0 * g.uy + item.v * g.ux;
      const x2 = g.ox + item.u1 * g.ux - item.v * g.uy;
      const y2 = g.oy + item.u1 * g.uy + item.v * g.ux;
      const canon = canonicalizeSegment({
        x1, y1, x2, y2,
        thicknessMm: g.thicknessMm,
        measuredThicknessMm: item.measuredThicknessMm,
        wallTypeId: g.wallTypeId,
        wallTypeName: g.wallTypeName,
        structural: g.structural,
        priority: g.priority,
        layer: g.layer,
        sourceHandles: item.handles
      });
      if (canon) merged.push(canon);
    }
  }
  return merged;
}

// Search extension is not endpoint tolerance. A finite-axis interior meeting is T,
// including the midpoint of a short target. Keep original snapping/ranking intact.
export function classifyWallAxisIntersection(uOnTargetMm, targetLengthMm) {
  const tol = Math.min(5, targetLengthMm / 10);
  if (!Number.isFinite(uOnTargetMm) || !Number.isFinite(targetLengthMm) || targetLengthMm <= 0) return null;
  const nearJStart = Math.abs(uOnTargetMm) <= tol;
  const nearJEnd = Math.abs(uOnTargetMm - targetLengthMm) <= tol;
  const interior=uOnTargetMm > tol && uOnTargetMm < targetLengthMm - tol;
  return { nearJStart, nearJEnd, kind: interior ? 'T_ABUT' : 'L_MITER', axisMeetingEvidence:interior?'finite_interior':nearJStart||nearJEnd?'endpoint_tolerance':'extension_candidate' };
}
function solveCornerGraph(walls, columns, { cornerExtendMaxMm = 450, columnSnapMaxMm = 400, minWallLengthMm = 150 } = {}) {
  // Single-pass immutable snapshot: evaluate every endpoint against original wall geometry
  // so no parallel wall pulls an outer wall endpoint inward during iteration.
  const snapDecisions = walls.map(() => ({
    start: null,
    end: null
  }));

  const wallBounds = walls.map(w => ({
    minX: Math.min(w.x1, w.x2),
    maxX: Math.max(w.x1, w.x2),
    minY: Math.min(w.y1, w.y2),
    maxY: Math.max(w.y1, w.y2),
    maxExtBase: Math.max(cornerExtendMaxMm, w.thicknessMm * 1.5)
  }));

  for (let i = 0; i < walls.length; i++) {
    const wi = walls[i];
    const maxExtI = wallBounds[i].maxExtBase;
    for (const endKey of ['start', 'end']) {
      const ex = endKey === 'start' ? wi.x1 : wi.x2;
      const ey = endKey === 'start' ? wi.y1 : wi.y2;
      const outX = endKey === 'start' ? -wi.ux : wi.ux;
      const outY = endKey === 'start' ? -wi.uy : wi.uy;

      let best = null;
      for (let j = 0; j < walls.length; j++) {
        if (i === j) continue;
        const wj = walls[j];
        const wb = wallBounds[j];
        const maxExtJ = Math.max(wb.maxExtBase, wi.thicknessMm * 1.2);
        const reach = Math.max(maxExtI, wj.thicknessMm, 250) + maxExtJ;
        if (ex < wb.minX - reach || ex > wb.maxX + reach || ey < wb.minY - reach || ey > wb.maxY + reach) continue;
        // Non-parallel wall intersection check (sin >= 0.25 => angle >= ~14.5 deg).
        const sinAng = Math.abs(wi.ux * wj.uy - wi.uy * wj.ux);
        if (sinAng < 0.25) continue;

        const hit = intersectLines2D(wi, wj);
        if (!hit) continue;

        const alongOut = (hit.x - ex) * outX + (hit.y - ey) * outY;
        const maxTrim = Math.min(wi.len * 0.35, Math.max(wj.thicknessMm, 250));
        if (alongOut < -maxTrim || alongOut > maxExtI) continue;

        const uOnJ = hit.u * wj.len;
        if (uOnJ < -maxExtJ || uOnJ > wj.len + maxExtJ) continue;

        const dist = hypot(hit.x - ex, hit.y - ey);
        const isOnInteriorJ = uOnJ >= -wj.thicknessMm * 0.6 && uOnJ <= wj.len + wj.thicknessMm * 0.6;
        const { nearJStart, nearJEnd, kind: cornerKind, axisMeetingEvidence } = classifyWallAxisIntersection(uOnJ, wj.len);
        const score = dist + (isOnInteriorJ ? 0 : 15);

        if (!best || score < best.score) {
          best = {
            kind: cornerKind,
            targetWallIdx: j,
            x: hit.x,
            y: hit.y,
            dist,
            score,
            uOnJ,
            nearJStart,
            nearJEnd,
            axisMeetingEvidence
          };
        }
      }

      if (best) {
        snapDecisions[i][endKey] = best;
      } else {
        // Fallback: check structural columns along outward ray ONLY if no closer wall intersection exists.
        let bestCol = null;
        for (let cIdx = 0; cIdx < columns.length; cIdx++) {
          const c = columns[cIdx];
          const rx = c.cx - ex;
          const ry = c.cy - ey;
          const along = rx * outX + ry * outY;
          const perp = Math.abs(-rx * outY + ry * outX);
          const colPerpHalf = Math.abs(outY) * c.halfX + Math.abs(outX) * c.halfY;
          const colAlongHalf = Math.abs(outX) * c.halfX + Math.abs(outY) * c.halfY;
          if (perp > colPerpHalf + wi.thicknessMm * 0.5 + 40) continue;
          const gapToFace = along - colAlongHalf;
          if (gapToFace >= -colAlongHalf * 1.5 && gapToFace <= columnSnapMaxMm) {
            const targetDist = Math.abs(along);
            if (!bestCol || targetDist < bestCol.dist) {
              bestCol = {
                kind: 'COLUMN_SNAP',
                columnIdx: cIdx,
                x: ex + along * outX,
                y: ey + along * outY,
                dist: targetDist
              };
            }
          }
        }
        if (bestCol) snapDecisions[i][endKey] = bestCol;
      }
    }
  }

  // Apply snapped coordinates cleanly without cascading drift.
  const solved = [];
  const columnJoins = [];
  const wallJoins = [];

  for (let i = 0; i < walls.length; i++) {
    const w = walls[i];
    const ds = snapDecisions[i].start;
    const de = snapDecisions[i].end;
    const x1 = ds ? ds.x : w.x1;
    const y1 = ds ? ds.y : w.y1;
    const x2 = de ? de.x : w.x2;
    const y2 = de ? de.y : w.y2;
    const newLen = hypot(x2 - x1, y2 - y1);

    // Protect short Z-fold connectors if at least one end connected; filter only truly tiny noise.
    const connectedEnds = (ds ? 1 : 0) + (de ? 1 : 0);
    if (newLen < 20 || (connectedEnds === 0 && newLen < minWallLengthMm)) continue;

    const joinTypeStart = ds?.kind === 'L_MITER' ? 'miter' : (ds?.kind === 'T_ABUT' ? 'abut' : undefined);
    const joinTypeEnd = de?.kind === 'L_MITER' ? 'miter' : (de?.kind === 'T_ABUT' ? 'abut' : undefined);

    solved.push({
      ...w,
      originalIdx: i,
      x1: round2(x1),
      y1: round2(y1),
      x2: round2(x2),
      y2: round2(y2),
      len: round2(newLen),
      ux: (x2 - x1) / newLen,
      uy: (y2 - y1) / newLen,
      startSnap: ds,
      endSnap: de,
      disallowJoinStart: false,
      disallowJoinEnd: false,
      joinTypeStart,
      joinTypeEnd
    });
  }

  // Detect close parallel walls where auto-join would pull endpoints laterally and mark ONLY the affected ends symmetrically.
  for (let i = 0; i < solved.length; i++) {
    const a = solved[i];
    for (let j = i + 1; j < solved.length; j++) {
      const b = solved[j];
      if (angleDiffRad(a.angle, b.angle) > 2 * DEG) continue;
      const perp = Math.abs((b.x1 - a.x1) * (-a.uy) + (b.y1 - a.y1) * a.ux);
      if (perp > 5 && perp < (a.thicknessMm + b.thicknessMm) * 0.5 + 80) {
        const d11 = hypot(a.x1 - b.x1, a.y1 - b.y1);
        const d12 = hypot(a.x1 - b.x2, a.y1 - b.y2);
        const d21 = hypot(a.x2 - b.x1, a.y2 - b.y1);
        const d22 = hypot(a.x2 - b.x2, a.y2 - b.y2);
        if (d11 < 220 || d12 < 220) a.disallowJoinStart = true;
        if (d21 < 220 || d22 < 220) a.disallowJoinEnd = true;
        if (d11 < 220 || d21 < 220) b.disallowJoinStart = true;
        if (d12 < 220 || d22 < 220) b.disallowJoinEnd = true;
      }
    }
  }

  // Re-index originalIdx -> solvedIdx for column & dissimilar-wall JoinGeometryUtils pairs.
  const origToSolved = new Map(solved.map((w, idx) => [w.originalIdx, idx]));
  const seenWallJoin = new Set();
  const seenColJoin = new Set();
  const addColJoin = (wallIdx, columnIdx) => {
    const key = `${wallIdx}:${columnIdx}`;
    if (!seenColJoin.has(key)) {
      seenColJoin.add(key);
      columnJoins.push({ wallIdx, columnIdx });
    }
  };
  for (let idx = 0; idx < solved.length; idx++) {
    const w = solved[idx];
    for (const snap of [w.startSnap, w.endSnap]) {
      if (!snap) continue;
      if (snap.kind === 'COLUMN_SNAP') {
        addColJoin(idx, snap.columnIdx);
      } else if (snap.targetWallIdx !== undefined && origToSolved.has(snap.targetWallIdx)) {
        const otherIdx = origToSolved.get(snap.targetWallIdx);
        const key = idx < otherIdx ? `${idx}:${otherIdx}` : `${otherIdx}:${idx}`;
        if (!seenWallJoin.has(key) && (w.thicknessMm !== solved[otherIdx].thicknessMm || w.structural !== solved[otherIdx].structural)) {
          seenWallJoin.add(key);
          wallJoins.push({ firstWallIdx: Math.min(idx, otherIdx), secondWallIdx: Math.max(idx, otherIdx) });
        }
      }
    }
    // Also detect columns sitting along a continuous wall interior for JoinGeometryUtils.
    for (let cIdx = 0; cIdx < columns.length; cIdx++) {
      const c = columns[cIdx];
      if (pointToSegDist(c.cx, c.cy, w.x1, w.y1, w.x2, w.y2) <= Math.max(c.halfX, c.halfY) + w.thicknessMm * 0.5) {
        addColJoin(idx, cIdx);
      }
    }
  }

  return { walls: solved, columnJoins, wallJoins };
}

export function orderWallsTopologically(walls) {
  return [...walls].sort((a, b) => {
    const sr = (a.structural ? 0 : 1) - (b.structural ? 0 : 1);
    if (sr !== 0) return sr;
    const jrA = (a.disallowJoinStart ? 1 : 0) + (a.disallowJoinEnd ? 1 : 0);
    const jrB = (b.disallowJoinStart ? 1 : 0) + (b.disallowJoinEnd ? 1 : 0);
    if (jrA !== jrB) return jrA - jrB;
    const pr = (b.priority ?? b.thicknessMm) - (a.priority ?? a.thicknessMm);
    if (pr !== 0) return pr;
    const lr = b.len - a.len;
    if (Math.abs(lr) > 0.01) return lr;
    const minXA = Math.min(a.x1, a.x2);
    const minXB = Math.min(b.x1, b.x2);
    if (minXA !== minXB) return minXA - minXB;
    return Math.min(a.y1, a.y2) - Math.min(b.y1, b.y2);
  });
}

const wallAlong = (wall, x, y) => (x - wall.x1) * wall.ux + (y - wall.y1) * wall.uy;
const wallAcross = (wall, x, y) => -(x - wall.x1) * wall.uy + (y - wall.y1) * wall.ux;

function openingHostProjection(opening, wall) {
  if (wall.curtain || angleDiffRad(opening.angleRad, wall.angle) > OPENING_HOST_ANGLE) return null;
  const tolerance = Math.max(250, wall.thicknessMm * 1.1);
  const dist = Math.abs(wallAcross(wall, opening.cx, opening.cy));
  if (dist > tolerance) return null;
  const along = wallAlong(wall, opening.cx, opening.cy);
  const half = opening.widthMm / 2;
  const margin = opening.wallSpan ? 0 : 100;
  const min = half + margin;
  const max = wall.len - half - margin;
  if (wall.openingInfill && opening.wallSpan === wall.openingInfill && wall.len + 50 >= opening.widthMm) {
    return { along, dist, min: wall.len / 2, max: wall.len / 2, covers: true };
  }
  if (min > max || along < 0 || along > wall.len || along < min - tolerance || along > max + tolerance) return null;
  return { along, dist, min, max, covers: along >= half && along <= wall.len - half };
}

function wallCrossingInterval(host, other) {
  const half = other.thicknessMm / 2;
  const points = [[other.x1, other.y1, -1], [other.x2, other.y2, -1],
    [other.x2, other.y2, 1], [other.x1, other.y1, 1]].map(([x, y, side]) => {
    x -= side * half * other.uy;
    y += side * half * other.ux;
    return { along: wallAlong(host, x, y), across: wallAcross(host, x, y) };
  });
  const band = host.thicknessMm / 2 + 50;
  const stations = points.filter(p => Math.abs(p.across) <= band).map(p => p.along);
  for (const [i, a] of points.entries()) {
    const b = points[(i + 1) % points.length];
    for (const edge of [-band, band]) {
      if ((a.across - edge) * (b.across - edge) < 0) {
        stations.push(a.along + (b.along - a.along) * (edge - a.across) / (b.across - a.across));
      }
    }
  }
  return stations.length ? [Math.min(...stations), Math.max(...stations)] : null;
}

function clearanceIntervals(host, walls) {
  return walls.flatMap(other => {
    if (other === host || angleDiffRad(host.angle, other.angle) <= 2 * DEG) return [];
    const interval = wallCrossingInterval(host, other);
    return interval && interval[1] > 0 && interval[0] < host.len ? [interval] : [];
  });
}

function clearOpeningCenter(projection, width, crossings) {
  const { along, min, max } = projection;
  const center = Math.max(min, Math.min(max, along));
  const half = width / 2;
  const nearby = crossings.filter(([start, end]) => start < max + half + 50 && end > min - half - 50);
  if (nearby.some(([start, end]) => Math.min(end, center + half) - Math.max(start, center - half) > 400)) return null;
  const cuts = nearby.map(([start, end]) => [start - half - 50.01, end + half + 50.01]);
  const candidates = [center, min, max, ...cuts.flat()];
  // A center can move out of a local conflict, but cannot jump across a
  // separate wall or move to an unrelated bay of the host wall.
  const maxShift = half + 450;
  return candidates.filter(at => at >= min && at <= max && Math.abs(at - center) <= maxShift &&
    !cuts.some(([start, end]) => at > start && at < end ||
      (center <= start && at >= end) || (center >= end && at <= start)))
    .sort((a, b) => Math.abs(a - center) - Math.abs(b - center) || a - b)[0] ?? null;
}

function openingCrossesWall(host, along, width, other) {
  if (other === host || angleDiffRad(host.angle, other.angle) <= 2 * DEG) return false;
  const start = along - width / 2;
  const end = along + width / 2;
  const intersection = intersectLines2D(host, other);
  const nearJamb = station => station > start + 35 && station < end - 35;
  if (intersection && intersection.u >= 0 && intersection.u <= 1 && nearJamb(intersection.t * host.len)) return true;
  // A CAD reveal can terminate at the jamb. Its centreline must stay out of
  // the clear span, including endpoints close enough to meet the hosted cut.
  return [[other.x1, other.y1], [other.x2, other.y2]].some(([x, y]) =>
    Math.abs(wallAcross(host, x, y)) <= host.thicknessMm / 2 + 150 && nearJamb(wallAlong(host, x, y)));
}

export function isExteriorOpening(opening, host, walls) {
  if (!opening.tagCode || opening.kind !== 'door' || (opening.heightMm ?? classifyOpeningCode(opening.tagCode).heightMm) < 1800 ||
      (opening.category ?? classifyOpeningCode(opening.tagCode).category) === 'fire_shutter') return false;
  const station = wallAlong(host, opening.xMm, opening.yMm);
  const clearSides = [0, 0];
  for (const delta of [-opening.widthMm / 4, 0, opening.widthMm / 4]) {
    const at = station + delta;
    const hits = [false, false];
    for (const wall of walls) {
      if (wall === host) continue;
      const a = wallAlong(host, wall.x1, wall.y1), b = wallAlong(host, wall.x2, wall.y2);
      if (Math.abs(a - b) < 1 || (a - at) * (b - at) > 0) continue;
      const v = wallAcross(host, wall.x1, wall.y1) +
        (wallAcross(host, wall.x2, wall.y2) - wallAcross(host, wall.x1, wall.y1)) * (at - a) / (b - a);
      if (Math.abs(v) <= (wall.curtain ? 950 : Math.max(350, host.thicknessMm / 2 + 100))) continue;
      hits[Number(v > 0)] = true;
    }
    if (hits[0] !== hits[1]) clearSides[Number(hits[0])]++;
  }
  return clearSides.some(votes => votes >= 2);
}

function openingOnHost(opening, host, projection, walls, crossings) {
  if (opening.wallSpan) {
    const at = Math.max(projection.min, Math.min(projection.max, projection.along));
    if (Math.abs(at - projection.along) <= 75 &&
        !walls.some(other => openingCrossesWall(host, at, opening.widthMm, other))) return at;
    return null;
  }
  const at = clearOpeningCenter(projection, opening.widthMm, crossings);
  return at !== null && !walls.some(other => openingCrossesWall(host, at, opening.widthMm, other)) ? at : null;
}

function openingAxisSpan(opening, extra) {
  const dx = Math.cos(opening.angleRad) * opening.widthMm / 2;
  const dy = Math.sin(opening.angleRad) * opening.widthMm / 2;
  return canonicalizeSegment({
    x1: opening.cx - dx, y1: opening.cy - dy, x2: opening.cx + dx, y2: opening.cy + dy, ...extra
  });
}

function collinearOpeningOverlap(span, wall, tolerance) {
  if (angleDiffRad(span.angle, wall.angle) > 3 * DEG ||
      Math.abs(wallAcross(span, wall.x1, wall.y1)) > tolerance ||
      Math.abs(wallAcross(span, wall.x2, wall.y2)) > tolerance) return null;
  const [from, to] = [wallAlong(span, wall.x1, wall.y1), wallAlong(span, wall.x2, wall.y2)].sort((a, b) => a - b);
  const overlap = Math.min(span.len, to) - Math.max(0, from);
  return overlap > 1 ? { from, to, overlap } : null;
}

function wallInterval(wall, other) {
  const first = wallAlong(wall, other.x1, other.y1);
  const second = wallAlong(wall, other.x2, other.y2);
  return [Math.min(first, second), Math.max(first, second)];
}

function coLocatedWallInterval(wall, other) {
  if (angleDiffRad(wall.angle, other.angle) > 2 * DEG) return null;
  const [from, to] = wallInterval(wall, other);
  const start = Math.max(0, from), end = Math.min(wall.len, to);
  if (end - start <= 1) return null;
  // Use the common wall footprint, excluding face contact and oblique crossings.
  const limit = (wall.thicknessMm + other.thicknessMm) / 2 - 1;
  const a = wallAcross(wall, other.x1, other.y1);
  const b = wallAcross(wall, other.x2, other.y2);
  const slope = (b - a) / (wallAlong(wall, other.x2, other.y2) - wallAlong(wall, other.x1, other.y1));
  if (Math.abs(slope) < 1e-9) return Math.abs(a) < limit ? [start, end] : null;
  const intercept = a - slope * wallAlong(wall, other.x1, other.y1);
  const first = (-limit - intercept) / slope, second = (limit - intercept) / slope;
  const lo = Math.max(start, Math.min(first, second)), hi = Math.min(end, Math.max(first, second));
  return hi - lo > 1 ? [lo, hi] : null;
}

function sliceWall(wall, from, to) {
  return canonicalizeSegment({ ...wall,
    x1: round2(wall.x1 + from * wall.ux), y1: round2(wall.y1 + from * wall.uy),
    x2: round2(wall.x1 + to * wall.ux), y2: round2(wall.y1 + to * wall.uy),
    ...(from > 0 && { disallowJoinStart: true }),
    ...(to < wall.len && { disallowJoinEnd: true })
  });
}

function reconcileCurtainWalls(regularWalls, curtainWalls, bound, input, curtainThicknessMm) {
  const wallById = new Map(regularWalls.map(wall => [wall.opId, wall]));
  const reservations = new Map();
  const curtainOpenings = [];
  for (const opening of bound) {
    const host = wallById.get(opening.hostWallId);
    const at = host ? wallAlong(host, opening.xMm, opening.yMm) : 0;
    const curtainFallback = opening.category === 'curtain_wall' && input.curtainWallTypeId > 0 &&
      !opening.ambiguousSpecialtyTags && (opening.standalone || !resolveOpeningSymbolId(opening, input));
    if (curtainFallback) {
      const axis = openingAxisSpan({ ...opening, cx: opening.xMm, cy: opening.yMm, angleRad: host?.angle ?? opening.angleRad },
        { curtain: true, thicknessMm: curtainThicknessMm });
      curtainOpenings.push({ opening, axis });
      continue;
    }
    if (!host) continue;
    const half = opening.widthMm / 2;
    const margin = opening.wallSpan ? 0 : 100;
    if (!reservations.has(host)) reservations.set(host, []);
    reservations.get(host).push({ opening, lo: Math.max(0, at - half - margin), hi: Math.min(host.len, at + half + margin) });
  }

  const explicitCurtains = [];
  for (const { opening, axis } of curtainOpenings) {
    const obstructsOpening = [...reservations].some(([host, slots]) => {
      const cut = coLocatedWallInterval(host, axis);
      return cut && slots.some(({ lo, hi }) => hi > cut[0] + 0.5 && lo < cut[1] - 0.5);
    });
    if (obstructsOpening || explicitCurtains.some(curtain => coLocatedWallInterval(curtain, axis))) {
      opening.curtainConflict = true;
      continue;
    }
    explicitCurtains.push(axis);
    opening.curtainAxis = axis;
  }

  const curtains = curtainWalls.flatMap(wall => {
    let intervals = [[0, wall.len]];
    for (const explicit of explicitCurtains) {
      const cut = coLocatedWallInterval(wall, explicit);
      if (cut) intervals = subtractIntervals(intervals, ...cut);
    }
    for (const [host, slots] of reservations) {
      if (!coLocatedWallInterval(host, wall)) continue;
      for (const { lo, hi } of slots) {
        const [from, to] = wallInterval(wall, sliceWall(host, lo, hi));
        const skew = Math.abs(wall.ux * host.uy - wall.uy * host.ux) * (wall.thicknessMm + host.thicknessMm) / 2;
        intervals = subtractIntervals(intervals, from - skew, to + skew);
      }
    }
    return intervals.flatMap(([from, to]) => from === 0 && to === wall.len ? [wall] :
      to - from >= 20 ? [sliceWall(wall, from, to)] : []);
  });

  const originByFragment = new Map();
  let trimmedWallCount = 0;
  const blockers = [...curtains, ...explicitCurtains];
  const walls = regularWalls.flatMap(wall => {
    let intervals = [[0, wall.len]];
    for (const curtain of blockers) {
      const cut = coLocatedWallInterval(wall, curtain);
      if (cut) intervals = subtractIntervals(intervals, ...cut);
    }
    if (intervals.length === 1 && intervals[0][0] === 0 && intervals[0][1] === wall.len) return [wall];
    trimmedWallCount++;
    return intervals.flatMap(([from, to]) => {
      const claims = (reservations.get(wall) ?? []).filter(({ lo, hi }) => from <= lo + 0.5 && to >= hi - 0.5);
      if (to - from < 20 && !claims.length) return [];
      const fragment = sliceWall(wall, from, to);
      originByFragment.set(fragment, wall);
      for (const { opening } of claims) opening.trimmedHost = fragment;
      return [fragment];
    });
  });
  const overlapCount = walls.reduce((sum, wall) => sum +
    blockers.filter(curtain => coLocatedWallInterval(wall, curtain)).length, 0);
  return { walls, curtains, originByFragment, trimmedWallCount, overlapCount };
}

function openingHitsColumn(span, columns) {
  return columns.some(column => {
    const across = Math.abs(span.uy) * column.halfX + Math.abs(span.ux) * column.halfY;
    const along = Math.abs(span.ux) * column.halfX + Math.abs(span.uy) * column.halfY;
    const at = wallAlong(span, column.cx, column.cy);
    return Math.abs(wallAcross(span, column.cx, column.cy)) < across + span.thicknessMm / 2 &&
      Math.min(at + along, span.len) - Math.max(at - along, 0) > 50;
  });
}

function routeCurtainEntrances(openings, regularWalls, curtainWalls, columns, input) {
  if (!Number.isSafeInteger(input.curtainEntranceHostWallTypeId) || input.curtainEntranceHostWallTypeId <= 0 || !curtainWalls.length) {
    return { hosts: [], curtainWalls };
  }
  const hosts = [];
  for (const opening of openings) {
    if (opening.kind !== 'door' || !opening.tagCode || opening.ambiguousSpecialtyTags ||
        opening.category === 'fire_shutter' || !Number.isFinite(opening.heightMm) ||
        (!resolveOpeningSymbolId(opening, input) && !canSplitOpeningCombo(opening, input))) continue;
    if ([...regularWalls, ...hosts].some(wall => openingHostProjection(opening, wall))) continue;
    const span = openingAxisSpan(opening, { thicknessMm: 200, wallTypeId: input.curtainEntranceHostWallTypeId,
      layer: opening.layer, entranceHeightMm: opening.heightMm, disallowJoinStart: true, disallowJoinEnd: true });
    if (!span || input.noBridgeZones?.some(zone => pointInBox(opening.cx, opening.cy, zone)) ||
        openingHitsColumn(span, columns) || regularWalls.some(wall => collinearOpeningOverlap(span, wall, 200)) ||
        [...regularWalls, ...curtainWalls, ...hosts].some(wall => openingCrossesWall(span, span.len / 2, span.len, wall))) continue;
    const overlaps = new Map(curtainWalls.flatMap(wall => {
      const hit = collinearOpeningOverlap(span, wall, 100);
      return hit ? [[wall, hit]] : [];
    }));
    // Require a curtain run that covers the documented entrance. Parallel
    // cladding, nearby glazing and independent returns are left untouched.
    if (![...overlaps.values()].some(hit => hit.overlap >= span.len - 50)) continue;
    const host = { ...span, openingInfill: span };
    opening.wallSpan = span;
    hosts.push(host);
    curtainWalls = curtainWalls.flatMap(wall => {
      if (!overlaps.has(wall)) return [wall];
      const stations = wallInterval(wall, span);
      return [[0, Math.min(wall.len, stations[0])], [Math.max(0, stations[1]), wall.len]]
        .filter(([from, to]) => to - from >= 20)
        .map(([from, to]) => sliceWall(wall, from, to));
    });
  }
  return { hosts, curtainWalls };
}

function addOpeningInfillWalls(regularWalls, curtainWalls, openings, columns, noBridgeZones) {
  const allWalls = [...regularWalls, ...curtainWalls];
  const created = [];
  for (const opening of openings) {
    const span = opening.wallSpan;
    if (!span || !span.wallTypeId || opening.ambiguousSpecialtyTags ||
        ['curtain_wall', 'fire_shutter'].includes(opening.category) ||
        span.len + 50 < opening.widthMm || openingHitsColumn(span, columns) ||
        noBridgeZones.some(zone => pointInBox(span.cx, span.cy, zone))) continue;
    const wall = { ...span, openingInfill: span, disallowJoinStart: true, disallowJoinEnd: true };
    const center = wall.len / 2;
    if (allWalls.some(other => {
      if (openingCrossesWall(wall, center, opening.widthMm, other)) return true;
      if (angleDiffRad(wall.angle, other.angle) > OPENING_HOST_ANGLE ||
          Math.abs(wallAcross(wall, other.x1, other.y1)) > (wall.thicknessMm + other.thicknessMm) / 2 - 20 ||
          Math.abs(wallAcross(wall, other.x2, other.y2)) > (wall.thicknessMm + other.thicknessMm) / 2 - 20) return false;
      const stations = [wallAlong(wall, other.x1, other.y1), wallAlong(wall, other.x2, other.y2)].sort((a, b) => a - b);
      return Math.min(wall.len, stations[1]) - Math.max(0, stations[0]) > 80;
    })) continue;
    allWalls.push(wall);
    created.push(wall);
  }
  return created;
}

function bindOpeningsToWalls(openings, orderedWalls, curtainWalls, input) {
  const bound = [];
  const unbound = [];
  const walls = [...orderedWalls, ...curtainWalls];
  const crossingsByWall = new Map();
  for (const op of openings) {
    let best = null;
    let hasCandidate = false;
    for (let i = 0; i < orderedWalls.length; i++) {
      const w = orderedWalls[i];
      const projection = openingHostProjection(op, w);
      if (!projection) continue;
      hasCandidate = true;
      if (best && ((best.covers && !projection.covers) ||
          (best.covers === projection.covers && best.dist <= projection.dist))) continue;
      if (!crossingsByWall.has(w)) crossingsByWall.set(w, clearanceIntervals(w, walls));
      const along = openingOnHost(op, w, projection, walls, crossingsByWall.get(w));
      if (along === null) continue;
      best = { ...projection, along, wallIdx: i, wall: w };
    }
    if (best) {
      const { wall: w, along } = best;
      bound.push({ ...op, hostWallId: w.opId, hostWallIdx: best.wallIdx,
        xMm: round2(w.x1 + along * w.ux), yMm: round2(w.y1 + along * w.uy),
        cornerClearanceOk: true, hostShiftMm: round2(along - wallAlong(w, op.cx, op.cy)) });
    } else {
      const standalone = (op.category === 'fire_shutter' && input.fireShutterWallTypeId > 0) ||
        (op.category === 'curtain_wall' && input.curtainWallTypeId > 0);
      const physicalSymbol = op.source === 'LINE_SYMBOL' && Math.abs(op.symbolWidthMm - op.widthMm) <= 200;
      if (standalone && op.tagCode && !op.ambiguousSpecialtyTags && (op.wallSpan || physicalSymbol)) {
        const span = openingAxisSpan(op, { thicknessMm: 200 });
        if (!walls.some(wall => collinearOpeningOverlap(span, wall, 180) ||
            openingCrossesWall(span, span.len / 2, op.widthMm, wall))) {
          bound.push({ ...op, xMm: round2(op.cx), yMm: round2(op.cy), standalone: true, cornerClearanceOk: true });
          continue;
        }
      }
      unbound.push({ ...op, reason: hasCandidate ? 'no_collision_free_host_span' : 'no_same_orientation_host_wall_within_tolerance' });
    }
  }
  return { bound, unbound };
}

function overlappingWallLength(a, b) {
  if (angleDiffRad(a.angle, b.angle) > 2 * DEG) return 0;
  const lateralLimit = Math.max(80, (a.thicknessMm + b.thicknessMm) * 0.45);
  const from = wallAlong(a, b.x1, b.y1);
  const to = wallAlong(a, b.x2, b.y2);
  const start = Math.max(0, Math.min(from, to));
  const end = Math.min(a.len, Math.max(from, to));
  if (end - start < 0.75 * Math.min(a.len, b.len)) return 0;
  const offsetAt = station => {
    const t = (station - from) / (to - from);
    return Math.abs(wallAcross(a, b.x1 + t * (b.x2 - b.x1), b.y1 + t * (b.y2 - b.y1)));
  };
  return Math.max(offsetAt(start), offsetAt(end)) <= lateralLimit ? end - start : 0;
}

function cleanWallSegments(regularWalls, curtainWalls, columns, openings, { mixedDuplicates = false } = {}) {
  const walls = [...regularWalls, ...curtainWalls];
  const remaining = new Set(walls);
  const claims = new Map(regularWalls.map(w => [w, openings.filter(o => openingHostProjection(o, w))]));
  const preferred = walls.slice().sort((a, b) => Number(Boolean(b.structural)) - Number(Boolean(a.structural)) ||
    Number(Boolean(b.curtain)) - Number(Boolean(a.curtain)) || b.thicknessMm - a.thicknessMm || b.len - a.len);
  const canReplace = (drop, keep) => {
    const hosted = claims.get(drop) ?? [];
    if (!hosted.length) return true;
    const others = [...remaining].filter(w => w !== drop);
    const crossings = clearanceIntervals(keep, others);
    return hosted.every(opening => {
      const projection = openingHostProjection(opening, keep);
      return projection && openingOnHost(opening, keep, projection, others, crossings) !== null;
    });
  };
  let duplicateCount = 0;
  for (const [i, keep] of preferred.entries()) {
    if (!remaining.has(keep)) continue;
    for (let j = i + 1; j < preferred.length; j++) {
      const other = preferred[j];
      if (!remaining.has(other)) continue;
      if (!mixedDuplicates && Boolean(keep.curtain) !== Boolean(other.curtain)) continue;
      const overlap = overlappingWallLength(keep, other);
      const drop = overlap >= other.len * 0.75 && canReplace(other, keep) ? other :
        overlap >= keep.len * 0.75 && canReplace(keep, other) ? keep : null;
      if (!drop) continue;
      const retained = drop === keep ? other : keep;
      if (claims.get(drop)?.length) {
        claims.set(retained, [...new Set([...(claims.get(retained) ?? []), ...claims.get(drop)])]);
      }
      remaining.delete(drop);
      duplicateCount++;
      if (drop === keep) break;
    }
  }
  const survivors = [...remaining];
  let stubCount = 0;
  for (const wall of survivors) {
    if (wall.len >= 450 || claims.get(wall)?.length) continue;
    const connected = [[wall.x1, wall.y1], [wall.x2, wall.y2]].some(([x, y]) =>
      survivors.some(other => other !== wall &&
        pointToSegDist(x, y, other.x1, other.y1, other.x2, other.y2) <= 250) ||
      columns.some(c => hypot(Math.max(0, Math.abs(x - c.cx) - c.halfX),
        Math.max(0, Math.abs(y - c.cy) - c.halfY)) <= 250));
    if (connected) continue;
    remaining.delete(wall);
    stubCount++;
  }
  return { walls: regularWalls.filter(w => remaining.has(w)),
    curtainWalls: curtainWalls.filter(w => remaining.has(w)), duplicateCount, stubCount };
}

// Exact for axis-aligned centerline footprint projection only, never native Room proof.
function projectedWallRectangle(w, locationLine) {
  if (locationLine && locationLine !== 'WallCenterline') return null;
  const {x1, y1, x2, y2, thicknessMm: thickness}=w;
  if (![x1,y1,x2,y2,thickness].every(Number.isFinite) || thickness <= 0) return null;
  const eps=.02, dx=Math.abs(x2-x1),dy=Math.abs(y2-y1),h=thickness/2;
  if (dy<=eps && dx>eps) return {axis:0, b:[Math.min(x1,x2),(y1+y2)/2-h,Math.max(x1,x2),(y1+y2)/2+h]};
  if (dx<=eps && dy>eps) return {axis:1, b:[(x1+x2)/2-h,Math.min(y1,y2),(x1+x2)/2+h,Math.max(y1,y2)]};
  return null;
}
function projectedEndFaceContact(w, other, endpoint, px, py) {
  if (!w || !other) return null;
  const a=w.b,b=other.b,axis=w.axis,n=1-axis,eps=.02,station=axis===0?px:py;
  // No penetrating rectangles or corner-only contact. Positive length must lie
  // on a finite face of the other solid, not on an infinite line or parallel lining.
  const overlap=(d)=>Math.min(a[d+2],b[d+2])-Math.max(a[d],b[d]);
  if (overlap(0)>eps && overlap(1)>eps) return null;
  if (Math.min(Math.abs(station-b[axis]), Math.abs(station-b[axis+2]))>eps) return null;
  const shared=overlap(n);
  return shared>eps ? round2(shared) : null;
}
export function analyzeConnectivity(orderedWalls, columns, options={}) {
  const sealedVertices = [];
  const openEnds = [];
  const suspiciousGaps = [];
  const roomTopologyRisks = [];
  const footprints=orderedWalls.map(w=>projectedWallRectangle(w,options.locationLine));

  for (let i = 0; i < orderedWalls.length; i++) {
    const w = orderedWalls[i];
    for (const [endKey, px, py, snap] of [
      ['start', w.x1, w.y1, w.startSnap],
      ['end', w.x2, w.y2, w.endSnap]
    ]) {
      let minDist = Infinity;
      let minClear = Infinity;
      let nearestWallId = null, nearestWallIndex=-1;
      let contactCandidate=null;
      for (let j = 0; j < orderedWalls.length; j++) {
        if (i === j) continue;
        const ow = orderedWalls[j];
        const d = pointToSegDist(px, py, ow.x1, ow.y1, ow.x2, ow.y2);
        const clear = Math.max(0, d - ow.thicknessMm * 0.5);
        if (d < minDist) {
          minDist = d;
          minClear = clear;
          nearestWallId = ow.opId; nearestWallIndex=j;
        }
        if (d>5) {
          const contact=projectedEndFaceContact(footprints[i],footprints[j],endKey,px,py);
          if (contact!=null && (!contactCandidate || contact>contactCandidate.contact || (contact===contactCandidate.contact && j<contactCandidate.j))) {
            contactCandidate={j,d,contact};
          }
        }
      }
      const inCol = columns.some(c => Math.abs(px - c.cx) <= c.halfX + 120 && Math.abs(py - c.cy) <= c.halfY + 120);
      if (minDist <= 5 || inCol) {
        if (!sealedVertices.some(v => hypot(v.xMm - px, v.yMm - py) <= 5)) {
          sealedVertices.push({ xMm: round2(px), yMm: round2(py), kind: inCol ? 'column_anchor' : (snap?.kind || 'wall_join') });
        }
      } else {
        const entry = { wallId: w.opId, endpoint: endKey, xMm: round2(px), yMm: round2(py), nearestWallId, clearGapMm: round2(minClear) };
        openEnds.push(entry);
        if (minClear >= 20 && minClear <= 450) suspiciousGaps.push(entry);
        if (contactCandidate) {
          const ow=orderedWalls[contactCandidate.j];
          const inferred=w.paired===false||ow.paired===false||w.centerlineFallback===true||ow.centerlineFallback===true;
          roomTopologyRisks.push({ code:'room_topology_face_contact_axis_disconnected', wallId:w.opId, relatedWallId:ow.opId, endpoint:endKey, xMm:round2(px), yMm:round2(py), axisDistanceMm:round2(contactCandidate.d), projectedContactLengthMm:contactCandidate.contact, evidenceStatus:inferred?'unknown_inferred_wall_width':'candidate_projected_orthogonal_face', nativeFaceContactProven:false, requiresNativeRoomReview:true, joinDisallowed:options.wallDisallowJoin===true||w.len<=Math.max(450,w.thicknessMm*2.5)||(endKey==='start'?!!w.disallowJoinStart:!!w.disallowJoinEnd), cadHandles:[...new Set([...(w.handles??(w.handle?[w.handle]:[])),...(ow.handles??(ow.handle?[ow.handle]:[]))])] });
        } else if (nearestWallIndex>=0 && minClear<=.02 && (!footprints[i]||!footprints[nearestWallIndex])) {
          roomTopologyRisks.push({code:'room_topology_face_contact_axis_disconnected',wallId:w.opId,relatedWallId:nearestWallId,endpoint:endKey,xMm:round2(px),yMm:round2(py),axisDistanceMm:round2(minDist),projectedContactLengthMm:null,evidenceStatus:'unknown_nonorthogonal_or_location_line',nativeFaceContactProven:false,requiresNativeRoomReview:true});
        }
      }
    }
  }

  return {
    sealedVertexCount: sealedVertices.length,
    sealedVertices,
    openEndCount: openEnds.length,
    openEnds,
    suspiciousGapCount: suspiciousGaps.length,
    suspiciousGaps,
    roomTopologyRisks
  };
}

export function renderTopologySvg({ rawSegments = [], walls = [], columns = [], beams = [], foundations = [], floors = [], openings = [], connectivity, beamConnectivity }) {
  const xs = [];
  const ys = [];
  for (const s of rawSegments) { xs.push(s.x1, s.x2); ys.push(s.y1, s.y2); }
  for (const w of walls) { xs.push(w.x1, w.x2); ys.push(w.y1, w.y2); }
  for (const b of beams) { xs.push(b.x1, b.x2); ys.push(b.y1, b.y2); }
  for (const c of columns) { xs.push(c.cx - c.halfX, c.cx + c.halfX); ys.push(c.cy - c.halfY, c.cy + c.halfY); }
  for (const f of foundations) { xs.push(f.cx - f.halfX, f.cx + f.halfX); ys.push(f.cy - f.halfY, f.cy + f.halfY); }
  for (const fl of floors) { for (const p of fl.boundary) { xs.push(p.xMm); ys.push(p.yMm); } }
  if (xs.length === 0) return '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="400"><text x="20" y="40">No geometry</text></svg>';

  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const spanX = Math.max(1000, maxX - minX);
  const spanY = Math.max(1000, maxY - minY);
  const pad = Math.max(spanX, spanY) * 0.06;
  const W = 1200;
  const H = Math.max(500, Math.min(1200, Math.round(W * ((spanY + 2 * pad) / (spanX + 2 * pad)))));
  const scale = Math.min((W - 40) / (spanX + 2 * pad), (H - 80) / (spanY + 2 * pad));
  const sx = x => round2(20 + (x - (minX - pad)) * scale);
  const sy = y => round2(H - 50 - (y - (minY - pad)) * scale);

  const totalGaps = (connectivity?.suspiciousGapCount ?? 0) + (beamConnectivity?.suspiciousGapCount ?? 0);
  const lines = [
    `<svg xmlns="http://www.w3.org/2000/svg" width="${W}" height="${H}" viewBox="0 0 ${W} ${H}" style="background:#0f172a;font-family:system-ui,sans-serif">`,
    `<text x="20" y="24" fill="#e2e8f0" font-size="14" font-weight="600">RevitAuto 2D Arch+Struct Topology | Walls: ${walls.length} | Beams: ${beams.length} | Cols: ${columns.length} | Fndns: ${foundations.length} | Slabs: ${floors.length} | Openings: ${openings.length} | Gaps: ${totalGaps}</text>`,
    `<g stroke="#334155" stroke-width="0.8" opacity="0.55">`
  ];
  for (const s of rawSegments.slice(0, 6000)) {
    lines.push(`<line x1="${sx(s.x1)}" y1="${sy(s.y1)}" x2="${sx(s.x2)}" y2="${sy(s.y2)}"/>`);
  }
  lines.push('</g><g>');
  for (const fl of floors) {
    const pts = fl.boundary.map(p => `${sx(p.xMm)},${sy(p.yMm)}`).join(' ');
    lines.push(`<polygon points="${pts}" fill="#64748b" fill-opacity="0.14" stroke="#94a3b8" stroke-width="1" stroke-dasharray="4 3"/>`);
  }
  for (const f of foundations) {
    const x = sx(f.cx - f.halfX);
    const y = sy(f.cy + f.halfY);
    const rw = Math.max(6, round2(f.halfX * 2 * scale));
    const rh = Math.max(6, round2(f.halfY * 2 * scale));
    lines.push(`<rect x="${x}" y="${y}" width="${rw}" height="${rh}" fill="none" stroke="#fb923c" stroke-width="1.3" stroke-dasharray="4 2"/>`);
  }
  for (const w of walls) {
    const sw = Math.max(2, round2(w.thicknessMm * scale));
    const color = w.structural ? '#38bdf8' : '#60a5fa';
    lines.push(`<line x1="${sx(w.x1)}" y1="${sy(w.y1)}" x2="${sx(w.x2)}" y2="${sy(w.y2)}" stroke="${color}" stroke-width="${sw}" stroke-opacity="0.35" stroke-linecap="butt"/>`);
    lines.push(`<line x1="${sx(w.x1)}" y1="${sy(w.y1)}" x2="${sx(w.x2)}" y2="${sy(w.y2)}" stroke="#e0f2fe" stroke-width="1.3"/>`);
  }
  for (const b of beams) {
    const sw = Math.max(2.5, round2((b.widthMm || 250) * scale));
    const color = b.isPrimary ? '#c084fc' : '#e879f9';
    lines.push(`<line x1="${sx(b.x1)}" y1="${sy(b.y1)}" x2="${sx(b.x2)}" y2="${sy(b.y2)}" stroke="${color}" stroke-width="${sw}" stroke-opacity="0.32" stroke-linecap="butt"/>`);
    lines.push(`<line x1="${sx(b.x1)}" y1="${sy(b.y1)}" x2="${sx(b.x2)}" y2="${sy(b.y2)}" stroke="${color}" stroke-width="1.6" stroke-dasharray="${b.isPrimary ? '' : '6 3'}"/>`);
  }
  lines.push('</g><g>');
  for (const c of columns) {
    const x = sx(c.cx - c.halfX);
    const y = sy(c.cy + c.halfY);
    const rw = Math.max(4, round2(c.halfX * 2 * scale));
    const rh = Math.max(4, round2(c.halfY * 2 * scale));
    lines.push(`<rect x="${x}" y="${y}" width="${rw}" height="${rh}" fill="#f59e0b" fill-opacity="0.7" stroke="#fef3c7" stroke-width="1"/>`);
  }
  for (const o of openings) {
    const color = o.kind === 'door' ? '#22d3ee' : '#a78bfa';
    lines.push(`<circle cx="${sx(o.xMm ?? o.cx)}" cy="${sy(o.yMm ?? o.cy)}" r="4.5" fill="${color}" stroke="#0f172a" stroke-width="1"/>`);
  }
  for (const v of (connectivity?.sealedVertices || [])) {
    lines.push(`<circle cx="${sx(v.xMm)}" cy="${sy(v.yMm)}" r="3.2" fill="#22c55e"/>`);
  }
  for (const v of (beamConnectivity?.sealedVertices || [])) {
    lines.push(`<circle cx="${sx(v.xMm)}" cy="${sy(v.yMm)}" r="3.2" fill="#4ade80"/>`);
  }
  for (const g of [...(connectivity?.suspiciousGaps || []), ...(beamConnectivity?.suspiciousGaps || [])]) {
    lines.push(`<circle cx="${sx(g.xMm)}" cy="${sy(g.yMm)}" r="7" fill="none" stroke="#ef4444" stroke-width="2.2"/>`);
    lines.push(`<text x="${sx(g.xMm) + 9}" y="${sy(g.yMm) + 4}" fill="#fca5a5" font-size="11">${escapeSvgText(g.wallId || g.beamId)}:${g.clearGapMm}mm</text>`);
  }
  lines.push('</g>');
  lines.push(`<text x="20" y="${H - 14}" fill="#94a3b8" font-size="12">Legend: Blue=Walls | Purple=Beams (dashed=Secondary) | Amber=Columns | Orange=Foundations | Slate=Slabs | Green=Sealed | Red=Gap</text>`);
  lines.push('</svg>');
  return lines.join('\n');
}

export function buildComponentTable(orderedWalls, columns, boundOpenings, orderedBeams = [], foundations = [], floors = []) {
  const rows = [];
  for (const w of orderedWalls) {
    rows.push({
      id: w.opId,
      category: 'OST_Walls',
      type: w.wallTypeName,
      wallTypeId: w.wallTypeId,
      thicknessMm: w.thicknessMm,
      lengthMm: w.len,
      structural: w.structural,
      disallowJoinStart: w.disallowJoinStart,
      disallowJoinEnd: w.disallowJoinEnd,
      start: `${w.x1},${w.y1}`,
      end: `${w.x2},${w.y2}`
    });
  }
  for (const c of columns) {
    rows.push({
      id: c.opId,
      category: 'OST_StructuralColumns',
      type: `${c.widthMm}x${c.depthMm}`,
      widthMm: c.widthMm,
      depthMm: c.depthMm,
      center: `${c.cx},${c.cy}`,
      rotationDegrees: c.rotationDegrees
    });
  }
  for (const b of orderedBeams) {
    rows.push({
      id: b.opId,
      category: 'OST_StructuralFraming',
      type: b.beamTypeName || `Beam_${b.widthMm}mm`,
      symbolId: b.symbolId,
      widthMm: b.widthMm,
      lengthMm: b.len,
      isPrimary: b.isPrimary,
      elevationMm: b.elevationMm,
      start: `${b.x1},${b.y1}`,
      end: `${b.x2},${b.y2}`
    });
  }
  for (const f of foundations) {
    rows.push({
      id: f.opId,
      category: 'OST_StructuralFoundation',
      type: `${f.widthMm}x${f.depthMm}`,
      widthMm: f.widthMm,
      depthMm: f.depthMm,
      center: `${f.cx},${f.cy}`,
      elevationMm: f.elevationMm
    });
  }
  for (const fl of floors) {
    rows.push({
      id: fl.opId,
      category: 'OST_Floors',
      type: fl.layer || 'Slab',
      areaM2: fl.areaM2,
      vertexCount: fl.boundary.length
    });
  }
  for (const o of boundOpenings) {
    rows.push({
      id: o.opId,
      category: o.kind === 'door' ? 'OST_Doors' : 'OST_Windows',
      type: o.blockName || `${o.kind}_${o.widthMm}`,
      tagCode: o.tagCode || null,
      sillHeightMm: o.sillHeightMm ?? 0,
      hostShiftMm: o.hostShiftMm,
      widthMm: o.widthMm,
      hostWallId: o.hostWallId,
      position: `${o.xMm},${o.yMm}`,
      cornerClearanceOk: o.cornerClearanceOk
    });
  }
  const csvHeader = 'id,category,type,sizeOrThicknessMm,lengthMm,hostOrLocation,notes';
  const csvRows = [csvHeader];
  for (const r of rows) {
    if (r.category === 'OST_Walls') {
      csvRows.push([r.id, r.category, r.type, r.thicknessMm, r.lengthMm, `(${r.start})->(${r.end})`, `disStart=${r.disallowJoinStart};disEnd=${r.disallowJoinEnd}`].map(spreadsheetCsvCell).join(','));
    } else if (r.category === 'OST_StructuralColumns') {
      csvRows.push([r.id, r.category, r.type, `${r.widthMm}x${r.depthMm}`, '', `(${r.center})`, `rot=${r.rotationDegrees}`].map(spreadsheetCsvCell).join(','));
    } else if (r.category === 'OST_StructuralFraming') {
      csvRows.push([r.id, r.category, r.type, r.widthMm, r.lengthMm, `(${r.start})->(${r.end})@z=${r.elevationMm}`, `primary=${r.isPrimary}`].map(spreadsheetCsvCell).join(','));
    } else if (r.category === 'OST_StructuralFoundation') {
      csvRows.push([r.id, r.category, r.type, `${r.widthMm}x${r.depthMm}`, '', `(${r.center})@z=${r.elevationMm}`, ''].map(spreadsheetCsvCell).join(','));
    } else if (r.category === 'OST_Floors') {
      csvRows.push([r.id, r.category, r.type, `${r.areaM2}m2`, '', `vertices=${r.vertexCount}`, ''].map(spreadsheetCsvCell).join(','));
    } else {
      csvRows.push([r.id, r.category, r.type, r.widthMm, '', `host=${r.hostWallId}@(${r.position})`, `clearanceOk=${r.cornerClearanceOk}`].map(spreadsheetCsvCell).join(','));
    }
  }
  return { rows, csv: csvRows.join('\n') };
}

// Native preflight represents a full circle either as CIRCLE or as two
// same-sense semicircular arcs. A two-point chord alone is not a pile.
export function circularPileDiameterPoints(prim) {
  const t = prim.t || prim.type;
  if (t === 'CIRCLE' && Array.isArray(prim.p) && prim.p.slice(0,2).every(Number.isFinite) &&
      prim.p.length >= 2 && Number.isFinite(prim.r) && prim.r > 0) {
    const [x,y] = prim.p;
    return [[x-prim.r,y],[x+prim.r,y]];
  }
  if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && prim.c === true &&
      Array.isArray(prim.pts) && prim.pts.length === 2 && Array.isArray(prim.b) && prim.b.length === 2 &&
      Math.abs(prim.b[0]) === 1 && prim.b[0] === prim.b[1] && Number.isFinite(prim.b[0]) &&
      prim.pts.every(p => Array.isArray(p) && Number.isFinite(p[0]) && Number.isFinite(p[1]))) return prim.pts;
  return null;
}

function extractCircularPiles(primitives, pileLayers, xform, crop, { minDiameterMm = 300, maxDiameterMm = 2500 } = {}) {
  if (!pileLayers || pileLayers.length === 0) return [];
  const piles = [];
  for (const prim of primitives) {
    const layer = prim.l || prim.layer || '0';
    if (!matchLayer(layer, pileLayers)) continue;
    const diameterPoints = circularPileDiameterPoints(prim);
    if (!diameterPoints) continue;
    const [a, b] = diameterPoints.map(xform);
    const cx = (a.x + b.x) / 2, cy = (a.y + b.y) / 2;
    const diam = Math.round(hypot(a.x - b.x, a.y - b.y));
    if (!Number.isFinite(diam) || diam < minDiameterMm || diam > maxDiameterMm) continue;
    if (crop && !pointInBox(cx, cy, crop)) continue;
    if (!piles.some(p => hypot(p.cx - cx, p.cy - cy) <= 80)) {
      piles.push({ cx: round2(cx), cy: round2(cy), diameterMm: diam, layer, handle: prim.h || null,
        ...(typeof prim.fb === 'string' ? { sourceBlock: prim.fb } : {}) });
    }
  }
  return piles;
}

function mappedFamilySymbols(sizeCounts, explicitMap, fallbackSymbolId) {
  const symbols = new Map();
  for (const size of sizeCounts.keys()) {
    const id = explicitMap?.[size] ?? (sizeCounts.size === 1 ? fallbackSymbolId : undefined);
    if (Number.isSafeInteger(id) && id > 0) symbols.set(size, id);
  }
  return symbols;
}

function foundationContainsColumn(foundation, column) {
  const angle = foundation.rotationDegrees * DEG;
  const cos = Math.cos(angle);
  const sin = Math.sin(angle);
  const dx = column.cx - foundation.cx;
  const dy = column.cy - foundation.cy;
  const widthOffset = dx * cos + dy * sin;
  const depthOffset = -dx * sin + dy * cos;
  return Math.abs(widthOffset) <= foundation.widthMm / 2 + 1 &&
    Math.abs(depthOffset) <= foundation.depthMm / 2 + 1;
}

function railingPairOffset(a, b, minGapMm, maxGapMm) {
  if (angleDiffRad(a.angle, b.angle) > 3 * DEG || Math.abs(a.len - b.len) > 250) return Infinity;
  const offset1 = (b.y1 - a.y1) * a.ux - (b.x1 - a.x1) * a.uy;
  const offset2 = (b.y2 - a.y1) * a.ux - (b.x2 - a.x1) * a.uy;
  const gap = Math.abs((offset1 + offset2) / 2);
  if (gap < minGapMm - 1e-6 || gap > maxGapMm + 1e-6 || offset1 * offset2 <= 0) return Infinity;
  const p1 = (b.x1 - a.x1) * a.ux + (b.y1 - a.y1) * a.uy;
  const p2 = (b.x2 - a.x1) * a.ux + (b.y2 - a.y1) * a.uy;
  const overlap = Math.min(a.len, Math.max(p1, p2)) - Math.max(0, Math.min(p1, p2));
  return overlap >= Math.min(a.len, b.len) * 0.6 ? gap : Infinity;
}

function collapseDoubleLineRailingSegments(segments, minGapMm = 10, maxGapMm = 180) {
  const used = new Set();
  const collapsed = [];
  for (let i = 0; i < segments.length; i++) {
    if (used.has(i)) continue;
    const a = segments[i];
    let bestJ = -1;
    let bestPerp = Infinity;
    for (let j = i + 1; j < segments.length; j++) {
      if (used.has(j)) continue;
      const b = segments[j];
      const perp = railingPairOffset(a, b, minGapMm, maxGapMm);
      if (perp < bestPerp) {
        bestPerp = perp;
        bestJ = j;
      }
    }
    if (bestJ >= 0) {
      used.add(i);
      used.add(bestJ);
      const b = segments[bestJ];
      const { ux, uy } = a;
      const nx = -uy;
      const ny = ux;
      const sOff = ((b.x1 + b.x2 - 2 * a.x1) * nx + (b.y1 + b.y2 - 2 * a.y1) * ny) * 0.25;
      const p1 = (b.x1 - a.x1) * ux + (b.y1 - a.y1) * uy;
      const p2 = (b.x2 - a.x1) * ux + (b.y2 - a.y1) * uy;
      const tStart = Math.max(0, Math.min(p1, p2));
      const tEnd = Math.min(a.len, Math.max(p1, p2));
      const cx1 = a.x1 + ux * tStart + nx * sOff;
      const cy1 = a.y1 + uy * tStart + ny * sOff;
      const cx2 = a.x1 + ux * tEnd + nx * sOff;
      const cy2 = a.y1 + uy * tEnd + ny * sOff;
      const c = canonicalizeSegment({ x1: cx1, y1: cy1, x2: cx2, y2: cy2, layer: a.layer });
      if (c && c.len >= 50) collapsed.push(c);
    } else {
      used.add(i);
      collapsed.push(a);
    }
  }
  return collapsed;
}

function simplifyPolylinePoints(points) {
  if (points.length <= 2) return points;
  const out = [points[0]];
  for (let i = 1; i < points.length - 1; i++) {
    const prev = out[out.length - 1];
    const curr = points[i];
    const next = points[i + 1];
    if (hypot(curr.xMm - prev.xMm, curr.yMm - prev.yMm) < 5) continue;
    const a1 = normAngleRad(Math.atan2(curr.yMm - prev.yMm, curr.xMm - prev.xMm));
    const a2 = normAngleRad(Math.atan2(next.yMm - curr.yMm, next.xMm - curr.xMm));
    if (angleDiffRad(a1, a2) <= (1.0 * Math.PI) / 180) {
      const dot = (curr.xMm - prev.xMm) * (next.xMm - curr.xMm) + (curr.yMm - prev.yMm) * (next.yMm - curr.yMm);
      if (dot > 0) continue;
    }
    out.push(curr);
  }
  const last = points[points.length - 1];
  if (hypot(last.xMm - out[out.length - 1].xMm, last.yMm - out[out.length - 1].yMm) >= 5) {
    out.push(last);
  }
  return out;
}

function chainRailingSegments(segments, snapTolMm = 30) {
  const remaining = segments.map((s, idx) => ({
    idx,
    layer: s.layer,
    a: { xMm: round2(s.x1), yMm: round2(s.y1) },
    b: { xMm: round2(s.x2), yMm: round2(s.y2) }
  }));
  const used = new Set();
  const chains = [];

  const degreeOf = (pt, selfIdx) => {
    let deg = 0;
    for (const s of remaining) {
      if (s.idx === selfIdx || used.has(s.idx)) continue;
      if (hypot(s.a.xMm - pt.xMm, s.a.yMm - pt.yMm) <= snapTolMm || hypot(s.b.xMm - pt.xMm, s.b.yMm - pt.yMm) <= snapTolMm) deg++;
    }
    return deg;
  };

  const findNext = (tip) => {
    let best = null;
    let bestDist = snapTolMm + 1;
    for (const s of remaining) {
      if (used.has(s.idx)) continue;
      const dA = hypot(s.a.xMm - tip.xMm, s.a.yMm - tip.yMm);
      if (dA <= snapTolMm && dA < bestDist) {
        bestDist = dA;
        best = { seg: s, reversed: false };
      }
      const dB = hypot(s.b.xMm - tip.xMm, s.b.yMm - tip.yMm);
      if (dB <= snapTolMm && dB < bestDist) {
        bestDist = dB;
        best = { seg: s, reversed: true };
      }
    }
    return best;
  };

  // Prefer starting from open degree-0 endpoints first, then closed loops.
  const orderedStarts = [...remaining].sort((u, v) => {
    const du = Math.min(degreeOf(u.a, u.idx), degreeOf(u.b, u.idx));
    const dv = Math.min(degreeOf(v.a, v.idx), degreeOf(v.b, v.idx));
    return du - dv;
  });

  for (const seed of orderedStarts) {
    if (used.has(seed.idx)) continue;
    used.add(seed.idx);
    const pts = [seed.a, seed.b];
    // Extend forward
    while (pts.length < 120) {
      const next = findNext(pts[pts.length - 1]);
      if (!next) break;
      used.add(next.seg.idx);
      const joinPt = next.reversed ? next.seg.b : next.seg.a;
      const farPt = next.reversed ? next.seg.a : next.seg.b;
      pts[pts.length - 1] = {
        xMm: round2((pts[pts.length - 1].xMm + joinPt.xMm) * 0.5),
        yMm: round2((pts[pts.length - 1].yMm + joinPt.yMm) * 0.5)
      };
      pts.push(farPt);
    }
    // Extend backward
    while (pts.length < 120) {
      const prev = findNext(pts[0]);
      if (!prev) break;
      used.add(prev.seg.idx);
      const joinPt = prev.reversed ? prev.seg.b : prev.seg.a;
      const farPt = prev.reversed ? prev.seg.a : prev.seg.b;
      pts[0] = {
        xMm: round2((pts[0].xMm + joinPt.xMm) * 0.5),
        yMm: round2((pts[0].yMm + joinPt.yMm) * 0.5)
      };
      pts.unshift(farPt);
    }
    const simplified = simplifyPolylinePoints(pts);
    if (simplified.length >= 2) chains.push({ layer: seed.layer, points: simplified });
  }
  return chains;
}

function treadArrays(segments, continuous) {
  const angleStep = 5 * DEG;
  const buckets = Array.from({ length: 36 }, () => []);
  for (const s of segments) {
    if (!continuous.has(s) && s.len >= 350 && s.len <= 6000) buckets[Math.floor(s.angle / angleStep)].push(s);
  }
  const treads = new Set();
  const arrays = [];
  for (const [index, bucket] of buckets.entries()) {
    if (!bucket.length) continue;
    const angle = bucket[0].angle;
    const ux = Math.cos(angle);
    const uy = Math.sin(angle);
    const along = (x, y) => x * ux + y * uy;
    const across = (x, y) => y * ux - x * uy;
    const seeds = new Set(bucket);
    const rows = [buckets[(index + 35) % 36], bucket, buckets[(index + 1) % 36]].flat().map(s => {
      const first = along(s.x1, s.y1);
      const last = along(s.x2, s.y2);
      return { s, start: Math.min(first, last), end: Math.max(first, last),
        offset: across((s.x1 + s.x2) / 2, (s.y1 + s.y2) / 2) };
    }).sort((a, b) => a.offset - b.offset || a.start - b.start || a.end - b.end);
    // A close pair below the minimum step spacing is strong guardrail evidence.
    const closePairs = new Set();
    for (const [i, first] of rows.entries()) {
      for (let j = i + 1; j < rows.length && rows[j].offset - first.offset < 220; j++) {
        const second = rows[j];
        if (railingPairOffset(first.s, second.s, 20, 140 - 1e-4) < Infinity) {
          closePairs.add(first.s);
          closePairs.add(second.s);
        }
      }
    }
    const overlaps = (a, b) => Math.min(a.end, b.end) - Math.max(a.start, b.start) >=
      0.45 * Math.min(a.end - a.start, b.end - b.start);
    // Each length admits a range of cluster medians under the 300 mm / 30% rule.
    const medianRange = length => [Math.min(length - 300, length / 1.3), Math.max(length + 300, length / 0.7)];
    const record = run => {
      if (run.length < 3 || run.every(({ s }) => treads.has(s))) return;
      const lengths = run.map(({ s }) => s.len).sort((a, b) => a - b);
      const median = (lengths[Math.floor((lengths.length - 1) / 2)] + lengths[Math.floor(lengths.length / 2)]) / 2;
      if (lengths.some(length => Math.abs(length - median) > Math.max(300, 0.3 * median))) return;
      const members = run.map(({ s }) => s);
      for (const s of members) treads.add(s);
      const offsets = members.flatMap(s => [across(s.x1, s.y1), across(s.x2, s.y2)]);
      const minAlong = Math.min(...run.map(row => row.start));
      const maxAlong = Math.max(...run.map(row => row.end));
      const minAcross = Math.min(...offsets);
      const maxAcross = Math.max(...offsets);
      arrays.push({ members, contains(x, y, margin = 0) {
        const u = along(x, y);
        const v = across(x, y);
        return u >= minAlong - margin && u <= maxAlong + margin &&
          v >= minAcross - margin && v <= maxAcross + margin;
      } });
    };
    for (const [i, seed] of rows.entries()) {
      if (!seeds.has(seed.s) || closePairs.has(seed.s) || treads.has(seed.s)) continue;
      const runs = [[seed]];
      let last = seed;
      let standardGaps = 0;
      let [minMedian, maxMedian] = medianRange(seed.s.len);
      let minAngle = 0;
      let maxAngle = 0;
      for (let j = i + 1; j < rows.length; j++) {
        const next = rows[j];
        const gap = next.offset - last.offset;
        if (gap > 900 + 1e-6) break;
        if (gap < 140 - 1e-6 || closePairs.has(next.s) || !overlaps(seed, next) || !overlaps(last, next)) continue;
        const [low, high] = medianRange(next.s.len);
        const angleOffset = (next.s.angle - seed.s.angle + 1.5 * Math.PI) % Math.PI - Math.PI / 2;
        if (high < minMedian || low > maxMedian ||
            Math.max(maxAngle, angleOffset) - Math.min(minAngle, angleOffset) > angleStep + 1e-9) continue;
        if (gap > 450 + 1e-6) {
          if (runs.length > 1 && runs.at(-1).length === 1) break;
          runs.push([]);
        } else {
          standardGaps++;
        }
        minMedian = Math.max(minMedian, low);
        maxMedian = Math.min(maxMedian, high);
        minAngle = Math.min(minAngle, angleOffset);
        maxAngle = Math.max(maxAngle, angleOffset);
        runs.at(-1).push(next);
        last = next;
      }
      if (standardGaps >= 3) record(runs.flat());
      else runs.forEach(record);
    }
  }
  return { treads, arrays };
}

function filterRailingDrafting(segments, options, diagnostics) {
  const connected = (a, b) => [[a.x1, a.y1], [a.x2, a.y2]].some(([x, y]) =>
    Math.min(hypot(x - b.x1, y - b.y1), hypot(x - b.x2, y - b.y2)) <= (options.chainToleranceMm ?? 30));
  const continuous = new Set(segments.filter(s => s.longPolyline));
  const visited = new Set();
  for (const seed of segments) {
    if (visited.has(seed)) continue;
    const run = [seed];
    visited.add(seed);
    for (const s of run) {
      for (const other of segments) {
        if (visited.has(other) || angleDiffRad(s.angle, other.angle) > 2 * DEG || !connected(s, other)) continue;
        run.push(other);
        visited.add(other);
      }
    }
    if (run.length >= 3 && run.reduce((length, s) => length + s.len, 0) > 5000) {
      for (const s of run) continuous.add(s);
    }
  }
  const { treads, arrays } = treadArrays(segments, continuous);
  diagnostics.filteredTreadSegments = treads.size;
  diagnostics.treadArrays = arrays.map(array => {
    const xs = array.members.flatMap(m => [m.x1, m.x2]);
    const ys = array.members.flatMap(m => [m.y1, m.y2]);
    const minX = round2(Math.min(...xs)), maxX = round2(Math.max(...xs));
    const minY = round2(Math.min(...ys)), maxY = round2(Math.max(...ys));
    const meanLen = round2(array.members.reduce((sum, m) => sum + m.len, 0) / Math.max(1, array.members.length));
    return {
      stepCount: array.members.length,
      treadWidthMm: meanLen,
      bbox: { minX, minY, maxX, maxY },
      centroid: { xMm: round2((minX + maxX) / 2), yMm: round2((minY + maxY) / 2) },
      orientationRad: round2(array.members[0]?.angle ?? 0)
    };
  });
  const remaining = segments.filter(s => !treads.has(s));
  const paired = s => remaining.some(other => other !== s && railingPairOffset(s, other, 20, 180) < Infinity);
  const afterArrows = remaining.filter(s => {
    if (s.len > 5000) return true;
    const x = (s.x1 + s.x2) / 2;
    const y = (s.y1 + s.y2) / 2;
    let hasPair;
    const isDrafting = arrays.some(array => {
      // A perimeter rail can meet the ends of the treads without crossing the flight.
      const isPerimeter = () => !array.contains(x, y, -1e-6) && (continuous.has(s) || (hasPair ??= paired(s)));
      let intersections = 0;
      for (const tread of array.members) {
        const hit = intersectLines2D(s, tread);
        if (!hit || hit.t < 0 || hit.t > 1 || hit.u < 0 || hit.u > 1) continue;
        if ((hit.u <= 1e-9 || hit.u >= 1 - 1e-9) && isPerimeter()) continue;
        if (++intersections === 2) return true;
      }
      if (isPerimeter()) return false;
      if (array.contains(x, y, 150)) return true;
      const insideMargin = edge => array.contains(edge.x1, edge.y1, 250) && array.contains(edge.x2, edge.y2, 250);
      if (s.len > 1800 || !insideMargin(s)) return false;
      const neighbors = remaining.filter(other => other !== s && connected(s, other));
      if (neighbors.length !== 1) return false;
      const [neighbor] = neighbors;
      return s.len + neighbor.len <= 1800 && insideMargin(neighbor) && !continuous.has(neighbor) && !paired(neighbor) &&
        !remaining.some(other => other !== s && other !== neighbor && connected(neighbor, other));
    });
    if (isDrafting) diagnostics.filteredArrowSegments++;
    return !isDrafting;
  });
  if (!Array.isArray(options.stairBBoxes) || !options.stairBBoxes.length) return afterArrows;
  const strictlyInside = (x, y, box) => x > box.minX + 100 && x < box.maxX - 100 &&
    y > box.minY + 100 && y < box.maxY - 100;
  return afterArrows.filter(s => {
    const isolatedInterior = s.len <= 5000 && options.stairBBoxes.some(box => box &&
      strictlyInside(s.x1, s.y1, box) && strictlyInside(s.x2, s.y2, box)) &&
      !afterArrows.some(other => other !== s && connected(s, other)) && !paired(s);
    if (isolatedInterior) diagnostics.filteredStairInteriorSegments++;
    return !isolatedInterior;
  });
}

function extractRailingPaths(primitives, railingLayers, xform, crop, options = {}) {
  const diagnostics = { filteredTreadSegments: 0, filteredArrowSegments: 0, filteredStairInteriorSegments: 0 };
  if (!railingLayers || railingLayers.length === 0) return { paths: [], diagnostics };
  const minLengthMm = options.minLengthMm ?? 300;
  const collapseDoubleLines = options.collapseDoubleLineRailings !== false;
  const chainSegments = options.chainRailingSegments !== false;
  const rawSegs = [];
  const pushSeg = (a, b, layer, longPolyline = false) => {
    if (!segmentInCrop(a.x, a.y, b.x, b.y, crop)) return;
    const c = canonicalizeSegment({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, layer, longPolyline });
    if (c && c.len >= 100) rawSegs.push(c);
  };
  for (const prim of primitives) {
    const t = prim.t || prim.type;
    const layer = prim.l || prim.layer || '0';
    if (!matchLayer(layer, railingLayers)) continue;
    if (t === 'LINE' && Array.isArray(prim.p1) && Array.isArray(prim.p2)) {
      pushSeg(xform(prim.p1), xform(prim.p2), layer);
    } else if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(prim.pts) && prim.pts.length >= 2) {
      const pts = prim.pts.map(xform);
      const closed = prim.c === true || prim.closed === true;
      const count = closed ? pts.length : pts.length - 1;
      let length = 0;
      for (let i = 0; i < count; i++) {
        const next = pts[(i + 1) % pts.length];
        length += hypot(pts[i].x - next.x, pts[i].y - next.y);
      }
      for (let i = 0; i < count; i++) pushSeg(pts[i], pts[(i + 1) % pts.length], layer, length > 5000);
    }
  }
  const deduped = [];
  const seen = new Set();
  for (const s of rawSegs) {
    const key = `${Math.round(s.x1)}:${Math.round(s.y1)}:${Math.round(s.x2)}:${Math.round(s.y2)}`;
    if (!seen.has(key)) { seen.add(key); deduped.push(s); }
  }
  deduped.sort((a, b) => a.x1 - b.x1 || a.y1 - b.y1 || a.x2 - b.x2 || a.y2 - b.y2);
  const filtered = options.filterStairTreadsAndArrows === false ? deduped : filterRailingDrafting(deduped, options, diagnostics);
  const working = collapseDoubleLines ? collapseDoubleLineRailingSegments(filtered) : filtered;
  const chains = chainSegments
    ? chainRailingSegments(working, options.chainToleranceMm ?? 30)
    : working.map(s => ({ layer: s.layer, points: [{ xMm: round2(s.x1), yMm: round2(s.y1) }, { xMm: round2(s.x2), yMm: round2(s.y2) }] }));

  const paths = chains.filter(ch => {
    let totalLen = 0;
    for (let i = 0; i < ch.points.length - 1; i++) {
      totalLen += hypot(ch.points[i + 1].xMm - ch.points[i].xMm, ch.points[i + 1].yMm - ch.points[i].yMm);
    }
    return totalLen >= minLengthMm;
  });
  return { paths, diagnostics };
}

export function unsupportedRailingPaths(paths, profiles, boundaryWalls) {
  const rejected = new Set();
  if (!paths.length) return rejected;
  const decks = profiles.length ? profiles : extractPlanarOuterContours(boundaryWalls).contours;
  const covers = (deck, x, y) => pointInPolygon2D(x, y, deck.boundary) &&
    !(deck.innerLoops ?? deck.innerHoles ?? []).some(loop => pointInPolygon2D(x, y, loop));
  const elevation = (deck, point = deck.boundary[0]) => (point.zMm ?? 0) + (deck.offsetMm ?? 0);
  const edges = decks.flatMap(deck => [deck.boundary, ...(deck.innerLoops ?? deck.innerHoles ?? [])]
    .flatMap(loop => loop.map((a, i) => {
      const b = loop[(i + 1) % loop.length];
      const dx = b.xMm - a.xMm, dy = b.yMm - a.yMm;
      return { a, b, dx, dy, len: hypot(dx, dy), elevationMm: elevation(deck, a) };
    }))).filter(edge => edge.len > 0);
  if (!edges.length) return rejected;

  const edgeBandMm = 600;
  const minDirectionCos = Math.cos(10 * DEG);
  const onExposedEdge = ({ a, b, dx, dy, len, elevationMm }, x, y) => {
    if (pointToSegDist(x, y, a.xMm, a.yMm, b.xMm, b.yMm) > edgeBandMm) return false;
    if (decks.length === 1) return true;
    // A seam with deck coverage on both sides at the same elevation has no drop.
    const probeMm = 25;
    const inset = Math.min(0.5, probeMm / len);
    const t = Math.max(inset, Math.min(1 - inset, ((x - a.xMm) * dx + (y - a.yMm) * dy) / (len * len)));
    const edgeX = a.xMm + t * dx, edgeY = a.yMm + t * dy;
    const normalX = -dy / len * probeMm, normalY = dx / len * probeMm;
    const atDeckElevation = deck => Math.abs(elevation(deck) - elevationMm) <= 5;
    const coversSide = sign => decks.some(deck => atDeckElevation(deck) &&
      covers(deck, edgeX + sign * normalX, edgeY + sign * normalY));
    return !coversSide(1) || !coversSide(-1);
  };
  for (const path of paths) {
    let length = 0;
    let supported = 0;
    for (let i = 1; i < path.length; i++) {
      const [a, b] = [path[i - 1], path[i]];
      const dx = b.xMm - a.xMm, dy = b.yMm - a.yMm;
      const len = hypot(dx, dy);
      length += len;
      const parallel = edges.filter(edge =>
        Math.abs(dx * edge.dx + dy * edge.dy) >= minDirectionCos * len * edge.len);
      // Check along the run so a tread that merely crosses the edge band cannot qualify.
      const stations = Math.ceil(len / (edgeBandMm / 3));
      for (let station = 0; station < stations; station++) {
        const at = (station + 0.5) / stations;
        const x = a.xMm + dx * at, y = a.yMm + dy * at;
        if (parallel.some(edge => onExposedEdge(edge, x, y))) {
          supported += len / stations;
        }
      }
    }
    if (supported >= length * 0.75) continue;
    // Long chained runs can follow stair flights or extend past a partial sketch.
    // Keep an isolated long line as well if the closed profiles do not enclose it.
    if (length > 5000) {
      const [a, b] = path;
      if (path.length > 2 || !decks.some(deck => covers(deck, (a.xMm + b.xMm) / 2, (a.yMm + b.yMm) / 2))) continue;
    }
    rejected.add(path);
  }
  return rejected;
}

function isSimpleRailingPath(pts) {
  if (!Array.isArray(pts) || pts.length < 2 || pts.length > 128) return false;
  const eps = 5.0;
  const samePt = (a, b) => Math.hypot(a.xMm - b.xMm, a.yMm - b.yMm) <= eps;
  const isClosed = pts.length >= 4 && samePt(pts[0], pts[pts.length - 1]);
  for (let i = 0; i < pts.length - 1; i++) {
    if (Math.hypot(pts[i + 1].xMm - pts[i].xMm, pts[i + 1].yMm - pts[i].yMm) < 20) return false;
  }
  // Reject vertex degree > 2 (any duplicate vertex other than exact closing start==end)
  for (let i = 0; i < pts.length; i++) {
    for (let j = i + 1; j < pts.length; j++) {
      if (isClosed && i === 0 && j === pts.length - 1) continue;
      if (samePt(pts[i], pts[j])) return false;
    }
  }
  // Reject sharp foldbacks (near-180 deg reversal)
  const segCount = pts.length - 1;
  for (let i = 0; i < segCount - 1; i++) {
    const ax = pts[i + 1].xMm - pts[i].xMm, ay = pts[i + 1].yMm - pts[i].yMm;
    const bx = pts[i + 2].xMm - pts[i + 1].xMm, by = pts[i + 2].yMm - pts[i + 1].yMm;
    const cos = (ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by));
    if (cos < -0.95) return false;
  }
  if (isClosed) {
    const ax = pts[segCount].xMm - pts[segCount - 1].xMm, ay = pts[segCount].yMm - pts[segCount - 1].yMm;
    const bx = pts[1].xMm - pts[0].xMm, by = pts[1].yMm - pts[0].yMm;
    if ((ax * bx + ay * by) / (Math.hypot(ax, ay) * Math.hypot(bx, by)) < -0.95) return false;
  }
  // Reject non-adjacent segment intersections (including T-junctions)
  const orient = (p, q, r) => (q.xMm - p.xMm) * (r.yMm - p.yMm) - (q.yMm - p.yMm) * (r.xMm - p.xMm);
  const onSeg = (p, q, r) => q.xMm <= Math.max(p.xMm, r.xMm) + eps && q.xMm >= Math.min(p.xMm, r.xMm) - eps &&
    q.yMm <= Math.max(p.yMm, r.yMm) + eps && q.yMm >= Math.min(p.yMm, r.yMm) - eps;
  const segsTouch = (a, b, c, d) => {
    const o1 = orient(a, b, c), o2 = orient(a, b, d), o3 = orient(c, d, a), o4 = orient(c, d, b);
    const tol = 1e-3;
    if (((o1 > tol && o2 < -tol) || (o1 < -tol && o2 > tol)) && ((o3 > tol && o4 < -tol) || (o3 < -tol && o4 > tol))) return true;
    if (Math.abs(o1) <= tol && onSeg(a, c, b)) return true;
    if (Math.abs(o2) <= tol && onSeg(a, d, b)) return true;
    if (Math.abs(o3) <= tol && onSeg(c, a, d)) return true;
    if (Math.abs(o4) <= tol && onSeg(c, b, d)) return true;
    return false;
  };
  for (let i = 0; i < segCount; i++) {
    for (let j = i + 2; j < segCount; j++) {
      if (isClosed && i === 0 && j === segCount - 1) continue;
      if (segsTouch(pts[i], pts[i + 1], pts[j], pts[j + 1])) return false;
    }
  }
  return true;
}

export function healWallGeometryGapsAndColumnBoxes(walls, columns = [], boundOpenings = [], options = {}) {
  const maxSnapMm = Number.isFinite(options.maxSnapMm) ? options.maxSnapMm : 300;
  const floatingHostSnapMm = Number.isFinite(options.floatingHostSnapMm) ? options.floatingHostSnapMm : 600;
  const maxColumnBoxEdgeMm = Number.isFinite(options.maxColumnBoxEdgeMm) ? options.maxColumnBoxEdgeMm : 1500;
  const hostedIds = new Set(boundOpenings.map(o => o.hostWallId).filter(Boolean));
  const stats = {
    prunedColumnBoxWallCount: 0,
    snappedWallEndpointCount: 0,
    snappedWallColumnEndpointCount: 0,
    healedFloatingHostedWallCount: 0
  };

  // 1. Prune 4-wall closed short boxes wrapping an already-placed structural column
  const pruned = new Set();
  if (columns.length > 0) {
    const shortUnHosted = walls.filter(w =>
      !hostedIds.has(w.opId) && !w.openingInfill && !w.curtain &&
      hypot(w.x2 - w.x1, w.y2 - w.y1) <= maxColumnBoxEdgeMm
    );
    for (const col of columns) {
      const rx = (col.halfX ?? 300) + 350;
      const ry = (col.halfY ?? 300) + 350;
      const around = shortUnHosted.filter(w => {
        if (pruned.has(w)) return false;
        const mx = (w.x1 + w.x2) / 2, my = (w.y1 + w.y2) / 2;
        return Math.abs(mx - col.cx) <= rx && Math.abs(my - col.cy) <= ry &&
          Math.abs(w.x1 - col.cx) <= rx + 150 && Math.abs(w.x2 - col.cx) <= rx + 150 &&
          Math.abs(w.y1 - col.cy) <= ry + 150 && Math.abs(w.y2 - col.cy) <= ry + 150;
      });
      if (around.length < 4) continue;
      // Verify at least 4 mutually connected short walls forming a closed loop around the column
      const deg = new Map(around.map(w => [w, 0]));
      for (let i = 0; i < around.length; i++) {
        for (let j = i + 1; j < around.length; j++) {
          const a = around[i], b = around[j];
          const touches = [[a.x1, a.y1], [a.x2, a.y2]].some(([ax, ay]) =>
            [[b.x1, b.y1], [b.x2, b.y2]].some(([bx, by]) => hypot(ax - bx, ay - by) <= 150)
          );
          if (touches) {
            deg.set(a, deg.get(a) + 1);
            deg.set(b, deg.get(b) + 1);
          }
        }
      }
      const loopWalls = around.filter(w => deg.get(w) >= 2);
      if (loopWalls.length >= 4) {
        for (const w of loopWalls) {
          pruned.add(w);
          stats.prunedColumnBoxWallCount++;
        }
      }
    }
  }

  const kept = walls.filter(w => !pruned.has(w)).map(w => ({ ...w }));

  const isEndpointConnected = (wall, x, y) => {
    for (const other of kept) {
      if (other === wall) continue;
      if (pointToSegDist(x, y, other.x1, other.y1, other.x2, other.y2) <= 25) return true;
    }
    for (const col of columns) {
      const dx = Math.max(0, Math.abs(x - col.cx) - (col.halfX ?? 300));
      const dy = Math.max(0, Math.abs(y - col.cy) - (col.halfY ?? 300));
      if (hypot(dx, dy) <= 25) return true;
    }
    return false;
  };

  const trySnapEndpoint = (wall, endKey, limitMm) => {
    const isStart = endKey === 'start';
    const x0 = isStart ? wall.x1 : wall.x2;
    const y0 = isStart ? wall.y1 : wall.y2;
    const ox = isStart ? wall.x2 : wall.x1;
    const oy = isStart ? wall.y2 : wall.y1;
    const len = hypot(x0 - ox, y0 - oy);
    if (len < 100) return false;
    const ux = (x0 - ox) / len;
    const uy = (y0 - oy) / len;

    let best = null;
    // Candidate A: snap to structural column face along ray
    for (const col of columns) {
      const rx = col.cx - x0, ry = col.cy - y0;
      const along = rx * ux + ry * uy;
      const perp = Math.abs(rx * (-uy) + ry * ux);
      const halfAlong = Math.abs(ux) * (col.halfX ?? 300) + Math.abs(uy) * (col.halfY ?? 300);
      const halfPerp = Math.abs(uy) * (col.halfX ?? 300) + Math.abs(ux) * (col.halfY ?? 300);
      const distToFace = along - halfAlong;
      if (distToFace > 15 && distToFace <= limitMm && perp <= halfPerp + 150) {
        if (!best || distToFace < best.dist) {
          best = {
            dist: distToFace,
            kind: 'column',
            x: round2(x0 + ux * distToFace),
            y: round2(y0 + uy * distToFace)
          };
        }
      }
    }
    // Candidate B: snap to intersecting non-parallel wall centerline along ray
    for (const other of kept) {
      if (other === wall) continue;
      const dx2 = other.x2 - other.x1, dy2 = other.y2 - other.y1;
      const len2 = hypot(dx2, dy2);
      if (len2 < 100) continue;
      const denom = ux * dy2 - uy * dx2;
      if (Math.abs(denom) < 0.25 * len2) continue; // skip near-parallel
      const t = ((other.x1 - x0) * dy2 - (other.y1 - y0) * dx2) / denom;
      const u = ((other.x1 - x0) * uy - (other.y1 - y0) * ux) / denom;
      if (t > 15 && t <= limitMm && u >= -150 / len2 && u <= 1 + 150 / len2) {
        if (!best || t < best.dist) {
          best = {
            dist: t,
            kind: 'wall',
            x: round2(x0 + ux * t),
            y: round2(y0 + uy * t)
          };
        }
      }
    }
    if (!best) return false;
    if (isStart) {
      wall.x1 = best.x;
      wall.y1 = best.y;
      wall.disallowJoinStart = true;
    } else {
      wall.x2 = best.x;
      wall.y2 = best.y;
      wall.disallowJoinEnd = true;
    }
    wall.len = round2(hypot(wall.x2 - wall.x1, wall.y2 - wall.y1));
    if (best.kind === 'column') stats.snappedWallColumnEndpointCount++;
    else stats.snappedWallEndpointCount++;
    return true;
  };

  for (const wall of kept) {
    if (wall.openingInfill || wall.curtain) continue;
    const startConn = isEndpointConnected(wall, wall.x1, wall.y1);
    const endConn = isEndpointConnected(wall, wall.x2, wall.y2);
    let sSnapped = false, eSnapped = false;
    if (!startConn) sSnapped = trySnapEndpoint(wall, 'start', maxSnapMm);
    if (!endConn) eSnapped = trySnapEndpoint(wall, 'end', maxSnapMm);
    // 3. Floating hosted wall repair: if still disconnected on both ends and hosts an opening, allow wider snap
    if (!startConn && !endConn && !sSnapped && !eSnapped && hostedIds.has(wall.opId)) {
      const hs = trySnapEndpoint(wall, 'start', floatingHostSnapMm);
      const he = trySnapEndpoint(wall, 'end', floatingHostSnapMm);
      if (hs || he) stats.healedFloatingHostedWallCount++;
    }
  }

  return { walls: kept, stats };
}

export function summarizeRailingCurbs(operations) {
  const curbs = new Map(operations.filter(op => op.operationType === 'create_wall' && op.id?.startsWith('curb_'))
    .map(op => [op.id, op]));
  let railingCurbMismatch = 0;
  let railingCurbPairCount = 0;
  for (const rail of operations.filter(op => op.operationType === 'create_railing' && op.dependencies?.length)) {
    railingCurbPairCount += rail.dependencies.length;
    if (rail.dependencies.length !== rail.path.length - 1 || rail.dependencies.some((id, i) => {
      const curb = curbs.get(id);
      return !curb || curb.levelId !== rail.levelId ||
        Math.abs((curb.offsetMm ?? 0) + curb.heightMm - (rail.offsetMm ?? 0)) > 1e-6 ||
        curb.start.xMm !== rail.path[i].xMm || curb.start.yMm !== rail.path[i].yMm ||
        curb.end.xMm !== rail.path[i + 1].xMm || curb.end.yMm !== rail.path[i + 1].yMm;
    })) railingCurbMismatch++;
  }
  return { railingCurbCount: curbs.size, railingCurbPairCount, railingCurbMismatch };
}

function extractCurtainWallSegments(primitives, curtainWallLayers, xform, crop, fixOffAxisDegrees, minLengthMm = 300) {
  if (!curtainWallLayers?.length) return { detected: [], facade: [] };
  const rawSegs = [];
  const facadeSegs = [];
  const pushSeg = (a, b, layer, handle) => {
    if (!segmentInCrop(a.x, a.y, b.x, b.y, crop)) return;
    const fixed = fixOffAxisSegment({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, layer, handle }, fixOffAxisDegrees);
    const c = canonicalizeSegment(fixed);
    if (c && c.len >= 100) {
      rawSegs.push(c);
      return c;
    }
    return null;
  };
  for (const prim of primitives) {
    const t = prim.t || prim.type;
    const layer = prim.l || prim.layer || '0';
    const handle = prim.h || null;
    if (!matchLayer(layer, curtainWallLayers)) continue;
    if (t === 'LINE' && Array.isArray(prim.p1) && Array.isArray(prim.p2)) {
      const seg = pushSeg(xform(prim.p1), xform(prim.p2), layer, handle);
      if (seg) facadeSegs.push(seg);
    } else if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(prim.pts) && prim.pts.length >= 2) {
      const pts = prim.pts.map(xform);
      const closed = prim.c === true || prim.closed === true;
      const count = closed ? pts.length : pts.length - 1;
      const edges = Array.from({ length: count }, (_, i) => pushSeg(pts[i], pts[(i + 1) % pts.length], layer, handle));
      // Thin three-sided profiles depict two faces and a cap. Wide profiles
      // with shallow end returns depict a run with its end detail.
      if (!closed && edges.length === 3 && edges.every(Boolean)) {
        const [first, middle, last] = edges;
        const parallel = angleDiffRad(first.angle, last.angle) <= 2 * DEG;
        const across = Math.abs(angleDiffRad(first.angle, middle.angle) - Math.PI / 2) <= 2 * DEG;
        const sameSide = wallAcross(middle, pts[0].x, pts[0].y) * wallAcross(middle, pts[3].x, pts[3].y) > 0;
        if (parallel && across && sameSide) {
          if (middle.len <= 350 && Math.min(first.len, last.len) >= middle.len) {
            facadeSegs.push(...collapseDoubleLineRailingSegments([first, last], 10, 350));
            continue;
          }
          if (Math.abs(first.len - last.len) <= 25 && Math.max(first.len, last.len) <= Math.min(600, middle.len / 2)) {
            facadeSegs.push(middle);
            continue;
          }
        }
      }
      facadeSegs.push(...edges.filter(Boolean));
    }
  }
  const deduplicate = segments => {
    const seen = new Set();
    return segments.filter(s => {
      const key = [s.x1, s.y1, s.x2, s.y2].map(Math.round).join(':');
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    });
  };
  // Collapse double-line CAD curtain wall mullions/frames (10..220mm) into single centerlines.
  const collapsed = collapseDoubleLineRailingSegments(deduplicate(rawSegs), 10, 220);
  const chains = chainRailingSegments(collapsed, 30);
  const segs = [];
  for (const ch of chains) {
    for (let i = 0; i < ch.points.length - 1; i++) {
      const p0 = ch.points[i];
      const p1 = ch.points[i + 1];
      const len = hypot(p1.xMm - p0.xMm, p1.yMm - p0.yMm);
      if (len < minLengthMm) continue;
      segs.push({
        layer: ch.layer,
        x1: round2(p0.xMm),
        y1: round2(p0.yMm),
        x2: round2(p1.xMm),
        y2: round2(p1.yMm),
        lengthMm: round2(len)
      });
    }
  }
  return { detected: segs, facade: collapseDoubleLineRailingSegments(deduplicate(facadeSegs), 10, 220) };
}

function interpolateStationsZ(stations, t) {
  if (t <= stations[0].t) return stations[0].zMm;
  if (t >= stations[stations.length - 1].t) return stations[stations.length - 1].zMm;
  for (let i = 0; i < stations.length - 1; i++) {
    const a = stations[i];
    const b = stations[i + 1];
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      if (span <= 1e-9) return b.zMm;
      return a.zMm + ((t - a.t) / span) * (b.zMm - a.zMm);
    }
  }
  return stations[stations.length - 1].zMm;
}

export function planSlopedWallProfile(spec) {
  if (!spec || typeof spec !== 'object') throw new Error('planSlopedWallProfile requires a spec object.');
  const { start, end, wallTypeId, levelId } = spec;
  if (!start || !end || !Number.isFinite(start.xMm) || !Number.isFinite(start.yMm) || !Number.isFinite(end.xMm) || !Number.isFinite(end.yMm)) {
    throw new Error('planSlopedWallProfile requires finite start and end { xMm, yMm }.');
  }
  const dx = end.xMm - start.xMm;
  const dy = end.yMm - start.yMm;
  const len = hypot(dx, dy);
  if (len < 50) throw new Error(`planSlopedWallProfile wall length (${round2(len)}mm) must be >= 50mm.`);

  const normalizeStations = (rawStations, fallbackStartZ, fallbackEndZ, label) => {
    if (Array.isArray(rawStations) && rawStations.length >= 2) {
      const pts = rawStations.map(st => {
        if (!st || !Number.isFinite(st.zMm)) throw new Error(`planSlopedWallProfile ${label} station requires finite zMm.`);
        const t = Number.isFinite(st.t)
          ? Math.max(0, Math.min(1, st.t))
          : (Number.isFinite(st.distMm) ? Math.max(0, Math.min(1, st.distMm / len)) : null);
        if (t === null) throw new Error(`planSlopedWallProfile ${label} station requires finite t or distMm.`);
        return { t, zMm: Number(st.zMm) };
      }).sort((a, b) => a.t - b.t);
      if (pts[0].t > 1e-6) pts.unshift({ t: 0, zMm: pts[0].zMm });
      if (pts[pts.length - 1].t < 1 - 1e-6) pts.push({ t: 1, zMm: pts[pts.length - 1].zMm });
      return pts;
    }
    if (!Number.isFinite(fallbackStartZ) || !Number.isFinite(fallbackEndZ)) {
      throw new Error(`planSlopedWallProfile requires finite ${label} elevations.`);
    }
    return [{ t: 0, zMm: Number(fallbackStartZ) }, { t: 1, zMm: Number(fallbackEndZ) }];
  };

  const baseFallback = Number.isFinite(spec.baseElevationMm) ? spec.baseElevationMm : 0;
  const startBaseZ = Number.isFinite(spec.startBaseZMm) ? spec.startBaseZMm : baseFallback;
  const endBaseZ = Number.isFinite(spec.endBaseZMm) ? spec.endBaseZMm : startBaseZ;
  const startTopZ = spec.startTopZMm;
  const endTopZ = Number.isFinite(spec.endTopZMm) ? spec.endTopZMm : startTopZ;

  const bottomStations = normalizeStations(spec.bottomStations, startBaseZ, endBaseZ, 'bottom');
  const topStations = normalizeStations(spec.topStations, startTopZ, endTopZ, 'top');

  const checkTs = [...new Set([0, 1, ...bottomStations.map(s => s.t), ...topStations.map(s => s.t)])];
  for (const t of checkTs) {
    const h = interpolateStationsZ(topStations, t) - interpolateStationsZ(bottomStations, t);
    if (h < 10) {
      throw new Error(`planSlopedWallProfile wall height at t=${round3(t)} (${round2(h)}mm) must be >= 10mm.`);
    }
  }

  const rawLoop2d = [
    ...bottomStations.map(s => ({ u: s.t * len, z: s.zMm })),
    ...[...topStations].reverse().map(s => ({ u: s.t * len, z: s.zMm }))
  ];

  // Deduplicate consecutive coincident points and simplify strictly collinear edge midpoints.
  const deduped2d = [];
  for (const p of rawLoop2d) {
    const prev = deduped2d[deduped2d.length - 1];
    if (!prev || hypot(p.u - prev.u, p.z - prev.z) >= 0.5) deduped2d.push(p);
  }
  if (deduped2d.length > 2 && hypot(deduped2d[0].u - deduped2d[deduped2d.length - 1].u, deduped2d[0].z - deduped2d[deduped2d.length - 1].z) < 0.5) {
    deduped2d.pop();
  }
  const clean2d = [];
  const n = deduped2d.length;
  for (let i = 0; i < n; i++) {
    const prev = deduped2d[(i - 1 + n) % n];
    const curr = deduped2d[i];
    const next = deduped2d[(i + 1) % n];
    const cross = (curr.u - prev.u) * (next.z - curr.z) - (curr.z - prev.z) * (next.u - curr.u);
    const seg1 = hypot(curr.u - prev.u, curr.z - prev.z);
    const seg2 = hypot(next.u - curr.u, next.z - curr.z);
    if (seg1 > 0 && seg2 > 0 && Math.abs(cross) / (seg1 * seg2) < 1e-4) continue;
    clean2d.push(curr);
  }
  if (clean2d.length < 3 || clean2d.length > 256) {
    throw new Error(`planSlopedWallProfile produced invalid vertex count (${clean2d.length}).`);
  }

  let area2 = 0;
  for (let i = 0; i < clean2d.length; i++) {
    const a = clean2d[i];
    const b = clean2d[(i + 1) % clean2d.length];
    area2 += a.u * b.z - b.u * a.z;
  }
  const areaM2 = round3(Math.abs(area2) * 0.5 / 1e6);
  if (areaM2 <= 0) throw new Error('planSlopedWallProfile produced zero-area profile.');

  const ux = dx / len;
  const uy = dy / len;
  const profile = clean2d.map(p => ({
    xMm: round2(start.xMm + ux * p.u),
    yMm: round2(start.yMm + uy * p.u),
    zMm: round2(p.z)
  }));

  const zs = profile.map(p => p.zMm);
  const operation = {
    operationType: 'create_wall',
    ...(spec.id ? { id: String(spec.id) } : {}),
    wallTypeId,
    levelId,
    ...(spec.structural ? { structural: true } : {}),
    ...(spec.flip ? { flip: true } : {}),
    ...(typeof spec.disallowJoin === 'boolean' ? { disallowJoin: spec.disallowJoin } : {}),
    ...(spec.disallowJoinStart ? { disallowJoinStart: true } : {}),
    ...(spec.disallowJoinEnd ? { disallowJoinEnd: true } : {}),
    ...(spec.joinTypeStart ? { joinTypeStart: spec.joinTypeStart } : {}),
    ...(spec.joinTypeEnd ? { joinTypeEnd: spec.joinTypeEnd } : {}),
    profile
  };

  return {
    lengthMm: round2(len),
    minZMm: Math.min(...zs),
    maxZMm: Math.max(...zs),
    areaM2,
    vertexCount: profile.length,
    operation
  };
}

function resolveOpeningSillMm(o, input, decomposedWindow = false) {
  if (o.kind !== 'window') return 0;
  if (Number.isFinite(o.sillHeightMm)) return o.sillHeightMm;
  const tag = classifyOpeningCode(o.tagCode);
  const sillMap = input.openingSillMap;
  if (sillMap && typeof sillMap === 'object') {
    if (o.tagCode && Number.isFinite(sillMap[o.tagCode])) return Number(sillMap[o.tagCode]);
  }
  // A separately placed side window is an independent family, not a full-height combo.
  if (decomposedWindow) return input.defaultWindowSillMm ?? 900;
  const windowHeight = o.heightMm ?? tag.heightMm ?? 1500;
  if (windowHeight >= 2400 || ['curtain_wall', 'door_window_combo'].includes(o.category ?? tag.category) ||
      /落地窗|(?:^|[^A-Z0-9])(?:LC|MQ)(?=$|[^A-Z]|\d)/i.test(`${o.tagCode ?? ''} ${o.blockName ?? ''}`)) return 0;
  for (const key of [tag.prefix, o.category ?? tag.category, o.kind]) {
    if (Number.isFinite(sillMap?.[key])) return sillMap[key];
  }
  if (Number.isFinite(input.defaultWindowSillMm)) return input.defaultWindowSillMm;
  const storyHeight = input.storyHeightMm ?? input.heightMm ?? input.defaultStoryHeightMm ?? 3000;
  const centered = Math.round((storyHeight - windowHeight) / 100) * 50;
  return Math.max(0, Math.min(900, centered));
}

function comboOpeningParts(opening, input, ux, uy, x = opening.cx, y = opening.cy) {
  if (opening.category !== 'door_window_combo' || input.decomposeDoorWindowCombos !== true || opening.widthMm < 1400) return null;
  const half = opening.widthMm / 2;
  const measured = !Number.isFinite(input.comboDoorWidthMm) ? opening.comboDoor : null;
  const doorWidth = Math.min(opening.widthMm - 400, Math.max(800, input.comboDoorWidthMm ?? measured?.widthMm ?? 900));
  const doorSymbol = input.doorSymbolMap?.M ?? input.doorSymbolId;
  const symbolId = doorWidth >= 1400 ? input.doubleDoorSymbolId : doorSymbol;
  const windowSymbol = input.windowSymbolMap?.C ?? input.windowSymbolId;
  if (![symbolId, windowSymbol].every(id => Number.isSafeInteger(id) && id > 0) ||
      (doorWidth >= 1400 && (symbolId === doorSymbol || input.singleLeafDoorSymbolIds?.includes(symbolId)))) return null;
  const measuredOffset = measured ? (measured.x - x) * ux + (measured.y - y) * uy : -half + doorWidth / 2;
  let doorStart = Math.max(-half, Math.min(half - doorWidth, measuredOffset - doorWidth / 2));
  if (doorStart + half < 300) doorStart = -half;
  if (half - doorStart - doorWidth < 300) doorStart = half - doorWidth;
  const doorEnd = doorStart + doorWidth;
  const windows = [[-half, doorStart], [doorEnd, half]].filter(([from, to]) => to - from >= 300)
    .map(([from, to]) => ({
      offset: (from + to) / 2,
      widthMm: to - from,
      symbolId: input.windowSymbolMap?.[String(Math.round((to - from) / 100) * 100)] ?? windowSymbol
    }));
  return { door: { offset: (doorStart + doorEnd) / 2, widthMm: doorWidth, symbolId }, windows };
}

function canSplitOpeningCombo(opening, input) {
  return Boolean(comboOpeningParts(opening, input, Math.cos(opening.angleRad), Math.sin(opening.angleRad)));
}

function resolveColumnSymbol(col, input, requireExactMap) {
  const sizeKey = `${col.widthMm}x${col.depthMm}`;
  const swappedKey = `${col.depthMm}x${col.widthMm}`;
  const map = input.columnSymbolMap;
  if (map && typeof map === 'object') {
    if (Number.isSafeInteger(map[sizeKey]) && map[sizeKey] > 0) {
      return { symbolId: map[sizeKey], rotationDegrees: col.rotationDegrees || 0, sizeKey };
    }
    if (Number.isSafeInteger(map[swappedKey]) && map[swappedKey] > 0) {
      return { symbolId: map[swappedKey], rotationDegrees: round3(((col.rotationDegrees || 0) + 90) % 180), sizeKey };
    }
    return null;
  }
  if (requireExactMap) return null;
  if (Number.isSafeInteger(input.columnSymbolId) && input.columnSymbolId > 0) {
    return { symbolId: input.columnSymbolId, rotationDegrees: col.rotationDegrees || 0, sizeKey };
  }
  return null;
}

function pointInPolygon2D(px, py, pts) {
  let inside = false;
  for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
    const xi = pts[i].xMm, yi = pts[i].yMm;
    const xj = pts[j].xMm, yj = pts[j].yMm;
    if (pointToSegDist(px, py, xi, yi, xj, yj) <= 5) return true;
    const intersect = ((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / ((yj - yi) || 1e-12) + xi);
    if (intersect) inside = !inside;
  }
  return inside;
}

function polygonStrictlyInside(inner, outer) {
  if (inner.areaM2 >= outer.areaM2 - 0.05) return false;
  if (inner.minX < outer.minX - 5 || inner.maxX > outer.maxX + 5 || inner.minY < outer.minY - 5 || inner.maxY > outer.maxY + 5) return false;
  let cx = 0, cy = 0;
  for (const p of inner.boundary) {
    if (!pointInPolygon2D(p.xMm, p.yMm, outer.boundary)) return false;
    cx += p.xMm;
    cy += p.yMm;
  }
  cx /= inner.boundary.length;
  cy /= inner.boundary.length;
  return pointInPolygon2D(cx, cy, outer.boundary);
}

function nestFloorOpenings(rawFloors, explicitOpenings, autoNest = true) {
  const floors = rawFloors.map(f => ({ ...f, innerLoops: [] }));
  const floorOpeningIssues = [];
  let keptFloors = floors;

  if (autoNest && floors.length >= 2) {
    const sorted = [...floors].sort((a, b) => b.areaM2 - a.areaM2);
    const absorbed = new Set();
    for (let i = sorted.length - 1; i >= 0; i--) {
      const inner = sorted[i];
      let bestOuter = null;
      for (let j = i - 1; j >= 0; j--) {
        const outer = sorted[j];
        if (absorbed.has(outer)) continue;
        if (inner.areaM2 <= outer.areaM2 * 0.85 && polygonStrictlyInside(inner, outer)) {
          if (!bestOuter || outer.areaM2 < bestOuter.areaM2) bestOuter = outer;
        }
      }
      if (bestOuter && bestOuter.innerLoops.length < 32) {
        bestOuter.innerLoops.push(inner.boundary);
        absorbed.add(inner);
      }
    }
    keptFloors = sorted.filter(f => !absorbed.has(f)).map((f, idx) => ({ ...f, opId: `slab_${idx + 1}` }));
  }

  for (const hole of explicitOpenings) {
    let bestOuter = null;
    for (const fl of keptFloors) {
      if (polygonStrictlyInside(hole, fl)) {
        if (!bestOuter || fl.areaM2 < bestOuter.areaM2) bestOuter = fl;
      }
    }
    if (bestOuter && bestOuter.innerLoops.length < 32) {
      bestOuter.innerLoops.push(hole.boundary);
    } else {
      floorOpeningIssues.push({ layer: hole.layer, areaM2: hole.areaM2, reason: 'floor_opening_outside_slab' });
    }
  }
  return { floors: keptFloors, floorOpeningIssues };
}

function resolveOpeningSymbolId(o, input) {
  if (o.ambiguousSpecialtyTags) return null;
  const map = o.kind === 'door' ? input.doorSymbolMap : input.windowSymbolMap;
  const tag = classifyOpeningCode(o.tagCode);
  const classification = o.category ?? tag.category;
  const requireExplicitMapping = explicitOpeningTypes.has(classification);
  const wideDoor = o.kind === 'door' && (o.expectedLeafMode === 'double' || o.widthMm >= 1400) &&
    !['fire_shutter', 'curtain_wall', 'door_window_combo'].includes(classification);
  const specialtyKey = specialtyOpeningSourceKey(classification, wideDoor);
  const doubleSymbol = input.doubleDoorSymbolId;
  const usable = id => Number.isSafeInteger(id) && id > 0 &&
    (!wideDoor || (id !== input.doorSymbolId && !input.singleLeafDoorSymbolIds?.includes(id)));
  if (wideDoor && !specialtyKey && !usable(doubleSymbol)) return null;
  if (o.tagCode && usable(map?.[o.tagCode])) return map[o.tagCode];
  if (o.sourceTagCode && usable(map?.[o.sourceTagCode])) return map[o.sourceTagCode];
  if (/^(?:BM|ZM)\d/u.test(tag.code) && !specialtyKey) return null;
  const category = o.kind === 'door' ? 'OST_Doors' : 'OST_Windows';
  const plannedSource = input.plannedOpeningTypes?.[`${category}:${o.tagCode}`];
  if (usable(plannedSource) && (!wideDoor || specialtyKey || plannedSource === doubleSymbol)) return plannedSource;
  if (specialtyKey && usable(input[specialtyKey])) return input[specialtyKey];
  if (map && typeof map === 'object') {
    const pfx = tag.prefix;
    if (pfx && usable(map[pfx]) && (!wideDoor || requireExplicitMapping)) return map[pfx];
    if (requireExplicitMapping) return null;
    if (wideDoor) return doubleSymbol;
    const widthKey = String(Math.round(o.widthMm / 100) * 100);
    if (Number.isSafeInteger(map[widthKey]) && map[widthKey] > 0) return map[widthKey];
  }
  if (requireExplicitMapping) return null;
  if (wideDoor) return doubleSymbol;
  return o.kind === 'door' ? input.doorSymbolId : input.windowSymbolId;
}

function extractClosedFloorPolygons(primitives, floorLayers, xform, crop, elevationMm, options = {}) {
  if (!floorLayers || floorLayers.length === 0) return [];
  const minAreaM2 = options.minAreaM2 ?? 0.5;
  const prefix = options.prefix ?? 'slab';
  const floors = [];
  for (const prim of primitives) {
    const t = prim.t || prim.type;
    const layer = prim.l || prim.layer || '0';
    if (!matchLayer(layer, floorLayers)) continue;
    if ((t !== 'LWPOLYLINE' && t !== 'POLYLINE') || !Array.isArray(prim.pts) || prim.pts.length < 3) continue;
    const pts = prim.pts.map(xform);
    const closed = prim.c === true || prim.closed === true || hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 5;
    if (!closed) continue;
    if (pts.length >= 4 && hypot(pts[0].x - pts[pts.length - 1].x, pts[0].y - pts[pts.length - 1].y) <= 5) pts.pop();
    if (pts.length < 3) continue;
    if (crop && !pts.some(p => pointInBox(p.x, p.y, crop))) continue;
    let area2 = 0;
    for (let i = 0; i < pts.length; i++) {
      const a = pts[i];
      const b = pts[(i + 1) % pts.length];
      area2 += a.x * b.y - b.x * a.y;
    }
    const areaM2 = round2(Math.abs(area2) * 0.5 / 1e6);
    if (areaM2 < minAreaM2) continue;
    const xs = pts.map(p => p.x);
    const ys = pts.map(p => p.y);
    floors.push({
      opId: `${prefix}_${floors.length + 1}`,
      layer,
      areaM2,
      minX: Math.min(...xs),
      maxX: Math.max(...xs),
      minY: Math.min(...ys),
      maxY: Math.max(...ys),
      boundary: pts.map(p => ({ xMm: round2(p.x), yMm: round2(p.y), zMm: round2(elevationMm) }))
    });
  }
  return floors;
}

function directionCodeForNormal(nx, ny) {
  if (Math.abs(nx) >= Math.abs(ny)) return nx >= 0 ? '+X' : '-X';
  return ny >= 0 ? '+Y' : '-Y';
}

function matchFacadeZone(zones, x, y, z, nx, ny) {
  if (!Array.isArray(zones) || zones.length === 0) return null;
  const dirCode = directionCodeForNormal(nx, ny);
  for (const zone of zones) {
    if (!zone || typeof zone !== 'object') continue;
    if (Array.isArray(zone.directions) && zone.directions.length > 0 && !zone.directions.includes(dirCode)) continue;
    if (zone.bounds && typeof zone.bounds === 'object') {
      const b = zone.bounds;
      if (Number.isFinite(b.minX) && x < b.minX - 5) continue;
      if (Number.isFinite(b.maxX) && x > b.maxX + 5) continue;
      if (Number.isFinite(b.minY) && y < b.minY - 5) continue;
      if (Number.isFinite(b.maxY) && y > b.maxY + 5) continue;
      if (Number.isFinite(b.minZ) && Number.isFinite(z) && z < b.minZ - 5) continue;
      if (Number.isFinite(b.maxZ) && Number.isFinite(z) && z > b.maxZ + 5) continue;
    }
    return zone;
  }
  return null;
}

export function planFacadeStructuralFinish(options = {}) {
  const walls = Array.isArray(options.walls) ? options.walls : [];
  const columns = Array.isArray(options.columns) ? options.columns : [];
  const beams = Array.isArray(options.beams) ? options.beams : [];
  const zones = Array.isArray(options.zones) ? options.zones : [];
  const defaultColumnMaterialId = options.defaultColumnMaterialId ?? null;
  const defaultBeamMaterialId = options.defaultBeamMaterialId ?? defaultColumnMaterialId;
  const defaultSoffitMaterialId = options.defaultSoffitMaterialId ?? defaultBeamMaterialId;
  const globalPaintBeamSoffits = options.paintBeamSoffits === true;
  const paintColumnRevealCheeks = options.paintColumnRevealCheeks !== false;
  const useAliasRefs = options.useAliasRefs !== false;
  const defaultZMm = Number.isFinite(options.levelElevationMm) ? options.levelElevationMm : 0;

  const xs = [];
  const ys = [];
  for (const w of walls) {
    xs.push(w.x1, w.x2);
    ys.push(w.y1, w.y2);
  }
  if (xs.length === 0) {
    for (const c of columns) {
      xs.push(c.cx - (c.halfX ?? (c.widthMm ?? 0) * 0.5), c.cx + (c.halfX ?? (c.widthMm ?? 0) * 0.5));
      ys.push(c.cy - (c.halfY ?? (c.depthMm ?? 0) * 0.5), c.cy + (c.halfY ?? (c.depthMm ?? 0) * 0.5));
    }
  }
  if (xs.length === 0) {
    return { columnPaintCount: 0, beamPaintCount: 0, soffitPaintCount: 0, operations: [] };
  }
  const minX = options.buildingBounds?.minX ?? Math.min(...xs);
  const maxX = options.buildingBounds?.maxX ?? Math.max(...xs);
  const minY = options.buildingBounds?.minY ?? Math.min(...ys);
  const maxY = options.buildingBounds?.maxY ?? Math.max(...ys);
  const centerX = (minX + maxX) * 0.5;
  const centerY = (minY + maxY) * 0.5;

  const wallInfos = [];
  for (const w of walls) {
    const dx = w.x2 - w.x1;
    const dy = w.y2 - w.y1;
    const len = hypot(dx, dy);
    if (len < 250) continue;
    const ux = dx / len;
    const uy = dy / len;
    let nx = -uy;
    let ny = ux;
    const mx = (w.x1 + w.x2) * 0.5;
    const my = (w.y1 + w.y2) * 0.5;
    if ((mx - centerX) * nx + (my - centerY) * ny < 0) { nx = -nx; ny = -ny; }
    const isPerimeter =
      Math.abs(mx - minX) <= 600 || Math.abs(mx - maxX) <= 600 ||
      Math.abs(my - minY) <= 600 || Math.abs(my - maxY) <= 600;
    wallInfos.push({ w, ux, uy, nx, ny, len, mx, my, halfThick: (w.thicknessMm ?? 200) * 0.5, isPerimeter });
  }

  const operations = [];
  const toElementRef = item => {
    const raw = item.elementId ?? item.opId ?? item.id;
    if (Number.isSafeInteger(raw) && raw > 0) return raw;
    if (typeof raw === 'string') return raw.startsWith('@') ? raw : (useAliasRefs ? `@${raw}` : raw);
    return raw;
  };
  const pushUniqueNormal = (list, nx, ny) => {
    const l = hypot(nx, ny);
    if (l < 1e-6) return;
    const ux = nx / l, uy = ny / l;
    if (!list.some(n => n.nx * ux + n.ny * uy >= 0.95)) list.push({ nx: round3(ux), ny: round3(uy) });
  };

  let columnPaintCount = 0;
  for (const c of columns) {
    const hx = c.halfX ?? (c.widthMm ?? 0) * 0.5;
    const hy = c.halfY ?? (c.depthMm ?? 0) * 0.5;
    const normals = [];
    const wallMatches = [];

    for (const wi of wallInfos) {
      if (!wi.isPerimeter) continue;
      const relX = c.cx - wi.w.x1;
      const relY = c.cy - wi.w.y1;
      const along = relX * wi.ux + relY * wi.uy;
      const colAlongHalf = Math.abs(wi.ux) * hx + Math.abs(wi.uy) * hy;
      if (along < -colAlongHalf - 50 || along > wi.len + colAlongHalf + 50) continue;
      const signedOut = relX * wi.nx + relY * wi.ny;
      const colOutHalf = Math.abs(wi.nx) * hx + Math.abs(wi.ny) * hy;
      const protrusion = signedOut + colOutHalf - wi.halfThick;
      if (protrusion >= -20 && signedOut - colOutHalf <= wi.halfThick + 150) {
        pushUniqueNormal(normals, wi.nx, wi.ny);
        wallMatches.push({ wi, protrusion });
      }
    }

    // Perimeter outer boundary fallback for open portico/curtain-wall corners
    if (c.cx - hx <= minX + 150) pushUniqueNormal(normals, -1, 0);
    if (c.cx + hx >= maxX - 150) pushUniqueNormal(normals, 1, 0);
    if (c.cy - hy <= minY + 150) pushUniqueNormal(normals, 0, -1);
    if (c.cy + hy >= maxY - 150) pushUniqueNormal(normals, 0, 1);

    if (paintColumnRevealCheeks) {
      for (const { wi, protrusion } of wallMatches) {
        if (protrusion > 30) {
          // Protruding exterior pier exposes flanking window-reveal cheeks (never the inward face!)
          pushUniqueNormal(normals, wi.ux, wi.uy);
          pushUniqueNormal(normals, -wi.ux, -wi.uy);
        }
      }
    }

    // Never paint an inward room-facing face if an opposite outward normal was matched on a non-corner pier
    const colRef = toElementRef(c);
    const cz = Number.isFinite(c.zMm) ? c.zMm : defaultZMm;
    let paintedThisCol = false;
    for (const n of normals) {
      const zone = matchFacadeZone(zones, c.cx, c.cy, cz, n.nx, n.ny);
      const matId = zone?.materialId ?? defaultColumnMaterialId;
      if (!Number.isSafeInteger(matId) || matId <= 0) continue;
      operations.push({
        operationType: 'paint_face',
        elementId: colRef,
        action: 'paint',
        faceFilter: 'normal',
        normal: { x: n.nx, y: n.ny, z: 0 },
        materialId: matId,
        skipUnpaintableFaces: true
      });
      paintedThisCol = true;
    }
    if (paintedThisCol) columnPaintCount++;
  }

  let beamPaintCount = 0;
  let soffitPaintCount = 0;
  for (const b of beams) {
    const dx = b.x2 - b.x1;
    const dy = b.y2 - b.y1;
    const len = hypot(dx, dy);
    if (len < 250) continue;
    const ux = dx / len;
    const uy = dy / len;
    const mx = (b.x1 + b.x2) * 0.5;
    const my = (b.y1 + b.y2) * 0.5;
    const bz = Number.isFinite(b.elevationMm) ? b.elevationMm : (Number.isFinite(b.zMm) ? b.zMm : defaultZMm);

    let outNx = 0, outNy = 0;
    let isExterior = false;
    for (const wi of wallInfos) {
      if (!wi.isPerimeter) continue;
      if (Math.abs(ux * wi.ux + uy * wi.uy) < 0.92) continue;
      const perp = Math.abs((mx - wi.w.x1) * (-wi.uy) + (my - wi.w.y1) * wi.ux);
      if (perp > wi.halfThick + 450) continue;
      const p0 = (b.x1 - wi.w.x1) * wi.ux + (b.y1 - wi.w.y1) * wi.uy;
      const p1 = (b.x2 - wi.w.x1) * wi.ux + (b.y2 - wi.w.y1) * wi.uy;
      const ov = Math.min(wi.len, Math.max(p0, p1)) - Math.max(0, Math.min(p0, p1));
      if (ov >= 250) {
        outNx = wi.nx;
        outNy = wi.ny;
        isExterior = true;
        break;
      }
    }
    if (!isExterior) {
      if (Math.abs(uy) > 0.92 && Math.abs(mx - minX) <= 450) { outNx = -1; outNy = 0; isExterior = true; }
      else if (Math.abs(uy) > 0.92 && Math.abs(mx - maxX) <= 450) { outNx = 1; outNy = 0; isExterior = true; }
      else if (Math.abs(ux) > 0.92 && Math.abs(my - minY) <= 450) { outNx = 0; outNy = -1; isExterior = true; }
      else if (Math.abs(ux) > 0.92 && Math.abs(my - maxY) <= 450) { outNx = 0; outNy = 1; isExterior = true; }
    }
    if (!isExterior) continue;

    const beamRef = toElementRef(b);
    const zone = matchFacadeZone(zones, mx, my, bz, outNx, outNy);
    const matId = zone?.beamMaterialId ?? zone?.materialId ?? defaultBeamMaterialId;
    if (Number.isSafeInteger(matId) && matId > 0) {
      operations.push({
        operationType: 'paint_face',
        elementId: beamRef,
        action: 'paint',
        faceFilter: 'normal',
        normal: { x: round3(outNx), y: round3(outNy), z: 0 },
        materialId: matId,
        skipUnpaintableFaces: true
      });
      beamPaintCount++;
    }
    const wantSoffit = zone?.paintBeamSoffits ?? globalPaintBeamSoffits;
    const soffitMatId = zone?.soffitMaterialId ?? zone?.beamMaterialId ?? zone?.materialId ?? defaultSoffitMaterialId;
    if (wantSoffit && Number.isSafeInteger(soffitMatId) && soffitMatId > 0) {
      operations.push({
        operationType: 'paint_face',
        elementId: beamRef,
        action: 'paint',
        faceFilter: 'bottom',
        materialId: soffitMatId,
        skipUnpaintableFaces: true
      });
      soffitPaintCount++;
    }
  }

  return { columnPaintCount, beamPaintCount, soffitPaintCount, operations };
}

function* wallEdgeIntervals(wall, polygon, padMm) {
  const dx = wall.x2 - wall.x1;
  const dy = wall.y2 - wall.y1;
  const wLen = hypot(dx, dy);
  if (wLen < 200) return;
  const ux = dx / wLen;
  const uy = dy / wLen;
  const perpLimit = (wall.thicknessMm ?? 200) * 0.5 + padMm;
  const pts = polygon.boundary;
  for (let i = 0; i < pts.length; i++) {
    const a = pts[i];
    const b = pts[(i + 1) % pts.length];
    const edx = b.xMm - a.xMm;
    const edy = b.yMm - a.yMm;
    const eLen = hypot(edx, edy);
    if (eLen < 50) continue;
    if (Math.abs((edx / eLen) * ux + (edy / eLen) * uy) < 0.92) continue;
    const emx = (a.xMm + b.xMm) * 0.5;
    const emy = (a.yMm + b.yMm) * 0.5;
    const perp = Math.abs((emx - wall.x1) * (-uy) + (emy - wall.y1) * ux);
    if (perp > perpLimit) continue;
    const p0 = (a.xMm - wall.x1) * ux + (a.yMm - wall.y1) * uy;
    const p1 = (b.xMm - wall.x1) * ux + (b.yMm - wall.y1) * uy;
    const first = Math.max(0, Math.min(p0, p1));
    const last = Math.min(wLen, Math.max(p0, p1));
    if (last > first) yield [first, last];
  }
}

function wallOverlapsPolygonEdge(wall, polygon, padMm = 80) {
  for (const [first, last] of wallEdgeIntervals(wall, polygon, padMm)) {
    if (last - first >= 250) return true;
  }
  return false;
}

export function applyInferredRoofParapetHeights(operations, decks, options = {}) {
  const hosts = new Set(operations.map(op => op.hostElementId));
  const walls = operations.filter(op => op.operationType === 'create_wall' && !op.id?.startsWith('curb_'))
    .map(op => ({ op, x1: op.start.xMm, y1: op.start.yMm, x2: op.end.xMm, y2: op.end.yMm }));
  const { contours: enclosures } = extractPlanarOuterContours(walls, {
    snapToleranceMm: 60, maxBridgeGapMm: 0, minAreaSqM: 0, mergeAdjacentContours: false, includeInteriorContours: true
  });
  const height = roofParapetHeight(options.semanticParapetHeightMm);
  const updated = new Set();
  for (const wall of walls) {
    const { op } = wall;
    if (op.heightMm <= 1500 || op.structural || op.wallTypeId === options.curtainWallTypeId ||
        hosts.has(`@${op.id}`) || enclosures.some(contour => wallOverlapsPolygonEdge(wall, contour, 60))) continue;
    const length = hypot(wall.x2 - wall.x1, wall.y2 - wall.y1);
    for (const deck of decks) {
      const intervals = [...wallEdgeIntervals(wall, deck, 150)].sort(([a], [b]) => a - b);
      let covered = 0;
      let through = 0;
      for (const [first, last] of intervals) {
        covered += Math.max(0, last - Math.max(first, through));
        through = Math.max(through, last);
      }
      if (covered >= Math.max(250, length * 0.6)) {
        updated.add(op);
        break;
      }
    }
  }
  return operations.map(op => {
    if (!updated.has(op)) return op;
    const { topLevelId, topOffsetMm, ...wall } = op;
    return { ...wall, heightMm: height };
  });
}

function roofParapetHeight(height) {
  return height >= 900 && height <= 1500 ? height : 1200;
}

function roofParapetWalls(walls, roofs, floors, openings, input) {
  if (input.isRoof !== true) return new Set();
  const { contours } = extractPlanarOuterContours(walls, {
    snapToleranceMm: 60, maxBridgeGapMm: 0, minAreaSqM: 0, mergeAdjacentContours: false, includeInteriorContours: true
  });
  const hasOpening = new Set(openings.map(o => o.hostWallId));
  const elevation = input.levelElevationMm ?? 0;
  const above = roofs.filter(roof => roof.boundary[0].zMm > elevation + 1500);
  const deckProfiles = [...floors, ...roofs.filter(roof => Math.abs(roof.boundary[0].zMm - elevation) <= 150)];
  const midpoint = w => ({ xMm: (w.x1 + w.x2) / 2, yMm: (w.y1 + w.y2) / 2 });
  const isInside = (p, contour) => pointInPolygon2D(p.xMm, p.yMm, contour.boundary);
  const exteriorDecks = contours.filter(contour => {
    if (contours.some(other => other.areaSqM > contour.areaSqM && contour.boundary.every(p => isInside(p, other)))) return false;
    const inner = contours.filter(other => other.areaSqM < contour.areaSqM && other.boundary.every(p => isInside(p, contour)));
    if (input.roomLabels?.some(room => isInside(room, contour) && !inner.some(core => isInside(room, core)))) return false;
    return inner.length > 0;
  });
  const exteriorProfiles = [...deckProfiles, ...exteriorDecks];
  return new Set(walls.filter(wall => {
    if (wall.curtain || hasOpening.has(wall.opId)) return false;
    if (/女儿墙|PARAPET/i.test(wall.layer ?? '')) return true;
    if (above.some(roof => isInside(midpoint(wall), roof) || wallOverlapsPolygonEdge(wall, roof, 150))) return false;
    if (exteriorProfiles.some(deck => wallOverlapsPolygonEdge(wall, deck, 150))) return true;
    if (contours.some(contour => wallOverlapsPolygonEdge(wall, contour, 150) || isInside(midpoint(wall), contour))) return false;
    const signedOffsets = walls.flatMap(other => [wallAcross(wall, other.x1, other.y1), wallAcross(wall, other.x2, other.y2)]);
    const tolerance = wall.thicknessMm / 2 + 150;
    return !signedOffsets.some(offset => offset < -tolerance) || !signedOffsets.some(offset => offset > tolerance);
  }));
}

function solveStructuralBeams(primitives, beamLayers, columns, options) {
  if (!beamLayers || beamLayers.length === 0) {
    return {
      beams: [],
      beamColumnJoins: [],
      beamBeamJoins: [],
      beamConnectivity: { sealedVertexCount: 0, sealedVertices: [], openEndCount: 0, openEnds: [], suspiciousGapCount: 0, suspiciousGaps: [] }
    };
  }
  const {
    xform,
    crop,
    fixOffAxisDegrees,
    beamWidthRules = [],
    beamExtractionMode = 'auto',
    beamSymbolId,
    defaultBeamWidthMm = 250,
    beamElevationMm = 3000,
    beamSnapMaxMm = 450,
    minPairOverlapMm = 80,
    minBeamLengthMm = 300
  } = options;

  const rawBeamSegs = [];
  const pushBeamSeg = (p1, p2, layer, handle) => {
    const a = xform(p1);
    const b = xform(p2);
    if (!segmentInCrop(a.x, a.y, b.x, b.y, crop)) return;
    const fixed = fixOffAxisSegment({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, layer, handle }, fixOffAxisDegrees);
    const canon = canonicalizeSegment(fixed);
    if (canon && canon.len >= 50) rawBeamSegs.push(canon);
  };

  for (const prim of primitives) {
    const t = prim.t || prim.type;
    const layer = prim.l || prim.layer || '0';
    if (!matchLayer(layer, beamLayers)) continue;
    if (t === 'LINE' && Array.isArray(prim.p1) && Array.isArray(prim.p2)) {
      pushBeamSeg(prim.p1, prim.p2, layer, prim.h || null);
    } else if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(prim.pts) && prim.pts.length >= 2) {
      const pts = prim.pts;
      const closed = prim.c === true || prim.closed === true;
      const n = closed ? pts.length : pts.length - 1;
      for (let i = 0; i < n; i++) pushBeamSeg(pts[i], pts[(i + 1) % pts.length], layer, prim.h || null);
    }
  }

  let baseBeams = [];
  const useDoubleLine = beamExtractionMode === 'double_line' || (beamExtractionMode === 'auto' && Array.isArray(beamWidthRules) && beamWidthRules.length > 0);
  if (useDoubleLine && beamWidthRules.length > 0) {
    const asWallRules = beamWidthRules.map(r => ({
      cadWidthMm: Number(r.cadWidthMm),
      toleranceMm: Number(r.toleranceMm ?? 10),
      wallTypeId: r.symbolId ?? beamSymbolId ?? null,
      name: r.name || `Beam_${r.cadWidthMm}mm`,
      structural: true,
      priority: Number.isFinite(r.priority) ? Number(r.priority) : 1000 + Number(r.cadWidthMm),
      layers: r.layers || null
    }));
    baseBeams = pairDoubleLines(rawBeamSegs, asWallRules, minPairOverlapMm).map(b => ({
      ...b,
      symbolId: b.wallTypeId ?? beamSymbolId ?? null,
      beamTypeName: b.wallTypeName,
      widthMm: b.thicknessMm
    }));
  }

  // Fallback or centerline mode: treat straight lines directly as beam centerlines.
  if (beamExtractionMode === 'centerline' || (beamExtractionMode === 'auto' && baseBeams.length === 0)) {
    const seen = new Set();
    for (const s of rawBeamSegs) {
      const key = `${Math.round(s.x1)}:${Math.round(s.y1)}:${Math.round(s.x2)}:${Math.round(s.y2)}`;
      if (seen.has(key)) continue;
      seen.add(key);
      baseBeams.push({
        x1: s.x1,
        y1: s.y1,
        x2: s.x2,
        y2: s.y2,
        ux: s.ux,
        uy: s.uy,
        angle: s.angle,
        len: s.len,
        widthMm: defaultBeamWidthMm,
        thicknessMm: defaultBeamWidthMm,
        wallTypeId: beamSymbolId ?? null,
        symbolId: beamSymbolId ?? null,
        beamTypeName: `Beam_${defaultBeamWidthMm}mm`,
        wallTypeName: `Beam_${defaultBeamWidthMm}mm`,
        structural: true,
        priority: 1000 + defaultBeamWidthMm,
        layer: s.layer
      });
    }
  }

  // Collinear merge across column faces or drafting breaks.
  const merged = mergeCollinearWalls(baseBeams, {
    bridgeGapRangeMm: [0, Math.max(beamSnapMaxMm * 2, 1200)],
    noBridgeZones: [],
    bridgeMode: 'bimify_range',
    columns,
    openings: []
  });

  // Single-pass immutable endpoint snap: snap to exact column center first, then supporting beam centerline!
  const snapshot = merged.map((b, idx) => ({
    ...b,
    symbolId: b.symbolId ?? b.wallTypeId ?? beamSymbolId ?? null,
    widthMm: b.widthMm ?? b.thicknessMm ?? defaultBeamWidthMm,
    beamTypeName: b.beamTypeName ?? b.wallTypeName ?? `Beam_${b.thicknessMm ?? defaultBeamWidthMm}mm`,
    originalIdx: idx
  }));
  const beamColumnJoins = [];
  const beamBeamJoins = [];
  const solved = [];

  for (let i = 0; i < snapshot.length; i++) {
    const b = snapshot[i];
    let x1 = b.x1; let y1 = b.y1;
    let x2 = b.x2; let y2 = b.y2;
    let startSnap = null;
    let endSnap = null;

    const snapEndpoint = (ex, ey, outUx, outUy) => {
      // 1. Exact column center anchor (highest priority for structural framing).
      let bestCol = null;
      for (let cIdx = 0; cIdx < columns.length; cIdx++) {
        const c = columns[cIdx];
        const rx = c.cx - ex;
        const ry = c.cy - ey;
        const along = rx * outUx + ry * outUy;
        const perp = Math.abs(-rx * outUy + ry * outUx);
        const colHalfAlong = Math.abs(outUx) * c.halfX + Math.abs(outUy) * c.halfY;
        const colHalfPerp = Math.abs(outUy) * c.halfX + Math.abs(outUx) * c.halfY;
        if (perp <= colHalfPerp + b.widthMm * 0.5 + 80 && along >= -colHalfAlong - 80 && along <= colHalfAlong + beamSnapMaxMm) {
          const dist = hypot(rx, ry);
          if (!bestCol || dist < bestCol.dist) bestCol = { kind: 'COLUMN_CENTER', columnIdx: cIdx, x: c.cx, y: c.cy, dist };
        }
      }
      if (bestCol) return bestCol;

      // 2. Supporting non-parallel beam centerline intersection (T/L/X girder-to-secondary-beam).
      let bestBeam = null;
      for (let j = 0; j < snapshot.length; j++) {
        if (i === j) continue;
        const ob = snapshot[j];
        if (angleDiffRad(b.angle, ob.angle) < 10 * DEG) continue;
        const hit = intersectLines2D(b, ob);
        if (!hit) continue;
        const dist = hypot(hit.x - ex, hit.y - ey);
        const outProj = (hit.x - ex) * outUx + (hit.y - ey) * outUy;
        const onOther = hit.u * ob.len >= -beamSnapMaxMm && hit.u * ob.len <= ob.len + beamSnapMaxMm;
        if (onOther && dist <= beamSnapMaxMm && outProj >= -b.widthMm) {
          if (!bestBeam || dist < bestBeam.dist) {
            bestBeam = { kind: 'BEAM_INTERSECT', targetBeamIdx: j, x: hit.x, y: hit.y, dist };
          }
        }
      }
      return bestBeam;
    };

    const sHit = snapEndpoint(x1, y1, -b.ux, -b.uy);
    if (sHit) { x1 = sHit.x; y1 = sHit.y; startSnap = sHit; }
    const eHit = snapEndpoint(x2, y2, b.ux, b.uy);
    if (eHit) { x2 = eHit.x; y2 = eHit.y; endSnap = eHit; }

    const len = hypot(x2 - x1, y2 - y1);
    if (len < minBeamLengthMm) continue;
    const isPrimary = (startSnap?.kind === 'COLUMN_CENTER' && endSnap?.kind === 'COLUMN_CENTER') || (b.priority ?? 0) >= 2000;
    solved.push({
      ...b,
      x1: round2(x1),
      y1: round2(y1),
      x2: round2(x2),
      y2: round2(y2),
      len: round2(len),
      elevationMm: round2(beamElevationMm),
      isPrimary,
      topologyPriority: (isPrimary ? 2000 : 1000) + (b.widthMm || defaultBeamWidthMm),
      startSnap,
      endSnap
    });
  }

  // Topologically order beams: primary girders first -> wider -> longer -> XY.
  const orderedBeams = [...solved].sort((a, b) => {
    const pr = b.topologyPriority - a.topologyPriority;
    if (pr !== 0) return pr;
    const lr = b.len - a.len;
    if (Math.abs(lr) > 0.01) return lr;
    return Math.min(a.x1, a.x2) - Math.min(b.x1, b.x2) || Math.min(a.y1, a.y2) - Math.min(b.y1, b.y2);
  }).map((b, idx) => ({ ...b, opId: `beam_${idx + 1}` }));

  const origToOrdered = new Map(orderedBeams.map((b, idx) => [b.originalIdx, idx]));
  const seenBeamBeam = new Set();
  const seenBeamCol = new Set();

  for (let i = 0; i < orderedBeams.length; i++) {
    const b = orderedBeams[i];
    for (const snap of [b.startSnap, b.endSnap]) {
      if (!snap) continue;
      if (snap.kind === 'COLUMN_CENTER') {
        const key = `${i}:${snap.columnIdx}`;
        if (!seenBeamCol.has(key)) {
          seenBeamCol.add(key);
          beamColumnJoins.push({ beamIdx: i, columnIdx: snap.columnIdx });
        }
      } else if (snap.kind === 'BEAM_INTERSECT' && origToOrdered.has(snap.targetBeamIdx)) {
        const j = origToOrdered.get(snap.targetBeamIdx);
        const key = i < j ? `${i}:${j}` : `${j}:${i}`;
        if (i !== j && !seenBeamBeam.has(key)) {
          seenBeamBeam.add(key);
          beamBeamJoins.push({ firstBeamIdx: Math.min(i, j), secondBeamIdx: Math.max(i, j) });
        }
      }
    }
    // Also attach columns sitting along the interior of a continuous girder.
    for (let cIdx = 0; cIdx < columns.length; cIdx++) {
      const c = columns[cIdx];
      if (pointToSegDist(c.cx, c.cy, b.x1, b.y1, b.x2, b.y2) <= Math.max(c.halfX, c.halfY) + (b.widthMm || 250) * 0.5) {
        const key = `${i}:${cIdx}`;
        if (!seenBeamCol.has(key)) {
          seenBeamCol.add(key);
          beamColumnJoins.push({ beamIdx: i, columnIdx: cIdx });
        }
      }
    }
  }

  // Analyze beam endpoint connectivity.
  const sealedVertices = [];
  const openEnds = [];
  const suspiciousGaps = [];
  for (let i = 0; i < orderedBeams.length; i++) {
    const b = orderedBeams[i];
    for (const [endKey, px, py] of [['start', b.x1, b.y1], ['end', b.x2, b.y2]]) {
      const inCol = columns.some(c => Math.abs(px - c.cx) <= c.halfX + 20 && Math.abs(py - c.cy) <= c.halfY + 20);
      let minBeamDist = Infinity;
      let nearestId = null;
      for (let j = 0; j < orderedBeams.length; j++) {
        if (i === j) continue;
        const d = pointToSegDist(px, py, orderedBeams[j].x1, orderedBeams[j].y1, orderedBeams[j].x2, orderedBeams[j].y2);
        if (d < minBeamDist) { minBeamDist = d; nearestId = orderedBeams[j].opId; }
      }
      if (inCol || minBeamDist <= 10) {
        if (!sealedVertices.some(v => hypot(v.xMm - px, v.yMm - py) <= 5)) {
          sealedVertices.push({ xMm: round2(px), yMm: round2(py), kind: inCol ? 'column_anchor' : 'beam_join' });
        }
      } else {
        const entry = { beamId: b.opId, endpoint: endKey, xMm: round2(px), yMm: round2(py), nearestTargetId: nearestId, clearGapMm: round2(minBeamDist) };
        openEnds.push(entry);
        if (minBeamDist >= 20 && minBeamDist <= 500) suspiciousGaps.push(entry);
      }
    }
  }

  return {
    beams: orderedBeams,
    beamColumnJoins,
    beamBeamJoins,
    beamConnectivity: {
      sealedVertexCount: sealedVertices.length,
      sealedVertices,
      openEndCount: openEnds.length,
      openEnds,
      suspiciousGapCount: suspiciousGaps.length,
      suspiciousGaps
    }
  };
}

export async function solveCadTopology(input) {
  const primitives = await loadGeometryPrimitives(input);
  const xform = makeTransform(input.calibration);
  const crop = input.cropBounds || null;
  const fixOffAxisDegrees = input.fixOffAxisDegrees ?? 0.5;
  const bridgeGapRangeMm = input.bridgeGapRangeMm ?? [0, 1500];
  const bridgeMode = input.bridgeMode ?? 'bimify_range';
  const cornerExtendMaxMm = input.cornerExtendMaxMm ?? 450;
  const columnSnapMaxMm = input.columnSnapMaxMm ?? 400;
  const beamSnapMaxMm = input.beamSnapMaxMm ?? 450;
  const minPairOverlapMm = input.minPairOverlapMm ?? 80;
  const minWallLengthMm = input.minWallLengthMm ?? 150;
  const minBeamLengthMm = input.minBeamLengthMm ?? 300;
  const wallLayers = input.wallLayers || [];
  const curtainWallLayers = input.curtainWallLayers || [];
  const columnLayers = input.columnLayers || [];
  const beamLayers = input.beamLayers || [];
  const foundationLayers = input.foundationLayers || [];
  const pileLayers = input.pileLayers || [];
  const railingLayers = input.railingLayers || [];
  const floorLayers = input.floorLayers || [];
  const floorOpeningLayers = input.floorOpeningLayers || [];
  const roofLayers = input.roofLayers || [];
  const doorLayers = input.doorLayers || [];
  const windowLayers = input.windowLayers || [];
  const wallThicknessRules = input.wallThicknessRules || [];
  const beamWidthRules = input.beamWidthRules || [];
  const noBridgeZones = input.noBridgeZones || [];
  const slopedWallSpecs = Array.isArray(input.slopedWalls) ? input.slopedWalls : [];

  const hasStructuralInput = beamLayers.length > 0 || columnLayers.length > 0 || foundationLayers.length > 0 || pileLayers.length > 0 || floorLayers.length > 0 || roofLayers.length > 0 || railingLayers.length > 0 || curtainWallLayers.length > 0 || slopedWallSpecs.length > 0;
  if ((!Array.isArray(wallThicknessRules) || wallThicknessRules.length === 0) && !hasStructuralInput) {
    throw new Error('Provide wallThicknessRules (for architecture walls) and/or structural layers (columnLayers, beamLayers, foundationLayers, floorLayers, curtainWallLayers, slopedWalls).');
  }

  const rawWallSegments = [];
  const curvedSegments = [];
  let offAxisFixedCount = 0;

  const pushSeg = (p1, p2, layer, handle) => {
    const a = xform(p1);
    const b = xform(p2);
    if (!segmentInCrop(a.x, a.y, b.x, b.y, crop)) return;
    const fixed = fixOffAxisSegment({ x1: a.x, y1: a.y, x2: b.x, y2: b.y, layer, handle }, fixOffAxisDegrees);
    if (fixed.offAxisFixed) offAxisFixedCount++;
    const canon = canonicalizeSegment(fixed);
    if (canon && canon.len >= 20) rawWallSegments.push(canon);
  };

  if (Array.isArray(wallThicknessRules) && wallThicknessRules.length > 0) {
    for (const prim of primitives) {
      const t = prim.t || prim.type;
      const layer = prim.l || prim.layer || '0';
      const handle = prim.h || null;
      const isWallLayer = wallLayers.length === 0 || matchLayer(layer, wallLayers);
      if (!isWallLayer) continue;

      if (t === 'LINE' && Array.isArray(prim.p1) && Array.isArray(prim.p2)) {
        pushSeg(prim.p1, prim.p2, layer, handle);
      } else if ((t === 'LWPOLYLINE' || t === 'POLYLINE') && Array.isArray(prim.pts) && prim.pts.length >= 2) {
        const pts = prim.pts;
        const bulges = Array.isArray(prim.b) ? prim.b : null;
        const closed = prim.c === true || prim.closed === true;
        const segCount = closed ? pts.length : pts.length - 1;
        for (let i = 0; i < segCount; i++) {
          const p1 = pts[i];
          const p2 = pts[(i + 1) % pts.length];
          const bulge = bulges ? Number(bulges[i] ?? 0) : 0;
          if (Math.abs(bulge) > 1e-4) {
            curvedSegments.push({ layer, handle, p1: xform(p1), p2: xform(p2), bulge });
          } else {
            pushSeg(p1, p2, layer, handle);
          }
        }
      } else if (t === 'ARC' && Array.isArray(prim.p)) {
        curvedSegments.push({ layer, handle, center: xform(prim.p), radiusMm: prim.r, a1: prim.a1, a2: prim.a2 });
      }
    }
  }

  // Deduplicate exact/near-identical wall face segments.
  const dedupedWallSegs = [];
  const seenSegKey = new Set();
  for (const s of rawWallSegments) {
    const key = `${s.layer}:${Math.round(s.x1)}:${Math.round(s.y1)}:${Math.round(s.x2)}:${Math.round(s.y2)}`;
    if (!seenSegKey.has(key)) {
      seenSegKey.add(key);
      dedupedWallSegs.push(s);
    }
  }

  const levelElevationMm = input.levelElevationMm ?? 0;
  const beamElevationMm = input.beamElevationMm ?? (levelElevationMm + (input.heightMm ?? 3000));
  const foundationElevationMm = input.foundationElevationMm ?? levelElevationMm;

  const columns = extractClosedRects(primitives, columnLayers, xform, crop)
    .map((c, idx) => ({ ...c, opId: `col_${idx + 1}` }));

  let foundations = extractClosedRects(primitives, foundationLayers, xform, crop, { minMm: 300, maxMm: 12000 })
    .map((f, idx) => ({ ...f, elevationMm: round2(foundationElevationMm), opId: `fndn_${idx + 1}` }));
  const foundationContoursByBlock = new Map();
  for (const f of foundations) {
    if (!f.handle || !f.sourceBlock) continue;
    const key = JSON.stringify([f.handle, f.sourceBlock, f.layer]);
    if (!foundationContoursByBlock.has(key)) foundationContoursByBlock.set(key, []);
    foundationContoursByBlock.get(key).push(f);
  }
  const ambiguousFoundationOpIds = new Set();
  const foundationContourIssues = [];
  for (const group of foundationContoursByBlock.values()) {
    const coincident = group.filter(f => group.some(g => g !== f && hypot(f.cx - g.cx, f.cy - g.cy) <= 30));
    if (!coincident.length) continue;
    for (const f of coincident) ambiguousFoundationOpIds.add(f.opId);
    const { handle, sourceBlock, layer } = coincident[0];
    foundationContourIssues.push({
      handle, sourceBlock, layer, reason: 'coincident_foundation_contours_in_block',
      contours: coincident.map(f => ({
        xMm: f.cx, yMm: f.cy, widthMm: f.widthMm, depthMm: f.depthMm, rotationDegrees: f.rotationDegrees
      }))
    });
  }
  if (foundations.length === 0 && input.alignFoundationsToColumns === true && columns.length > 0) {
    foundations = columns.map((c, idx) => ({
      cx: c.cx,
      cy: c.cy,
      widthMm: c.widthMm,
      depthMm: c.depthMm,
      halfX: c.halfX,
      halfY: c.halfY,
      rotationDegrees: c.rotationDegrees,
      elevationMm: round2(foundationElevationMm),
      alignedColumnOpId: c.opId,
      opId: `fndn_${idx + 1}`
    }));
  }

  const foundationSize = f => `${f.widthMm}x${f.depthMm}`;
  const eligibleFoundations = foundations.filter(f => !ambiguousFoundationOpIds.has(f.opId));
  const foundationCountsBySize = new Map();
  for (const f of eligibleFoundations) {
    const size = foundationSize(f);
    foundationCountsBySize.set(size, (foundationCountsBySize.get(size) ?? 0) + 1);
  }
  const foundationSymbols = mappedFamilySymbols(foundationCountsBySize, input.foundationSymbolMap, input.foundationSymbolId);
  const mappedFoundations = eligibleFoundations.filter(f => foundationSymbols.has(foundationSize(f)));
  const foundationMappingIssues = [...foundationCountsBySize]
    .filter(([size]) => !foundationSymbols.has(size))
    .map(([size, count]) => ({ size, count, reason: 'foundation_symbol_required_for_size' }));

  const piles = extractCircularPiles(primitives, pileLayers.length ? pileLayers : foundationLayers, xform, crop)
    .map((p, idx) => ({ ...p, elevationMm: round2(foundationElevationMm), opId: `pile_${idx + 1}` }));
  const pileCountsByDiameter = new Map();
  for (const p of piles) pileCountsByDiameter.set(p.diameterMm, (pileCountsByDiameter.get(p.diameterMm) ?? 0) + 1);
  const distinctPileDiametersMm = [...pileCountsByDiameter.keys()].sort((a, b) => a - b);
  const pileSymbols = mappedFamilySymbols(pileCountsByDiameter, input.pileSymbolMap, input.pileSymbolId);
  const pileMappingIssues = distinctPileDiametersMm.filter(diameterMm => !pileSymbols.has(diameterMm))
    .map(diameterMm => ({ diameterMm, count: pileCountsByDiameter.get(diameterMm), reason: 'pile_symbol_required_for_diameter' }));
  const railingResult = extractRailingPaths(primitives, railingLayers, xform, crop, {
    filterStairTreadsAndArrows: input.filterStairTreadsAndArrows,
    stairBBoxes: input.stairBBoxes,
    collapseDoubleLineRailings: input.collapseDoubleLineRailings,
    chainRailingSegments: input.chainRailingSegments,
    chainToleranceMm: input.railingChainToleranceMm
  });

  const rawFloors = extractClosedFloorPolygons(primitives, floorLayers, xform, crop, levelElevationMm);
  const explicitFloorOpenings = extractClosedFloorPolygons(primitives, floorOpeningLayers, xform, crop, levelElevationMm, { minAreaM2: 0.1, prefix: 'void' });
  const { floors, floorOpeningIssues } = nestFloorOpenings(rawFloors, explicitFloorOpenings, input.autoNestFloorVoids !== false);

  const roofElevationMm = input.roofElevationMm ?? levelElevationMm;
  const roofs = extractClosedFloorPolygons(primitives, roofLayers, xform, crop, roofElevationMm, { prefix: 'roof' });
  const canRouteCurtainWall = Number.isSafeInteger(input.curtainWallTypeId) && input.curtainWallTypeId > 0;
  const { detected: detectedCurtainWalls, facade: facadeCurtainWalls } =
    extractCurtainWallSegments(primitives, curtainWallLayers, xform, crop, fixOffAxisDegrees, minWallLengthMm);
  const curtainThicknessMm = Number.isFinite(input.curtainWallThicknessMm) && input.curtainWallThicknessMm > 0
    ? input.curtainWallThicknessMm : 200;
  const rawCurtainWalls = canRouteCurtainWall
    ? detectedCurtainWalls.map(s => canonicalizeSegment({ ...s, curtain: true, thicknessMm: curtainThicknessMm }))
    : [];

  const rawDoors = extractOpenings(primitives, doorLayers, 'door', xform, crop, fixOffAxisDegrees);
  const rawWindows = extractOpenings(primitives, windowLayers, 'window', xform, crop, fixOffAxisDegrees);
  const pairedWalls = wallThicknessRules.length > 0 ? pairDoubleLines(dedupedWallSegs, wallThicknessRules, minPairOverlapMm) : [];
  const canFindWallOpenings = doorLayers.length > 0 || windowLayers.length > 0;
  const spans = canFindWallOpenings ? wallOpeningSpans(pairedWalls, dedupedWallSegs, wallThicknessRules) : [];
  const allOpenings = canFindWallOpenings ? openingEvidence(primitives, [...rawDoors, ...rawWindows], spans,
    [...pairedWalls, ...rawCurtainWalls], columns, input, xform, crop) : [];
  const mergedWalls = pairedWalls.length > 0 ? mergeCollinearWalls(pairedWalls, {
    bridgeGapRangeMm,
    noBridgeZones,
    bridgeMode,
    columns,
    openings: allOpenings,
    bridgeWideOpeningGaps: input.bridgeGapRangeMm === undefined
  }) : [];
  const cornerResult = mergedWalls.length > 0 ? solveCornerGraph(mergedWalls, columns, {
    cornerExtendMaxMm,
    columnSnapMaxMm,
    minWallLengthMm
  }) : { walls: [], columnJoins: [], wallJoins: [] };

  const wallCleanup = cleanWallSegments(cornerResult.walls, rawCurtainWalls, columns, allOpenings);
  // A footprint uses the source enclosure even where a wall is shortened
  // for glazing or a hosted cut. These axes never become placement aliases.
  const floorBoundary = input.includeFloorBoundaryEvidence && rawCurtainWalls.length
    ? cleanWallSegments(cornerResult.walls, rawCurtainWalls, columns, allOpenings, { mixedDuplicates: true })
    : null;
  const mergedCurtains = canRouteCurtainWall ? mergeCollinearWalls(facadeCurtainWalls.map(wall => ({ ...wall, thicknessMm: curtainThicknessMm })), {
    bridgeGapRangeMm: [0, 200], collinearToleranceMm: 25, noBridgeZones
  }).filter(wall => wall.len >= minWallLengthMm && (wall.len >= 450 ||
    [...facadeCurtainWalls, ...wallCleanup.walls].some(other => other.len >= 450 &&
      [[wall.x1, wall.y1], [wall.x2, wall.y2]].some(([x, y]) =>
        pointToSegDist(x, y, other.x1, other.y1, other.x2, other.y2) <= 250)) ||
    columns.some(c => [[wall.x1, wall.y1], [wall.x2, wall.y2]].some(([x, y]) =>
      hypot(Math.max(0, Math.abs(x - c.cx) - c.halfX), Math.max(0, Math.abs(y - c.cy) - c.halfY)) <= 250))))
    .map(wall => ({ ...wall, curtain: true })) : [];
  const curtainEntrances = routeCurtainEntrances(allOpenings, wallCleanup.walls, mergedCurtains, columns, input);
  const cornerIndices = new Map(cornerResult.walls.map((wall, i) => [wall, i]));
  const oldToNew = new Map();
  const baseWalls = [...wallCleanup.walls, ...curtainEntrances.hosts];
  const bindingCurtains = wallCleanup.curtainWalls;
  const infillWalls = addOpeningInfillWalls(baseWalls, bindingCurtains, allOpenings, columns, noBridgeZones);
  const provisionalWalls = orderWallsTopologically([...baseWalls, ...infillWalls]);
  const provisionalById = new Map(provisionalWalls.map((wall, idx) => {
    wall.opId = `wall_${idx + 1}`;
    return [wall.opId, wall];
  }));
  const { bound, unbound: unboundOpenings } = bindOpeningsToWalls(allOpenings, provisionalWalls, bindingCurtains, input);
  const reconciled = reconcileCurtainWalls(provisionalWalls, curtainEntrances.curtainWalls, bound, input, curtainThicknessMm);
  const finalIndices = new Map();
  const rawOrderedWalls = orderWallsTopologically(reconciled.walls).map((wall, idx) => {
    finalIndices.set(wall, idx);
    const original = cornerIndices.get(reconciled.originByFragment.get(wall) ?? wall);
    if (original !== undefined) {
      if (!oldToNew.has(original)) oldToNew.set(original, []);
      oldToNew.get(original).push(idx);
    }
    return { ...wall, opId: `wall_${idx + 1}` };
  });
  const wallHealResult = input.healWallGapsAndColumnBoxes !== false
    ? healWallGeometryGapsAndColumnBoxes(rawOrderedWalls, columns, bound, {
        maxSnapMm: input.wallEndpointSnapMaxMm ?? 300
      })
    : { walls: rawOrderedWalls, stats: { prunedColumnBoxWallCount: 0, snappedWallEndpointCount: 0, snappedWallColumnEndpointCount: 0, healedFloatingHostedWallCount: 0 } };
  const orderedWalls = wallHealResult.walls;
  const curtainWallSegs = reconciled.curtains.map((w, idx) => ({ ...w, opId: `cw_${idx + 1}` }));

  const beamResult = solveStructuralBeams(primitives, beamLayers, columns, {
    xform,
    crop,
    fixOffAxisDegrees,
    beamWidthRules,
    beamExtractionMode: input.beamExtractionMode ?? 'auto',
    beamSymbolId: input.beamSymbolId,
    defaultBeamWidthMm: input.defaultBeamWidthMm ?? 250,
    beamElevationMm,
    beamSnapMaxMm,
    minPairOverlapMm,
    minBeamLengthMm
  });
  const orderedBeams = beamResult.beams;

  const boundOpenings = bound.filter(opening => {
    if (opening.curtainConflict) {
      unboundOpenings.push({ ...opening, reason: 'curtain_opening_overlaps_another_opening' });
      return false;
    }
    if (opening.curtainAxis) {
      delete opening.hostWallId;
      delete opening.hostWallIdx;
      return true;
    }
    if (opening.standalone) return true;
    const idx = finalIndices.get(opening.trimmedHost ?? provisionalById.get(opening.hostWallId));
    delete opening.trimmedHost;
    if (idx === undefined) {
      unboundOpenings.push({ ...opening, reason: 'curtain_wall_cut_conflicts_with_host_span' });
      return false;
    }
    opening.hostWallIdx = idx;
    opening.hostWallId = orderedWalls[idx].opId;
    return true;
  });
  boundOpenings.forEach((o, idx) => {
    o.opId = `${o.kind}_${idx + 1}`;
    if (o.kind === 'window') o.sillHeightMm = resolveOpeningSillMm(o, input);
  });
  const parapets = roofParapetWalls([...orderedWalls, ...curtainWallSegs], roofs, floors, boundOpenings, input);
  const parapetHeightMm = roofParapetHeight(input.semanticParapetHeightMm);
  const railingBoundary = floorBoundary ?? wallCleanup;
  const railingProfiles = [...floors, ...(input.roofLevelId && input.roofLevelId !== levelId ? [] : roofs)];
  const hasRailings = Number.isSafeInteger(input.railingTypeId) && input.railingTypeId > 0;
  const rejectedRailings = input.deferRailingEdgeValidation && hasRailings ? new Set() : unsupportedRailingPaths(
    railingResult.paths.map(rail => rail.points), railingProfiles, [...railingBoundary.walls, ...railingBoundary.curtainWalls]);
  const railingPaths = railingResult.paths.filter(rail => !rejectedRailings.has(rail.points))
    .map((rail, idx) => ({ ...rail, opId: `rail_${idx + 1}` }));


  const connectivity = analyzeConnectivity(orderedWalls, columns, {locationLine:input.wallLocationLine,wallDisallowJoin:input.wallDisallowJoin});
  const table = buildComponentTable(orderedWalls, columns, boundOpenings, orderedBeams, foundations, floors);
  const canRouteFireShutter = (Number.isSafeInteger(input.fireShutterSymbolId) && input.fireShutterSymbolId > 0) ||
    (Number.isSafeInteger(input.fireShutterWallTypeId) && input.fireShutterWallTypeId > 0);
  const isSpecialtyResolved = o => {
    if (o.ambiguousSpecialtyTags) return false;
    if (resolveOpeningSymbolId(o, input)) return true;
    const cat = o.category;
    if (cat === 'curtain_wall' && canRouteCurtainWall) return true;
    if (cat === 'fire_shutter' && canRouteFireShutter) return true;
    if (canSplitOpeningCombo(o, input)) return true;
    return false;
  };
  const openingMappingIssues = boundOpenings.filter(o => (o.ambiguousSpecialtyTags ||
      explicitOpeningTypes.has(o.category)) && !isSpecialtyResolved(o))
    .map(o => ({ handle: o.handle, layer: o.layer, xMm: o.xMm, yMm: o.yMm,
      codes: o.ambiguousSpecialtyTags ?? [o.tagCode],
      reason: o.ambiguousSpecialtyTags ? 'ambiguous_specialty_opening_tags' : 'explicit_opening_type_required' }));

  // Build ready-to-preview multi-discipline Revit operations in strict topological order:
  // foundations -> columns -> walls (+ curtain/sloped) -> beams (primary first) -> slabs/roofs/curbs -> join_geometry -> facade finish -> openings -> rooms.
  const levelId = input.levelId;
  const topLevelId = input.topLevelId;
  const heightMm = input.heightMm ?? input.storyHeightMm ?? input.defaultStoryHeightMm ?? (input.isRoof ? 3600 : 3000);
  const baseOffsetMm = input.baseOffsetMm ?? 0;
  const topOffsetMm = input.topOffsetMm ?? 0;
  const emitJoinGeometry = input.emitJoinGeometry !== false;
  const operations = [];
  const roomPlacementIssues = [];
  const columnMappingIssues = [];
  const comboDecompositions = [];
  const emittedSlopedWalls = [];
  let curtainWallConfigured = false;
  let emittedCurtainWallCount = 0;
  let emittedFireShutterWallCount = 0;
  let facadeFinishPlan = { columnPaintCount: 0, beamPaintCount: 0, soffitPaintCount: 0, operations: [] };

  const ensureCurtainWallConfigured = () => {
    if (curtainWallConfigured || !canRouteCurtainWall) return;
    if (input.curtainWallGridConfig && typeof input.curtainWallGridConfig === 'object' && Object.keys(input.curtainWallGridConfig).length > 0) {
      operations.push({
        ...input.curtainWallGridConfig,
        operationType: 'configure_curtain_wall_type',
        id: 'cfg_curtain_wall',
        wallTypeId: input.curtainWallTypeId
      });
    }
    curtainWallConfigured = true;
  };

  if (Number.isSafeInteger(levelId) && levelId > 0) {
    for (const f of mappedFoundations) {
      operations.push({
        operationType: 'create_isolated_foundation',
        id: f.opId,
        symbolId: foundationSymbols.get(foundationSize(f)),
        levelId,
        point: { xMm: f.cx, yMm: f.cy, zMm: f.elevationMm },
        expectedPlanSize: { widthMm: f.widthMm, depthMm: f.depthMm },
        ...(f.rotationDegrees ? { rotationDegrees: f.rotationDegrees } : {})
      });
    }

    const emittedColumnIds = new Set();
    const canPlaceColumns = Number.isSafeInteger(topLevelId) && topLevelId > 0 &&
      ((input.columnSymbolMap && typeof input.columnSymbolMap === 'object') ||
        (Number.isSafeInteger(input.columnSymbolId) && input.columnSymbolId > 0));
    if (canPlaceColumns) {
      const colSizeCounts = new Map();
      for (const c of columns) {
        const k = `${c.widthMm}x${c.depthMm}`;
        colSizeCounts.set(k, (colSizeCounts.get(k) ?? 0) + 1);
      }
      const requireExactColMap = input.requireExactColumnSizeMap === true && colSizeCounts.size > 1;
      const unmappedColCounts = new Map();
      for (const c of columns) {
        const resolved = resolveColumnSymbol(c, input, requireExactColMap);
        if (!resolved) {
          const k = `${c.widthMm}x${c.depthMm}`;
          unmappedColCounts.set(k, (unmappedColCounts.get(k) ?? 0) + 1);
          continue;
        }
        emittedColumnIds.add(c.opId);
        operations.push({
          operationType: 'create_structural_column',
          id: c.opId,
          symbolId: resolved.symbolId,
          baseLevelId: levelId,
          topLevelId,
          baseOffsetMm,
          topOffsetMm,
          point: { xMm: c.cx, yMm: c.cy },
          ...(resolved.rotationDegrees ? { rotationDegrees: resolved.rotationDegrees } : {})
        });
      }
      for (const [size, count] of unmappedColCounts) {
        columnMappingIssues.push({ size, count, reason: 'column_symbol_required_for_size' });
      }
    }
    const hasColumns = emittedColumnIds.size > 0;

    for (const w of orderedWalls) {
      const wallLenMm = hypot(w.x2 - w.x1, w.y2 - w.y1);
      const forceDisallowJoin = input.wallDisallowJoin === true ||
        (w.disallowJoinStart && w.disallowJoinEnd) ||
        wallLenMm <= Math.max(450, (w.thicknessMm || 200) * 2.5);
      const wallOp = {
        operationType: 'create_wall',
        id: w.opId,
        wallTypeId: w.wallTypeId,
        levelId,
        ...(w.entranceHeightMm ? { heightMm: w.entranceHeightMm } : parapets.has(w) ? { heightMm: parapetHeightMm }
          : Number.isSafeInteger(topLevelId) && topLevelId > 0 ? { topLevelId, topOffsetMm } : { heightMm }),
        ...(baseOffsetMm !== 0 ? { offsetMm: baseOffsetMm } : {}),
        ...(w.structural ? { structural: true } : {}),
        ...(input.wallLocationLine ? { locationLine: input.wallLocationLine } : {}),
        ...(forceDisallowJoin
          ? { disallowJoin: true }
          : {
              ...(w.disallowJoinStart ? { disallowJoinStart: true } : {}),
              ...(w.disallowJoinEnd ? { disallowJoinEnd: true } : {}),
              ...(!w.disallowJoinStart && w.joinTypeStart ? { joinTypeStart: w.joinTypeStart } : {}),
              ...(!w.disallowJoinEnd && w.joinTypeEnd ? { joinTypeEnd: w.joinTypeEnd } : {})
            }),
        topologyPriority: w.priority ?? w.thicknessMm,
        start: { xMm: w.x1, yMm: w.y1 },
        end: { xMm: w.x2, yMm: w.y2 }
      };
      operations.push(wallOp);
    }

    if (canRouteCurtainWall && curtainWallSegs.length > 0) {
      ensureCurtainWallConfigured();
      for (const cw of curtainWallSegs) {
        emittedCurtainWallCount++;
        operations.push({
          operationType: 'create_wall',
          id: cw.opId,
          wallTypeId: input.curtainWallTypeId,
          levelId,
          ...(Number.isSafeInteger(topLevelId) && topLevelId > 0
            ? { topLevelId, topOffsetMm }
            : { heightMm }),
          ...(baseOffsetMm !== 0 ? { offsetMm: baseOffsetMm } : {}),
          disallowJoin: true,
          start: { xMm: cw.x1, yMm: cw.y1 },
          end: { xMm: cw.x2, yMm: cw.y2 }
        });
      }
    }

    for (let i = 0; i < slopedWallSpecs.length; i++) {
      const sw = slopedWallSpecs[i];
      const swId = sw.id || `sloped_wall_${i + 1}`;
      const swWallTypeId = sw.wallTypeId ?? wallThicknessRules[0]?.wallTypeId;
      if (!swWallTypeId) continue;
      const planned = planSlopedWallProfile({
        ...sw,
        id: swId,
        wallTypeId: swWallTypeId,
        levelId: sw.levelId ?? levelId,
        baseElevationMm: sw.baseElevationMm ?? levelElevationMm
      });
      emittedSlopedWalls.push({
        opId: swId,
        x1: sw.start.xMm,
        y1: sw.start.yMm,
        x2: sw.end.xMm,
        y2: sw.end.yMm,
        thicknessMm: sw.thicknessMm ?? 200,
        minZMm: planned.minZMm,
        maxZMm: planned.maxZMm,
        areaM2: planned.areaM2
      });
      operations.push(planned.operation);
    }

    const emittedBeamIds = new Set();
    for (const b of orderedBeams) {
      const sym = b.symbolId ?? input.beamSymbolId;
      if (Number.isSafeInteger(sym) && sym > 0) {
        emittedBeamIds.add(b.opId);
        operations.push({
          operationType: 'create_structural_beam',
          id: b.opId,
          symbolId: sym,
          levelId: input.beamLevelId ?? levelId,
          start: { xMm: b.x1, yMm: b.y1, zMm: b.elevationMm },
          end: { xMm: b.x2, yMm: b.y2, zMm: b.elevationMm },
          topologyPriority: b.topologyPriority
        });
      }
    }

    const hasFloors = Number.isSafeInteger(input.floorTypeId) && input.floorTypeId > 0;
    if (hasFloors) {
      const floorStructural = input.floorStructural !== false;
      const floorOffsetMm = Number.isFinite(input.floorOffsetMm) ? input.floorOffsetMm : 0;
      for (const fl of floors) {
        operations.push({
          operationType: 'create_floor',
          id: fl.opId,
          floorTypeId: input.floorTypeId,
          levelId,
          structural: floorStructural,
          ...(floorOffsetMm !== 0 ? { offsetMm: floorOffsetMm } : {}),
          boundary: fl.boundary,
          ...(fl.innerLoops?.length ? { innerLoops: fl.innerLoops } : {})
        });
      }
    }

    const emittedRoofIds = new Set();
    const hasRoofs = Number.isSafeInteger(input.roofTypeId) && input.roofTypeId > 0 && roofs.length > 0;
    if (hasRoofs) {
      const roofLevelId = Number.isSafeInteger(input.roofLevelId) && input.roofLevelId > 0 ? input.roofLevelId : levelId;
      const defaultRoofSlope = Number.isFinite(input.roofEdgeSlope) && input.roofEdgeSlope >= 0 ? input.roofEdgeSlope : 0;
      for (const rf of roofs) {
        emittedRoofIds.add(rf.opId);
        operations.push({
          operationType: 'create_footprint_roof',
          id: rf.opId,
          roofTypeId: input.roofTypeId,
          levelId: roofLevelId,
          boundary: rf.boundary,
          edgeSlopes: rf.boundary.map(() => defaultRoofSlope)
        });
      }
    }

    for (const p of piles) {
      const symbolId = pileSymbols.get(p.diameterMm);
      if (Number.isSafeInteger(symbolId) && symbolId > 0) {
        operations.push({
          operationType: 'create_isolated_foundation',
          id: p.opId,
          symbolId,
          levelId,
          point: { xMm: p.cx, yMm: p.cy, zMm: p.elevationMm }
        });
      }
    }

    const emittedCurbWalls = [];
    const hasCurbs = Number.isSafeInteger(input.railingCurbWallTypeId) && input.railingCurbWallTypeId > 0;
    const curbHeightMm = Number.isFinite(input.railingCurbHeightMm) && input.railingCurbHeightMm > 0 ? input.railingCurbHeightMm : 300;
    const railingOffsetMm = hasCurbs ? baseOffsetMm + curbHeightMm
      : Number.isFinite(input.railingOffsetMm) ? input.railingOffsetMm : 0;
    for (const rp of railingPaths) {
      if (hasRailings && !isSimpleRailingPath(rp.points)) continue;
      const curbIds = [];
      if (hasCurbs) {
        for (let i = 1; i < rp.points.length; i++) {
          const [start, end] = [rp.points[i - 1], rp.points[i]];
          if (!hasRailings && hypot(end.xMm - start.xMm, end.yMm - start.yMm) < 200) continue;
          const curbId = `curb_${emittedCurbWalls.length + 1}`;
          curbIds.push(curbId);
          emittedCurbWalls.push({ opId: curbId, x1: start.xMm, y1: start.yMm, x2: end.xMm, y2: end.yMm,
            thicknessMm: input.railingCurbThicknessMm ?? 200 });
          operations.push({
            operationType: 'create_wall',
            id: curbId,
            wallTypeId: input.railingCurbWallTypeId,
            levelId,
            heightMm: curbHeightMm,
            ...(baseOffsetMm !== 0 ? { offsetMm: baseOffsetMm } : {}),
            locationLine: 'WallCenterline',
            disallowJoin: true,
            start,
            end
          });
        }
      }
      if (hasRailings) {
        operations.push({
          operationType: 'create_railing',
          id: rp.opId,
          ...(curbIds.length && { dependencies: curbIds }),
          railingTypeId: input.railingTypeId,
          levelId,
          ...(railingOffsetMm !== 0 ? { offsetMm: railingOffsetMm } : {}),
          path: rp.points
        });
      }
    }

    if (emitJoinGeometry) {
      const emittedJoins = new Set();
      const pushJoin = (aId, bId, action = 'join') => {
        if (!aId || !bId || aId === bId) return;
        const key = aId < bId ? `${aId}:${bId}` : `${bId}:${aId}`;
        if (emittedJoins.has(key)) return;
        emittedJoins.add(key);
        operations.push({
          operationType: 'join_geometry',
          firstElementId: `@${aId}`,
          secondElementId: `@${bId}`,
          action,
          ignoreAlreadyJoined: true,
          skipIfUnjoinable: true
        });
      };

      if (hasColumns) {
        const colWallAction = input.ensureColumnCutsWall === true ? 'ensure_first_cuts' : 'join';
        for (const pair of cornerResult.columnJoins) {
          const cId = columns[pair.columnIdx]?.opId;
          if (!emittedColumnIds.has(cId)) continue;
          const c = columns[pair.columnIdx];
          const indices = oldToNew.get(pair.wallIdx) ?? [];
          for (const idx of indices) {
            const w = orderedWalls[idx];
            if (w.len === cornerResult.walls[pair.wallIdx].len ||
                pointToSegDist(c.cx, c.cy, w.x1, w.y1, w.x2, w.y2) <= Math.max(c.halfX, c.halfY) + w.thicknessMm * 0.5) {
              pushJoin(cId, w.opId, colWallAction);
            }
          }
        }
        for (const pair of beamResult.beamColumnJoins) {
          const cId = columns[pair.columnIdx]?.opId;
          const bId = orderedBeams[pair.beamIdx]?.opId;
          if (emittedColumnIds.has(cId) && emittedBeamIds.has(bId)) pushJoin(cId, bId);
        }
        for (const f of mappedFoundations) {
          const matchCol = columns.find(c => emittedColumnIds.has(c.opId) && (f.alignedColumnOpId
            ? c.opId === f.alignedColumnOpId
            : foundationContainsColumn(f, c)));
          if (matchCol) pushJoin(f.opId, matchCol.opId);
        }
      }
      for (const pair of cornerResult.wallJoins) {
        for (const idxA of oldToNew.get(pair.firstWallIdx) ?? []) {
          for (const idxB of oldToNew.get(pair.secondWallIdx) ?? []) {
            const a = orderedWalls[idxA], b = orderedWalls[idxB];
            const reaches = (wall, other) => [[wall.x1, wall.y1], [wall.x2, wall.y2]].some(([x, y]) =>
              pointToSegDist(x, y, other.x1, other.y1, other.x2, other.y2) <= (wall.thicknessMm + other.thicknessMm) / 2);
            if ((a.len === cornerResult.walls[pair.firstWallIdx].len &&
                b.len === cornerResult.walls[pair.secondWallIdx].len) || reaches(a, b) || reaches(b, a)) {
              pushJoin(orderedWalls[Math.min(idxA, idxB)].opId, orderedWalls[Math.max(idxA, idxB)].opId);
            }
          }
        }
      }
      for (const pair of beamResult.beamBeamJoins) {
        const aId = orderedBeams[pair.firstBeamIdx]?.opId;
        const bId = orderedBeams[pair.secondBeamIdx]?.opId;
        if (emittedBeamIds.has(aId) && emittedBeamIds.has(bId)) pushJoin(aId, bId);
      }
      if (hasFloors && emittedBeamIds.size > 0) {
        for (const fl of floors) {
          for (const b of orderedBeams) {
            if (!emittedBeamIds.has(b.opId)) continue;
            const mx = (b.x1 + b.x2) * 0.5;
            const my = (b.y1 + b.y2) * 0.5;
            if (mx >= fl.minX - 250 && mx <= fl.maxX + 250 && my >= fl.minY - 250 && my <= fl.maxY + 250) {
              pushJoin(b.opId, fl.opId);
            }
          }
        }
      }
      if (hasRoofs) {
        const roofJoinWalls = [...orderedWalls, ...emittedCurbWalls, ...emittedSlopedWalls];
        for (const rf of roofs) {
          if (!emittedRoofIds.has(rf.opId)) continue;
          for (const w of roofJoinWalls) {
            if (!wallOverlapsPolygonEdge(w, rf, 80)) continue;
            if (input.ensureWallCutsRoof === true) {
              pushJoin(w.opId, rf.opId, 'ensure_first_cuts');
            } else {
              pushJoin(w.opId, rf.opId, 'join');
              if (input.switchWallRoofJoinOrder === true) {
                operations.push({
                  operationType: 'join_geometry',
                  firstElementId: `@${w.opId}`,
                  secondElementId: `@${rf.opId}`,
                  action: 'switch_order',
                  skipIfUnjoinable: true
                });
              }
            }
          }
        }
      }
    }

    const wantsFacadeFinish =
      (Array.isArray(input.facadeFinishZones) && input.facadeFinishZones.length > 0) ||
      (Number.isSafeInteger(input.exteriorColumnFinishMaterialId) && input.exteriorColumnFinishMaterialId > 0) ||
      (Number.isSafeInteger(input.exteriorBeamFinishMaterialId) && input.exteriorBeamFinishMaterialId > 0);
    if (wantsFacadeFinish) {
      facadeFinishPlan = planFacadeStructuralFinish({
        walls: orderedWalls,
        columns: columns.filter(c => emittedColumnIds.has(c.opId)),
        beams: orderedBeams.filter(b => emittedBeamIds.has(b.opId)),
        zones: input.facadeFinishZones,
        defaultColumnMaterialId: input.exteriorColumnFinishMaterialId ?? null,
        defaultBeamMaterialId: input.exteriorBeamFinishMaterialId ?? input.exteriorColumnFinishMaterialId ?? null,
        defaultSoffitMaterialId: input.exteriorBeamSoffitMaterialId ?? input.exteriorBeamFinishMaterialId ?? input.exteriorColumnFinishMaterialId ?? null,
        paintBeamSoffits: input.paintBeamSoffits === true,
        paintColumnRevealCheeks: input.paintColumnRevealCheeks !== false,
        levelElevationMm,
        useAliasRefs: true
      });
      operations.push(...facadeFinishPlan.operations);
    }

    const wallById = new Map(orderedWalls.map(w => [w.opId, w]));
    for (const o of boundOpenings) {
      if (o.ambiguousSpecialtyTags) continue;
      const category = o.category;
      const symbolId = o.standalone || o.curtainAxis ? null : resolveOpeningSymbolId(o, input);
      const hostWall = wallById.get(o.hostWallId);
      const wallDx = hostWall ? (hostWall.x2 - hostWall.x1) : Math.cos(o.angleRad || 0);
      const wallDy = hostWall ? (hostWall.y2 - hostWall.y1) : Math.sin(o.angleRad || 0);
      const wallLen = hypot(wallDx, wallDy) || 1;
      const ux = wallDx / wallLen;
      const uy = wallDy / wallLen;
      const spanW = o.widthMm;
      const halfSpan = spanW * 0.5;

      if (Number.isSafeInteger(symbolId) && symbolId > 0) {
        const sillMm = o.kind === 'window' ? o.sillHeightMm : 0;
        operations.push({
          operationType: 'create_family_instance',
          id: o.opId,
          symbolId,
          hostElementId: `@${o.hostWallId}`,
          levelId,
          xMm: o.xMm,
          yMm: o.yMm,
          zMm: round2(levelElevationMm + sillMm),
          ...(o.tagCode ? { mark: o.tagCode } : {})
        });
      } else if (category === 'curtain_wall' && canRouteCurtainWall) {
        ensureCurtainWallConfigured();
        emittedCurtainWallCount++;
        const sillMm = resolveOpeningSillMm({ ...o, kind: 'window' }, input);
        const cwHeight = o.heightMm ?? (heightMm - sillMm);
        operations.push({
          operationType: 'create_wall',
          id: o.opId,
          wallTypeId: input.curtainWallTypeId,
          levelId,
          heightMm: Math.max(300, cwHeight),
          ...(baseOffsetMm + sillMm !== 0 ? { offsetMm: round2(baseOffsetMm + sillMm) } : {}),
          disallowJoin: true,
          start: { xMm: round2(o.curtainAxis.x1), yMm: round2(o.curtainAxis.y1) },
          end: { xMm: round2(o.curtainAxis.x2), yMm: round2(o.curtainAxis.y2) }
        });
      } else if (category === 'fire_shutter' && canRouteFireShutter) {
        if (!o.standalone && Number.isSafeInteger(input.fireShutterSymbolId) && input.fireShutterSymbolId > 0) {
          operations.push({
            operationType: 'create_family_instance',
            id: o.opId,
            symbolId: input.fireShutterSymbolId,
            hostElementId: `@${o.hostWallId}`,
            levelId,
            xMm: o.xMm,
            yMm: o.yMm,
            zMm: round2(levelElevationMm),
            ...(o.tagCode ? { mark: o.tagCode } : {})
          });
        } else {
          emittedFireShutterWallCount++;
          const shHeight = o.heightMm ?? heightMm;
          operations.push({
            operationType: 'create_wall',
            id: o.opId,
            wallTypeId: input.fireShutterWallTypeId,
            levelId,
            heightMm: Math.max(300, shHeight),
            ...(baseOffsetMm !== 0 ? { offsetMm: baseOffsetMm } : {}),
            disallowJoin: true,
            start: { xMm: round2(o.xMm - ux * halfSpan), yMm: round2(o.yMm - uy * halfSpan) },
            end: { xMm: round2(o.xMm + ux * halfSpan), yMm: round2(o.yMm + uy * halfSpan) }
          });
        }
      } else if (category === 'door_window_combo') {
        const parts = comboOpeningParts(o, input, ux, uy, o.xMm, o.yMm);
        if (!parts) continue;
        const { door, windows } = parts;
        const winSillMm = resolveOpeningSillMm({ ...o, kind: 'window' }, input, true);
        const doorOpId = `${o.opId}_door`;
        const winOpId = `${o.opId}_win`;
        operations.push({
          operationType: 'create_family_instance',
          id: doorOpId,
          symbolId: door.symbolId,
          hostElementId: `@${o.hostWallId}`,
          levelId,
          xMm: round2(o.xMm + ux * door.offset),
          yMm: round2(o.yMm + uy * door.offset),
          zMm: round2(levelElevationMm),
          ...(o.tagCode ? { mark: `${o.tagCode}-D` } : {})
        });
        const windowOps = windows.map((window, i) => ({
          operationType: 'create_family_instance',
          id: i ? `${winOpId}_${i + 1}` : winOpId,
          symbolId: window.symbolId,
          hostElementId: `@${o.hostWallId}`,
          levelId,
          xMm: round2(o.xMm + ux * window.offset),
          yMm: round2(o.yMm + uy * window.offset),
          zMm: round2(levelElevationMm + winSillMm),
          ...(o.tagCode ? { mark: `${o.tagCode}-W${i ? i + 1 : ''}` } : {})
        }));
        operations.push(...windowOps);
        comboDecompositions.push({
          sourceOpId: o.opId,
          tagCode: o.tagCode,
          totalWidthMm: spanW,
          doorWidthMm: door.widthMm,
          windowWidthMm: o.widthMm - door.widthMm,
          doorOpId,
          windowOpId: winOpId,
          ...(windows.length > 1 && { sideWindows: windows.map((window, i) => ({
            widthMm: window.widthMm, opId: windowOps[i].id
          })) })
        });
      }
    }

    if (Array.isArray(input.roomLabels) && input.roomLabels.length > 0) {
      let rIdx = 1;
      for (const rl of input.roomLabels) {
        if (!rl?.name || !Number.isFinite(rl.xMm) || !Number.isFinite(rl.yMm)) continue;
        if (crop && !pointInBox(rl.xMm, rl.yMm, crop)) {
          roomPlacementIssues.push({ name: rl.name, xMm: rl.xMm, yMm: rl.yMm, reason: 'room_label_outside_crop' });
          continue;
        }
        // Do not guess which enclosure owns an isolated label point. A caller-supplied
        // reviewed wall-id scope can, however, explicitly tie this room to risky endpoints.
        const boundaryWallIds=Array.isArray(rl.boundaryWallIds) && rl.boundaryWallIds.length>0
          && rl.boundaryWallIds.every(id=>typeof id==='string' && orderedWalls.some(w=>w.opId===id))
          ? new Set(rl.boundaryWallIds):null;
        const relevant=boundaryWallIds ? connectivity.roomTopologyRisks.filter(r=>boundaryWallIds.has(r.wallId)&&boundaryWallIds.has(r.relatedWallId)) : [];
        if (relevant.length) {
          roomPlacementIssues.push({name:rl.name,xMm:rl.xMm,yMm:rl.yMm,
            reason:'room_topology_face_contact_axis_disconnected',requiresNativeRoomReview:true,
            reviewedBoundaryWallIds:[...boundaryWallIds],risks:relevant});
          continue;
        }
        operations.push({
          operationType: 'create_room',
          id: `room_${rIdx}`,
          levelId,
          name: String(rl.name).trim(),
          number: String(rl.number || `${input.roomNumberPrefix || 'R'}${String(rIdx).padStart(2, '0')}`).trim(),
          xMm: round2(rl.xMm),
          yMm: round2(rl.yMm)
        });
        rIdx++;
      }
    }
  }

  let writtenSvgPath = null;
  let writtenCsvPath = null;
  const svgContent = renderTopologySvg({
    rawSegments: dedupedWallSegs,
    walls: orderedWalls,
    columns,
    beams: orderedBeams,
    foundations,
    floors,
    openings: boundOpenings,
    connectivity,
    beamConnectivity: beamResult.beamConnectivity
  });
  if (typeof input.outputSvgPath === 'string' && input.outputSvgPath.trim()) {
    writtenSvgPath = await writeNewArtifact(input.outputSvgPath, svgContent, '.svg');
  }
  if (typeof input.outputCsvPath === 'string' && input.outputCsvPath.trim()) {
    writtenCsvPath = await writeNewArtifact(input.outputCsvPath, table.csv, '.csv');
  }

  const distinctColumnSizes = [...new Set(columns.map(c => `${c.widthMm}x${c.depthMm}`))].sort();
  const distinctBeamWidthsMm = [...new Set(orderedBeams.map(b => b.widthMm))].sort((a, b) => a - b);
  const distinctFoundationSizes = [...new Set(foundations.map(foundationSize))].sort();
  const distinctDoorWidthsMm = [...new Set(boundOpenings.filter(o => o.kind === 'door').map(o => o.widthMm))].sort((a, b) => a - b);
  const distinctWindowWidthsMm = [...new Set(boundOpenings.filter(o => o.kind === 'window').map(o => o.widthMm))].sort((a, b) => a - b);
  const boundOpeningCountsByCode = {};
  const placedOpeningCountsByCode = {};
  const placedOpeningCountsByCategory = {};
  const placementIds = new Set(operations.filter(op => ['create_wall', 'create_family_instance'].includes(op.operationType)).map(op => op.id));
  const wallsById = new Map(orderedWalls.map(wall => [wall.opId, wall]));
  const collisionWalls = [...orderedWalls, ...curtainWallSegs];
  const placedExteriorDoors = [];
  let placedOpeningCount = 0;
  let placedExteriorDoorCount = 0;
  let openingPerpendicularWallCollisionCount = 0;
  let untaggedBoundOpeningCount = 0;
  for (const o of boundOpenings) {
    if (o.tagCode) {
      const code = String(o.tagCode).toUpperCase().trim();
      boundOpeningCountsByCode[code] = (boundOpeningCountsByCode[code] || 0) + 1;
    } else {
      untaggedBoundOpeningCount++;
    }
    const placed = placementIds.has(o.opId) ||
      (placementIds.has(`${o.opId}_door`) && placementIds.has(`${o.opId}_win`));
    if (!placed) continue;
    placedOpeningCount++;
    if (o.tagCode) placedOpeningCountsByCode[o.tagCode] = (placedOpeningCountsByCode[o.tagCode] ?? 0) + 1;
    const category = o.category === 'other' ? o.kind : o.category;
    placedOpeningCountsByCategory[category] = (placedOpeningCountsByCategory[category] ?? 0) + 1;
    const host = wallsById.get(o.hostWallId);
    if (host && isExteriorOpening(o, host, collisionWalls)) {
      placedExteriorDoorCount++;
      placedExteriorDoors.push({ mark: o.tagCode ?? o.opId, xMm: o.xMm, yMm: o.yMm });
    }
    const axis = host ?? openingAxisSpan(o, { thicknessMm: 200 });
    const at = wallAlong(axis, o.xMm, o.yMm);
    openingPerpendicularWallCollisionCount += collisionWalls.filter(other =>
      angleDiffRad(axis.angle, other.angle) >= 70 * DEG && openingCrossesWall(axis, at, o.widthMm, other)).length;
  }

  let floorBoundaryWalls;
  if (floorBoundary && Number.isSafeInteger(levelId) && levelId > 0) {
    const placementWallIds = new Set([...orderedWalls, ...curtainWallSegs].map(wall => wall.opId));
    const sourceWalls = [...floorBoundary.walls, ...floorBoundary.curtainWalls, ...curtainEntrances.hosts, ...infillWalls];
    floorBoundaryWalls = sourceWalls.map(wall => ({
      operationType: 'create_wall',
      ...(wall.entranceHeightMm ? { heightMm: wall.entranceHeightMm }
        : Number.isSafeInteger(topLevelId) && topLevelId > 0 ? { topLevelId, topOffsetMm } : { heightMm }),
      offsetMm: baseOffsetMm,
      start: { xMm: wall.x1, yMm: wall.y1 }, end: { xMm: wall.x2, yMm: wall.y2 }
    }));
    floorBoundaryWalls.push(...operations.filter(op => op.operationType === 'create_wall' && !placementWallIds.has(op.id)));
  }

  const topologyIR = buildCadTopologyIR(
    {
      walls: orderedWalls,
      columns,
      openings: boundOpenings,
      unboundOpenings,
      floors,
      connectivity,
    },
    {
      sourceMetadata: {
        sourceFile: input.geometryJsonlPath ?? input.sourceFile ?? null,
        sourceSha256: input.sourceSha256 ?? null,
        calibration: input.calibration ?? null,
        proxyEntityCount: input.proxyEntityCount ?? 0,
        modelSpaceEntityCount: input.modelSpaceEntityCount ?? primitives.length,
        dimensions: input.dimensions ?? [],
      },
      errorBudget: input.errorBudget ?? {},
    }
  );

  // This diagnostic does not change accepted wall geometry or infer room ownership from
  // a label point. A native room topology/approved join review is still mandatory.
  for (const risk of connectivity.roomTopologyRisks) {
    topologyIR.reviewQueue.push({ reviewId: 'room_axis_contact_'+(topologyIR.reviewQueue.length+1),
      kind:risk.code, elementRef:risk.wallId, severity:'review_required',
      detail:'Projected end-face contact with disconnected wall axis; native Room topology and join strategy require review.',
      evidence:risk });
  }
  topologyIR.summary.reviewQueueCount=topologyIR.reviewQueue.length;
  topologyIR.summary.roomTopologyReviewRequired=connectivity.roomTopologyRisks.length>0;
  const irEmission = input.emitFromIR === true
    ? emitRevitOperationsFromIR(topologyIR, {
        levelId,
        heightMm,
        levelElevationMm,
        defaultWallTypeId: input.defaultWallTypeId ?? null,
        wallTypeByThicknessMm: input.wallTypeByThicknessMm ?? {},
        defaultColumnSymbolId: input.defaultColumnSymbolId ?? null,
        defaultDoorSymbolId: input.defaultDoorSymbolId ?? null,
        defaultWindowSymbolId: input.defaultWindowSymbolId ?? null,
        floorTypeId: input.floorTypeId ?? null,
        approvedReviewIds: input.approvedReviewIds ?? [],
      })
    : undefined;

  return {
    status: 'cad_topology_solved',
    candidateOnly: true,
    readOnly: !writtenSvgPath && !writtenCsvPath,
    topologyIR,
    ...(irEmission ? { irEmission } : {}),
    summary: {
      rawWallSegmentCount: dedupedWallSegs.length,
      offAxisFixedCount,
      curvedWallSegmentCount: curvedSegments.length,
      pairedWallCount: pairedWalls.length,
      mergedWallCount: mergedWalls.length,
      solvedWallCount: orderedWalls.length,
      deduplicatedWallCount: wallCleanup.duplicateCount + reconciled.trimmedWallCount -
        new Set(reconciled.originByFragment.values()).size,
      isolatedWallStubCount: wallCleanup.stubCount,
      parapetWallCount: parapets.size,
      curtainWallSegmentCount: canRouteCurtainWall ? curtainWallSegs.length : detectedCurtainWalls.length,
      curtainWallSegmentsBeforeMerge: wallCleanup.curtainWalls.length,
      curtainWallRunsAfterMerge: mergedCurtains.length,
      curtainSolidWallTrimmedCount: reconciled.trimmedWallCount,
      curtainSolidWallOverlapCount: reconciled.overlapCount,
      emittedCurtainWallCount,
      emittedFireShutterWallCount,
      comboDecomposedCount: comboDecompositions.length,
      slopedWallCount: emittedSlopedWalls.length,
      columnCount: columns.length,
      beamCount: orderedBeams.length,
      primaryBeamCount: orderedBeams.filter(b => b.isPrimary).length,
      foundationCount: foundations.length,
      foundationContourIssueCount: foundationContourIssues.length,
      foundationMappingIssueCount: foundationMappingIssues.length,
      pileCount: piles.length,
      distinctPileDiametersMm,
      railingPathCount: railingPaths.length,
      ...railingResult.diagnostics,
      filteredNonEdgeRailingPaths: rejectedRailings.size,
      ...summarizeRailingCurbs(operations),
      floorCount: floors.length,
      floorInnerLoopCount: floors.reduce((sum, fl) => sum + (fl.innerLoops?.length ?? 0), 0),
      floorOpeningIssueCount: floorOpeningIssues.length,
      roofCount: roofs.length,
      columnMappingIssueCount: columnMappingIssues.length,
      facadeColumnPaintCount: facadeFinishPlan.columnPaintCount,
      facadeBeamPaintCount: facadeFinishPlan.beamPaintCount,
      facadeBeamSoffitPaintCount: facadeFinishPlan.soffitPaintCount,
      boundOpeningCount: boundOpenings.length,
      shiftedOpeningCount: boundOpenings.filter(o => Math.abs(o.hostShiftMm) >= 0.01).length,
      unboundOpeningCount: unboundOpenings.length,
      untaggedBoundOpeningCount,
      boundOpeningCountsByCode,
      placedOpeningCount,
      placedOpeningCountsByCode,
      placedOpeningCountsByCategory,
      placedExteriorDoorCount,
      ...wallHealResult.stats,
      entranceStepCandidates: Math.abs(levelElevationMm) <= 500
        ? (railingResult?.diagnostics?.treadArrays ?? []).map(arr => {
            let nearest = null;
            let nearestDist = Infinity;
            for (const door of placedExteriorDoors) {
              const d = hypot(arr.centroid.xMm - door.xMm, arr.centroid.yMm - door.yMm);
              if (d < nearestDist) { nearestDist = d; nearest = door; }
            }
            return nearest && nearestDist <= 5000
              ? { ...arr, nearDoorMark: nearest.mark, distanceToDoorMm: round2(nearestDist) }
              : null;
          }).filter(Boolean)
        : [],
      openingPerpendicularWallCollisionCount,
      curtainEntranceCount: curtainEntrances.hosts.length,
      openingMappingIssueCount: openingMappingIssues.length,
      roomPlacementIssueCount: roomPlacementIssues.length,
      sealedCornerVertexCount: connectivity.sealedVertexCount,
      openEndCount: connectivity.openEndCount,
      suspiciousCornerGapCount: connectivity.suspiciousGapCount,
      roomTopologyRiskCount: connectivity.roomTopologyRisks.length,
      beamSealedVertexCount: beamResult.beamConnectivity.sealedVertexCount,
      beamSuspiciousGapCount: beamResult.beamConnectivity.suspiciousGapCount,
      emittedOperationCount: operations.length,
      distinctColumnSizes,
      distinctBeamWidthsMm,
      distinctFoundationSizes,
      distinctDoorWidthsMm,
      distinctWindowWidthsMm
    },
    artifacts: {
      svgPreviewPath: writtenSvgPath,
      componentTableCsvPath: writtenCsvPath
    },
    connectivity: {
      sealedVertexCount: connectivity.sealedVertexCount,
      openEndCount: connectivity.openEndCount,
      suspiciousGapCount: connectivity.suspiciousGapCount,
      suspiciousGaps: connectivity.suspiciousGaps.slice(0, 50),
      roomTopologyRiskCount:connectivity.roomTopologyRisks.length,
      roomTopologyRisks:connectivity.roomTopologyRisks.slice(0,50)
    },
    beamConnectivity: {
      sealedVertexCount: beamResult.beamConnectivity.sealedVertexCount,
      openEndCount: beamResult.beamConnectivity.openEndCount,
      suspiciousGapCount: beamResult.beamConnectivity.suspiciousGapCount,
      suspiciousGaps: beamResult.beamConnectivity.suspiciousGaps.slice(0, 50)
    },
    curvedSegments: curvedSegments.slice(0, 50),
    unboundOpenings: unboundOpenings.slice(0, 50),
    openingMappingIssues: openingMappingIssues.slice(0, 50),
    comboDecompositions: comboDecompositions.slice(0, 50),
    slopedWalls: emittedSlopedWalls.slice(0, 50),
    foundationContourIssues: foundationContourIssues.slice(0, 50),
    foundationMappingIssues: foundationMappingIssues.slice(0, 50),
    columnMappingIssues: columnMappingIssues.slice(0, 50),
    floorOpeningIssues: floorOpeningIssues.slice(0, 50),
    ...(explicitFloorOpenings.length && { floorOpeningCandidates: explicitFloorOpenings.map(({ opId, boundary }) =>
      ({ id: opId, kind: 'cad_floor_void', polygon: boundary })) }),
    ...(floorBoundaryWalls && { floorBoundaryWalls }),
    roomPlacementIssues: roomPlacementIssues.slice(0, 50),
    pileCandidates: piles.slice(0, 50),
    pileMappingIssues,
    componentTableRows: table.rows.slice(0, 200),
    operations
  };
}
