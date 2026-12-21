// Read-only PDF geometry evidence. Units are paper mm (x right, y up).
// Text boxes use font metrics, not rasterized outlines. Unsupported visibility,
// encodings and resources never yield an unqualified "clean" result.
import { PdfLexer } from "./pdf-reader.mjs";

const IDENTITY = [1, 0, 0, 1, 0, 0];
const PT = 25.4 / 72;
const UTF16 = new TextDecoder("utf-16be", { fatal: true });
const WIN = new TextDecoder("windows-1252");
const dict = (x) => x && typeof x === "object" && !Array.isArray(x) && !Buffer.isBuffer(x);
const name = (x) => typeof x === "string" && x.startsWith("/") ? x.slice(1) : "";
const numeric = (a, n) => Array.isArray(a) && a.length === n && a.every(Number.isFinite);
const validBox = (a) => numeric(a, 4) && a[2] > a[0] && a[3] > a[1];
class Invalid extends Error {}
function check(ok, code = "invalid_content") {
  if (!ok) throw new Invalid(code);
}
function spend(budget, key, n = 1) {
  check((budget[key] -= n) >= 0, "pdf_" + key + "_limit");
}

function compose([a,b,c,d,e,f], [i,j,k,l,x,y]) {
  const out = [a*i+c*j, b*i+d*j, a*k+c*l, b*k+d*l, a*x+c*y+e, b*x+d*y+f];
  check(out.every(Number.isFinite), "invalid_transform");
  return out;
}
function point([a,b,c,d,e,f], x, y) {
  const p = { x:a*x+c*y+e, y:b*x+d*y+f };
  check(Number.isFinite(p.x) && Number.isFinite(p.y) && Math.max(Math.abs(p.x),Math.abs(p.y)) < 1e9, "invalid_geometry");
  return p;
}
function extend(box, { x, y }) {
  if (!box) return { minX:x, minY:y, maxX:x, maxY:y };
  box.minX = Math.min(box.minX,x); box.minY = Math.min(box.minY,y);
  box.maxX = Math.max(box.maxX,x); box.maxY = Math.max(box.maxY,y);
  return box;
}
function union(a, b) {
  return extend(extend(a, { x:b.minX, y:b.minY }), { x:b.maxX, y:b.maxY });
}
function bounds(matrix, [x,y,r,t]) {
  return [[x,y], [x,t], [r,y], [r,t]].reduce((b, p) => extend(b, point(matrix, ...p)), null);
}
function pageMatrix(page, media, flag) {
  const [x,y,r,t] = media;
  const unit = page.userUnit ?? 1;
  const scale = PT * (Number.isFinite(unit) && unit > 0 && unit <= 75000 ? unit : 1);
  if (scale !== PT * unit) flag("invalid_user_unit");
  const rotation = ((page.rotate ?? 0) % 360 + 360) % 360;
  const transform = { 0:IDENTITY, 90:[0,-1,1,0,-y,r], 180:[-1,0,0,-1,r,t], 270:[0,1,-1,0,t,-x] }[rotation];
  if (!transform) flag("invalid_page_rotation");
  return compose([scale,0,0,scale,0,0], transform || IDENTITY);
}

