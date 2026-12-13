import {z} from 'zod';

const id=z.number().int().positive().safe(), mm=z.number().finite().min(-1e9).max(1e9);
const positiveMm=mm.positive();
const str=z.string().trim().min(1).max(80).regex(/^[^\p{Cc}\p{Cf}]+$/u);
const point=z.object({xMm:mm,yMm:mm,zMm:mm}).strict();
const axis=z.object({source:z.enum(['native','cad']),name:str,ordinateMm:mm,evidence:str}).strict();
const record=z.object({
 registrationId:str, linkInstanceId:id, linkedWallId:id, mepId:id,sleeveId:id,
 center:point, trade:z.enum(['管道','风管','桥架','线管']),
 aperture:z.union([z.object({diameterMm:positiveMm}).strict(),z.object({widthMm:positiveMm,heightMm:positiveMm}).strict()]),
 horizontalAxis:axis,verticalAxis:axis
}).strict();
const tuple=z.object({hostElementId:id,linkInstanceId:id,linkedWallId:id}).strict();
export const penetrationDeliveryFields={documentIdentity:str,expectedRevision:z.number().int().nonnegative().safe(),
 records:z.array(record).min(1).max(30),registeredCollisionObjects:z.array(tuple).min(2).max(60)};
const schema=z.object(penetrationDeliveryFields).strict();
const key=(a,b,c)=>[a,b,c].join(':');
const esc=s=>String(s).replace(/[&<>"']/g,k=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&apos;'})[k]);
const csvCell=x=>'"'+(typeof x === 'number' ? String(x) : String(x).replace(/^[=+@-]/u,'\'$&')).replace(/"/g,'""')+'"';
const round=x=>Number(x.toFixed(2));

export async function createPenetrationDelivery(input,call,signal){
 const a=schema.parse(input), p={documentIdentity:a.documentIdentity,expectedRevision:a.expectedRevision};
 const ctx=await call('revit.context.get',{},signal);
 if(ctx.document?.identity!==p.documentIdentity||ctx.document?.revision!==p.expectedRevision)
   throw Error('Reviewed document identity or revision changed.');
 if(ctx.coordinationMode?.mode!=='coordination'||!(ctx.coordinationMode.minClearanceMm>=2200))
   throw Error('开启深化协调及 2200 mm 净高门禁后才能出表。');
 const expected=new Set(), names=new Set(), ids=new Set(), physical=new Set();
 for(const r of a.records){
  const crossing=key(r.mepId,r.linkInstanceId,r.linkedWallId);
  if(names.has(r.registrationId)||physical.has(crossing)||r.mepId===r.sleeveId)throw Error('Duplicate penetration.');
  names.add(r.registrationId);physical.add(crossing);ids.add(r.mepId);ids.add(r.sleeveId);
  expected.add(crossing);expected.add(key(r.sleeveId,r.linkInstanceId,r.linkedWallId));
 }
 const supplied=new Set(a.registeredCollisionObjects.map(r=>key(r.hostElementId,r.linkInstanceId,r.linkedWallId)));
 if(expected.size!==2*a.records.length||supplied.size!==a.registeredCollisionObjects.length||supplied.size!==expected.size||[...expected].some(x=>!supplied.has(x)))throw Error('Reviewed crossing registry must identify exactly two distinct collision objects per crossing.');
 const readback=await call('revit.inspect',{...p,elementIds:[...ids],compactMepRead:true},signal);
 const observed=new Map(readback.items.filter(e=>e.summary).map(e=>[e.summary.id,e.summary]));
 const rows=a.records.map(r=>{
  const mep=observed.get(r.mepId),sleeve=observed.get(r.sleeveId),pos=sleeve?.location;
  const expectedClass={管道:'Pipe',风管:'Duct',桥架:'CableTray',线管:'Conduit'}[r.trade];
  if(mep?.className!==expectedClass||sleeve?.className!=='FamilyInstance'||pos?.kind!=='point'||
    !['xMm','yMm','zMm'].every(k=>Number.isFinite(pos[k]))||
    Math.hypot(...['xMm','yMm','zMm'].map(k=>pos[k]-r.center[k]))>.1)throw Error('Native sleeve/route or sleeve center does not match '+r.registrationId);
  const aperture='diameterMm' in r.aperture?'Φ'+r.aperture.diameterMm:r.aperture.widthMm+'×'+r.aperture.heightMm;
  const offset=(a,coord)=>[a.name,round(coord-a.ordinateMm),a.source==='cad'?'CAD':'原生',a.evidence];
  return [r.registrationId,r.trade,r.mepId,r.sleeveId,r.linkInstanceId,r.linkedWallId,round(pos.xMm),round(pos.yMm),round(pos.zMm),aperture,...offset(r.verticalAxis,pos.xMm),...offset(r.horizontalAxis,pos.yMm)];
 });
 const after=await call('revit.context.get',{},signal);
 if(after.document?.identity!==p.documentIdentity||after.document?.revision!==p.expectedRevision)throw Error('Document changed during report generation.');
 const cols=['登记编号','专业','机电ID','套管ID','链接ID','墙ID','中心X','中心Y','中心Z','已审内净尺寸','纵轴','X偏移','X来源','X依据','横轴','Y偏移','Y来源','Y依据'];
 const csv='\ufeff'+[cols,...rows].map(r=>r.map(csvCell).join(',')).join('\r\n')+'\r\n';
 const select=[0,1,2,3,5,8,9,10,11,12,14,15,16], widths=[220,70,85,80,80,75,105,85,80,70,85,80,70];
 let x=0;const starts=widths.map(w=>{const old=x;x+=w;return old;});
 const hh=104+(rows.length+1)*30, ww=x+48;
 const line=(value,y,head)=>select.map((i,j)=>'<svg x="'+(24+starts[j])+'" y="'+y+'" width="'+widths[j]+'" height="29"><text x="3" y="20" font-size="13" fill="'+(head?'white':'#142639')+'">'+esc(value[i])+'</text></svg>').join('');
 const svg='<svg xmlns="http://www.w3.org/2000/svg" width="'+ww+'" height="'+hh+'" font-family="Microsoft YaHei, sans-serif"><rect width="100%" height="100%" fill="white"/><text x="24" y="34" font-size="24">土建预留穿越专图</text><text x="24" y="55" font-size="14">'+rows.length+' 处登记穿越 / '+expected.size+' 个碰撞对象；单位 mm；未开洞。</text><rect x="24" y="66" width="'+x+'" height="30" fill="#183851"/>'+line(cols,66,true)+rows.map((r,i)=>line(r,96+30*i,false)).join('')+'</svg>';
 return {physicalPenetrationCount:rows.length,registeredCollisionObjectCount:expected.size,nativeCentersVerified:true,axesEvidence:'reviewed_input',apertureEvidence:'reviewed_input',modelWrites:false,linkedModelModified:false,holeCut:false,csv,svg};
}
