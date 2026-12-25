import {native036Features as nativeWindowFeatures} from '../native-036-input.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs/promises';
import {validateOperations} from '../workflows.mjs';
import {mepAuthoringFeatures} from '../mep-authoring-input.mjs';
import {scanLocalFamilies,parseRevitRegistry} from '../local-family-scan.mjs';
import {exportNativeModel} from '../native-model-export.mjs';


import {callRevit} from '../bridge.mjs';

const pt=(xMm=0,yMm=0,zMm=0)=>({xMm,yMm,zMm});
const check=(operation,feature)=>{assert.doesNotThrow(()=>validateOperations([operation]));assert.deepEqual(mepAuthoringFeatures([operation]),[feature]);};
const rejects=o=>assert.throws(()=>validateOperations([o]));
test('system settings require explicitly named fields and a native or preceding duplicate target',()=>{
  const op={operationType:'configure_mep_system_type',systemTypeId:9,abbreviation:'DCW',calculationLevel:'None',lineColor:{r:0,g:127,b:255},lineWeight:6,materialId:5};
  check({...op,groupKey:'cold-water'},'mep-system-type-config-v1');
  assert.doesNotThrow(()=>validateOperations([{operationType:'duplicate_type',id:'coordinated',sourceTypeId:9,name:'Coordination',groupKey:'a'},{...op,systemTypeId:'@coordinated',groupKey:'a'}]));
  rejects({...op,calculationLevel:'Volume'});rejects({...op,lineColor:{r:256,g:0,b:0}});rejects({...op,unknown:true});
  rejects({operationType:op.operationType,systemTypeId:9});
});
test('existing filter rule stays compatible; multipart/filter removal extensions are gated',()=>{
  const base={operationType:'set_view_filter_override',viewId:7,filterName:'West',categories:['OST_PipeCurves']};
  const legacy={...base,rule:{parameterName:'Comments',evaluator:'contains',value:'Test'}};
  assert.doesNotThrow(()=>validateOperations([legacy]));assert.deepEqual(mepAuthoringFeatures([legacy]),[]);
  const op={...base,rules:[{parameterName:'Comments',evaluator:'notContains',value:'Test'},{parameterName:'Mark',evaluator:'notEquals',value:'1'}],logicalOp:'or',projectionLineColor:{red:0,green:100,blue:255},cutLineColor:{red:23,green:5,blue:8}};
  check(op,'view-parameter-filter-v1');
  check({operationType:base.operationType,viewId:7,filterName:'West',removeFromView:true},'view-parameter-filter-v1');
  rejects({...op,removeFromView:true});rejects({...op,rule:legacy.rule});rejects({...op,logicalOp:'xor'});
});
test('end nudges require one coordinate form and bounded offset',()=>{
  const op={operationType:'adjust_mep_curve_endpoint',elementId:12,endpoint:'end',offset:pt(0.35)};
  check(op,'mep-curve-endpoint-nudge-v1');
  rejects({...op,target:pt(5)});rejects({...op,offset:pt(10.1)});rejects({...op,maxDisplacementMm:50.01});
  check({...op,maxDisplacementMm:50,offset:pt(50)},'mep-curve-endpoint-nudge-v1');
});
test('flush terminals are standalone read-backed families, with late loading disallowed',async()=>{
  const op={operationType:'generate_parametric_family',geometryKind:'mep_duct_terminal_flush',familyName:'TestVent',widthMm:600,heightMm:400,depthMm:20,systemType:'ReturnAir',templatePath:'C:/fixtures/template.rft',saveRfaPath:'C:/fixtures/flush.rfa',loadIntoProject:false};
  check(op,'mep-flush-terminal-family-v1');
  rejects({...op,depthMm:0});rejects({...op,loadIntoProject:true});rejects({...op,systemType:'DomesticColdWater'});
  assert.throws(()=>validateOperations([op,op]));
  await assert.rejects(callRevit('revit.plan.create',{executionMode:'group_isolated',operations:[op]}),{code:'operation_requires_atomic'});
});
test('local family scan discovers adjacent library and dynamically found official root',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'local-family-scan-'));t.after(()=>fs.rm(dir,{force:true,recursive:true}));
  const project=path.join(dir,'Project');const projectLib=path.join(project,'Families');const official=path.join(dir,'ProgramData','Autodesk','RVT 2080','Libraries','Duct Terminals');
  await fs.mkdir(projectLib,{recursive:true});await fs.mkdir(official,{recursive:true});
  await fs.writeFile(path.join(projectLib,'Office diffuser.rfa'),'rfa data');
  await fs.writeFile(path.join(official,'Ceiling diffuser.rfa'),'rfa data');
  await fs.writeFile(path.join(official,'Ceiling diffuser.rft'),'not RFA');
  const r=await scanLocalFamilies({keywords:['DIFFUSER'],category:'duct_terminal'},{projectPath:path.join(project,'model.rvt'),env:{ProgramData:path.join(dir,'ProgramData')}});
  assert.deepEqual(r.matches.map(f=>f.fileName).sort(),['Ceiling diffuser.rfa','Office diffuser.rfa']);
  assert.ok(r.matches.every(f=>f.sizeBytes===8&&f.inferredCategory==='duct_terminal'));
  await assert.rejects(scanLocalFamilies({keywords:['air'],extraDirs:[dir+path.sep+'..'+path.sep+'other']},{env:{}}),/traversal/);
  await assert.rejects(scanLocalFamilies({keywords:['air'],extraDirs:['relative']},{env:{}}),/fully qualified/);
  const alias=path.join(dir,'alias');
  try{await fs.symlink(official,alias,process.platform==='win32'?'junction':'dir');await assert.rejects(scanLocalFamilies({keywords:['air'],extraDirs:[alias]},{env:{}}),/junction/);}
  catch(e){if(!['EPERM','EACCES','ENOTSUP'].includes(e.code))throw e;}
});
test('local family scan reads UTF-16LE Revit.ini DataLibraryLocations including non-system roots',async t=>{
  const dir=await fs.mkdtemp(path.join(os.tmpdir(),'local-family-ini-'));t.after(()=>fs.rm(dir,{force:true,recursive:true}));
  const appData=path.join(dir,'AppData');
  const iniDir=path.join(appData,'Autodesk','Revit','Autodesk Revit 2081');
  const customLib=path.join(dir,'NonSystemDrive','RVT 2081','Libraries','Chinese','Mechanical');
  await fs.mkdir(iniDir,{recursive:true});await fs.mkdir(customLib,{recursive:true});
  await fs.writeFile(path.join(customLib,'防火阀.rfa'),'rfa data');
  const iniContent=`[Directories]\r\nDataLibraryLocations=公制库=${path.dirname(customLib)}${path.sep}, Bad=\\\\unc\\share\\lib, Traversal=${dir}${path.sep}..${path.sep}escape\r\n`;
  await fs.writeFile(path.join(iniDir,'Revit.ini'),Buffer.concat([Buffer.from([0xff,0xfe]),Buffer.from(iniContent,'utf16le')]));
  const r=await scanLocalFamilies({keywords:['防火阀']},{env:{APPDATA:appData},discoverInstalled:async()=>[]});
  assert.deepEqual(r.matches.map(f=>f.fileName),['防火阀.rfa']);
  assert.equal(r.rootsScanned,1);
});
test('sloped pipe sign and 0.05 point tolerance are explicit; legacy pipes remain ungated',()=>{
  const pipe={operationType:'create_pipe',pipeTypeId:2,systemTypeId:3,levelId:4,start:pt(),end:pt(1000,0,-10),diameterMm:50};
  check({...pipe,slopePercent:-1,invertElevationMm:-25},'mep-sloped-pipe-v1');
  check({...pipe,verifySlope:true},'mep-sloped-pipe-v1');
  rejects({...pipe,slopePercent:1});rejects({...pipe,slopePercent:-0.9});rejects({...pipe,end:pt(0,0,-10),verifySlope:true});
  assert.doesNotThrow(()=>validateOperations([pipe]));assert.deepEqual(mepAuthoringFeatures([pipe]),[]);
});
test('duct and tray routing require an explicit native target and bounded fitting roles',()=>{
  for(const operationType of ['configure_duct_type','configure_cable_tray_type']){
    const op={operationType,typeId:8,fittings:{elbow:5,transition:10}};
    check(op,'mep-routing-preferences-v1');rejects({...op,fittings:{unknown:5}});rejects({...op,fittings:{tee:-1}});
  }
});
test('resize mode picks one run selection and valid anchored dimensions',()=>{
  const op={operationType:'resize_mep_run',elementIds:[12,13],widthMm:200,heightMm:100,anchor:'top'};
  check(op,'mep-curve-resize-v1');rejects({...op,diameterMm:50});rejects({...op,elementId:5});rejects({...op,elementIds:[12,12]});
});
test('sleeves require explicit registration, axes by identifiable native hosts, and no cutting flags',()=>{
  const row={registrationId:'PEN-1',pipeId:30,linkInstanceId:11,linkedHostId:19,center:pt(),thicknessMm:200,diameterMm:50};
  const op={operationType:'place_penetration_sleeves',symbolId:8,levelId:5,penetrations:[row]};
  check(op,'mep-penetration-sleeves-v1');rejects({...op,penetrations:[row,row]});rejects({...op,cut:true});
});
test('rectangular duct sleeves accept width and height, with per-row symbol override and fallback',()=>{
  const row={registrationId:'PEN-D',ductId:31,linkInstanceId:11,linkedHostId:19,center:pt(),
    thicknessMm:200,widthMm:450,heightMm:250,symbolId:9};
  const pipe={registrationId:'PEN-R',pipeId:32,linkInstanceId:11,linkedHostId:19,center:pt(),thicknessMm:200,diameterMm:65};
  const mk=(...penetrations)=>({operationType:'place_penetration_sleeves',symbolId:8,levelId:5,penetrations});
  check(mk(pipe,row),'mep-penetration-sleeves-v1');
  const {ductId: trayId,...dims}=row;const tray={...dims,cableTrayId:trayId};
  check(mk(tray),'mep-penetration-sleeves-v1');rejects(mk({...tray,ductId:trayId}));rejects(mk({...tray,pipeId:trayId}));
  rejects(mk(row,{...tray,registrationId:'PEN-T'}));rejects(mk({...tray,widthMm:null}));
  const {symbolId,...fallback}=row;
  check(mk(fallback),'mep-penetration-sleeves-v1');
  const {widthMm,...noWidth}=row;const {heightMm,...noHeight}=row;const {ductId,...noDuct}=row;
  for(const bad of [noWidth,noHeight,noDuct,{...row,pipeId:32},{...row,diameterMm:65},{...row,symbolId:null},
    {...row,heightMm:0},{...pipe,widthMm:null}])rejects(mk(bad));
  rejects(mk(row,{...row,registrationId:'PEN-S',symbolId:8}));
  rejects(mk(row,{...pipe,pipeId:row.ductId}));
  check(mk(row,{...row,registrationId:'PEN-S',linkedHostId:20}),'mep-penetration-sleeves-v1');
});
test('IFC/DWG wrappers require new native gate, exact scope and verifiable output artifacts',async()=>{
  const args={documentIdentity:'copy',expectedRevision:7,outputDirectory:'C:/fixtures/exports',viewId:25};
  const hash='b'.repeat(64), base={documentIdentity:'copy',documentRevision:7,saved:false,exported:true,documentModifiedBefore:false,documentModifiedAfter:false};
  const calls=[];const call=async(method,p,_signal,options)=>{
    calls.push({method,p,options});
    if(method==='revit.export.ifc')return {...base,outputPath:'C:/fixtures/export.ifc',bytes:45,sha256:hash};
    return {...base,files:[{outputPath:'C:/fixtures/export.dwg',bytes:77,sha256:hash}]};
  };
  assert.equal((await exportNativeModel('ifc',{...args,fileName:'test.ifc'},call)).files[0].exists,true);
  assert.equal((await exportNativeModel('dwg',args,call)).modelUnchanged,true);
  assert.equal(calls[0].p.filterViewId,25);assert.deepEqual(calls[1].p.viewIds,[25]);
  for(const c of calls)assert.deepEqual(c.options.requiredFeatures,['native-model-export-v1']);
  await assert.rejects(exportNativeModel('dwg',args,async()=>({...base,documentModifiedAfter:true,files:[]})),{code:'native_model_export_unverified'});
  await assert.rejects(exportNativeModel('ifc',{...args,fileName:'test.ifc',outputDirectory:'C:/fixtures/../exports'},call));
});

