
const gridTol=0.28, gapTol=0.40;
const maxSegments=4000, maxTracks=240, maxRows=200, maxCols=48;
const clean=s=>s.normalize('NFC').replace(/\s+/gu,' ').trim();
const valid=b=>b&&[b.minX,b.maxX,b.minY,b.maxY].every(Number.isFinite)&&b.maxX>b.minX&&b.maxY>b.minY;

function tracks(items){
  const groups=[];
  for(const item of items.sort((a,b)=>a.at-b.at||a.lo-b.lo)){
    let g=groups.at(-1);
    if(!g||item.at-g.at>gridTol){g={at:item.at,spans:[]};groups.push(g);}
    g.spans.push([item.lo,item.hi]);
  }
  for(const g of groups){
    const merged=[];
    for(const [lo,hi] of g.spans.sort((a,b)=>a[0]-b[0]||a[1]-b[1])){
      if(merged.length&&lo<=merged.at(-1)[1]+gapTol)merged.at(-1)[1]=Math.max(hi,merged.at(-1)[1]);
      else merged.push([lo,hi]);
    }
    g.spans=merged;
  }
  return groups;
}
const reaches=(track,start,end=start)=>track.spans.some(([lo,hi])=>lo<=start+gridTol&&hi>=end-gridTol);
const neighbors=(h,v)=>reaches(h,v.at)&&reaches(v,h.at);
function completeRectangles(page,why){
  const segments=page.segments??[];
  if(segments.length>maxSegments){why.add('schedule_segment_budget');return [];}
  const h=[],v=[];
  for(const s of segments){
    if(s.paint==='fill'||![s.x1,s.x2,s.y1,s.y2].every(Number.isFinite))continue;
    if(Math.abs(s.y1-s.y2)<=gridTol&&Math.abs(s.x1-s.x2)>1)
      h.push({at:(s.y1+s.y2)/2,lo:Math.min(s.x1,s.x2),hi:Math.max(s.x1,s.x2)});
    else if(Math.abs(s.x1-s.x2)<=gridTol&&Math.abs(s.y1-s.y2)>1)
      v.push({at:(s.x1+s.x2)/2,lo:Math.min(s.y1,s.y2),hi:Math.max(s.y1,s.y2)});
  }
  const ht=tracks(h),vt=tracks(v);
  if(ht.length>maxTracks||vt.length>maxTracks){why.add('schedule_track_budget');return [];}
  const usedH=new Set(),usedV=new Set(),results=[];
  for(let i=0;i<ht.length;i++){
    if(usedH.has(i))continue;
    const hs=[i],vs=[];usedH.add(i);
    for(let a=0,b=0;a<hs.length||b<vs.length;){
      if(a<hs.length){
        const x=hs[a++];
        for(let j=0;j<vt.length;j++)if(!usedV.has(j)&&neighbors(ht[x],vt[j])){usedV.add(j);vs.push(j);}
      }
      if(b<vs.length){
        const y=vs[b++];
        for(let j=0;j<ht.length;j++)if(!usedH.has(j)&&neighbors(ht[j],vt[y])){usedH.add(j);hs.push(j);}
      }
    }
    if(hs.length<3||vs.length<3)continue;
    const rows=hs.map(x=>ht[x]).sort((a,b)=>b.at-a.at),cols=vs.map(x=>vt[x]).sort((a,b)=>a.at-b.at);
    if(!rows.every(row=>reaches(row,cols[0].at,cols.at(-1).at))||
        !cols.every(col=>reaches(col,rows.at(-1).at,rows[0].at))){
      why.add('ambiguous_vector_grid');
      continue;
    }
    results.push({xs:cols.map(x=>x.at),ys:rows.map(y=>y.at)});
  }
  return results;
}

const between=(cuts,a,asc)=>cuts.findIndex((value,i)=>i+1<cuts.length&&
  (asc?a>=value&&a<cuts[i+1]:a<=value&&a>cuts[i+1]));
