import test from 'node:test';
import assert from 'node:assert/strict';
import {assessRoofTransitionRisk,inspectSteelBearing,steelBearingSchema} from '../steel-bearing.mjs';

const point=(xMm,zMm)=>({xMm,yMm:0,zMm});
const rays=x=>[x,x+1].map(i=>({start:point(i,-10),end:point(i,50)}));
const input=()=>({documentIdentity:'doc',expectedRevision:3,elementIds:[1,2,3,4],
  steelBearing:steelBearingSchema.parse({seatId:1,columnId:2,columnRays:rays(10),
    sides:[{memberId:3,rays:rays(-5)},{memberId:4,rays:rays(4)}]})});
function mock({step=0,miss=false,clip=false,truncated=false,collision=false}={}){
  return async (method,args)=>{
    assert.equal(args.expectedRevision,3);
    if(method==='revit.collision.check'){
      assert.deepEqual(args.targetElementIds,[1]);
      return {diagnostics:{complete:!truncated},scope:{truncated},collisions:collision?[{}]:[],unknown:[]};
    }
    return {items:args.solidLineProbes.map(({elementId},index)=>{
      const d=elementId===1?6:10+(elementId===4?step:0);
      return {index,elementId,status:miss&&elementId===3?'miss':'hit',intersections:[
        {entryDistanceMm:d,exitDistanceMm:d+4,entryClipped:false,exitClipped:clip}]};
    })};
  };
}
test('Both sides plus seat-to-column are required even if the first side is flush',async()=>{
  for(const [options,status] of [[{},'sampled_contact'],[{step:9},'review'],[{step:-2},'review'],
      [{collision:true},'review'],[{miss:true},'unknown'],[{clip:true},'unknown'],[{truncated:true},'unknown']]){
    assert.equal((await inspectSteelBearing(input(),mock(options))).status,status);
  }
});
test('Missing pins and repeated witness lines cannot provide bearing evidence',async()=>{
  const a=input();
  await assert.rejects(inspectSteelBearing({...a,expectedRevision:undefined},mock()),/pins/);
  a.steelBearing.sides[1].rays=a.steelBearing.sides[0].rays;
  await assert.rejects(inspectSteelBearing(a,mock()),/distinct/);
});
test('A centered splice requires both design offsets, not merely total width',async()=>{
  const a=input();
  a.steelBearing.splice={rays:rays(15),clearanceEachSideMm:5};
  const run=offset=>inspectSteelBearing(a,async(method,args)=>{
    const reply=await mock()(method,args);
    args.solidLineProbes?.forEach((ray,i)=>{
      if(ray.start.xMm<15)return;
      const t=reply.items[i].intersections[0];
      if(ray.elementId===3)t.exitDistanceMm=25+offset;
      else t.entryDistanceMm=35+offset;
    });
    return reply;
  });
  assert.equal((await run(0)).status,'sampled_contact');
  assert.equal((await run(3)).status,'review');
});
test('Roof transition risk flags slightly-off-axis Revit warning zone and rigid attachment rework',()=>{
  const endBay=assessRoofTransitionRisk({spanMm:7600,elevationStepMm:10.339,attachedElementCount:7});
  assert.ok(endBay.slopeDeg>0.07&&endBay.slopeDeg<0.08);
  assert.equal(endBay.offAxisWarningRisk,true);
  assert.equal(endBay.attachmentReworkRisk,true);
  assert.equal(endBay.recommendedStrategy,'align_primary_frame_datum_or_uniform_horizontal_packers');
  const flat=assessRoofTransitionRisk({spanMm:7600,elevationStepMm:0,attachedElementCount:7});
  assert.equal(flat.offAxisWarningRisk,false);
  assert.equal(flat.attachmentReworkRisk,false);
  const realSlope=assessRoofTransitionRisk({spanMm:7600,elevationStepMm:380,attachedElementCount:0});
  assert.equal(realSlope.offAxisWarningRisk,false);
  assert.equal(realSlope.recommendedStrategy,'slope_transition_candidate');
});