test('sleeves use one atomic plan and separated shape contracts',async()=>{
  const a={operationType:'generate_parametric_family',geometryKind:'mep_penetration_sleeve_round',familyName:'Sleeve',innerDiameterMm:100,lengthMm:200,loadIntoProject:false,saveRfaPath:'X:/fixture/sleeve.rfa'};
  const {innerDiameterMm,...rest}=a;
  const b={...rest,geometryKind:'mep_penetration_sleeve_rectangular',innerWidthMm:400,innerHeightMm:300,wallThicknessMm:0.5,templatePath:'X:/fixture/base.rft'};
  for(const op of [a,b]){check(op,'parametric-penetration-sleeve-family-v1');assert.throws(()=>validateOperations([op,op]));await assert.rejects(callRevit('revit.plan.create',{executionMode:'group_isolated',operations:[op]}),{code:'operation_requires_atomic'});}
  for(const op of [{...b,innerDiameterMm:100},{...b,innerHeightMm:undefined},{...a,loadIntoProject:true},{...a,lengthMm:0},{...a,innerDiameterMm:9999},{...a,wallThicknessMm:null},{...a,wallThicknessMm:101},{...a,saveRfaPath:'relative.rfa'}])rejects(op);
});

test('native library roots and non-default install siblings work without extraDirs',async t=>{
  const root=await fs.mkdtemp(path.join(os.tmpdir(),'family-content-'));t.after(()=>fs.rm(root,{recursive:true,force:true}));
  const native=path.join(root,'Content A'),install=path.join(root,'standalone','Autodesk','Revit 2027');
  const local=path.join(root,'standalone','Autodesk','RVT 2027','Libraries','zh-CN');
  for(const [dir,name] of [[native,'marker-native.rfa'],[local,'marker-installed.rfa']]){
    await fs.mkdir(dir,{recursive:true});await fs.writeFile(path.join(dir,name),'fixture');
  }
  const result=await scanLocalFamilies({keywords:['marker']},{env:{},nativeLibraryPaths:[native,native],revitInstallDirectory:install,discoverInstalled:async()=>[]});
  assert.deepEqual(result.matches.map(x=>x.fileName).sort(),['marker-installed.rfa','marker-native.rfa']);
  for(const bad of ['\\\\remote\\share',root+path.sep+'..'+path.sep+'Content A']){
    await assert.rejects(scanLocalFamilies({keywords:['marker']},{env:{},nativeLibraryPaths:[bad],discoverInstalled:async()=>[]}),/traversal/);
  }
  const alias=path.join(root,'alias');
  try{await fs.symlink(native,alias,process.platform==='win32'?'junction':'dir');}
  catch(error){if(error.code==='EPERM')return;throw error;}
  await assert.rejects(scanLocalFamilies({keywords:['marker']},{env:{},nativeLibraryPaths:[alias],discoverInstalled:async()=>[]}),/junction/);
});
test('registry content and user installation values are scoped and parsed without shell expansion',()=>{
  const content=path.join(os.tmpdir(),'Library Root'),install=path.join(os.tmpdir(),'Bin');
  const sample=['HKEY_LOCAL_MACHINE\\SOFTWARE\\Autodesk\\Revit Content Libraries\\2027',
    '    ContentLocation    REG_SZ    '+content,'    ContentPath    REG_SZ    \\\\remote\\share',
    'HKEY_CURRENT_USER\\Software\\Autodesk\\Revit\\2027','    InstallationLocation    REG_EXPAND_SZ    %BIN_ROOT%',
    'HKEY_LOCAL_MACHINE\\SOFTWARE\\Other','    LibraryPath    REG_SZ    '+install].join('\r\n');
  assert.deepEqual(parseRevitRegistry(sample,{BIN_ROOT:install}),[{path:content,content:true},{path:install,content:false}]);
});

