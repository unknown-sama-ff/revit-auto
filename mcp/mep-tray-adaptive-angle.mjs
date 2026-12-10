export const trayAdaptiveAngles=Object.freeze([45,30,22.5,15]);
const finite=(n,a,b)=>Number.isFinite(n)&&n>=a&&n<=b;
const matching=(a,b)=>typeof a==='string'&&a.length>0&&a===b;

// Axis stations in millimeters. Takeout distances are measured from each
// theoretical knee in the direction of its adjoining straight segment.
export function planTrayAdaptiveAngle(input){
 const {profileKey,stockStartMm,stockEndMm,obstacleStartMm,obstacleEndMm,offsetZMm,
        clearanceMm,paddingMm=25,minStraightMm=50,measurements=[]}=input??{};
 if(typeof profileKey!=='string'||!profileKey.length||
   ![stockStartMm,stockEndMm,obstacleStartMm,obstacleEndMm].every(Number.isFinite)||
   stockStartMm>=obstacleStartMm||obstacleStartMm>obstacleEndMm||obstacleEndMm>=stockEndMm||
   !finite(Math.abs(offsetZMm),1,300)||!finite(clearanceMm,2200,10000)||
   !finite(paddingMm,0,100)||!finite(minStraightMm,1,1000)||!Array.isArray(measurements)||measurements.length>64)
   return {candidates:[],rejected:[{reason:'invalid_adaptive_angle_input'}]};
 const candidates=[],rejected=[];
 for(const angleDegrees of trayAdaptiveAngles){
   const matches=measurements.filter(m=>matching(m?.profileKey,profileKey)&&m.angleDegrees===angleDegrees);
   if(matches.length!==1){rejected.push({angleDegrees,reason:'missing_or_ambiguous_profile_takeout'});continue;}
   const m=matches[0], knees=m.knees;
   if(m.nativeVerified!==true||typeof m.evidenceRef!=='string'||!m.evidenceRef.trim()||
      !Array.isArray(knees)||knees.length!==4||knees.some(k=>!finite(k?.beforeMm,0,3000)||!finite(k?.afterMm,0,3000))){
     rejected.push({angleDegrees,reason:'unverified_profile_takeout'});continue;
   }
   const rad=angleDegrees*Math.PI/180, rise=Math.abs(offsetZMm), advance=rise/Math.tan(rad), ramp=rise/Math.sin(rad);
   const requiredBeforeDiag=knees[0].afterMm+knees[1].beforeMm+minStraightMm;
   const requiredAfterDiag=knees[2].afterMm+knees[3].beforeMm+minStraightMm;
   if(ramp<Math.max(requiredBeforeDiag,requiredAfterDiag)){
     rejected.push({angleDegrees,reason:'insufficient_ramp_stock',rampMm:ramp,requiredRampMm:Math.max(requiredBeforeDiag,requiredAfterDiag)});continue;
   }
   // The measured fitting legs on the plateau must also remain outside the obstacle interval.
   let plateauStart=obstacleStartMm-paddingMm-knees[1].afterMm;
   let plateauEnd=obstacleEndMm+paddingMm+knees[2].beforeMm;
   const extra=Math.max(0,minStraightMm-(plateauEnd-knees[2].beforeMm-(plateauStart+knees[1].afterMm)));
   const startRoom=plateauStart-advance-knees[0].beforeMm-minStraightMm-stockStartMm;
   const endRoom=stockEndMm-(plateauEnd+advance+knees[3].afterMm+minStraightMm);
   if(startRoom<0||endRoom<0||extra>startRoom+endRoom){
     rejected.push({angleDegrees,reason:'insufficient_axial_stock',availableAxisMm:stockEndMm-stockStartMm,
       missingBeforeMm:Math.max(0,-startRoom),missingAfterMm:Math.max(0,-endRoom),missingPlateauMm:Math.max(0,extra-Math.max(0,startRoom)-Math.max(0,endRoom))});continue;
   }
   const addBefore=Math.min(startRoom,Math.max(extra/2,extra-endRoom));
   plateauStart-=addBefore;plateauEnd+=extra-addBefore;
   const stationsMm=[plateauStart-advance,plateauStart,plateauEnd,plateauEnd+advance];
   candidates.push({angleDegrees,offsetZMm,stationsMm,evidenceRef:m.evidenceRef,
      corridorStatus:'native_route_validation_required',straightStockMm:[
        stationsMm[0]-stockStartMm-knees[0].beforeMm,
        ramp-knees[0].afterMm-knees[1].beforeMm,
        plateauEnd-plateauStart-knees[1].afterMm-knees[2].beforeMm,
        ramp-knees[2].afterMm-knees[3].beforeMm,
        stockEndMm-stationsMm[3]-knees[3].afterMm]});
 }
 return {candidates,rejected};
}
