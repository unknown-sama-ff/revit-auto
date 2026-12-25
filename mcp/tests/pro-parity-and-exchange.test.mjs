import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { handleBcfExchange } from '../bcf-exchange.mjs';
import { runDeliverIfc, buildIfcToBimPlan } from '../ifc-delivery-and-bim.mjs';
import { planMepFixtureConnections } from '../mep-fixture-connect.mjs';
import { planStructuralRebar } from '../rebar-planner.mjs';
import { planPointCloudToBim } from '../point-cloud-bim.mjs';
import { planLandXmlToposolid, planSchedule4dLink, compareBudgetAgainstBoq } from '../landxml-and-schedule.mjs';
import { compactReadOnlyPayload } from '../compact-response.mjs';
import { inspectWerCrashDumps } from '../parent-lifetime.mjs';
import { validateOperations } from '../workflows.mjs';

const SYNTHETIC_IFC = `ISO-10303-21;
HEADER;
FILE_DESCRIPTION(('ViewDefinition [CoordinationView]'),'2;1');
FILE_NAME('sample.ifc','2026-12-25T09:00:00',('RevitAuto'),('RevitAuto'),'','','');
FILE_SCHEMA(('IFC4'));
ENDSEC;
DATA;
#1=IFCPROJECT('0001',$,'Demo',$,$,$,$,$,#2);
#2=IFCUNITASSIGNMENT((#3));
#3=IFCSIUNIT(*,.LENGTHUNIT.,$,.METRE.);
#4=IFCSITE('0002',$,'Site',$,$,$,$,$,.ELEMENT.,(31,14,0),(121,28,0),0.,$,$);
#5=IFCBUILDINGSTOREY('0003',$,'1F',$,$,$,$,$,.ELEMENT.,0.0);
#10=IFCCARTESIANPOINT((0.,0.,0.));
#11=IFCDIRECTION((0.,0.,1.));
#12=IFCDIRECTION((1.,0.,0.));
#13=IFCAXIS2PLACEMENT3D(#10,#11,#12);
#14=IFCLOCALPLACEMENT($,#13);
#20=IFCCARTESIANPOINT((2.0,1.0,0.0));
#21=IFCAXIS2PLACEMENT3D(#20,#11,#12);
#22=IFCLOCALPLACEMENT(#14,#21);
#30=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,6.0,0.2);
#31=IFCEXTRUDEDAREASOLID(#30,#13,#11,3.0);
#32=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#31));
#33=IFCPRODUCTDEFINITIONSHAPE($,$,(#32));
#40=IFCWALLSTANDARDCASE('wall-guid-1',$,'Wall-1',$,$,#22,#33,'W1',.STANDARD.);
#50=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,0.5,0.5);
#51=IFCEXTRUDEDAREASOLID(#50,#13,#11,3.6);
#52=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#51));
#53=IFCPRODUCTDEFINITIONSHAPE($,$,(#52));
#54=IFCCOLUMN('col-guid-1',$,'KZ1',$,$,#22,#53,'C1',.COLUMN.);
#60=IFCRECTANGLEPROFILEDEF(.AREA.,$,$,8.0,6.0);
#61=IFCEXTRUDEDAREASOLID(#60,#13,#11,0.15);
#62=IFCSHAPEREPRESENTATION($,'Body','SweptSolid',(#61));
#63=IFCPRODUCTDEFINITIONSHAPE($,$,(#62));
#64=IFCSLAB('slab-guid-1',$,'Slab-1',$,$,#14,#63,'S1',.FLOOR.);
#70=IFCDOOR('door-guid-1',$,'M1',$,$,#22,$,'D1',2.1,0.9,.DOOR.,$,$);
ENDSEC;
END-ISO-10303-21;
`;

