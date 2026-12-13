import test from 'node:test';
import assert from 'node:assert/strict';
import {screenSupportStations as run} from '../support-station-screen.mjs';
const row={stationId:1,kind:'combined',anchorDetail:'A1',loadReview:'R1',sectionDetail:'S1',spacingReference:'D1',maxSpacingMm:2000,actualSpacingMm:1800,bottomZMm:2200,floorTopZMm:0,structuralAnchorVerified:true,lightsChecked:true,completeSolidCheck:true,hardClashes:0,sectionLengthsMm:[600,900],anchorCount:2};
test('reviewed station yields estimate only',()=>{const s=run([row]);assert.equal(s.estimatedSteelM,1.5);assert.equal(s.estimatedAnchors,2);assert.equal(s.installedBoq,false);});
test('missing evidence, collision, clearance or excessive spacing excludes quantities',()=>{for(const delta of [{bottomZMm:2199},{actualSpacingMm:2001},{lightsChecked:false},{hardClashes:1},{loadReview:''},{sectionLengthsMm:[NaN]},{kind:'other'}])assert.equal(run([{...row,...delta}]).estimatedAnchors,0)});
test('duplicate stations rejected',()=>assert.throws(()=>run([row,row])));
import {planSupportChainages as plan} from '../support-station-screen.mjs';
test('retains the exact fitting stations and stricter duct seismic spacing',()=>{
  const rows=plan({lengthMm:42000,requiredOffsetsMm:[1200,21000,21400],
    maxGravityMm:3500,duty:'smoke',ductAreaM2:.6,sideSpacingMm:9000,longitudinalSpacingMm:18000});
  for(const tag of ['required_gravity','boundary_review','gravity','seismic_side','seismic_longitudinal']) assert.ok(rows.some(r=>r.tags.includes(tag)));
  assert.deepEqual(rows.filter(r=>r.tags.includes('required_gravity')).map(r=>r.chainageMm),[1200,21000,21400]);
  for(const [tag,limit] of [['seismic_side',9000],['seismic_longitudinal',18000]]) {
    const xs=rows.filter(r=>r.tags.includes(tag)).map(r=>r.chainageMm);
    assert.ok(xs.slice(1).every((x,i)=>x-xs[i]<=limit));
  }
});
test('seismic trigger is inclusive at DN65 and excludes DN50',()=>{
  const base={lengthMm:22000,maxGravityMm:3000,duty:'fire'};
  assert.ok(plan({...base,diameterMm:65}).some(r=>r.tags.includes('seismic_side')));
  assert.ok(!plan({...base,diameterMm:50}).some(r=>r.tags.includes('seismic_side')));
});
import {validateSupportFrame} from '../mep-authoring-input.mjs';
test('native support frame generation is artifact-only with bounded inputs',()=>{
  const s={operationType:'generate_parametric_family',geometryKind:'mep_support_frame',familyName:'SupportExample',
    templatePath:'C:/examples/generic.rft',saveRfaPath:'C:/examples/output.rfa',
    loadIntoProject:false,widthMm:1200,depthMm:40,heightMm:600,frameWidthMm:12};
  assert.doesNotThrow(()=>validateSupportFrame(s));
  for(const delta of [{loadIntoProject:true},{widthMm:9000},{templatePath:'//remote/generic.rft'},
    {saveRfaPath:'C:/examples/../output.rfa'},{depthMm:200,heightMm:150},{zMm:5}])
    assert.throws(()=>validateSupportFrame({...s,...delta}));
});

import {planLateralSeismicFrame} from '../support-station-screen.mjs';
test('lateral coordination frame reserves all three tips and never implies certification',()=>{
  const q={duty:'smoke',ductAreaM2:.40,outerWidthMm:1200,wrappedBottomMm:-2700,
    soffitMm:-1900,floorTopMm:-5150,side:'right'};
  const r=planLateralSeismicFrame(q);
  assert.deepEqual(r.anchorOffsetsMm,[-657,657,1462]);
  assert.equal(r.requiresNativeProof,true);
  const op={operationType:'generate_parametric_family',familyName:r.familyName,templatePath:'C:/examples/generic.rft',
    saveRfaPath:'C:/examples/'+r.familyName+'.rfa',loadIntoProject:false,...r.geometry};
  assert.doesNotThrow(()=>validateSupportFrame(op));
  for(const delta of [{seismicBrace:'none'},{frameWidthMm:50},{heightMm:239},{familyName:'Mislabel'}])
    assert.throws(()=>validateSupportFrame({...op,...delta}));
  for(const delta of [{floorTopMm:-4944},{soffitMm:-2600},{side:'east'},{ductAreaM2:.37}])
    assert.throws(()=>planLateralSeismicFrame({...q,...delta}));
});