function textItems(page){
  return (page.texts??[]).flatMap(t=>{
    if(typeof t.text!=='string'||!valid(t.bboxMm))return [];
    const text=clean(t.text);if(!text)return [];
    const {minX,maxX,minY,maxY}=t.bboxMm;
    return [{text,minX,maxX,minY,maxY,x:(minX+maxX)/2,y:(minY+maxY)/2}];
  }).sort((a,b)=>b.y-a.y||a.x-b.x||(a.text<b.text?-1:a.text>b.text?1:0));
}
function vectorRows(grid,texts,why){
  const {xs,ys}=grid;
  const rows=Math.min(ys.length-1,maxRows+1),cols=Math.min(xs.length-1,maxCols);
  const cells=Array.from({length:rows},()=>Array.from({length:cols},()=>[]));
  let placed=0;
  for(const t of texts){
    const c=between(xs,t.x,true),r=between(ys,t.y,false);
    if(r<0||c<0)continue;
    if(r>=rows||c>=cols)continue;
    if(t.minX<xs[c]-1||t.maxX>xs[c+1]+1||t.maxY>ys[r]+1||t.minY<ys[r+1]-1)
      why.add('text_crosses_schedule_cell');
    cells[r][c].push(t);placed++;
  }
  return {rows:cells.map(row=>row.map(formatCell)),nRows:ys.length-1,nCols:xs.length-1,placed};
}
function formatCell(cell){
  // Prefer reading order; small glyph baseline jitter should not reverse columns.
  return cell.sort((a,b)=>Math.abs(a.y-b.y)>0.45?b.y-a.y:a.x-b.x).map(t=>t.text).join(' ');
}
function byAlignment(texts,why){
  const rows=[];
  for(const t of texts){
    let row=rows.at(-1);
    const proximity=Math.max(0.7,Math.min(2,(t.maxY-t.minY)*0.44));
    if(!row||Math.abs(row.y-t.y)>proximity){row={y:t.y,texts:[]};rows.push(row);}
    row.texts.push(t);
  }
  const multi=rows.filter(r=>r.texts.length>=2);
  if(multi.length<2)return null;
  const bins=[];
  const starts=multi.flatMap((row,i)=>row.texts.map(t=>({x:t.minX,row:i}))).sort((a,b)=>a.x-b.x||a.row-b.row);
  for(const s of starts){
    let bin=bins.at(-1);
    if(!bin||s.x-bin.x>1.05){bin={x:s.x,rows:new Set()};bins.push(bin);}
    bin.rows.add(s.row);
  }
  const x=bins.filter(b=>b.rows.size>=Math.max(2,Math.ceil(multi.length*0.30))).map(b=>b.x);
  if(x.length<2)return null;
  const table=[];
  let truncated=false;
  const cols=Math.min(maxCols,x.length);
  for(const row of rows){
    const cells=Array.from({length:cols},()=>[]);
    let matched=0;
    for(const t of row.texts){
      let best=-1,distance=1.5;
      for(let j=0;j<cols;j++){
        const dist=Math.abs(x[j]-t.minX);
        if(dist<distance){distance=dist;best=j;}
      }
      if(best>=0){cells[best].push(t);matched++;}
    }
    if(!matched||table.length===0&&matched<2)continue;
    if(matched!==row.texts.length)why.add('unaligned_text_not_included');
    if(table.length<=maxRows)table.push(cells.map(formatCell));
    else truncated=true;
  }
  if(table.length<2)return null;
  why.add('schedule_alignment_inferred');
  return {rows:table,nRows:truncated?maxRows+2:table.length,nCols:x.length,truncated};
}
function deliver(page,table,basis,why,maxCells,maxChars){
  let usedCells=0,usedChars=0;
  let truncated=!!table.truncated||table.nRows>table.rows.length||table.nCols>(table.rows[0]?.length??0);
  const output=[];
  for(const row of table.rows){
    if(usedCells+row.length>maxCells){truncated=true;break;}
    const delivery=[];
    for(const text of row){
      const available=Math.max(0,Math.min(400,maxChars-usedChars));
      if(text.length>available){truncated=true;why.add('schedule_cell_text_limit');}
      const value=text.slice(0,available);
      usedChars+=value.length;usedCells++;
      delivery.push(value);
    }
    output.push(delivery);
    if(usedChars>=maxChars && output.length<table.rows.length){truncated=true;break;}
  }
  if(truncated)why.add('schedule_output_limit');
  const [header=[],...rows]=output;
  return {page:page.page,gridBasis:basis,header,rows,rowCount:rows.length,columnCount:header.length,
    truncated,incomplete:[...why].sort(),usedCells,usedChars};
}
export function extractPageSchedule(page,{maxCells,maxChars}){
  const why=new Set(page.incomplete??[]);
  const texts=textItems(page);
  if(texts.length>3000){
    why.add('schedule_text_budget');
    return {page:page.page,gridBasis:'none',header:[],rows:[],rowCount:0,columnCount:0,truncated:true,
      incomplete:[...why].sort(),usedCells:0,usedChars:0};
  }
  const grids=completeRectangles(page,why);
  const candidates=grids.flatMap(grid=>{
    const estimate=texts.reduce((n,t)=>n+(t.x>=grid.xs[0]&&t.x<=grid.xs.at(-1)&&t.y<=grid.ys[0]&&t.y>=grid.ys.at(-1)?1:0),0);
    return estimate>=2?[{grid,estimate}]:[];
  }).sort((a,b)=>b.estimate-a.estimate||b.grid.ys[0]-a.grid.ys[0]||a.grid.xs[0]-b.grid.xs[0]);
  if(candidates.length){
    if(candidates.length>1)why.add('additional_schedule_grids_not_returned');
    return deliver(page,vectorRows(candidates[0].grid,texts,why),'vector',why,maxCells,maxChars);
  }
  const inferred=byAlignment(texts,why);
  if(inferred)return deliver(page,inferred,'alignment',why,maxCells,maxChars);
  why.add('no_reliable_schedule_grid');
  return {page:page.page,gridBasis:'none',header:[],rows:[],rowCount:0,columnCount:0,truncated:false,
    incomplete:[...why].sort(),usedCells:0,usedChars:0};
}