test('BCF 2.1 and 3.0 write, read, and from_clashes round-trip cleanly', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-bcf-'));
  try {
    const out21 = path.join(dir, 'issues-21.bcfzip');
    const written = handleBcfExchange({
      operation: 'write',
      outputPath: out21,
      bcfVersion: '2.1',
      topics: [{
        title: 'Duct vs Beam Clash',
        description: 'Supply duct hits concrete beam at grid B-3',
        topicStatus: 'Open',
        priority: 'Critical',
        ifcGuids: ['wall-guid-1'],
        elementIds: [101, 202],
        viewpointPointMm: { xMm: 3000, yMm: 4000, zMm: 2800 },
        comments: ['Offset duct down by 200 mm']
      }]
    });
    assert.equal(written.topicCount, 1);
    assert.equal(written.bcfVersion, '2.1');

    const readBack = handleBcfExchange({ operation: 'read', bcfPath: out21 });
    assert.equal(readBack.bcfVersion, '2.1');
    assert.equal(readBack.topicCount, 1);
    assert.equal(readBack.topics[0].title, 'Duct vs Beam Clash');
    assert.deepEqual(readBack.topics[0].ifcGuids, ['wall-guid-1']);
    assert.deepEqual(readBack.topics[0].authoringToolIds, ['101', '202']);
    assert.equal(readBack.topics[0].comments.length, 1);

    const out30 = path.join(dir, 'clashes-30.bcf');
    const fromClashes = handleBcfExchange({
      operation: 'from_clashes',
      outputPath: out30,
      bcfVersion: '3.0',
      clashes: [{ firstElementId: 11, secondElementId: 22, hardClash: true, pointMm: { xMm: 1000, yMm: 2000, zMm: 3000 } }]
    });
    assert.equal(fromClashes.topicCount, 1);
    const read30 = handleBcfExchange({ operation: 'read', bcfPath: out30 });
    assert.equal(read30.bcfVersion, '3.0');
    assert.equal(read30.topics[0].priority, 'Critical');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('IFC delivery closure and IFC-to-BIM extractor parse geometry and georeference accurately', async () => {
  const dir = await mkdtemp(path.join(await realpath(tmpdir()), 'revit-ifc-bim-'));
  const prevRoots = process.env.REVIT_AI_IMPORT_ROOTS;
  process.env.REVIT_AI_IMPORT_ROOTS = dir;
  try {
    const ifcPath = path.join(dir, 'sample.ifc');
    await writeFile(ifcPath, SYNTHETIC_IFC, 'utf8');

    const delivered = await runDeliverIfc({ ifcPath, requireGeoreference: true });
    assert.equal(delivered.georeference.verified, true);
    assert.equal(delivered.verdict, 'pass');

    const plan = await buildIfcToBimPlan({ ifcPath });
    assert.equal(plan.unitScaleToMm, 1000);
    assert.equal(plan.counts.levels, 1);
    assert.equal(plan.counts.walls, 1);
    assert.equal(plan.counts.columns, 1);
    assert.equal(plan.counts.slabs, 1);
    assert.equal(plan.counts.openings, 1);
    assert.equal(plan.walls[0].start.xMm, 2000);
    assert.equal(plan.walls[0].end.xMm, 8000);
    assert.equal(plan.walls[0].thicknessMm, 200);
    assert.equal(plan.walls[0].heightMm, 3000);
    assert.equal(plan.columns[0].widthMm, 500);
    assert.equal(plan.openings[0].widthMm, 900);
  } finally {
    if (prevRoots === undefined) delete process.env.REVIT_AI_IMPORT_ROOTS;
    else process.env.REVIT_AI_IMPORT_ROOTS = prevRoots;
    await rm(dir, { recursive: true, force: true });
  }
});

test('MEP fixture connect planner and structural rebar planner produce valid candidate operations', () => {
  const mepPlan = planMepFixtureConnections({
    levelId: 10,
    pipeTypeId: 20,
    systemTypeId: 30,
    fixtures: [
      { fixtureElementId: 101, fixtureKind: 'lavatory', service: 'sanitary_drain', outletPointMm: { xMm: 1000, yMm: 2000, zMm: 500 } },
      { fixtureElementId: 102, fixtureKind: 'wc', service: 'sanitary_drain', outletPointMm: { xMm: 2500, yMm: 2000, zMm: 100 } }
    ],
    targetMain: { elementId: 900, startMm: { xMm: 0, yMm: 0, zMm: -200 }, endMm: { xMm: 5000, yMm: 0, zMm: -300 }, diameterMm: 110 }
  });
  assert.equal(mepPlan.fixtureCount, 2);
  assert(mepPlan.operations.length >= 3);
  validateOperations(mepPlan.operations);

  const rebar = planStructuralRebar({
    memberKind: 'beam',
    hostElementId: 500,
    rebarBarTypeId: 600,
    stirrupBarTypeId: 601,
    stirrupShapeId: 602,
    startMm: { xMm: 0, yMm: 0, zMm: 3000 },
    endMm: { xMm: 6000, yMm: 0, zMm: 3000 },
    sectionWidthMm: 300,
    sectionDepthMm: 600,
    coverMm: 25,
    mainBarDiameterMm: 20,
    topBarCount: 2,
    bottomBarCount: 3,
    stirrupDiameterMm: 8,
    stirrupSpacingMm: 150
  });
  assert.equal(rebar.operations.length, 3);
  assert(rebar.reinforcementRatioPct > 0.5);
  assert(rebar.estimatedSteelKg > 50);
});

test('point cloud RANSAC detects horizontal slab, vertical wall, and cylindrical pipe from points and PLY', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-pc-'));
  try {
    const pts = [];
    // Horizontal floor slab at z = 0 mm (x: 0..4000, y: 0..3000)
    for (let x = 0; x <= 4000; x += 250) {
      for (let y = 0; y <= 3000; y += 250) pts.push([x, y, 0]);
    }
    // Vertical wall at y = 0 mm (x: 0..4000, z: 200..3000)
    for (let x = 0; x <= 4000; x += 250) {
      for (let z = 250; z <= 3000; z += 250) pts.push([x, 0, z]);
    }
    // Horizontal pipe along X at y = 1500, z = 2500, radius = 100 mm
    for (let x = 500; x <= 3500; x += 250) {
      for (let a = 0; a < 8; a++) {
        const rad = (a * Math.PI) / 4;
        pts.push([x, 1500 + 100 * Math.cos(rad), 2500 + 100 * Math.sin(rad)]);
      }
    }

    const plyPath = path.join(dir, 'scan.ply');
    const plyContent = `ply\nformat ascii 1.0\nelement vertex ${pts.length}\nend_header\n` +
      pts.map(p => `${p[0] / 1000} ${p[1] / 1000} ${p[2] / 1000}`).join('\n');
    await writeFile(plyPath, plyContent, 'utf8');

    const res = planPointCloudToBim({ cloudPath: plyPath, unitScaleToMm: 1000, voxelSizeMm: 40, minPlaneInliers: 30, minCylinderInliers: 25 });
    assert.equal(res.counts.slabs, 1);
    assert.equal(res.counts.walls, 1);
    assert.equal(res.counts.cylinders, 1);
    assert(Math.abs(res.slabs[0].elevationMm) < 5);
    assert(Math.abs(res.walls[0].lengthMm - 4000) < 100);
    assert(Math.abs(res.cylinders[0].diameterMm - 200) < 15);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('LandXML toposolid planner, 4D schedule linker, budget compare, compact response, WER check, and extended workflow ops work end-to-end', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-land-'));
  try {
    const landXmlPath = path.join(dir, 'site.xml');
    await writeFile(landXmlPath, `<?xml version="1.0"?>
<LandXML xmlns="http://www.landxml.org/schema/LandXML-1.2">
  <Units><Metric linearUnit="meter"/></Units>
  <Surfaces>
    <Surface name="EG">
      <Definition surfType="TIN">
        <Pnts>
          <P id="1">0 0 10.0</P>
          <P id="2">0 20 10.5</P>
          <P id="3">15 20 11.2</P>
          <P id="4">15 0 10.2</P>
          <P id="5">7.5 10 10.8</P>
        </Pnts>
        <Faces><F>1 2 5</F><F>2 3 5</F><F>3 4 5</F><F>4 1 5</F></Faces>
      </Definition>
    </Surface>
  </Surfaces>
</LandXML>`, 'utf8');

    const topo = planLandXmlToposolid({ landXmlPath, toposolidTypeId: 161, levelId: 311 });
    assert.equal(topo.surfaceName, 'EG');
    assert.equal(topo.pointCount, 5);
    assert.equal(topo.boundaryPointCount, 4);
    assert.equal(topo.operations.length, 1);
    validateOperations(topo.operations);

    const schedPath = path.join(dir, 'schedule.xml');
    await writeFile(schedPath, `<?xml version="1.0"?>
<Project><Tasks>
  <Task><UID>1</UID><WBS>1.1</WBS><Name>1F Columns</Name><Start>2026-05-01T08:00:00</Start><Finish>2026-05-15T17:00:00</Finish></Task>
</Tasks></Project>`, 'utf8');
    const link4d = planSchedule4dLink({
      schedulePath: schedPath,
      elements: [
        { elementId: 101, expectedUniqueId: 'uid-101', wbsCode: '1.1' },
        { elementId: 102, wbsCode: '9.9' }
      ],
      startDateParameterName: 'PlanStart'
    });
    assert.equal(link4d.matchedElementCount, 1);
    assert.equal(link4d.unmatchedElementCount, 1);
    assert.equal(link4d.operations.length, 2);
    validateOperations(link4d.operations);

    const cmp = compareBudgetAgainstBoq({
      modelRows: [{ code: '010501', name: 'Concrete', unit: 'm3', quantity: 120 }],
      budgetRows: [{ code: '010501', name: 'Concrete', unit: 'm3', quantity: 100 }, { code: '010502', name: 'Rebar', unit: 't', quantity: 10 }],
      tolerancePct: 5
    });
    assert.equal(cmp.passed, false);
    assert.equal(cmp.exceededCount, 1);
    assert.equal(cmp.missingInModelCount, 1);
    assert.throws(() => compareBudgetAgainstBoq({
      modelRows: [{ code: 'A', quantity: 1 }],
      budgetRows: [{ code: 'A', quantity: 1 }],
      modelCoverageComplete: false
    }), { code: 'partial_boq_rejected' });

    const compacted = compactReadOnlyPayload({ partial: true, list: Array.from({ length: 80 }, (_, i) => i) }, { maxArrayItems: 10 });
    assert.equal(compacted.partial, true);
    assert.equal(compacted.list.compacted, true);
    assert.equal(compacted.list.totalCount, 80);

    await writeFile(path.join(dir, 'Revit.exe.1234.dmp'), 'dummy');
    const wer = inspectWerCrashDumps({ crashDumpDir: dir });
    assert.equal(wer.found, true);
    assert.equal(wer.recentWrite, true);

    validateOperations([
      { operationType: 'edit_family_and_reload', familyId: 10, newTypeNames: ['600x600'] },
      { operationType: 'copy_elements_from_link', linkInstanceId: 20, sourceElementIds: [1, 2] },
      { operationType: 'grade_toposolid_around_floors', toposolidId: 30, floorIds: [40] },
      { operationType: 'copy_slab_elevations', sourceFloorId: 40, targetFloorId: 41 },
      { operationType: 'ungroup_and_mark', groupIds: [50] },
      { operationType: 'regroup_by_param', elementIds: [60, 61], parameter: 'Mark' }
    ]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('real stdio MCP exposes all 16 new Pro-parity tools and stays within 512 KiB tools/list ceiling', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'revit-pro-stdio-'));
  const client = new Client({ name: 'pro-parity', version: '1.0.0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath,
      args: [path.resolve(import.meta.dirname, '../revit-custom.mjs')],
      stderr: 'pipe',
      env: {
        REVIT_AI_CONFIG: path.join(dir, 'unused.json'),
        REVIT_AI_EXECUTION_AUTHORIZATION: path.join(dir, 'auth.json'),
        REVIT_AUTO_REPAIR_MEMORY: path.join(dir, 'repair-memory.json'),
        REVIT_AUTO_ENTERPRISE_POLICY: path.join(dir, 'missing-policy.json'),
        REVIT_AUTO_PARENT_WATCH: '0',
        REVIT_AUTO_SCHEMA_MODE: 'direct',
        REVIT_AUTO_TOOL_PROFILE: 'full'
      }
    }));

    const listed = await client.listTools();
    const names = new Set(listed.tools.map(t => t.name));
    for (const expected of [
      'revit_family_inspect', 'revit_bcf_exchange', 'revit_federation_audit', 'revit_audit_support_access',
      'revit_deliver_ifc', 'revit_ifc_to_bim_plan', 'revit_mep_fixture_connect_plan', 'revit_rebar_plan',
      'revit_rebar_audit', 'revit_point_cloud_sample', 'revit_point_cloud_plan', 'revit_landxml_toposolid_plan',
      'revit_schedule_4d_link', 'revit_budget_compare', 'revit_selection_validate_ids', 'revit_workshared_relinquish'
    ]) {
      assert.equal(names.has(expected), true, `Missing registered MCP tool: ${expected}`);
    }

    const totalBytes = Buffer.byteLength(JSON.stringify(listed));
    assert(totalBytes < 524288, `tools/list bytes (${totalBytes}) exceeded 512 KiB ceiling`);

    const budgetRes = await client.callTool({
      name: 'revit_budget_compare',
      arguments: {
        modelRows: [{ code: 'A1', quantity: 10 }],
        budgetRows: [{ code: 'A1', quantity: 10 }]
      }
    });
    assert.equal(budgetRes.isError, undefined);
    assert.equal(JSON.parse(budgetRes.content[0].text).passed, true);
  } finally {
    await client.close();
    await rm(dir, { recursive: true, force: true });
  }
});
