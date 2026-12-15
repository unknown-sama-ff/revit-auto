// All inputs use one paper-mm basis (never mix model and sheet coordinates).
// Reserve the whole measured head and swept orthogonal leader strips. No
// optimistic overlap relaxation: native bounding-box readback remains mandatory.
const xy = (a,n) => Array.isArray(a) && a.length===n &&
  a.every(x=>Number.isFinite(x) && Math.abs(x)<=1e7);
const box = b => xy(b,4) && b[2]>b[0] && b[3]>b[1];
const inside = (r,b) => r[0]>=b[0] && r[1]>=b[1] && r[2]<=b[2] && r[3]<=b[3];
const intersects = (a,b) => a[0]<=b[2] && b[0]<=a[2] && a[1]<=b[3] && b[1]<=a[3];
const pad = (b,p) => [b[0]-p,b[1]-p,b[2]+p,b[3]+p];
const name = v => (Number.isSafeInteger(v) && v>0) || (typeof v==='string' && !!v.trim() && v.length<=120);

// Cap grid expansions even on malformed or unusually large paper extents.
function spatialIndex(){
  const cells=new Map(),large=[],all=[];
  function keys(b){
    const [l,d,r,t]=b.map(v=>Math.floor(v/16));
    if((r-l+1)*(t-d+1)>128)return null;
    const ids=[];
    for(let x=l;x<=r;x++)for(let y=d;y<=t;y++)ids.push(x+':'+y);
    return ids;
  }
  return {
    add(o){
      all.push(o);
      const ids=keys(o.rect);
      if(!ids){large.push(o);return;}
      for(const id of ids){
        if(!cells.has(id))cells.set(id,[]);
        cells.get(id).push(o);
      }
    },
    first(r){
      const ids=keys(r);
      if(!ids)return all.find(o=>intersects(o.rect,r));
      const found=large.find(o=>intersects(o.rect,r));
      if(found)return found;
      for(const id of ids){
        const hit=cells.get(id)?.find(o=>intersects(o.rect,r));
        if(hit)return hit;
      }
    }
  };
}

function* positions([x,y],w,h){
  // Short horizontal runs first, then stagger up/down, and finally
  // use vertical lanes near narrow viewport edges.
  for(const gap of [3,7,14,24]){
    for(const lane of [0,1,-1,2,-2,3,-3,4,-4,6,-6]){
      for(const side of [1,-1]){
        const cx=x+side*(w/2+gap),cy=y+lane*(h+2);
        yield {center:[cx,cy],end:[cx-side*w/2,cy],elbow:lane?[x,cy]:null};
      }
    }
    for(const side of [1,-1]){
      const cy=y+side*(h/2+gap);
      yield {center:[x,cy],end:[x,cy-side*h/2],elbow:null};
    }
  }
}

export function layoutLabels({usable,viewport=usable,obstacles=[],labels,margin=1}){
  if(!box(usable)||!box(viewport)||!Number.isFinite(margin)||margin<0||margin>20||
     !Array.isArray(obstacles)||obstacles.length>10000||!Array.isArray(labels)||labels.length>10000)
    throw Error('Invalid or unbounded paper-space evidence.');
  const index=spatialIndex(),ids=new Set(),placed=[],review=[];
  for(const o of obstacles){
    if(!name(o?.id)||!box(o.rect))throw Error('Expected measured occupancy with object id.');
    index.add({id:o.id,rect:[...o.rect],kind:o.kind??'existing'});
  }
  for(const row of labels){
    if(!name(row?.id)||ids.has(row.id)||!xy(row.anchor,2)||!Number.isFinite(row.priority??0)||
       (row.leader!==undefined&&typeof row.leader!=='boolean'))throw Error('Invalid or duplicate label identity/anchor.');
    ids.add(row.id);
  }
  const ordered=[...labels].sort((a,b)=>(b.priority??0)-(a.priority??0));
  for(const {id,anchor,measuredRect,leader=true} of ordered){
    if(!box(measuredRect)){
      review.push({id,anchor,cause:'missing_measured_text_bounds',conflicts:[]});continue;
    }
    const w=measuredRect[2]-measuredRect[0],h=measuredRect[3]-measuredRect[1];
    const conflicts=new Map();
    let accepted=false;
    for(const {center:[x,y],elbow,end} of positions(anchor,w,h)){
      const rect=[x-w/2,y-h/2,x+w/2,y+h/2];
      const path=leader?(elbow?[anchor,elbow,end]:[anchor,end]):[];
      const strips=path.slice(1).map(([a,b],i)=>{
        const [c,d]=path[i];
        return pad([Math.min(a,c),Math.min(b,d),Math.max(a,c),Math.max(b,d)],0.25);
      });
      const parts=[rect,...strips].map(r=>pad(r,margin));
      let blocked=false;
      for(const q of parts){
        const hit=!inside(q,usable)?{id:'usable',kind:'frame',rect:usable}:
          !inside(q,viewport)?{id:'viewport',kind:'crop',rect:viewport}:index.first(q);
        if(!hit)continue;
        const key=hit.kind+':'+hit.id;
        if(!conflicts.has(key)&&conflicts.size<16)conflicts.set(key,{...hit,candidate:q});
        blocked=true;break;
      }
      if(blocked)continue;
      parts.forEach((r,i)=>index.add({id,kind:i?'leader':'head',rect:r}));
      placed.push({id,anchor,rect,center:[x,y],path,strips});accepted=true;break;
    }
    if(!accepted)review.push({id,anchor,measuredRect,cause:'no_clear_tag_lane',conflicts:[...conflicts.values()]});
  }
  return {placed,review,nativeAuditRequired:true};
}
