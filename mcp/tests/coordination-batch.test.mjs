import test from 'node:test';
import assert from 'node:assert/strict';
import {planCoordinationBatch} from '../workflows.mjs';
const run=(rows,options={})=>planCoordinationBatch({mode:'coordination',documentIdentity:'fixture',
  expectedRevision:4,minClearanceMm:2200,rows,...options});
const item=(kind,ids,data)=>({kind,key:kind,service:kind,sources:ids.map(id=>({id,service:kind,systemId:9})),
  clearanceMm:2200,clashes:0,warnings:0,oneWay:0,data});
const wet=item('wet_drop',[1,2],{pipeId:1,referenceHeadId:2,classification:'FireProtectWet',systemId:9,
  targetDuctId:3,ductWidthMm:1500,reciprocalFarEnds:2,auditWitnessIds:[4]});
const borrow=item('paired_borrow',[11,12],{anchorId:11,donorId:12,reciprocalUnbranched:true,supportId:13,
  deckId:14,linkId:15,anchorVerified:true,supportClashes:0,anchorMm:900,donorMm:900,retreatMm:1400,
  points:[[0,0,0],[400,0,0],[700,300,0],[1100,300,0]],bendRadiiMm:[250,250]});
const leg=(n,outward,width,height)=>{
  const port=(ownerId,len,sign)=>({ownerId,connectorId:n,domain:'DomainCableTrayConduit',connected:false,
    xyz:outward.map(x=>x*len),outward:outward.map(x=>x*sign),width,height,service:'port_tee'});
  return {near:port(20,300,1),far:port(20+n,2200,-1),waypoints:[],takeouts:[]};
};
const tee=item('port_tee',[21,22,23],{fitting:{ownerId:20,center:[0,0,0],service:'port_tee'},
  legs:[leg(1,[1,0,0],800,200),leg(2,[-1,0,0],600,200),leg(3,[0,1,0],400,150)]});
const frame=item('seismic_frame',[31],{runId:31,stationId:1,kind:'seismic',braceSide:'left',heightMm:230,
  depthMm:30,widthMm:30,anchorDetail:'A',loadReview:'R',sectionDetail:'S',spacingReference:'D',
  maxSpacingMm:12000,actualSpacingMm:12000,bottomZMm:2200,floorTopZMm:0,structuralAnchorVerified:true,
  lightsChecked:true,completeSolidCheck:true,hardClashes:0,sectionLengthsMm:[600,900],anchorCount:3});
for(const [sample,invalid] of [[wet,{ductWidthMm:1200}],[borrow,{bendRadiiMm:[500,500]}],
  [tee,{legs:tee.data.legs.slice(1)}],[frame,{heightMm:229}]]) {
  test(sample.kind+' preflight retains atomic native guard and rejects conflicts',()=>{
    const result=run([sample]);
    assert.equal(result.nativeWriteAuthorized,false);
    assert.equal(result.items[0].status,'rollback_probe_required');
    assert.equal(result.items[0].executionMode,'atomic');
    for(const delta of [{data:{...sample.data,...invalid}},{clashes:1},{warnings:1},{oneWay:1},
      {clearanceMm:2199},{sources:sample.sources.map(s=>({...s,service:'other'}))}])
      assert.equal(run([{...sample,...delta}]).items[0].status,'hold');
  });
}
test('a witness cannot authorize commit and failure does not consume scope',()=>{
  const {items}=run([{...wet,key:'rejected',data:{...wet.data,systemId:18}},wet,{...wet,key:'again'},tee,frame]);
  assert.equal(items[0].code,'wet_route_unproven');
  assert.equal(items[1].proposal.sprinklerProbeOnly,true);
  assert.equal(items[1].proposal.commitReviewedSprinkler,undefined);
  assert.equal(items[2].code,'overlap_replan_required');
  assert.equal(items[3].proposal.length,3);
  assert.equal(items[4].proposal.manufacturerReviewRequired,true);
  for(const delta of [{mode:'strict'},{expectedRevision:-1},{minClearanceMm:2199},{rows:[wet,wet]}])
    assert.throws(()=>run([wet],delta),/invalid_coordination_batch/);
});
