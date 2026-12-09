import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {validateOperations} from '../workflows.mjs';
import {callRevit} from '../bridge.mjs';

const valve={operationType:'generate_parametric_family',geometryKind:'mep_inline_pipe_accessory',familyName:'Valve',
  templatePath:'X:/fixture/mock.rft',saveRfaPath:'X:/fixture/new.rfa',loadIntoProject:false,
  lengthMm:240,diameterMm:80,systemType:'FireProtectWet',pressureClass:'PN16'};
const {diameterMm,pressureClass,...base}=valve;
const damper={...base,geometryKind:'mep_inline_duct_accessory',widthMm:900,heightMm:300,systemType:'ExhaustAir'};
const grille={operationType:'create_family_instance',hostElementId:7,symbolId:8,hostFace:'bottom',
  point:{xMm:1,yMm:2,zMm:3},rotationDegrees:90};
const configuration={operationType:'configure_pipe_type',pipeTypeId:31};

test('MEP authoring accepts exact input and rejects unsupported alternatives',()=>{
  for (const op of [valve,damper,grille,{...configuration,segmentId:32},{...configuration,segmentName:'Approved Pipe'},
    {...configuration,sourceSegmentId:32,materialId:33,scheduleTypeId:34,newSegmentName:'Material - Schedule'}])
    assert.doesNotThrow(()=>validateOperations([op]));
  const duplicate={operationType:'duplicate_type',id:'pipe',sourceTypeId:3,name:'New Type'};
  assert.doesNotThrow(()=>validateOperations([duplicate,{...configuration,pipeTypeId:'@pipe',segmentId:32}]));
  for (const op of [{...valve,loadIntoProject:true},{...valve,systemType:'ReturnAir'},{...valve,widthMm:99},
    {...damper,heightMm:0},{...damper,templatePath:'relative.rft'},{...grille,hostFace:'end'},{...grille,hostSide:'interior'},
    {...grille,hostToleranceMm:51},{...grille,point:{xMm:1,yMm:2}},{...grille,rotationDegrees:Infinity},
    {...configuration,segmentId:0},{...configuration,segmentId:32,segmentName:'Ambiguous'},
    {...configuration,sourceSegmentId:32,materialId:33,newSegmentName:'Missing schedule'}])
    assert.throws(()=>validateOperations([op]));
  assert.throws(()=>validateOperations([{operationType:'create_level',id:'notPipe',name:'Level',elevationMm:0},
    {...configuration,pipeTypeId:'@notPipe',segmentId:32}]),/duplicate_type/);
  assert.throws(()=>validateOperations([valve,grille]),/standalone/);
});
test('inline RFA files are refused in group isolation before contacting Revit',async()=>{
  await assert.rejects(callRevit('revit.plan.create',{executionMode:'group_isolated',operations:[valve]}),
    e=>e.code==='operation_requires_atomic');
});
test('native receipts expose the review contract and are not confused with product approval',()=>{
  const read=name=>fs.readFileSync(new URL('../../v27/'+name,import.meta.url),'utf8');
  const rfa=read('InlineAccessoryFamilyService.cs');
  for(const field of ['connectorCount','domain','shape','faceToFaceMm','sha256','coordinationOnly','loadedIntoProject'])
    assert.match(rfa,new RegExp('\\b'+field+'\\b'));
  assert.match(rfa,/overwrite\s*:\s*false/i);
  const pipe=read('ConfigurePipeTypeService.cs');
  for(const field of ['pipeTypeId','pipeTypeName','segmentId','segmentName','materialName'])
    assert.match(pipe,new RegExp('\\b'+field+'\\b'));
  assert.match(read('RevitCommandRouter.cs'),/VerifyMepAuthoring/);
});