test('registered sleeve cannot opt out of mandatory native structure preview',()=>{
  const row={registrationId:'Test-1',pipeId:2,linkInstanceId:3,linkedHostId:4,center:pt(),diameterMm:80,thicknessMm:200};
  const op={operationType:'place_penetration_sleeves',symbolId:1,levelId:7,penetrations:[row]};
  assert.doesNotThrow(()=>validateOperations([op]));
  for(const extra of [{skipStructuralPreflight:true},{allowedStructuralElementIds:[4]},{ignoreStructure:true}]){
    rejects({...op,...extra}); rejects({...op,penetrations:[{...row,...extra}]});
  }
});

test('conservative sleeve bounds never certify native material or grant a clear placement',async()=>{
  const source=await fs.readFile(new URL('../../v27/MepPenetrationSleevesService.cs',import.meta.url),'utf8');
  assert.match(source,/SolidUtils\.Clone\(s\)/);
  assert.match(source,/conservative_type_box_reject_only/);
  assert.match(source,/materialIntersectionVerified=preview.ExactGeometryFailure==null/);
  assert.match(source,/sleeve_structural_envelope_clash/);
  assert.match(source,/if\(preview\.ExactGeometryFailure!=null\).*?throw Invalid\("No native material proof:/);
});

test('reviewed tray stock reshape requires an independent native route gate and exact pins at server',()=>{
  const op={operationType:'reshape_tray_route_stock',elementId:17,start:pt(10,20,30),end:pt(910,20,30),tagIds:[21]};
  assert.throws(()=>validateOperations([op]),/native route gate/);
  for(const openStockMode of ['axial_borrow','axial_borrow_90','elevation_lift','elevation_lift_trim']) assert.doesNotThrow(()=>validateOperations([{...op,openStockMode}],{mepRouteGate:true}));
  assert.throws(()=>validateOperations([{...op,openStockMode:'unsafe'}],{mepRouteGate:true}));
  assert.doesNotThrow(()=>validateOperations([op],{mepRouteGate:true}));
  assert.deepEqual(mepAuthoringFeatures([op]),['mep-preserve-tray-stock-v1']);
  for(const bad of [{...op,tagIds:[21,21]},{...op,elementId:'@unsafe'},{...op,end:pt(20,20,30)},{...op,unknownAllowance:true}])
    assert.throws(()=>validateOperations([bad],{mepRouteGate:true}));
});

test('exact existing horizontal tray elbow requires a pinned route gate',()=>{
  const op={operationType:'create_fitting',fittingType:'elbow',firstElementId:17,firstConnectorId:1,secondElementId:18,secondConnectorId:0,reuseTrayElbowSymbolId:29};
  assert.throws(()=>validateOperations([op]),/pinned native route gate/);
  assert.doesNotThrow(()=>validateOperations([op],{mepRouteGate:true}));
  for(const invalid of [{...op,fittingType:'transition'},{...op,reuseTrayElbowSymbolId:0}])
    assert.throws(()=>validateOperations([invalid],{mepRouteGate:true}),/pinned native route gate/);
});

test('native coordination panel distribution creation is explicit, singular and guarded', async()=>{
 const panel={operationType:'create_family_instance',symbolId:1,levelId:5,point:pt(),coordinationDeviceKind:'wall',coordinationHost:{linkInstanceId:2,linkedWallId:3},parameters:{'BIP:ALL_MODEL_INSTANCE_COMMENTS':'RevitAuto_Coord_QuickDefault: wall_panel'},replaceElementId:7,createCoordinationPanelDistribution:true};
 assert.doesNotThrow(()=>validateOperations([panel]));
 rejects({...panel,createCoordinationPanelDistribution:false});
 rejects({...panel,coordinationDeviceKind:'overhead'});
 assert.throws(()=>validateOperations([panel,panel]));
 await assert.rejects(callRevit('revit.plan.create',{operations:[panel],executionMode:'atomic',documentIdentity:'pin',expectedRevision:0}),e=>e.code==='invalid_coordination_panel_distribution');
});

test('isolated lighting retrofit accepts only an exact existing generated-family source and a new artifact', async()=>{
 const op={operationType:'generate_parametric_family',geometryKind:'coordination_lighting_connector_retrofit',sourceFamilyId:123,familyName:'RA_Gen_Lighting_New',loadIntoProject:false,saveRfaPath:'C:/review/RA_Gen_Lighting_New.rfa'};
 check(op,'coordination-lighting-retrofit-v1');
 rejects({...op,loadIntoProject:true});rejects({...op,sourceFamilyId:'@family'});rejects({...op,saveRfaPath:'C:/review/../RA_Gen_Lighting_New.rfa'});rejects({...op,voltageV:380});
 assert.throws(()=>validateOperations([op,op]));
 await assert.rejects(callRevit('revit.plan.create',{operations:[op],executionMode:'group_isolated',documentIdentity:'pin',expectedRevision:0}),e=>e.code==='lighting_retrofit_requires_isolation');
});

test('specialty door: isolated local artifact, distinct schedule intent, no certifying or mixed plans', async () => {
  const root = 'Q' + ':/synthetic/';
  const door = {operationType:'generate_parametric_family',geometryKind:'hosted_specialty_door',
    templatePath:root+'blank.rft',saveRfaPath:root+'RA_自建_协调样门.rfa',familyName:'RA_自建_协调样门',
    loadIntoProject:false,widthMm:1250,heightMm:2100,depthMm:95,frameWidthMm:32,leafThicknessMm:12,
    doorIntent:'frosted_shower',leafCount:1};
  const rated = {...door,doorIntent:'steel_fire_coordination',fireClass:'乙',leafCount:2};
  for(const op of [door,rated,{...door,doorIntent:'accessible_swing',hingeSide:'right',swingDirection:'negative'},
    {...door,doorIntent:'steel_exterior',leafCount:2,frameNormalOffsetMm:-75}]) assert.doesNotThrow(()=>validateOperations([op]));
  assert.deepEqual(mepAuthoringFeatures([door,rated]),['hosted-specialty-door-v1']);
  for(const diff of [{loadIntoProject:true},{doorIntent:'steel_fire_coordination'},{fireClass:'甲'},{leafCount:2},
    {widthMm:1900},{leafThicknessMm:96},{frameNormalOffsetMm:201},{frameNormalOffsetMm:"75"},{saveRfaPath:root+'other.rfa'},{templatePath:root+'../unsafe.rft'},
    {swingDirection:'both'},{productCertified:true},{leafCount:'1'},{familyName:'base'}])rejects({...door,...diff});
  rejects({...rated,hingeSide:'left'}); rejects({...rated,fireClass:'certified'});
  assert.throws(()=>validateOperations([door,rated]),/standalone/);
  await assert.rejects(callRevit('revit.plan.create',{operations:[door],executionMode:'group_isolated',
    documentIdentity:'pin',expectedRevision:0}), e=>e.code==='operation_requires_atomic');
});

test('mixed tray tee requires all independently sized ports and isolated geometry generation',async()=>{
 const {validateNative036Operation,native036Features}=await import('../native-036-input.mjs');
 const tee={operationType:'generate_parametric_family',geometryKind:'mep_mixed_tray_tee',familyName:'RA_自建_桥架水平三通',templatePath:'C:/test/blank.rft',saveRfaPath:'C:/test/new.rfa',loadIntoProject:false,westWidthMm:400,westHeightMm:150,eastWidthMm:600,eastHeightMm:200,branchWidthMm:800,branchHeightMm:200,armExtensionMm:100};
 assert.doesNotThrow(()=>validateNative036Operation(tee));
 assert.deepEqual(native036Features([tee]),['mep-mixed-tray-tee-family-v1']);
 assert.doesNotThrow(()=>validateOperations([tee]));
 rejects({...tee,loadIntoProject:true});
 rejects({...tee,branchHeightMm:0});
 rejects({...tee,widthMm:600});
 assert.throws(()=>validateOperations([tee,tee]));
});

test('port-led tray uses a narrow exact metadata allowlist',()=>{
 const o={operationType:'connect_mixed_tray_tee_outward',symbolId:30,
   knot:[0,0,0],minClearanceMm:2200,legs:[11,12,13].map(anchorElementId=>({anchorElementId,anchorConnectorId:0,waypoints:[]}))};
 assert.doesNotThrow(()=>validateOperations([{...o,expectedMetadataIds:[91,92,93]}]));
 for(const expectedMetadataIds of [[],[91,91],[11],[30],[1,2,3,4,5,6,7],[0],['91'],[91.5]]) rejects({...o,expectedMetadataIds});
});

test('IFC accepts only the exact native empty export rollback revision',async()=>{
  const args={documentIdentity:'copy',expectedRevision:7,outputDirectory:'C:/fixtures/exports',fileName:'test.ifc'};
  const receipt={documentIdentity:'copy',documentRevision:8,documentRequestedRevision:7,emptyExportRollback:true,
    saved:false,exported:true,documentModifiedBefore:true,documentModifiedAfter:true,outputPath:'C:/fixtures/export.ifc',bytes:45,sha256:'b'.repeat(64)};
  assert.equal((await exportNativeModel('ifc',args,async()=>receipt)).modelUnchanged,true);
  for(const bad of [{emptyExportRollback:false},{documentRequestedRevision:6},{documentRevision:9},{documentModifiedAfter:false},{documentIdentity:'other'}])
    await assert.rejects(exportNativeModel('ifc',args,async()=>({...receipt,...bad})),{code:'native_model_export_unverified'});
  const {fileName,...pin}=args;
  await assert.rejects(exportNativeModel('dwg',{...pin,viewId:25},async()=>({...receipt,files:[{outputPath:'C:/fixtures/export.dwg',bytes:45,sha256:receipt.sha256}]})),{code:'native_model_export_unverified'});
});

test('hosted window protocol gates both geometry variants and bounds explicit normal offsets',()=> {
  for(const geometryKind of ['hosted_window','hosted_smoke_awning']){
    const op={operationType:'generate_parametric_family',geometryKind,familyName:'RA_Gen_Synthetic_Window',
      templatePath:'fixture.rft',saveRfaPath:'RA_Gen_Synthetic_Window.rfa',loadIntoProject:false,
      widthMm:1200,heightMm:900,depthMm:80,count:2};
    for(const delta of [{},{frameNormalOffsetMm:0},{frameNormalOffsetMm:-45},{frameNormalOffsetMm:100}]){
      const candidate={...op,...delta};
      assert.doesNotThrow(()=>validateOperations([candidate]));
      assert.ok(nativeWindowFeatures([candidate]).includes('hosted-window-center-v1'));
    }
    for(const delta of [{frameNormalOffsetMm:100.001},{frameNormalOffsetMm:'20'},
      {frameNormalOffsetMm:NaN},{frameNormalOffsetMm:null},{loadIntoProject:true},{unreviewedOffsetMm:1},
      {saveRfaPath:'different.rfa'}])
      assert.throws(()=>validateOperations([{...op,...delta}]));
  }
});

test('guarded window replacement does not allow aperture resizing or flush-door semantics',()=>{
  const op={operationType:'change_hosted_opening_type',elementId:18,typeId:42};
  assert.doesNotThrow(()=>validateOperations([op]));
  assert.ok(!nativeWindowFeatures([op]).includes('hosted-window-center-v1'));
  const exact={...op,expectedWindowFrameNormalOffsetMm:0};
  assert.doesNotThrow(()=>validateOperations([exact]));
  assert.ok(nativeWindowFeatures([exact]).includes('hosted-window-center-v1'));
  for(const delta of [{allowSizeChange:true},{requireFlushFrame:true},
    {expectedWindowFrameNormalOffsetMm:-100.01},{expectedWindowFrameNormalOffsetMm:null},
    {expectedWindowFrameNormalOffsetMm:'0'}])
    assert.throws(()=>validateOperations([{...exact,...delta}]));
});
