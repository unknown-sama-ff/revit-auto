
import {z} from 'zod';
import {readPdfDocument} from './pdf-reader.mjs';

import {extractPageSchedule} from './pdf-schedule-grid.mjs';

const pathField=z.string().trim().min(1).max(4096);
const nonEmptyText=z.string().trim().min(1).max(400);
const pageNumber=z.number().int().min(1).max(512);
const note=z.union([nonEmptyText,z.strictObject({text:nonEmptyText,page:pageNumber.optional()})]);
export const pdfQaSchema=z.strictObject({
  path:pathField,expectedFonts:z.array(z.string().trim().min(1).max(120)).max(100).optional(),
  expectedNotes:z.array(note).max(100).optional(),compareToPath:pathField.optional(),
});
export const pdfScheduleSchema=z.strictObject({path:pathField,startPage:pageNumber.optional(),endPage:pageNumber.optional()})
  .superRefine(({startPage=1,endPage},ctx)=>{
    if(endPage!==undefined&&(endPage<startPage||endPage-startPage>=20))
      ctx.addIssue({code:'custom',path:['endPage'],message:'Select a forward range of at most 20 pages.'});
  });
const count=z.number().int().nonnegative().safe();
export const pdfFindingCountsSchema=z.strictObject({
  blankPages:count,textOverlaps:count,severeTextOverlaps:count,outOfFrameTexts:count,fontWarnings:count,noteWarnings:count,
});
export const pdfQaReceiptSchema=z.strictObject({
  schemaVersion:z.literal(1).optional(),sha256:z.string().regex(/^[a-f0-9]{64}$/),
  verdict:z.enum(['clean','findings','partial']),pageCount:count.max(512).optional(),counts:pdfFindingCountsSchema.optional(),
});