// Restrict CMap interpretation to explicit Unicode mappings. No PostScript
// evaluation, external CMaps or inferred character codes. Bound range expansion
// independently of stream length (one tiny bfrange can cover billions of CIDs).
function unicodeMap(bytes, budget) {
  check(Buffer.isBuffer(bytes) && bytes.length <= 4 * 1024 * 1024, "invalid_to_unicode");
  spend(budget,"cmapBytes",bytes.length);
  const lex = new PdfLexer(bytes);
  const map = new Map(), sizes = new Set();
  function put(code, target) {
    check(Buffer.isBuffer(code) && code.length >= 1 && code.length <= 4 &&
      Buffer.isBuffer(target) && target.length && target.length <= 128 && target.length % 2 === 0, "invalid_cmap");
    spend(budget, "glyphs");
    const key = code.toString("hex");
    const value = UTF16.decode(target);
    check(value && (!map.has(key) || map.get(key) === value), "ambiguous_cmap");
    map.set(key, value);
    sizes.add(code.length);
  }
  let last;
  while (!lex.eof()) {
    spend(budget, "tokens");
    const op = lex.next();
    check(op !== "usecmap" && op !== "begincidchar" && op !== "begincidrange", "unsupported_cmap");
    if (op === "beginbfchar" || op === "beginbfrange") {
      check(Number.isInteger(last) && last >= 0 && last <= 65536, "invalid_cmap");
      for (let n = 0; n < last; n++) {
        const start = lex.next();
        if (op === "beginbfchar") { put(start, lex.next()); continue; }
        const end = lex.next(), to = lex.next();
        check(Buffer.isBuffer(start) && Buffer.isBuffer(end) && start.length === end.length &&
          start.length >= 1 && start.length <= 4, "invalid_cmap_range");
        const base = start.readUIntBE(0, start.length);
        const delta = end.readUIntBE(0, end.length) - base;
        check(delta >= 0 && delta <= 65535 && (Array.isArray(to) ? to.length === delta + 1 :
          Buffer.isBuffer(to) && to.length >= 2 && to.length <= 128), "invalid_cmap_range");
        const code = Buffer.alloc(start.length);
        for (let j = 0; j <= delta; j++) {
          code.writeUIntBE(base + j, 0, code.length);
          if (Array.isArray(to)) put(code, to[j]);
          else {
            const dest = Buffer.from(to);
            const offset = dest.length - 2;
            dest.writeUInt16BE(dest.readUInt16BE(offset) + j, offset);
            put(code, dest);
          }
        }
      }
      check(lex.next() === op.replace("begin","end"), "invalid_cmap");
    }
    last = op;
  }
  check(map.size > 0, "empty_cmap");
  return { map, sizes:[...sizes].sort((a,b) => b-a) };
}

// Standard Helvetica ASCII advance widths in thousandths of an em. Non-base
// fonts use the actual /Widths or CID /W and /DW; missing metrics are partial.
const HELVETICA = [
  278,278,355,556,556,889,667,191,333,333,389,584,278,333,278,278,
  ...Array(10).fill(556),278,278,584,584,584,556,1015,
  667,667,722,722,667,611,778,722,278,500,667,556,833,722,778,667,778,722,667,611,722,667,944,667,667,611,
  278,278,278,469,556,333,
  556,556,500,556,556,278,556,556,222,222,500,222,833,556,556,556,556,333,500,278,556,500,722,500,500,500,
  334,260,334,584,
];
function cidWidths(doc, font, budget) {
  const widths = new Map(), data = doc.resolve(font.W ?? []);
  check(Array.isArray(data), "invalid_cid_widths");
  for (let i = 0; i < data.length;) {
    const begin = data[i++], spec = doc.resolve(data[i++]);
    const list = Array.isArray(spec), end = list ? begin + spec.length - 1 : spec;
    check(Number.isInteger(begin) && Number.isInteger(end) && begin >= 0 && end >= begin && end <= 65535, "invalid_cid_widths");
    spend(budget, "glyphs", end - begin + 1);
    const width = list ? null : data[i++];
    for (let code = begin; code <= end; code++) widths.set(code, list ? spec[code - begin] : width);
  }
  return widths;
}

