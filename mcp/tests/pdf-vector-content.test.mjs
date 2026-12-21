import test from "node:test";
import assert from "node:assert/strict";
import { extractPdfPages } from "../pdf-vector-content.mjs";

// These pin the content interpreter separately from the binary container.
// The PDF reader already resolves indirect objects before the page is walked.
const courier = { Subtype:"/Type1", BaseFont:"/Courier" };
const mm = 25.4 / 72;
const near = (n,expected) => assert.ok(Math.abs(n - expected) < 1e-7, n+" != "+expected);
function read(ops, resources = { Font:{ F:courier } }, overrides = {}) {
  return extractPdfPages({
    resolve:v=>v, stream:v=>v.bytes, incomplete:[],
    pages:[{ number:1, mediaBox:[0,0,300,500], cropBox:[10,20,290,480], rotate:0, userUnit:1,
      contents:[Buffer.from(ops,"latin1")], resources, ...overrides }]
  });
}

test("PDF page geometry: affine graphics state, TD/T*/quote/TJ, y-up and intrinsic rotation", () => {
  const ops = 'q 2 0 0 2 5 7 cm BT /F 10 Tf 1 0 0 1 20 100 Tm (A) Tj [(B) -100 (C)] TJ '+
    "0 -15 TD (D) Tj T* (E) Tj (F) ' 1 2 (G) \" ET Q 5 25 10 30 re S";
  const {pages:[p],incomplete} = read(ops);
  assert.deepEqual(incomplete,[]);
  assert.deepEqual(p.texts.map(x=>x.text), ["A","BC","D","E","F","G"]);
  near(p.texts[0].bboxMm.minX,45*mm);
  near(p.texts[1].bboxMm.maxX,83*mm);
  near(p.texts[5].bboxMm.minY,83*mm);
  near(p.texts[5].fontSizeMm,20*mm);
  assert.equal(p.paths.length,1);
  assert.equal(p.segments.length,4);
  assert.equal(p.segments[0].orientation,"horizontal");
  near(p.segments[0].x1,5*mm);
  near(p.cropBoxMm.minY,20*mm);
  const rotated = read("0 0 m 100 0 l S", {}, {rotate:90,userUnit:2}).pages[0];
  near(rotated.mediaBoxMm.maxX,1000*mm);
  near(rotated.segments[0].y1,600*mm);
  assert.equal(rotated.segments[0].orientation,"vertical");
});

test("PDF glyphs: CID Unicode bfchar/bfrange, surrogate pair, embedded descendant metrics", () => {
  const bytes = Buffer.from(
    "1 begincodespacerange <0000> <ffff> endcodespacerange\n"+
    "1 beginbfchar <0100> <96e8> endbfchar\n"+
    "2 beginbfrange <0101> <0102> <0041> <0103> <0104> [<6c34> <D842DF9F>] endbfrange");
  const font = { Subtype:"/Type0", BaseFont:"/SampleCID", Encoding:"/Identity-H", ToUnicode:{bytes},
    DescendantFonts:[{W:[256,[900,500,500],259,260,1000],FontDescriptor:{ Ascent:900,Descent:-100,
      FontFile2:{bytes:Buffer.from("sample")} }}] };
  const {pages:[p],incomplete} = read("BT /F 10 Tf <01000101010201030104> Tj ET",{Font:{F:font}});
  assert.deepEqual(incomplete,[]);
  assert.equal(p.texts[0].text,"雨AB水\u{20B9F}");
  assert.equal(p.fonts[0].embedded,true);
  near(p.texts[0].bboxMm.maxX,39*mm);
  const bad = read("BT /F 10 Tf <0105> Tj ET",{Font:{F:font}});
  assert.ok(bad.incomplete.some(s=>s.includes("unmapped_char_code")));
  font.ToUnicode.bytes = Buffer.from("1 beginbfrange <00000000> <ffffffff> <0041> endbfrange");
  assert.ok(read("",{Font:{F:font}}).incomplete.some(s=>s.includes("invalid_cmap_range")));
});

test("PDF visibility: count painted operators, ignore invisible text/unpainted paths, resolve form and image", () => {
  const XObject = {
    P:{ Subtype:"/Image",bytes:Buffer.from([1,2,3]) },
    Z:{ Subtype:"/Form",BBox:[0,0,100,100],Matrix:[1,0,0,1,20,0],
      bytes:Buffer.from("10 10 20 20 re f 10 10 m 20 20 30 10 40 10 c S") }
  };
  const {pages:[p],incomplete} = read("BT /F 10 Tf 3 Tr (hide) Tj ET 0 0 10 10 re n /Z Do q 50 0 0 80 5 6 cm /P Do Q",
    {Font:{F:courier}, XObject});
  assert.deepEqual(incomplete,[]);
  assert.deepEqual(p.texts,[]);
  assert.deepEqual(p.paths.map(x=>x.paint),["fill","stroke"]);
  near(p.paths[0].bboxMm.minX,30*mm);
  assert.equal(p.images.length,1);
  near(p.images[0].bboxMm.maxY,86*mm);
});

test("PDF content limits and unsupported resources never disappear into clean geometry", () => {
  const reason = read("", {}, {incomplete:["undecoded_stream"]});
  assert.ok(reason.incomplete.includes("undecoded_stream"));
  assert.ok(reason.pages[0].incomplete.includes("undecoded_stream"));
  assert.throws(() => extractPdfPages({pages:[]}, AbortSignal.abort()),{name:"AbortError"});
  const XObject = { Z:{ Subtype:"/Form",BBox:[0,0,1,1],bytes:Buffer.from("/Z Do") } };
  for (const ops of ["q","Q","0 0 1 1 re W n","BI","/Z Do","/bad Do","/A gs","BT /F 10 Tf <fe> Tj ET",
    "q ".repeat(129),"BT /Missing 10 Tf (hello) Tj ET","BT /F 10 Tf 12 Tj ET","/Shading sh"]) {
    const {pages:[p],incomplete} = read(ops,{Font:{F:courier},XObject});
    assert.ok(incomplete.length>0 && p.incomplete.length>0,ops);
  }
});