const frameTolerance=0.35;
const inkShiftTolerance=0.35;
const maxPerFinding=48;
const maxPairs=750000;
const maxDiffSamples=32;
const maxNoteSource=1024*1024;
const val=v=>Number.isFinite(v);
const fields=['minX','minY','maxX','maxY'];
const bboxOk=b=>!!b&&fields.every(k=>val(b[k]))&&b.maxX>=b.minX&&b.maxY>=b.minY;
const round=n=>Math.round(n*1000)/1000;
const mmBox=b=>Object.fromEntries(fields.map(k=>[k,round(b[k])]));
const flatText=s=>s.normalize('NFC').replace(/\s+/gu,' ').trim();
function reason(value){
  return typeof value==='string'&&/^[a-zA-Z0-9_.:# -]{1,140}$/u.test(value)?value:'unclassified_pdf_incomplete';
}
function addReasons(to,input){
  if(input && typeof input!=='string' && Symbol.iterator in Object(input))
    for(const r of input)if(to.size<64)to.add(reason(r));
}
const pdfError=(code,message)=>Object.assign(new Error(message),{code});
const pageNum=(p,i)=>Number.isSafeInteger(p.page)?p.page:i+1;
function geometricOrder(a,b){
  return (b.bboxMm?.maxY??0)-(a.bboxMm?.maxY??0)||(a.bboxMm?.minX??0)-(b.bboxMm?.minX??0)
    ||(a.text<b.text?-1:a.text>b.text?1:0);
}
const fontKey=s=>s.replace(/^[A-Z]{6}\+/u,'').trim().toLowerCase();
function extractFonts(pages,expected,why){
  const byName=new Map();
  for(const page of pages) for(const f of page.fonts??[]){
    if(f.used===false)continue;
    if(typeof f.name!=='string'||!fontKey(f.name)) {why.add('unsupported_font_name');continue;}
    const key=fontKey(f.name);
    if(!byName.has(key))byName.set(key,{name:f.name.replace(/^[A-Z]{6}\+/u,'').slice(0,120),embedded:true,usedOnPages:[]});
    const row=byName.get(key);
    if(f.embedded!==true)row.embedded=false;
    if(typeof f.embedded!=='boolean')why.add('unverified_font_embedding');
    if(row.usedOnPages.length<20 && !row.usedOnPages.includes(page.page))row.usedOnPages.push(page.page);
  }
  const fonts=[...byName.values()].sort((a,b)=>a.name.localeCompare(b.name,'en'));
  const unembedded=fonts.filter(f=>!f.embedded);
  const missingFonts=[...new Map(expected.map(e=>[fontKey(e),e])).entries()].filter(([k])=>!byName.has(k)).map(([,v])=>v);
  if(fonts.length>256)why.add('font_summary_limit');
  return {fontAudit:{fonts:fonts.slice(0,256),unembeddedFonts:unembedded.slice(0,256).map(f=>f.name),missingFonts},
    warningCount:unembedded.length+missingFonts.length};
}
function countNotes(pages,expected,why){
  if(!expected.length)return [];
  let budget=maxNoteSource;
  const index=pages.map(p=>{
    const parts=[];for(const t of [...(p.texts??[])].sort(geometricOrder)){
      if(typeof t.text!=='string')continue;
      const value=flatText(t.text).toLowerCase();
      if(value.length>budget){why.add('note_text_budget');break;}
      budget-=value.length;parts.push(value);
    }
    return {page:p.page,text:parts.join(' ')};
  });
  return expected.map(raw=>{
    const row=typeof raw==='string'?{text:raw}:raw;
    const query=flatText(row.text).toLowerCase();let count=0;
    if(!query)return {...row,count,status:'missing'};
    for(const p of index)if(row.page===undefined||p.page===row.page){
      for(let i=p.text.indexOf(query);i!==-1;i=p.text.indexOf(query,i+query.length))count++;
    }
    return {...row,count,status:count===0?'missing':count===1?'found':'ambiguous'};
  });
}
function intersect(a,b){
  const out={minX:Math.max(a.minX,b.minX),minY:Math.max(a.minY,b.minY),maxX:Math.min(a.maxX,b.maxX),maxY:Math.min(a.maxY,b.maxY)};
  return out.maxX-out.minX>0.15&&out.maxY-out.minY>0.15?out:null;
}
const area=b=>(b.maxX-b.minX)*(b.maxY-b.minY);
function findings(pages,expectedFonts,expectedNotes,why,signal){
  const counts={blankPages:0,textOverlaps:0,severeTextOverlaps:0,outOfFrameTexts:0,fontWarnings:0,noteWarnings:0};
  const blankPages=[],textOverlaps=[],outOfFrameTexts=[],pageBoxes=[];
  let pairBudget=maxPairs;
  for(const p of pages){
    signal?.throwIfAborted();
    const texts=(p.texts??[]).filter(t=>typeof t.text==='string'&&t.text.trim());
    const items=texts.flatMap((t,i)=>{
      if(!bboxOk(t.bboxMm)){why.add('unverified_text_bounds');return [];}
      return [{key:i+1,box:t.bboxMm}];
    });
const media=bboxOk(p.mediaBoxMm)?p.mediaBoxMm:null,crop=bboxOk(p.cropBoxMm)?p.cropBoxMm:null;
    const frame=media&&crop?{
      minX:Math.max(media.minX,crop.minX),minY:Math.max(media.minY,crop.minY),
      maxX:Math.min(media.maxX,crop.maxX),maxY:Math.min(media.maxY,crop.maxY),
    }:media||crop;
    const goodFrame=bboxOk(frame)&&area(frame)>0;
    const inkBox=bboxOk(p.inkBoxMm)?mmBox(p.inkBoxMm):null;
    if(pageBoxes.length<64)pageBoxes.push({page:p.page,mediaBoxMm:media?mmBox(media):null,
      cropBoxMm:crop?mmBox(crop):null,effectiveBoxMm:goodFrame?mmBox(frame):null,inkBoxMm:inkBox});
    if(!goodFrame)why.add('unverified_page_frame');
    if(goodFrame&&(p.images??[]).some(im=>{
      if(!bboxOk(im.bboxMm))return false;
      const extent=intersect(frame,im.bboxMm);
      return !!extent&&area(extent)>=area(frame)*0.5;
    }))why.add('raster_dominant_page_requires_visual_review');

    if(texts.length===0&&!(p.paths?.length)&&!(p.images?.length)&&!(p.incomplete?.length)){
      counts.blankPages++;if(blankPages.length<maxPerFinding)blankPages.push(p.page);
    }
    for(const it of items) if(goodFrame&&(
      it.box.minX<frame.minX-frameTolerance||it.box.minY<frame.minY-frameTolerance||
      it.box.maxX>frame.maxX+frameTolerance||it.box.maxY>frame.maxY+frameTolerance)){
      counts.outOfFrameTexts++;
      if(outOfFrameTexts.length<maxPerFinding)outOfFrameTexts.push({page:p.page,textIndex:it.key,bboxMm:mmBox(it.box)});
    }
    items.sort((a,b)=>a.box.minX-b.box.minX||a.key-b.key);
    if(pairBudget>0) outer:
    for(let i=0;i<items.length;i++){
      const a=items[i];
      for(let j=i+1;j<items.length&&items[j].box.minX<a.box.maxX;j++){
        if(--pairBudget===0){why.add('overlap_comparison_limit');break outer;}
        const b=items[j],common=intersect(a.box,b.box);
        if(!common)continue;
        const ratio=area(common)/Math.min(area(a.box),area(b.box));
        if(ratio<0.12||area(common)<0.12)continue;
        const severe=ratio>=0.50;
        counts.textOverlaps++;if(severe)counts.severeTextOverlaps++;
        if(textOverlaps.length<maxPerFinding)textOverlaps.push({page:p.page,textIndices:[a.key,b.key],
          intersectionMm:mmBox(common),ratio:round(ratio),severity:severe?'severe':'warning'});
      }
    }
  }
  const {fontAudit,warningCount}=extractFonts(pages,expectedFonts,why);
  const notes=countNotes(pages,expectedNotes,why);
  counts.fontWarnings=warningCount;
  counts.noteWarnings=notes.filter(x=>x.status!=='found').length;
  return {blankPages,textOverlaps,outOfFrameTexts,fontAudit,notes,counts,pageBoxes};
}
function bag(texts=[]){
  const out=new Map();
  for(const t of texts)if(typeof t.text==='string'){
    const key=flatText(t.text);if(key)out.set(key,(out.get(key)??0)+1);
  }
  return out;
}
function textDiff(from,to){
  let count=0;const samples=[];
  for(const [text,n] of from){
    const added=n-(to.get(text)??0);
    if(added>0){count+=added;if(samples.length<maxDiffSamples)samples.push({text:text.slice(0,160),count:added});}
  }
  return {count,samples};
}
const pageFonts=p=>[...new Set((p?.fonts??[]).filter(f=>f.used!==false&&typeof f.name==='string')
  .map(f=>fontKey(f.name)+':'+String(f.embedded)))].sort();
function compare(before,current,signal){
  let changedPages=0;
  const pages=[];
  for(let i=0;i<Math.max(before.pages.length,current.pages.length);i++){
    signal?.throwIfAborted();
    const a=before.pages[i],b=current.pages[i],x=bag(a?.texts),y=bag(b?.texts);
    const addedText=textDiff(y,x),removedText=textDiff(x,y),
      fontsChanged=JSON.stringify(pageFonts(a))!==JSON.stringify(pageFonts(b));
    const pathCountDelta=(b?.paths?.length??0)-(a?.paths?.length??0);
    const ab=bboxOk(a?.inkBoxMm),bb=bboxOk(b?.inkBoxMm);
    const inkBoundsDeltaMm=ab&&bb?Object.fromEntries(fields.map(k=>[k,round(b.inkBoxMm[k]-a.inkBoxMm[k])])):null;
    const changed=!a||!b||addedText.count>0||removedText.count>0||fontsChanged||pathCountDelta!==0||
      ab!==bb||(inkBoundsDeltaMm&&Object.values(inkBoundsDeltaMm).some(d=>Math.abs(d)>inkShiftTolerance));
    if(changed)changedPages++;
    if(pages.length<32)pages.push({page:i+1,changed:!!changed,addedText,removedText,fontsChanged,pathCountDelta,inkBoundsDeltaMm});
  }
  return {verdict:before.incomplete.size||current.incomplete.size?'partial':changedPages?'changed':'same',
    previousSha256:before.sha256,oldPageCount:before.pages.length,pageCount:current.pages.length,changedPages,
    pages,truncated:Math.max(before.pages.length,current.pages.length)>pages.length};
}
async function load(path,signal){
  signal?.throwIfAborted();
  const doc=await readPdfDocument(path,signal);
  const {extractPdfPages}=await import('./pdf-vector-content.mjs');
  const data=extractPdfPages(doc,signal);
  const incomplete=new Set();
  addReasons(incomplete,doc.incomplete);addReasons(incomplete,data.incomplete);
  const pages=(data.pages??[]).map((p,i)=>{
    addReasons(incomplete,p.incomplete);
    return {...p,page:pageNum(p,i)};
  });
  if(!pages.length)incomplete.add('no_decoded_pages');
  return {sha256:doc.sha256,pages,incomplete};
}
export async function inspectPdfQa(input,signal){
  const args=pdfQaSchema.parse(input);
  const data=await load(args.path,signal);
  const summary=findings(data.pages,args.expectedFonts??[],args.expectedNotes??[],data.incomplete,signal);
  let comparison;
  if(args.compareToPath)comparison=compare(await load(args.compareToPath,signal),data,signal);
  const incomplete=[...data.incomplete].sort();
  const verdict=incomplete.length?'partial':Object.values(summary.counts).some(n=>n>0)?'findings':'clean';
  const receipt={schemaVersion:1,sha256:data.sha256,pageCount:data.pages.length,verdict,counts:summary.counts};
  return {sha256:receipt.sha256,pageCount:receipt.pageCount,verdict,incomplete,summary,
    ...(comparison?{comparison}:{}),deliveryReceipt:receipt,
    evidenceBoundary:'vector_screening_not_visual_or_model_acceptance'};
}
export async function readPdfSchedule(input,signal){
  const args=pdfScheduleSchema.parse(input);
  const data=await load(args.path,signal);
  const start=args.startPage??1,end=args.endPage??Math.min(start+4,data.pages.length);
  if(data.pages.length&&start>data.pages.length)
    throw pdfError('pdf_page_out_of_range','The requested first page is not present.');
  if(args.endPage!==undefined&&end>data.pages.length)data.incomplete.add('requested_pages_unavailable');
  let remainingCells=8000,remainingChars=196000;
  const pages=data.pages.filter(p=>p.page>=start&&p.page<=end).map(p=>{
    signal?.throwIfAborted();
    const table=extractPageSchedule(p,{maxCells:remainingCells,maxChars:remainingChars});
    remainingCells-=table.usedCells;remainingChars-=table.usedChars;
    addReasons(data.incomplete,table.incomplete);
    const {usedCells,usedChars,...result}=table;
    return result;
  });
  return {sha256:data.sha256,pageCount:data.pages.length,pages,
    incomplete:[...data.incomplete].sort(),truncated:pages.some(p=>p.truncated)};
}