function fontInfo(ctx, resource, ref) {
  const {doc, budget, flag} = ctx;
  const font = doc.resolve(ref);
  check(dict(font), "missing_font");
  const cid = font.Subtype === "/Type0";
  if (!cid && !["/Type1","/MMType1","/TrueType","/Type3"].includes(font.Subtype)) flag("unsupported_font_subtype");
  const effective = cid ? doc.resolve(doc.resolve(font.DescendantFonts)?.[0]) : font;
  const descriptor = doc.resolve(effective?.FontDescriptor ?? font.FontDescriptor ?? null);
  const base = name(font.BaseFont) || name(effective?.BaseFont) || name(descriptor?.FontName);
  if (!base) flag("missing_font_name");
  const file = descriptor?.FontFile ?? descriptor?.FontFile2 ?? descriptor?.FontFile3;
  const embedded = file != null && !!doc.stream(file)?.length;
  if (file != null && !embedded) flag("invalid_font_file");
  const record = { resource, name:base || resource, embedded, used:false };
  ctx.out.fonts.push(record);
  const encoding = doc.resolve(font.Encoding ?? null);
  let cmap = null, widths = null;
  if (font.ToUnicode) {
    if (doc.resolve(font.ToUnicode)?.UseCMap) flag("unsupported_cmap");
    try { cmap = unicodeMap(doc.stream(font.ToUnicode), budget); }
    catch (e) { flag(e instanceof Invalid ? e.message : "invalid_to_unicode"); }
  }
  if (cid) {
    if (encoding !== "/Identity-H" || !effective) flag("unsupported_cid_metrics");
    widths = cidWidths(doc, effective ?? {}, budget);
  } else if (font.Subtype === "/Type3") flag("unsupported_type3_font");
  const advances = doc.resolve(font.Widths ?? null);
  const ascent = descriptor?.Ascent, descent = descriptor?.Descent;
  const hasMetrics = Number.isFinite(ascent) && Number.isFinite(descent) && ascent > descent;
  const helvetica = /^(Helvetica|Helvetica-Oblique)$/.test(base);
  const courier = /^Courier(?:-Bold|-Oblique|-BoldOblique)?$/.test(base);
  return {
    record,
    top:hasMetrics ? ascent / 1000 : helvetica ? 0.718 : 0.8,
    bottom:hasMetrics ? descent / 1000 : helvetica ? -0.207 : -0.2,
    glyph(bytes, i) {
      if (!hasMetrics && !helvetica && !courier) flag("font_vertical_metrics_unknown");
      let text, size = 1;
      if (cmap) {
        for (const n of cmap.sizes) {
          if (i + n > bytes.length) continue;
          const target = cmap.map.get(bytes.toString("hex",i,i+n));
          if (!target) continue;
          if (text) flag("ambiguous_char_code");
          else { text = target; size = n; }
        }
        if (!text) flag("unmapped_char_code");
      } else if (!cid && !font.ToUnicode) {
        const byte = bytes[i];
        if (encoding === "/WinAnsiEncoding" && byte >= 32 && ![127,129,141,143,144,157].includes(byte))
          text = WIN.decode(bytes.subarray(i,i+1));
        else if (((encoding == null && (helvetica || courier)) || encoding === "/StandardEncoding" || encoding === "/MacRomanEncoding")
          && byte >= 32 && byte <= 126 && !["Symbol","ZapfDingbats"].includes(base)) text = String.fromCharCode(byte);
      }
      if (!text) { flag("unsupported_text_encoding"); text = "\uFFFD"; }
      const code = bytes.readUIntBE(i, size);
      let width = cid ? widths.get(code) ?? effective?.DW ?? 1000 : advances?.[code - (font.FirstChar ?? 0)];
      if (width == null && helvetica) width = HELVETICA[code - 32];
      if (width == null && courier) width = 600;
      if (!Number.isFinite(width) || width < 0) { flag("font_width_unknown"); width = 600; }
      return { text, size, width:width / 1000, space:size === 1 && code === 32 };
    }
  };
}

function resourcesFor(ctx, dictValue) {
  const {doc, budget, flag} = ctx;
  const resources = doc.resolve(dictValue);
  const fonts = new Map(), entries = doc.resolve(resources?.Font ?? null) ?? {};
  check(dict(entries), "invalid_font_resources");
  for (const key in entries) {
    if (!Object.hasOwn(entries,key)) continue;
    spend(budget,"fonts");
    try { fonts.set(key, fontInfo(ctx,key,entries[key])); }
    catch (e) { flag(e instanceof Invalid ? e.message : "invalid_font"); }
  }
  return { fonts, objects:doc.resolve(resources?.XObject ?? null) };
}

