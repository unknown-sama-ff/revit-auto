import test from 'node:test';
import assert from 'node:assert/strict';
import {compareWallOutlines, decomposeWallOutline} from '../cad-topology-solver.mjs';

const options = {widthMm:200, snapMm:5, toleranceMm:1};
const tee = {c:true, pts:[[0,0],[1200,0],[1200,200],[700,200],[700,2400],[500,2400],[500,200],[0,200]]};

test('compare snapped coverage independently of block origin, extra edge vertices, start and winding',()=>{
  const pts = [...tee.pts];
  pts.splice(1,0,[600,0]);
  const translated = [...pts.slice(4),...pts.slice(0,4)].reverse().map(([x,y])=>[x+10000.1,y-5000]);
  const result = compareWallOutlines(tee,{c:true,pts:translated},{...options,otherOrigin:[10000,-5000]});
  assert.equal(result.relation,'equal');
  assert.equal(result.overlapMm2,680000);
  assert.equal(result.otherOnlyMm2,0);
});

test('a longer branch and equal-area shifted outlines are not equivalent',()=>{
  const longer={c:true,pts:tee.pts.map(([x,y])=>[x,y===2400?2700:y])};
  const delta=compareWallOutlines(tee,longer,options);
  assert.equal(delta.relation,'contained');
  assert.equal(delta.otherOnlyMm2,60000);
  assert.equal(compareWallOutlines(longer,tee,options).relation,'contains');
  assert.equal(compareWallOutlines(tee,tee,{...options,otherOrigin:[5,0]}).relation,'partial');
  assert.equal(compareWallOutlines(tee,tee,{...options,otherOrigin:[1200,0]}).relation,'disjoint');
});

test('open or curved outlines cannot be silently completed for comparison',()=>{
  assert.equal(compareWallOutlines(tee,{...tee,c:false},options).reason,'open_outline');
  assert.equal(decomposeWallOutline({...tee,bulges:[0.25]},options).reason,'curved_edge');
  assert.equal(compareWallOutlines({...tee,b:[1]},tee,options).relation,'unresolved');
});
