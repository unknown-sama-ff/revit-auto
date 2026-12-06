import { validateOperations } from './workflows.mjs';

const validId = id => Number.isSafeInteger(id) && id > 0;
const round2 = v => Math.round(v * 100) / 100;

const NO_CEILING_ROOM_RE = /楼梯|梯间|电梯|机房|水泵|配电|变电|消防|风机|管道井|管井|风井|烟道|弱电井|强电井|电井|水井|设备|空调机|制冷|锅炉|车库|坡道|阳台|露台|屋面|挑空|中庭|stair|elevator|lift|shaft|mech|elec|pump|boiler|garage|terrace|balcony|roof/i;
const WET_OR_CORRIDOR_ROOM_RE = /卫生间|洗手间|厕所|盥洗|淋浴|茶水|厨房|开水|走道|走廊|过道|门厅|前室|玄关|toilet|restroom|wc|bath|kitchen|pantry|corridor|hallway|lobby|vestibule/i;

export function resolveCeilingHeightOffsetMm(roomName, storyHeightMm = 3600) {
  const name = String(roomName ?? '').trim();
  if (name && NO_CEILING_ROOM_RE.test(name)) return null;
  const maxSafe = Number.isFinite(storyHeightMm) && storyHeightMm > 2200 ? storyHeightMm - 350 : 3000;
  const preferred = WET_OR_CORRIDOR_ROOM_RE.test(name) ? 2500 : 2800;
  const height = Math.min(preferred, maxSafe);
  return height >= 2000 ? round2(height) : null;
}

function pointToSegDist(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const l2 = dx * dx + dy * dy;
  if (l2 <= 1e-9) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / l2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function isPointBlocked(x, y, walls, columns, clearanceMm = 120) {
  for (const w of walls) {
    if (!w?.start || !w?.end) continue;
    const half = (Number.isFinite(w.thicknessMm) ? w.thicknessMm / 2 : 100) + clearanceMm;
    if (pointToSegDist(x, y, w.start.xMm, w.start.yMm, w.end.xMm, w.end.yMm) <= half) return true;
  }
  for (const c of columns) {
    const cx = c.point?.xMm ?? c.cx;
    const cy = c.point?.yMm ?? c.cy;
    if (!Number.isFinite(cx) || !Number.isFinite(cy)) continue;
    const hx = (c.halfX ?? 300) + clearanceMm;
    const hy = (c.halfY ?? 300) + clearanceMm;
    if (Math.abs(x - cx) <= hx && Math.abs(y - cy) <= hy) return true;
  }
  return false;
}

export function dedupeAndNudgeRooms(roomOps = [], walls = [], columns = [], options = {}) {
  const dedupeRadiusMm = Number.isFinite(options.dedupeRadiusMm) ? options.dedupeRadiusMm : 800;
  const clearanceMm = Number.isFinite(options.clearanceMm) ? options.clearanceMm : 120;
  const kept = [];
  let dedupedCount = 0;
  let nudgedCount = 0;

  for (const op of roomOps) {
    if (op?.operationType !== 'create_room' || !Number.isFinite(op.xMm) || !Number.isFinite(op.yMm)) continue;
    const normName = String(op.name ?? '').trim().toLowerCase();
    const isDup = kept.some(other =>
      Math.hypot(other.xMm - op.xMm, other.yMm - op.yMm) <= dedupeRadiusMm &&
      (!normName || !String(other.name ?? '').trim() || String(other.name ?? '').trim().toLowerCase() === normName)
    );
    if (isDup) {
      dedupedCount++;
      continue;
    }
    let nextOp = op;
    if (isPointBlocked(op.xMm, op.yMm, walls, columns, clearanceMm)) {
      const dirs = [[1, 0], [-1, 0], [0, 1], [0, -1], [0.707, 0.707], [-0.707, 0.707], [0.707, -0.707], [-0.707, -0.707]];
      let found = null;
      for (const dist of [200, 350, 500, 700]) {
        for (const [ux, uy] of dirs) {
          const nx = round2(op.xMm + ux * dist);
          const ny = round2(op.yMm + uy * dist);
          if (!isPointBlocked(nx, ny, walls, columns, clearanceMm)) {
            found = { xMm: nx, yMm: ny };
            break;
          }
        }
        if (found) break;
      }
      if (found) {
        nextOp = { ...op, xMm: found.xMm, yMm: found.yMm };
        nudgedCount++;
      }
    }
    kept.push(nextOp);
  }
  return { operations: kept, dedupedCount, nudgedCount };
}

function pointInPolygon2D(px, py, poly) {
  let inside = false;
  for (let i = 0, j = poly.length - 1; i < poly.length; j = i++) {
    const xi = poly[i].xMm, yi = poly[i].yMm;
    const xj = poly[j].xMm, yj = poly[j].yMm;
    if (((yi > py) !== (yj > py)) && (px < ((xj - xi) * (py - yi)) / (yj - yi) + xi)) inside = !inside;
  }
  return inside;
}

export function buildRoomCeilingOperations({
  floorKey = '1F', levelId, elevationMm = 0, storyHeightMm = 3600,
  ceilingTypeId, roomOps = [], floorBoundaries = []
} = {}) {
  const operations = [];
  if (!validId(ceilingTypeId) || !validId(levelId) || !floorBoundaries.length) {
    return { operations, skippedRoomCount: 0 };
  }
  let skippedRoomCount = 0;
  const prefix = /^[A-Za-z0-9_-]{1,32}$/.test(floorKey) ? floorKey : 'floor';
  for (let i = 0; i < floorBoundaries.length; i++) {
    const boundary = floorBoundaries[i];
    if (!Array.isArray(boundary) || boundary.length < 3 || boundary.length > 128) continue;
    const roomsInside = roomOps.filter(r => Number.isFinite(r.xMm) && Number.isFinite(r.yMm) && pointInPolygon2D(r.xMm, r.yMm, boundary));
    const eligibleOffsets = [];
    for (const room of roomsInside) {
      const off = resolveCeilingHeightOffsetMm(room.name, storyHeightMm);
      if (off === null) skippedRoomCount++;
      else eligibleOffsets.push(off);
    }
    if (roomsInside.length > 0 && eligibleOffsets.length === 0) continue;
    const offsetMm = eligibleOffsets.length
      ? Math.min(...eligibleOffsets)
      : resolveCeilingHeightOffsetMm('', storyHeightMm);
    if (!Number.isFinite(offsetMm)) continue;
    const zMm = round2(elevationMm + offsetMm);
    const op = {
      id: `auto_ceiling_${prefix}_${i + 1}`,
      operationType: 'create_ceiling',
      ceilingTypeId,
      levelId,
      boundary: boundary.map(p => ({ xMm: round2(p.xMm), yMm: round2(p.yMm), zMm }))
    };
    try {
      validateOperations([op]);
      operations.push(op);
    } catch {
      // Skip invalid contour silently without breaking the batch
    }
  }
  return { operations, skippedRoomCount };
}