function paintText(ctx, g, items, matrix) {
  const {flag,budget,out} = ctx;
  const {font,size,scale,rise} = g;
  check(font && matrix && size && scale, "missing_font_or_text_matrix");
  font.record.used = true;
  const global = compose(g.ctm,matrix);
  let bboxMm = null, text = "", advance = 0;
  for (const item of items) {
    spend(budget,"tokens");
    if (Number.isFinite(item)) { advance -= (item / 1000) * size * scale; continue; }
    check(Buffer.isBuffer(item), "invalid_text_string");
    for (let i = 0; i < item.length;) {
      const glyph = font.glyph(item,i);
      spend(budget,"characters",glyph.text.length);
      i += glyph.size;
      text += glyph.text;
      const next = advance + glyph.width * size * scale;
      if (glyph.text.trim()) {
        bboxMm = union(bboxMm,bounds(global,[advance,rise+size*font.bottom,next,rise+size*font.top]));
      }
      advance = next + (g.charSpacing + (glyph.space ? g.wordSpacing : 0)) * scale;
    }
  }
  if (bboxMm && g.render !== 3 && g.render !== 7) {
    if (bboxMm.maxX <= bboxMm.minX || bboxMm.maxY <= bboxMm.minY) flag("degenerate_text");
    spend(budget,"items");
    out.texts.push({ text, font:font.record.name, resource:font.record.resource,
      fontSizeMm:Math.abs(size) * Math.hypot(global[2],global[3]), bboxMm });
    out.inkBoxMm = union(out.inkBoxMm, bboxMm);
  }
  return compose(matrix,[1,0,0,1,advance,0]);
}

function drawObject(ctx, g, resources, key, depth) {
  const {doc,budget,flag,out} = ctx;
  const ref = resources.objects?.[key];
  const obj = ref && doc.resolve(ref);
  check(obj && depth < 8, "invalid_or_recursive_xobject");
  spend(budget,"items");
  if (obj.Subtype === "/Image") {
    if (obj.SMask || obj.Mask) flag("unsupported_image_mask");
    // Verify the image stream is actually readable, not merely referenced.
    if (!doc.stream(ref)?.length) flag("unreadable_image");
    const bboxMm = bounds(g.ctm,[0,0,1,1]);
    out.images.push({bboxMm});
    out.inkBoxMm = union(out.inkBoxMm,bboxMm);
  } else if (obj.Subtype === "/Form") {
    const matrix = doc.resolve(obj.Matrix ?? IDENTITY);
    const bytes = doc.stream(ref);
    const box = doc.resolve(obj.BBox);
    check(numeric(matrix,6) && validBox(box) && bytes, "invalid_form_xobject");
    if (obj.Group) flag("unsupported_form_group");
    const ctm = compose(g.ctm,matrix);
    const limit = bounds(ctm,box), prev = out.inkBoxMm;
    out.inkBoxMm = null;
    try {
      render(ctx,bytes,{...g,ctm},obj.Resources ? resourcesFor(ctx,obj.Resources) : resources,depth+1);
    } finally {
      const ink = out.inkBoxMm;
      if (ink && (ink.minX < limit.minX || ink.maxX > limit.maxX || ink.minY < limit.minY || ink.maxY > limit.maxY))
        flag("form_clipping");
      out.inkBoxMm = ink ? union(prev,ink) : prev;
    }
  } else flag("unsupported_xobject");
}

