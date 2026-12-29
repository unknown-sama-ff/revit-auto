import {validateClosedProfile} from './opening-rules.mjs';
export function validateStair(op){
 const allowed=['operationType','id','dependencies','stairTypeId','baseLevelId','topLevelId','baseOffsetMm','topOffsetMm','desiredRisersNumber','treadDepthMm','geometryToleranceMm','landingMode','runs','landings'];
 if(Object.keys(op).some(key=>!allowed.includes(key)))throw new Error('Unknown stair operation field; hidden parameter maps or defaults are not accepted.');
 for(const field of ['stairTypeId','baseLevelId','topLevelId'])if(!Number.isSafeInteger(op[field])||op[field]<=0)throw new Error('Provide explicit existing '+field+', never a deferred reference or default.');
 for(const key of ['baseOffsetMm','topOffsetMm'])if(Object.hasOwn(op,key)&&(!Number.isFinite(op[key])||Math.abs(op[key])>1e8))throw new Error(key+' must be finite signed millimeters within the project coordinate range.');
 if(op.baseLevelId===op.topLevelId)throw new Error('Stair base/top must differ.');
 const count=(value,field)=>{if(!Number.isSafeInteger(value)||value<1||value>1000)throw new Error(field+' requires explicit integer in [1,1000].');return value};
 count(op.desiredRisersNumber,'desiredRisersNumber');if(typeof op.treadDepthMm!=='number'||!Number.isFinite(op.treadDepthMm)||op.treadDepthMm<=0||op.treadDepthMm>1e8)throw new Error('Explicit treadDepthMm must be positive.');
 if(typeof op.geometryToleranceMm!=='number'||!Number.isFinite(op.geometryToleranceMm)||op.geometryToleranceMm<=0||op.geometryToleranceMm>100)throw new Error('Explicit geometryToleranceMm must be in (0,100].');
 if(!['none','automaticBetweenRuns','sketched'].includes(op.landingMode))throw new Error('Specify none, automaticBetweenRuns or sketched landingMode.');
 if(!Array.isArray(op.runs)||op.runs.length<1||op.runs.length>8)throw new Error('A stair requires 1..8 explicit straight runs.');
 if(op.landingMode==='automaticBetweenRuns'&&op.runs.length<2)throw new Error('automaticBetweenRuns needs at least two runs.');
 const point=p=>{if(!p||typeof p!=='object'||Array.isArray(p)||Object.keys(p).length!==3||Object.keys(p).some(k=>!['xMm','yMm','zMm'].includes(k))||Object.values(p).some(v=>typeof v!=='number'||!Number.isFinite(v)||Math.abs(v)>1e8))throw new Error('Stair points require only full finite project xMm/yMm/zMm.');};
 let sum=0;for(const run of op.runs){if(!run||typeof run!=='object'||Object.keys(run).length!==(Object.hasOwn(run,'sketch')?5:4)||Object.keys(run).some(key=>!['start','end','widthMm','risersNumber','sketch'].includes(key)))throw new Error('Each run requires exactly start/end/widthMm/risersNumber.');point(run.start);point(run.end);if(Math.abs(run.start.zMm-run.end.zMm)>0.01)throw new Error('Straight stair paths are horizontal at the explicit absolute Z, not slope lines.');if(Math.hypot(run.end.xMm-run.start.xMm,run.end.yMm-run.start.yMm)<1||typeof run.widthMm!=='number'||!Number.isFinite(run.widthMm)||run.widthMm<=0||run.widthMm>1e8)throw new Error('Stair path/width must be positive.');sum+=count(run.risersNumber,'risersNumber');if(Object.hasOwn(run,'sketch'))validateSketch(run,op.treadDepthMm,point);}
 if(sum!==op.desiredRisersNumber)throw new Error('Per-run riser sum must match desiredRisersNumber.');
 if(op.landingMode==='sketched'){
  if(!Array.isArray(op.landings)||op.landings.length<1||op.landings.length>8)throw new Error('Sketched stairs require 1..8 explicit landing profiles.');
  for(const landing of op.landings){if(!landing||typeof landing!=='object'||Object.keys(landing).length!==2||!Object.hasOwn(landing,'boundary')||!Object.hasOwn(landing,'elevationMm')||typeof landing.elevationMm!=='number'||!Number.isFinite(landing.elevationMm))throw new Error('Landing needs exactly elevationMm and boundary.');validateClosedProfile(landing.boundary,true);if(landing.boundary.some(p=>Math.abs(p.zMm-landing.elevationMm)>0.01))throw new Error('Landing boundary must match its explicit absolute elevation.');}
 }else if(Object.hasOwn(op,'landings'))throw new Error('landings input is only valid with sketched mode.');
}