function render(ctx, bytes, g, resources, depth) {
  const { flag,out,budget } = ctx;
  spend(budget,"contentBytes",bytes.length);
  const lex = new PdfLexer(bytes);
  const stack = [];
  let tm = null, line = null;
  let pathBox = null, current = null, first = null, segments = [];
  function position(tx,ty) {
    check(line && Number.isFinite(tx) && Number.isFinite(ty), "invalid_text_position");
    tm = line = compose(line,[1,0,0,1,tx,ty]);
  }
  function vertex(p, move = false) {
    pathBox = extend(pathBox,p);
    if (move) first = p;
    else {
      check(current, "missing_current_point");
      const { x:x1,y:y1 } = current, { x:x2,y:y2 } = p;
      if (x1 !== x2 || y1 !== y2) {
        spend(budget,"segments");
        const orientation = Math.abs(y1-y2) < 1e-6 ? "horizontal" :
          Math.abs(x1-x2) < 1e-6 ? "vertical" : "diagonal";
        segments.push({x1,y1,x2,y2,orientation});
      }
    }
    current = p;
  }
  function close() { if (first) vertex(first); }
  function paintPath(op) {
    const stroke = !["f","f*","F","n"].includes(op);
    const fill = !["s","S","n"].includes(op);
    if (fill || op === "s") close();
    if (op !== "n" && pathBox) {
      spend(budget,"items");
      const paint = stroke ? (fill ? "fillStroke" : "stroke") : "fill";
      const strokeWidthMm = stroke ? g.lineWidth * Math.max(Math.hypot(g.ctm[0],g.ctm[1]),Math.hypot(g.ctm[2],g.ctm[3])) : 0;
      const half = strokeWidthMm / 2;
      const bboxMm = { minX:pathBox.minX-half, minY:pathBox.minY-half, maxX:pathBox.maxX+half, maxY:pathBox.maxY+half };
      if (!Number.isFinite(half)) flag("invalid_stroke_width");
      if (pathBox.maxX === pathBox.minX && pathBox.maxY === pathBox.minY ||
          !stroke && (pathBox.maxX === pathBox.minX || pathBox.maxY === pathBox.minY)) flag("degenerate_path");
      out.paths.push({ paint, bboxMm, strokeWidthMm });
      for (const segment of segments) { segment.paint = paint; out.segments.push(segment); }
      out.inkBoxMm = union(out.inkBoxMm,bboxMm);
    }
    current = first = pathBox = null; segments = [];
  }
  let args = [];
  while (!lex.eof()) {
    spend(budget,"tokens");
    if ((budget.tokens & 4095) === 0) ctx.signal?.throwIfAborted();
    const op = lex.next();
    if (typeof op !== "string" || op.startsWith("/")) {
      check(args.length < 256, "operand_limit");
      args.push(op);
      continue;
    }
    const a = args; args = [];
    const nums = n => check(numeric(a,n), "invalid_operator_operands");
    switch (op) {
      case "q": nums(0); check(stack.length < 128,"graphics_stack_limit"); stack.push({...g}); break;
      case "Q": nums(0); check(stack.length,"unmatched_graphics_restore"); g = stack.pop(); break;
      case "cm":
        nums(6);
        if (a[0]*a[3] === a[1]*a[2]) flag("singular_transform");
        g.ctm = compose(g.ctm,a); break;
      case "BT": nums(0); check(!tm, "nested_text"); tm = line = IDENTITY; break;
      case "ET": nums(0); check(tm, "unmatched_end_text"); tm = line = null; break;
      case "Tf":
        check(a.length === 2 && name(a[0]) && Number.isFinite(a[1]),"invalid_font_selection");
        g.font = resources.fonts.get(name(a[0]));
        if (!g.font) flag("missing_font");
        g.size = a[1];
        break;
      case "Tc": nums(1); g.charSpacing = a[0]; break;
      case "Tw": nums(1); g.wordSpacing = a[0]; break;
      case "Tz": nums(1); g.scale = a[0] / 100; break;
      case "TL": nums(1); g.leading = a[0]; break;
      case "Ts": nums(1); g.rise = a[0]; break;
      case "Tr":
        nums(1); g.render = a[0];
        if (![0,1,2,3].includes(g.render)) flag("unsupported_text_clip");
        break;
      case "Tm": nums(6); check(tm,"missing_begin_text"); tm = line = a; break;
      case "Td": case "TD":
        nums(2);
        if (op === "TD") g.leading = -a[1];
        position(...a); break;
      case "T*": nums(0); position(0,-g.leading); break;
      case "Tj": case "TJ": case "'": case '"': {
        if (op === '"') {
          check(a.length === 3 && numeric(a.slice(0,2),2), "invalid_text_spacing");
          g.wordSpacing = a[0]; g.charSpacing = a[1];
        } else check(a.length === 1);
        if (op === '"' || op === "'") position(0,-g.leading);
        const value = a.at(-1);
        check(op === "TJ" ? Array.isArray(value) : Buffer.isBuffer(value), "invalid_text_arguments");
        tm = paintText(ctx,g,op === "TJ" ? value : [value],tm);
        break;
      }
      case "Do": check(a.length === 1 && name(a[0])); drawObject(ctx,g,resources,name(a[0]),depth); break;
      case "w": nums(1); check(a[0] >= 0); g.lineWidth = a[0]; break;
      case "m": case "l": nums(2); vertex(point(g.ctm,...a),op === "m"); break;
      case "re": {
        nums(4); const [x,y,w,h] = a;
        vertex(point(g.ctm,x,y),true);
        vertex(point(g.ctm,x+w,y)); vertex(point(g.ctm,x+w,y+h)); vertex(point(g.ctm,x,y+h));
        close(); break;
      }
      case "c": case "v": case "y":
        nums(op === "c" ? 6 : 4); check(current, "missing_current_point");
        // A conservative convex-hull bound; never turn a curve into a table rule.
        for (let i=0; i<a.length; i+=2) {
          current = point(g.ctm,a[i],a[i+1]);
          pathBox = extend(pathBox,current);
        }
        break;
      case "h": nums(0); close(); break;
      case "S": case "s": case "f": case "F": case "f*": case "B": case "B*": case "b": case "b*": case "n":
        nums(0); paintPath(op); break;
      case "W": case "W*": flag("unsupported_path_clip"); break;
      case "gs": flag("unsupported_ext_gstate"); break;
      case "BI": throw new Invalid("unsupported_inline_image");
      case "BDC": if (a[0] === "/OC") flag("optional_content"); break;
      case "BMC": case "EMC": case "MP": case "DP": case "BX": case "EX":
      case "J": case "j": case "M": case "d": case "ri": case "i":
      case "G": case "g": case "RG": case "rg": case "K": case "k":
      case "CS": case "cs": case "SC": case "sc": break;
      default: flag("unsupported_content_operator");
    }
  }
  if (args.length || stack.length || tm || pathBox) flag("incomplete_content_state");
}