function validateSketch(run,tread,point){
 const eps=.01, bad=why=>{throw new Error('Invalid sketched stair: '+why);};
 const s=run.sketch;
 const exact=(obj,keys)=>obj&&typeof obj==='object'&&!Array.isArray(obj)&&Object.keys(obj).length===keys.length&&keys.every(k=>Object.hasOwn(obj,k));
 if(!exact(s,['leftBoundary','rightBoundary','risers']))bad('explicit leftBoundary/rightBoundary/risers required.');
 const dx=run.end.xMm-run.start.xMm,dy=run.end.yMm-run.start.yMm,len=Math.hypot(dx,dy);
 const x=p=>((p.xMm-run.start.xMm)*dx+(p.yMm-run.start.yMm)*dy)/len;
 const y=p=>(-(p.xMm-run.start.xMm)*dy+(p.yMm-run.start.yMm)*dx)/len;
 const plane=p=>{point(p);if(Math.abs(p.zMm-run.start.zMm)>eps)bad('all points need the explicit horizontal base Z.');};
 if(!Array.isArray(s.risers)||s.risers.length<2||s.risers.length!==run.risersNumber||Math.abs(len-(s.risers.length-1)*tread)>eps)bad('ordered first/last-inclusive riser count or equal tread pitch does not match path length.');
 for(const [side,sign] of [[s.leftBoundary,1],[s.rightBoundary,-1]]){
  if(!Array.isArray(side)||side.length<2||side.length>128)bad('boundary needs 2..128 points.');
  side.forEach(plane);
  if(Math.abs(x(side[0]))>eps||Math.abs(x(side.at(-1))-len)>eps)bad('both boundaries must begin/end at first/last riser.');
  for(let i=0;i<side.length;i++){
   if(sign*y(side[i])<=eps)bad('boundary crosses the stair path.');
   if(i>0){const a=x(side[i])-x(side[i-1]),b=y(side[i])-y(side[i-1]);if(a< -eps||Math.hypot(a,b)<1||Math.abs(a)>eps&&Math.abs(b)>eps)bad('nonmonotonic or nonorthogonal boundary.');}
  }
 }
 validateClosedProfile([...s.leftBoundary,...s.rightBoundary.slice().reverse()],true);
 const at=(side,p)=>{
  const hits=[];for(let i=1;i<side.length;i++){const a=x(side[i-1]),b=x(side[i]);if(p<a-eps||p>b+eps)continue;if(Math.abs(b-a)<=eps)hits.push(Math.abs(y(side[i-1])));hits.push(Math.abs(y(side[i])));}
  if(!hits.length)bad('boundary has no intersection at the station.');
  return Math.min(...hits);
 };
 s.risers.forEach((r,i)=>{if(!exact(r,['start','end']))bad('each riser requires exactly start/end points.');plane(r.start);plane(r.end);const p=i*tread;
  if(Math.abs(x(r.start)-p)>eps||Math.abs(x(r.end)-p)>eps||Math.abs(y(r.start)-at(s.leftBoundary,p))>eps||Math.abs(-y(r.end)-at(s.rightBoundary,p))>eps)bad('riser does not connect left and right at its exact station.');
 });
 const xs=[...s.leftBoundary,...s.rightBoundary].map(x).sort((a,b)=>a-b);
 const min=Math.min(...[...xs,...xs.slice(1).map((p,i)=>(p+xs[i])/2)].map(p=>at(s.leftBoundary,p)+at(s.rightBoundary,p)));
 if(Math.abs(min-run.widthMm)>eps)bad('widthMm must equal minimum clear width.');
}