/** Consume the bounded, read-only parsePdfDocument result; retain both
 * document-level and per-page evidence gaps, without exposing input paths. */
export function extractPdfPages(doc, signal) {
  signal?.throwIfAborted();
  const budget = { contentBytes:64 * 1024 * 1024, cmapBytes:16 * 1024 * 1024, tokens:3_000_000, fonts:4096,
    glyphs:350_000, characters:2_000_000, items:120_000, segments:300_000 };
  const incomplete = new Set(doc.incomplete);
  const pages = doc.pages.map(page => {
    signal?.throwIfAborted();
    const reasons = new Set(page.incomplete ?? []);
    for (const code of reasons) incomplete.add(code);
    const flag = code => { reasons.add(code); incomplete.add("page_" + page.number + ":" + code); };
    const out = { page:page.number, mediaBoxMm:null, cropBoxMm:null, fonts:[], texts:[],
      paths:[], segments:[], images:[], inkBoxMm:null, incomplete:[] };
    try {
      const media = page.mediaBox, crop = page.cropBox ?? media;
      check(validBox(media) && validBox(crop), "invalid_page_box");
      const ctm = pageMatrix(page,media,flag);
      out.mediaBoxMm = bounds(ctm,media);
      out.cropBoxMm = bounds(ctm,crop);
      const ctx = {doc,budget,flag,out,signal};
      const resources = resourcesFor(ctx,page.resources ?? {});
      const parts = page.contents ?? [];
      check(parts.every(Buffer.isBuffer), "missing_content_stream");
      check(parts.reduce((n,b)=> n+b.length,0) <= budget.contentBytes, "pdf_contentBytes_limit");
      const g = { ctm, lineWidth:1, font:null, size:0, leading:0, scale:1, rise:0,
        charSpacing:0, wordSpacing:0, render:0 };
      render(ctx,parts.length === 1 ? parts[0] : Buffer.concat(parts),g,resources,0);
    } catch (e) {
      signal?.throwIfAborted();
      flag(e instanceof Invalid ? e.message : "malformed_page_content");
    }
    out.incomplete = [...reasons];
    return out;
  });
  for (const reason of doc.incomplete) incomplete.add(reason);
  return { pages, incomplete:[...incomplete] };
}
