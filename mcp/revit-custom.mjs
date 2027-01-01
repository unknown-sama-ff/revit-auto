#!/usr/bin/env node
import {priorityJoinPlanSchema,buildPriorityJoinPlan} from './priority-join-planner.mjs';
import {sheetPackSchema,buildSheetPackPlan} from './sheet-pack.mjs';
import {viewRegionInspectSchema} from './view-region-inspect.mjs';
import {inspectVisualQaRegion} from './visual-qa-repair.mjs';
import { planDatumBubbleLanes } from './datum-bubble-lanes.mjs';
import {readFabricationRegister} from './mep-fabrication-register.mjs';
import {islandInputShape,readIslands} from './mep-system-islands.mjs';
import {reviewPortLedTray} from './port-led-tray-preflight.mjs';
import {auditWave2,wave2InputShape} from './wave2-compliance.mjs';
import {continuityInputShape,runContinuityReview} from './continuity-coordination.mjs';
import {applyFamilyNameDefault,validWatchedTrayFittingTypeIds} from './mep-authoring-input.mjs';
import {planTrayAdaptiveAngle} from './mep-tray-adaptive-angle.mjs';
import {continuousElevationWindow,computeTrayHorizontalDetour} from './mep-continuous-elevation.mjs';
import { McpServer, ResourceTemplate } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { callRevit, listRevitTargets, switchRevitTarget, withRevitTargetScope, pinnedRevitIdentity } from './bridge.mjs';
import { apiHelpSchema } from './api-help.mjs';
import { inspectPlanStepReferences } from './plan-step-ref.mjs';
import {planMepElevationZoning} from './mep-elevation-zoning.mjs';
import {palettePlan,serviceIdentificationPlan} from './mep-service-palette.mjs';
import {verticalCrossingBands,offsetStockFit} from './mep-crossing-stock.mjs';
import {crossingAlternatives,crossingGapFeature,readCrossingTopologyReview} from './mep-crossing-gap.mjs';
import {alignHorizontalReturnPreview} from './mep-horizontal-return.mjs';
import {reviewDeliveryWave} from './mep-delivery-wave-review.mjs';
import {sprinklerHeaderReview} from './mep-branch-header-review.mjs';
import {registerDrawing040Tools} from './drawing-040.mjs';
import {scanLocalFamilies,localFamilyCategories} from './local-family-scan.mjs';
import {ifcRequest,dwgRequest,exportNativeModel} from './native-model-export.mjs';
import { createExecutionAuthorization } from './execution-authorization.mjs';
import { kickoffStrategyPreset, kickoffGateInput, decorateKickoffStrategy } from './execution-authorization.mjs';
import { validateOperations,OPERATIONS } from './workflows.mjs';
import { buildLightingScene } from './lighting-scene.mjs';
import { collisionInputSchema, collisionRequiredFeatures } from './collision-request.mjs';
import { assertWorkflowEnabled, listWorkflows } from './workflow-registry.mjs';
import { previewRegisteredWriteWorkflow } from './registered-planning.mjs';
import { auditFamilies, familyAuditSchema } from './family-audit.mjs';
import {runExternalFamilyMetadataWorkflow} from './external-family-metadata.mjs';
import {runModelAuditWorkflow} from './model-audit.mjs';
import {previewOpeningsWorkflow} from './opening-planning.mjs';
import {previewStairWorkflow} from './stair-planning.mjs';
import {previewCandidateImport,CANDIDATE_WORKFLOWS} from './candidate-planning.mjs';
import path from 'node:path';
import {auditElectrical,electricalAuditSchema,runElectricalAuditWorkflow} from './electrical-audit.mjs';
import { previewFamilyLoads } from './family-load.mjs';
import {pumpWorkflowIds,previewPumpWorkflow} from './pump-planning.mjs';
import {runFamilyTextWorkflow} from './family-text.mjs';
import {pumpReadOnlyWorkflowIds,runPumpReadOnlyWorkflow} from './mep-readonly.mjs';
import { savedVerificationSchema, savedVerificationInputSchema, verifySaved } from './saved-verification.mjs';
import { parameterImportRequestInputSchema, previewParameterImport, exportParameterTable } from './parameter-import.mjs';
import { diagnosticsWorkflowIds, runDiagnosticsWorkflow } from './diagnostics-query.mjs';
import {batchViewExportSchema,exportViewImages} from './view-export.mjs';
import {elementDependenciesRequestSchema,elementDependenciesResponseSchema,readElementDependencies} from './element-dependencies.mjs';
import {stairConnectionsRequestSchema,stairConnectionsResponseSchema,readStairConnections} from './stair-connections.mjs';
import {roomTopologyRequestSchema,roomTopologyResponseSchema,readRoomTopology} from './room-topology-read.mjs';
import {wallEndProbeRequestSchema,wallEndProbeResponseSchema,runWallEndProbe} from './isolated-wall-end-probe.mjs';
import {elementStorageAuditRequestSchema,elementStorageAuditResponseSchema,readElementStorageSchemas} from './element-storage-audit.mjs';
import {documentVersionDiffRequestSchema,documentVersionDiffResponseSchema,readDocumentVersionDiff} from './document-version-diff.mjs';
import {lifecyclePrepareSchema,lifecycleRequestSchema,lifecycleVerifyScopeSchema,lifecycleResponseSchema,callDocumentLifecycle} from './document-lifecycle.mjs';
import { diffCadAgainstRevitTrace } from './cad-diff-sync.mjs';
import { collectVisualQaBundle, buildVisualRepairPlan } from './visual-qa-repair.mjs';
import { exportBoqWorkbook } from './boq-export.mjs';
import { planSheetSet, exportSheetSetBundle } from './sheet-set-planner.mjs';
import {sheetLayoutSchema,diagnoseSheetLayout} from './sheet-layout.mjs';
import {linksListRequestSchema,linksElementsRequestSchema,cadGeometryRequestSchema,listLinks,readLinkElements,readCadGeometry} from './links-read.mjs';
import {scheduleDataRequestSchema,readScheduleData} from './schedule-data.mjs';
import {mepDisconnectsRequestSchema,readMepDisconnects} from './mep-disconnects.mjs';
import {mepScopeConnectivitySchema,readScopedMepConnections} from './mep-scope-connectivity.mjs';
import {mepPenetrationSplitSchema,splitWallPenetrationCollisions} from './mep-b1-audit-helpers.mjs';
import {CAD_PREFLIGHT_GUIDE,cadPreflightRequestSchema,runCadPreflight} from './cad-preflight.mjs';
import {CAD_WINDOW_ARGS,runCadWindow} from './cad-preflight-window.mjs';
import {solveCadTopology} from './cad-topology-solver.mjs';
import {draftCadMappingSpec} from './cad-mapping-spec.mjs';
import {extractCadSemantics} from './cad-semantic-extractor.mjs';
import {orchestrateMultiStoryCad, extractFrameGridSystem} from './cad-multistory-orchestrator.mjs';
import {alignAndSolveStructuralCad} from './cad-structural-solver.mjs';
import {solveStairDetails} from './cad-stair-solver.mjs';
import {runCadBuildPipeline} from './cad-build-pipeline.mjs';
import {facadeMaterialStageOptions} from './cad-facade-material-stage.mjs';
import {fetchLiveRevitCatalog} from './cad-live-catalog.mjs';
import {planMepAutoConnect} from './mep-autoconnect-planner.mjs';
import {clashResolveSchema,resolveMepClashes} from './mep-clash-resolve.mjs';
import {planMepReroute,certifyMepLocalOffset} from './mep-reroute-planner.mjs';
import {planDuctTerminalAdapter} from './duct-terminal-adapter-plan.mjs';
import {deliveryExportRequestSchema,exportDeliveryPackage} from './delivery-export.mjs';
import {cadSafeBatchPreviewSchema,cadSafeBatchPreviewDescription,previewCadSafeBatch} from './cad-safe-batch.mjs';
import {planRoofFraming,planHorizontalFraming} from './framing-layout.mjs';
import {readinessInputShape,deliveryReadiness,modelingModeGuide} from './delivery-readiness.mjs';
import {evaluateZeroOmission,zeroOmissionInputShape,nativeCompletenessOptionsSchema,cadScopeOptionsSchema} from './zero-omission-gate.mjs';
import {checkpointPrepareSchema,checkpointGetSchema,checkpointSaveSchema,checkpointPreferenceSchema,callStageCheckpoint} from './stage-checkpoint-save.mjs';
import {CAD_REVISION_ARGS,CAD_ALIGNMENT_ARGS,compareCadRevisions,checkCadAlignment} from './cad-revision-analysis.mjs';
import {routingSchema,preflightRouting} from './coordination-routing.mjs';

import {parseToolProfileConfig,createToolProfileRegistry,strictToolSchema,toolsetsSchema,describeToolSchema,callToolSchema} from './tool-profiles.mjs';
import {buildToolAnnotations} from './tool-annotations.mjs';
import {EXPERIMENTAL_ENV,isExperimentalToolBlocked,isExperimentalTool,decorateExperimentalConfig} from './experimental-gate.mjs';
import {getAppResourceUri,registerQaViewerApps} from './qa-viewer-apps.mjs';
import {rvtFileInfoSchema,readRvtFileInfo} from './rvt-file-info.mjs';
import {cadProfileSchema,cadQuerySchema,cadClusterTextSchema,buildDrawingProfile,queryCadSpatial,clusterCadText} from './cad-spatial-query.mjs';
import {ifcInspectSchema,inspectIfc} from './ifc-step-reader.mjs';
import {ifcIdsInputSchema,validateIfcIds} from './ifc-ids-validator.mjs';
import {pdfQaSchema,pdfScheduleSchema,inspectPdfQa,readPdfSchedule} from './pdf-qa.mjs';
import {repairMemoryInputShape,createRepairMemoryStore,createPartialWriteGate} from './repair-memory.mjs';
import {registerMcpPrompts} from './mcp-prompts.mjs';
import {registerImpactPreviewApp,buildImpactPreviewPayload} from './impact-preview-app.mjs';
import {detectStaleServerVersion,installParentLifetimeGuard,inspectWerCrashDumps} from './parent-lifetime.mjs';
import {templateKitInputShape,handleTemplateKit} from './template-kit.mjs';
import {loadEnterprisePolicy,evaluateEnterprisePolicy} from './enterprise-policy.mjs';
import {bcfExchangeInputShape,handleBcfExchange} from './bcf-exchange.mjs';
import {deliverIfcInputShape,runDeliverIfc,ifcToBimInputShape,buildIfcToBimPlan} from './ifc-delivery-and-bim.mjs';
import {mepFixtureConnectInputShape,planMepFixtureConnections} from './mep-fixture-connect.mjs';
import {rebarPlanInputShape,planStructuralRebar} from './rebar-planner.mjs';
import {pointCloudPlanInputShape,planPointCloudToBim} from './point-cloud-bim.mjs';
import {landXmlToposolidInputShape,planLandXmlToposolid,schedule4dLinkInputShape,planSchedule4dLink,budgetCompareInputShape,compareBudgetAgainstBoq} from './landxml-and-schedule.mjs';
import {isCompactResponseEnabled,compactReadOnlyPayload,serializeToolPayload} from './compact-response.mjs';
import {classifyContentOrigin,sanitizeExternalPayload,UNTRUSTED_CONTENT_INSTRUCTION} from './content-safety.mjs';
import {createIdempotencyLedger,classifyCommitErrorOutcome} from './idempotency-ledger.mjs';
import {gbCodeCheckInputShape,evaluateGbCodeCheck} from './gb-code-check.mjs';
import {excelTableInputShape,handleExcelTable} from './xlsx-reader.mjs';
import {modelSnapshotDiffInputShape,handleModelSnapshotDiff} from './model-snapshot-diff.mjs';
const SERVER_VERSION='6.11.0';
const repoRootDir=path.resolve(import.meta.dirname,'..');
const profileRuntimeDir=process.env.REVIT_AI_CONFIG ? path.dirname(path.resolve(process.env.REVIT_AI_CONFIG)) : path.join(repoRootDir,'runtime');
const idempotencyLedger=createIdempotencyLedger(process.env.REVIT_AUTO_IDEMPOTENCY_DIR || path.join(profileRuntimeDir,'idempotency'));
const repairMemoryStore=createRepairMemoryStore(process.env.REVIT_AUTO_REPAIR_MEMORY || path.join(repoRootDir,'runtime','repair-memory.json'),{idempotencyLedger});
const partialWriteGate=createPartialWriteGate();
function readActiveEnterprisePolicy(){
  const policyPath=process.env.REVIT_AUTO_ENTERPRISE_POLICY || path.join(repoRootDir,'runtime','enterprise-policy.json');
  try { return loadEnterprisePolicy(policyPath); }
  catch (err) { throw Object.assign(new Error('Invalid enterprise policy file: '+err.message),{code:'invalid_enterprise_policy'}); }
}
const toolProfileConfig=parseToolProfileConfig(process.argv.slice(2),process.env);
const executionAuthorization = await createExecutionAuthorization({repoRoot:path.resolve(import.meta.dirname,'..'),call:callRevit});
const server = new McpServer({name:'revit-custom',version:'6.11.0'},{instructions:executionAuthorization.instructions('Generate hollow sleeves via standalone atomic generate_parametric_family: mep_penetration_sleeve_round (innerDiameterMm) or mep_penetration_sleeve_rectangular (innerWidthMm, innerHeightMm), lengthMm, optional wallThicknessMm (default 3 mm), optional templatePath, new saveRfaPath and explicit loadIntoProject:false. Load separately. Read context and operation guide first. Coordinates are millimeters at Revit internal origin with absolute Z. All writes require plan preview and explicit user approval of that exact plan in chat. After chat approval, invoke the commit tool once; Revit executes without another confirmation dialog. Do not ask again for the same unchanged approved plan. The trusted MCP client is responsible for verifying the chat approval; Revit cannot read the conversation. For missing families, search in order: project-loaded family, local disk libraries, public RFA, then a parametric coordination family. In fast modeling, coordinated reroutes require at least 2.20 m headroom, zero hard clashes, no new openings, and an entry in the final review register. Missing families/types/hosts cause errors; do not guess or bypass validation. After a timeout, query the same plan id, never automatically recreate the plan. Primary createdElementIds/changedElementIds describe operation results only, not complete native model changes. Review nativeChanges when present: extra ids, unknown/unreported modifications, deletions and truncation. Absent nativeChanges means unknown evidence, not no side effects; captureComplete does not certify net model differences or harmlessness. Failed stair execution may report rollbackStatus and cleanupEvidence instead of rolledBack. Cancel returning is not verified model restoration. A scope-commit-returned-unverified result requires native inspection; never automatically retry or recreate it. Ordinary model plans never save RVT files automatically. The separate local-test-copy lifecycle exception requires explicit chat approval of one fixed preview, verified backup and an external supervisor; it is not permission to save or restart other projects. Official Autodesk MCP must be configured Read-only; this custom add-in is the sole writer. This plugin supports dual hot reload (C# add-in via dev-hot-reload.ps1 when the hot-reload host and panel Hot Reload toggle are enabled; MCP Node code auto-reloads transparently between idle calls when launched via mcp/revit-custom-hot.mjs, or requires an MCP reload when launched directly via mcp/revit-custom.mjs). When encountering a plugin bug, defect, or missing rule, you are explicitly authorized to inspect, fix, and test the local plugin source without killing or auto-saving Revit, and recommend forking the repository and opening a PR to merge useful fixes upstream. ' + UNTRUSTED_CONTENT_INSTRUCTION)});
const toolProfiles=createToolProfileRegistry(toolProfileConfig,()=>server.sendToolListChanged());
const obj = z.record(z.string(),z.unknown());
register('revit.structural.roof_framing_plan','Read-only single/double-slope roof layout from reviewed bearing points, with ridge and seating checks. Candidate geometry, not native solid verification.',{layout:obj},({layout})=>planRoofFraming(layout));
register('revit.structural.horizontal_framing_plan','Read-only horizontal framing segmentation around projected opening and corner-column envelopes. Native clearance verification remains required.',{layout:obj},({layout})=>planHorizontalFraming(layout));

register('revit.mep.clash_resolve_plan','Read-only bounded native clash intake with penetration classification and independent atomic coordination proposals. Nothing is executed. Reroute proposals still require exact native plan preview, separate confirmation and native in-transaction quality gates.',clashResolveSchema,(args,signal)=>resolveMepClashes(args,(method,params)=>callRevit(method,params,signal,{requiredFeatures:collisionRequiredFeatures(params)})));
register('revit.mep.reroute_plan','Read-only candidate generator for local vertical bend preflight or bounded rigid Z translation of a verified closed MEP component. Requires an exact pinned clash/clearance receipt, conservative host-space bounds, and explicit reciprocal physical connector readback. Does not execute; review the Revit plan and repeat the exact clash, connector and warning audits after any approved write.',{
  documentIdentity:z.string().trim().min(1).max(200),
  documentRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  collisionResult:obj,
  runs:z.array(obj).min(2).max(400),
  translationStepMm:z.number().finite().positive().optional(),
  maxTranslationMm:z.number().finite().positive().optional(),
  moveElementId:z.number().int().positive().optional(),
  preferredDirection:z.enum(['up','down']).optional(),
  localBend:obj.optional().describe('Local bend geometry: movable elementId and system, startMm/endMm, envelopeBelowAxisMm, and pinned floorEvidence {documentIdentity, documentRevision, complete, maxBareFloorTopMm} bounding the full route footprint. Tray: angleDegrees 45/90, availableSetbackBeforeMm/AfterMm. Rectangular duct: profile=rectangular, incomingXY/outgoingXY orthogonal unit vectors, minimumStraightMm. No write operations are emitted.')
},args=>planMepReroute(args));
const documentPinFields = {documentIdentity:z.string().trim().min(1).max(200).optional(),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()};
register('revit.ai.batch.list','List recent batches for the exact live document and revision; rollback eligibility requires unchanged creation-only native evidence.',{documentIdentity:z.string().trim().min(1).max(200),expectedRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER)},(args,signal)=>callRevit('revit.ai.batch.list',args,signal,{requiredFeatures:['ai-batch-ledger-v1']}));
const coordinationEvidenceInput={documentIdentity:z.string().trim().min(1).max(200),
  expectedRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),evidence:obj};
async function coordinationRead(args,signal){
  const ctx=await callRevit('revit.context.get',{},signal,{requiredFeatures:['coordination-preferences-v1']});
  if(ctx.document?.identity!==args.documentIdentity||ctx.document?.revision!==args.expectedRevision)
    throw Object.assign(new Error('Coordination evidence requires the exact live document and revision.'),{code:'coordination_pin_mismatch'});
  if(ctx.coordinationMode?.mode!=='coordination'||!Number.isFinite(ctx.coordinationMode?.minClearanceMm)||ctx.coordinationMode.minClearanceMm<2200)
    throw Object.assign(new Error('Enable bounded coordination in the independent dashboard preference.'),{code:'coordination_mode_required'});
  return ctx.coordinationMode;
}
register('revit.mep.local_offset_certify','Read-only local 45/90 degree detour candidate for a bounded and pinned evidence set. Does not split an existing run or execute. Native first-article validation remains mandatory.',coordinationEvidenceInput,async(args,signal)=>{
 const prefs=await coordinationRead(args,signal);
 const {documentIdentity, expectedRevision}=args;
 const q=certifyMepLocalOffset({...args.evidence,pin:{documentIdentity,expectedRevision}});
 return q.status==='candidate'&&q.minHeadroomMm<prefs.minClearanceMm?{status:'hold',errorCode:'insufficient_configured_headroom',operations:[]}:q;
});
register('revit.mep.duct_terminal_adapter_plan','Preview route between two verified native exhaust ports. No model mutation, new opening or host penetration. Requires downstream native approval and physical connection verification.',coordinationEvidenceInput,async(args,signal)=>{
 const prefs=await coordinationRead(args,signal);
 const q=args.evidence;
 if(q.documentIdentity!==args.documentIdentity||q.expectedRevision!==args.expectedRevision||q.minimumClearanceMm<prefs.minClearanceMm)
  return {status:'hold',reason:'stale_evidence_or_configured_headroom',operations:[]};
 const out=planDuctTerminalAdapter(q);
 if(out.status==='preview')validateOperations(out.operations);
 return out;
});
const scenePoint=z.object({xMm:z.number().finite(),yMm:z.number().finite(),zMm:z.number().finite()});
const sceneFixtureFootprint=z.object({symbolId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),rotationDegrees:z.number().finite(),minOffsetXMm:z.number().finite(),maxOffsetXMm:z.number().finite(),minOffsetYMm:z.number().finite(),maxOffsetYMm:z.number().finite()}).strict();
const sceneSheet=z.object({number:z.string().min(1),name:z.string().min(1),titleBlockId:z.number().int().positive(),point:scenePoint});
const sceneSwitch=z.object({symbolId:z.number().int().positive(),hostElementId:z.number().int().positive(),hostSide:z.enum(['interior','exterior']),point:scenePoint,mark:z.string().min(1),hostToleranceMm:z.number().positive().optional(),switchId:z.string().min(1).optional(),wireToLightIndex:z.number().int().positive().optional()});
const result = (data,{compactJson=false,meta}={}) => ({content:[{type:'text',text:serializeToolPayload(data,{compactJson})}],...(meta?{_meta:meta}:{})});
function register(name,description,inputSchema,handler,{readOnly=true,idempotent=readOnly,destructive,outputSchema,forward=false,meta} = {}) {
  inputSchema=strictToolSchema(inputSchema);
  if(outputSchema && typeof outputSchema.safeParse!=='function') outputSchema=z.object(outputSchema);
  const fullDescription=executionAuthorization.describe(description) + ` [Logical API: ${name}]`;
  const {title,annotations}=buildToolAnnotations(name,description,{readOnly,idempotent,destructive});
  const appUri=getAppResourceUri(name);
  const mergedMeta={...(meta??{}),...(appUri?{ui:{...(meta?.ui??{}),resourceUri:appUri}}:{})};
  let config={title,description:fullDescription,
    inputSchema,...(outputSchema?{outputSchema}:{}),annotations,
    ...(Object.keys(mergedMeta).length>0?{_meta:mergedMeta}:{})};
  if(isExperimentalTool(name)) config=decorateExperimentalConfig(config);
  const callback=async(args,extra) => {
    const exposedName=name.replaceAll('.','_');
    let progressTimer=null;
    let progressTick=0;
    const progressToken=extra?._meta?.progressToken;
    const startProgress=()=>{
      if(progressToken===undefined || typeof extra?.sendNotification!=='function') return;
      progressTimer=setInterval(()=>{
        progressTick+=1;
        extra.sendNotification({
          method:'notifications/progress',
          params:{progressToken,progress:progressTick,message:`Running ${exposedName} (${progressTick * 2}s elapsed)`}
        }).catch(()=>{});
      },2000);
      if(typeof progressTimer.unref==='function') progressTimer.unref();
    };
    const stopProgress=()=>{ if(progressTimer){ clearInterval(progressTimer); progressTimer=null; } };
    try {
      extra.signal?.throwIfAborted();
      if(isExperimentalToolBlocked(name))
        return {...result({code:'experimental_tool_disabled',message:`Tool "${exposedName}" is experimental and disabled. Set ${EXPERIMENTAL_ENV}=1 to enable.`}),isError:true};
      const policyDecision=evaluateEnterprisePolicy(readActiveEnterprisePolicy(),exposedName);
      if(!policyDecision.allowed) return {...result(policyDecision),isError:true};
      const quarantined=repairMemoryStore.checkQuarantine(exposedName,args);
      if(quarantined) return {...result(quarantined),isError:true};
      const partialBlocked=partialWriteGate.checkBeforeCall(exposedName);
      if(partialBlocked) return {...result(partialBlocked),isError:true};
      if(forward) return await handler(args,extra);
      startProgress();
      const execute=()=>handler(args,extra.signal);
      const raw=await (name==='revit.target.switch'||name==='revit.target.list'
        ? execute() : withRevitTargetScope(execute));
      const data=await executionAuthorization.present(raw,extra.signal);
      const compactOn=isCompactResponseEnabled(process.env,toolProfileConfig.mode);
      const compactedData=(readOnly && compactOn && !outputSchema) ? compactReadOnlyPayload(data) : data;
      const contentOrigin=classifyContentOrigin(name);
      let finalData=compactedData;
      let responseMeta=undefined;
      if(contentOrigin){
        const safety=sanitizeExternalPayload(compactedData,{contentOrigin});
        finalData=safety.data;
        responseMeta=safety.meta;
        if((safety.hasFindings || process.env.REVIT_AUTO_CONTENT_SAFETY_INLINE==='1') && !outputSchema && finalData && typeof finalData==='object' && !Array.isArray(finalData)){
          finalData={...finalData,contentSafety:safety.contentSafety};
        }
      }
      partialWriteGate.observeOutcome(exposedName,{isError:false,payload:data});
      return outputSchema
        ? {...result(finalData,{compactJson:compactOn,meta:responseMeta}),structuredContent:finalData}
        : result(finalData,{compactJson:compactOn,meta:responseMeta});
    }
    catch(error) {
      const stallReceipt=error.details?.stallReceipt;
      const schemaHelpUri=error.code==='invalid_tool_arguments' ? `revit-custom://contract/tools/${exposedName}` : undefined;
      const errPayload={code:error.code || 'tool_failed',message:error.message,details:error.details,...(stallReceipt?{stallReceipt}:{}),...(schemaHelpUri?{schemaHelpUri}:{})};
      partialWriteGate.observeOutcome(exposedName,{isError:true,payload:errPayload});
      return {...result(errPayload),isError:true};
    }
    finally { stopProgress(); }
  };
  toolProfiles.add(name,{...config,config,callback});
}

const targetSwitchSchema=z.strictObject({
  targetId:z.string().trim().min(1).max(128).optional(),
  pid:z.number().int().min(1).max(2147483647).optional(),
  revitYear:z.number().int().min(2025).max(2027).optional(),
  reset:z.literal(true).optional(),
}).superRefine(({targetId,pid,revitYear,reset},ctx)=>{
  const n=Number(targetId!==undefined)+Number(pid!==undefined)+Number(reset===true);
  if(n!==1 || (revitYear!==undefined && pid===undefined))
    ctx.addIssue({code:'custom',message:'Choose exactly one of targetId, pid (optionally with revitYear), or reset:true.'});
});
register('revit.target.list','List detected local Revit instances and the active session binding without exposing credentials.',{},(_,signal)=>listRevitTargets(signal));
register('revit.target.switch','Select the authenticated Revit instance for future requests in this MCP session. Does not switch Revit documents, mutate the model or rewrite local files.',targetSwitchSchema,(args,signal)=>switchRevitTarget(args,signal),{readOnly:false,destructive:false,idempotent:true});
register('revit.api.help','Search loaded public Revit API types or inspect an exact type and its declared public signatures without opening a document or invoking API members.',apiHelpSchema,(args,signal)=>callRevit('revit.api.help',args,signal),{readOnly:true,idempotent:true,destructive:false});

register('revit.cad.profile','Profile reviewed local CAD geometry JSONL without starting AutoCAD; return a SHA-256 snapshot and bounded spatial summary.',cadProfileSchema,buildDrawingProfile);
register('revit.cad.query','Query one local CAD JSONL geometry snapshot by box or band with a signed session cursor. No model or CAD write.',cadQuerySchema,queryCadSpatial);
register('revit.cad.cluster_text','Group local CAD JSONL text by geometry and measured text height. Offline, bounded and read-only.',cadClusterTextSchema,clusterCadText);
register('revit.ifc.inspect','Read a local IFC STEP file after export; inventories semantic entities, IFC property sets, classification and stable codes. Not geometry validation.',ifcInspectSchema,inspectIfc);
register('revit.ifc.validate_ids','Check a local IFC STEP file against either a buildingSMART IDS XML file or inline specifications. Returns bounded fail/partial/pass evidence; no model or source file modification.',ifcIdsInputSchema,validateIfcIds);
register('revit.pdf.qa','Screen vector PDF pages in the local import scope for blank pages, text clashes, crop violations, font issues, notes and optional version comparison. Unsupported content is partial; no visual or model approval implied.',pdfQaSchema,inspectPdfQa);
register('revit.pdf.read_schedule','Read a bounded local vector PDF table using painted grid lines or explicitly inferred alignment. Not OCR; never modifies the input.',pdfScheduleSchema,readPdfSchedule);
register('revit.file.info','Read local RVT/RFA/RTE BasicFileInfo without opening Revit. Supply exactly one of path, paths or nonrecursive directory. Unknown metadata stays null. This does not validate model geometry or write anything.',rvtFileInfoSchema,readRvtFileInfo);
register('revit.toolsets','Search all tools with action=search and a Chinese or English query. For hidden tools use revit_describe_tool then revit_call_tool. In facade mode the visible list stays fixed. Group changes grant no permissions.',toolsetsSchema,args=>toolProfiles.manage(args),{readOnly:false,destructive:false,idempotent:true});
register('revit.describe_tool','Return the complete input schema and group for a tool, even when hidden from the list.',describeToolSchema,({name})=>toolProfiles.describe(name));
register('revit.call_tool','Call a named tool using its original schema, callback and approval gates. Discover its exact arguments with revit_describe_tool first.',callToolSchema,({name,arguments:args},extra)=>toolProfiles.invoke(name,args,extra),{readOnly:false,forward:true});

const modeKickoffFields={modelingKickoffId:z.string().regex(/^[a-f0-9]{32}$/).optional(),modelingScope:z.string().trim().min(1).max(120).optional(),};
registerDrawing040Tools(register, callRevit);
register('revit.delivery.readiness','Aggregate seven explicitly supplied redacted evidence receipts, plus optional PDF quality and IFC/IDS delivery receipts into JSON and Markdown. No document, bridge, file, model write or export is accessed. Missing or wrong-revision evidence stays unknown. Explicit precision mode requires same-revision precisionClosure and completeness evidence for formal issue readiness. Optional BOQ health counts flag quantity and host defects as precision blockers or fast warnings. Fast returns non-blocking stageOmissions.',readinessInputShape,deliveryReadiness);
register('revit.cad.completeness_diff','Read-only CAD expected scope and native completeness comparison. Provide same-revision nativeReadback, or omit it to collect the pinned native architecture audit. Fast produces a nonblocking stage list, precision blocks missing or unverified formal issue evidence. Does not write a plan or change the model.',{
  ...zeroOmissionInputShape,nativeReadback:zeroOmissionInputShape.nativeReadback.optional(),
  nativeOptions:nativeCompletenessOptionsSchema.optional(),
},async({nativeOptions,nativeReadback,...args},signal)=>{
  if(nativeReadback!==undefined && nativeOptions!==undefined)
    throw Object.assign(new Error('Choose nativeReadback or nativeOptions, not both.'),{code:'invalid_completeness_input'});
  if(nativeReadback===undefined){
    if(nativeOptions?.scopeDigest!==undefined && nativeOptions.scopeDigest!==args.scopeDigest)
      throw Object.assign(new Error('Expected one exact scope digest.'),{code:'invalid_completeness_input'});
    const audit=await callRevit('revit.audit.run',{documentIdentity:args.documentIdentity,expectedRevision:args.revision,
      completenessOptions:{...nativeOptions,scopeDigest:args.scopeDigest}},signal,{preferredAuditScope:'completeness'});
    nativeReadback=audit.completenessAudit??{};
  }
  return evaluateZeroOmission({...args,nativeReadback});
});
register('revit.cad.revision_diff','Compare two offline semantic snapshots in a common surveyed frame; ambiguous evidence remains review-only. No Revit or filesystem calls.',CAD_REVISION_ARGS,compareCadRevisions);
register('revit.cad.vertical_alignment','Audit adjacent floors using offline semantic snapshots with surveyed coordinates, including missing and offset vertical runs. No Revit or filesystem calls.',CAD_ALIGNMENT_ARGS,checkCadAlignment);
register('revit.coordination.route_preflight','Propose conservative cross-discipline reroutes from an explicit local-mm evidence snapshot under the existing coordination preference. Does not access the current model, create a plan or grant permission to write.',routingSchema,(args,signal)=>preflightRouting(args,params=>callRevit('revit.coordination.route_preflight',params,signal,{requiredFeatures:['coordination-route-preflight-v1']})));
register('revit.bridge.health','Read the authenticated bridge runtime health summary without a document query, model write, or hot reload. Surfaces staleServer/partialWriteGate automatically on drift or when includeDiagnostics=true.',{includeDiagnostics:z.boolean().optional()},async(args,signal)=>{
  const info=await callRevit('revit.bridge.info',{},signal,{requiredFeatures:['bridge-runtime-health-v1']});
  const staleServer=detectStaleServerVersion({
    runningVersion:SERVER_VERSION,
    packageJsonPath:path.join(import.meta.dirname,'package.json'),
    bridgeInfo:info
  });
  const gateStatus=partialWriteGate.status();
  const ledgerSummary=idempotencyLedger.summary();
  const includeDiag=args?.includeDiagnostics===true;
  const werCrashDumps=includeDiag ? inspectWerCrashDumps() : null;
  return {
    ...info.runtimeHealth,
    ...(includeDiag || staleServer.stale ? {staleServer} : {}),
    ...(includeDiag || gateStatus.armed ? {partialWriteGate:gateStatus} : {}),
    ...(includeDiag || ledgerSummary.inDoubtCount>0 ? {idempotencyLedger:ledgerSummary} : {}),
    ...(werCrashDumps ? {werCrashDumps} : {})
  };
});

register('revit.modeling.kickoff.request','Only after explicit user confirmation in chat, synchronize the requested mode and obtain a task-scoped kickoff receipt. This does not independently verify the chat or approve a model plan.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().nonnegative(),expectedMode:z.enum(['fast','precision']),requestedMode:z.enum(['fast','precision']),confirmationSource:z.literal('user_chat'),scope:z.string().trim().min(1).max(120),strategyPreset:kickoffStrategyPreset.optional()},(args,signal)=>callRevit('revit.modeling.kickoff.request',args,signal,{requiredFeatures:['modeling-kickoff-chat-v2', ...(args.strategyPreset ? ['modeling-kickoff-strategy-v1'] : [])]}),{readOnly:false,idempotent:false});
register('revit.modeling.kickoff.status','Read the approved kickoff and evaluate coordination decisions without granting write permission.',{kickoffId:z.string().regex(/^[a-f0-9]{32}$/),gate:kickoffGateInput.optional()},async({kickoffId,gate},signal)=>decorateKickoffStrategy(await callRevit('revit.modeling.kickoff.status',{kickoffId},signal,{requiredFeatures:['modeling-kickoff-v1']}),gate));
function modelingCall(args){return (method,input,signal,options)=>{
  if(['revit.plan.create','revit.workflow.run','revit.import.preview'].includes(method)){
    // Native validates every model plan (including raw bridge clients), not just named MCP helpers.
    if(!args.modelingKickoffId && !args.modelingScope) return callRevit(method,input,signal,options);
    if(!args.modelingKickoffId || !args.modelingScope) throw new Error('modeling_kickoff_required: provide both kickoff ID and scope.');
    return callRevit(method,{...input,modelingKickoffId:args.modelingKickoffId,modelingScope:args.modelingScope},signal,{...options,requiredFeatures:[...new Set([...(options?.requiredFeatures||[]),'modeling-kickoff-v1'])]});
  }
  return callRevit(method,input,signal,options);
};}
register('revit.model.outliers','Read bounded suspect elements outside grid extents or without nearby primary framing. Advisory results only, never a delete plan.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().nonnegative(),limit:z.number().int().min(1).max(100).optional(),minimumDistanceMm:z.number().min(1000).max(1000000).optional()},(args,signal)=>callRevit('revit.model.outliers',args,signal,{requiredFeatures:['model-outlier-preflight-v1']}));
register('revit.structural.end_contact','Read both physical end caps against explicit native hosts in the pinned document. Does not change elements.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().nonnegative(),elementId:z.number().int().positive(),startHostId:z.number().int().positive(),endHostId:z.number().int().positive()},(args,signal)=>callRevit('revit.structural.end_contact',args,signal,{requiredFeatures:['structural-end-contact-v1']}));
register('revit.context.get','Read modelingMode/modelingPolicy, independent coordinationMode and autonomousFamilyEnabled preferences and independent stageCheckpointSave when provided by the loaded native core, project identity/revision, active view, levels, type catalog, selection and counts. Before each modeling task ask the operator to confirm fast or precision.',{},(_,signal)=>callRevit('revit.context.get',{},signal));
register('revit.cad.safe_batch.preview',cadSafeBatchPreviewDescription,cadSafeBatchPreviewSchema,(args,signal)=>previewCadSafeBatch(args,callRevit,signal),{readOnly:true,idempotent:false});
register('revit.local.family.scan','Read only bounded local RFA filenames and sizes; category is inferred from names, not native verification. Does not load families.',z.object({keywords:z.array(z.string().trim().min(1).max(80)).max(8).optional(),category:z.enum(localFamilyCategories).optional(),extraDirs:z.array(z.string().min(1).max(1024)).max(8).optional(),limit:z.number().int().min(1).max(100).optional()}).strict(),async(args,signal)=>{
  let context;try{context=await callRevit('revit.context.get',{},signal);}catch(error){if(signal?.aborted)throw error;}
  return scanLocalFamilies(args,{projectPath:context?.document?.path,nativeLibraryPaths:context?.libraryPaths,revitInstallDirectory:context?.revitInstallDirectory});
});
register('revit.export.ifc','Export pinned project or explicit view to IFC in an allowed local output run directory. Never saves RVT.',ifcRequest,(args,signal)=>exportNativeModel('ifc',args,callRevit,signal),{idempotent:false});
register('revit.export.dwg','Export a pinned view (or the active view of the pinned document) to native DWG in an allowed output run directory. Never saves RVT.',dwgRequest,(args,signal)=>exportNativeModel('dwg',args,callRevit,signal),{idempotent:false});
register('revit.family.library.get','Read the administrator-reviewed local RFA catalog as family keys and pinned SHA-256 metadata. Does not load RFA, expose file paths or create a plan.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()},(args,signal)=>callRevit('revit.family.library.get',args,signal));
register('revit.type.resolve','Resolve an explicit family/type/category to a unique native type id. Normalizes Unicode, whitespace and multiplication sign only; missing/ambiguous matches return candidates and never guess.',{type:z.string().min(1),family:z.string().optional(),category:z.string().optional(),...documentPinFields},(args,signal)=>callRevit('revit.type.resolve',args,signal));
register('revit.view.export_image','Export an explicitly selected view/sheet to a local PNG for visual verification. No model mutation or RVT save. Browser/templates/schedules are rejected.',{viewId:z.number().int().positive(),pixelSize:z.number().int().min(600).max(2560).optional()},(args,signal)=>callRevit('revit.view.export_image',args,signal));
register('revit.view.inspect_region','Export a pinned PNG with exactly one of normalized region or cropBoundsMm in original view-local model mm. Optional temporaryScale changes only the export. Rollback is verified. Use documentRevisionAfter for the next request. No automatic replay.',viewRegionInspectSchema,(args,signal)=>inspectVisualQaRegion(args,callRevit,signal),{readOnly:true,idempotent:false,destructive:false});
register('revit.sheet.pack_plan','Pack measured paper-space viewports into reviewed usable and blocked regions; overflow is reported and operations require a separate approved plan.',sheetPackSchema,buildSheetPackPlan);
register('revit.geometry.priority_join_plan','Plan reviewed geometry join/cut order from explicit category priorities and reviewed candidate pairs. No native writes.',priorityJoinPlanSchema,buildPriorityJoinPlan);
register('revit.view.export_images','Export 1..20 explicitly selected views/sheets to local high-resolution PNG files, pinned to the reviewed document identity and revision. Default 4096 pixels/300 DPI; each result identifies its source view and actual PNG dimensions. Each invocation creates a new local output folder. No view activation, model mutation or RVT save.',batchViewExportSchema,(args,signal)=>exportViewImages(args,callRevit,signal),{idempotent:false});
register('revit.view.get','Read a view by viewId or a native selection set by selectionFilterName. No activation or model write.',{viewId:z.number().int().positive().optional(),selectionFilterName:z.string().trim().min(1).max(200).optional(),...documentPinFields},(args,signal)=>{
  if ((args.viewId===undefined)===(args.selectionFilterName===undefined)) throw new Error('Specify one viewId or selectionFilterName.');
  return callRevit(args.selectionFilterName===undefined?'revit.view.get':'revit.view.selection_filter',args,signal);
});
register('revit.view.navigate','Switch to an existing view in the current project without saving or changing document contents. Pin documentIdentity from context.',{...documentPinFields,documentIdentity:z.string().min(1),viewId:z.number().int().positive()},(args,signal)=>callRevit('revit.view.navigate',args,signal),{readOnly:false,destructive:false});
register('revit.export.families','Preview export of explicit editable families to an existing local output directory. After approval of the exact destination and overwrite list, repeat with preview=false, approvedInChat=true and approvalToken. Never overwrites without overwrite=true; never saves the project.',{...documentPinFields,documentIdentity:z.string().min(1),familyIds:z.array(z.number().int().positive()).min(1).max(50),outputDirectory:z.string().min(1).max(1024),overwrite:z.boolean().optional(),preview:z.boolean().optional(),approvalToken:z.string().regex(/^[a-f0-9]{64}$/i).optional(),approvedInChat:z.boolean().optional()},(args,signal)=>callRevit('revit.export.families',args,signal),{readOnly:false});
register('revit.parameter_table.export','Return a CSV table for the reviewed live element IDs, suitable for import preview by ElementId, Mark or UniqueId. Does not write files or modify the model.',{...documentPinFields,elementIds:z.array(z.number().int().positive()).min(1).max(500),parameters:z.array(z.string().trim().min(1).max(200)).min(1).max(50),key:z.enum(['ElementId','Mark','UniqueId'])},(args,signal)=>exportParameterTable(args,callRevit,signal));
register('revit.room.get','Read one enclosed room boundary, level and area for deterministic layout planning.',{roomId:z.number().int().positive(),...documentPinFields},(args,signal)=>callRevit('revit.room.get',args,signal));
register('revit.room.topology','Read pinned native level/phase/option PlanTopology, bounded reviewed wall joins and existing Room Finish/Center boundaries. Circuit representative points do not prove target containment; no separator, transaction, Regenerate, Room creation, save or engineering acceptance.',roomTopologyRequestSchema,(args,signal)=>readRoomTopology(args,callRevit,signal),{readOnly:true,destructive:false,outputSchema:roomTopologyResponseSchema});
register('revit.diagnostic.wall_end_topology','Single-use temporary wall endpoint and real separator trial in an exact locally registered saved isolated RVT copy. Uses native temporary write transactions and always rolls back; never saves, creates Rooms, or permits persistent model changes. Not a read-only operation or full physical equivalence acceptance.',wallEndProbeRequestSchema,(args,signal)=>runWallEndProbe(args,callRevit,signal),{readOnly:false,idempotent:false,destructive:false,outputSchema:wallEndProbeResponseSchema});
register('revit.room.lighting.preview','Generate a reviewed lighting scene: room grid plus explicitly hosted switches, circuit, wires, view, fixture/panel schedules and sheets. Reads native boundaries; previews only. Not a lighting-code or load/routing design.',{...modeKickoffFields,documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),fixtureFootprint:sceneFixtureFootprint.optional(),roomId:z.number().int().positive(),symbolId:z.number().int().positive(),rows:z.number().int().min(1).max(50),columns:z.number().int().min(1).max(50),heightAboveLevelMm:z.number().positive(),marginMm:z.number().positive(),markPrefix:z.string().min(1),rotationDegrees:z.number().optional(),placementMode:z.enum(['legacyPoint']).optional(),circuit:z.object({panelId:z.number().int().positive(),name:z.string().min(1)}).optional(),wiring:z.object({wireTypeId:z.number().int().positive(),viewId:z.number().int().positive().optional(),panelConnectorId:z.number().int().min(0).optional()}).optional(),newView:z.object({viewFamilyTypeId:z.number().int().positive(),name:z.string().min(1),scale:z.number().int().positive().optional(),referenceViewId:z.number().int().positive().optional(),discipline:z.enum(['Architectural','Structural','Mechanical','Electrical','Plumbing','Coordination']).optional()}).optional(),schedule:z.object({name:z.string().min(1),fields:z.array(z.union([z.string().min(1),z.number().int()])).min(1)}).optional(),switches:z.array(sceneSwitch).max(50).optional(),sheet:sceneSheet.optional(),panelSchedule:z.object({name:z.string().min(1),sheet:sceneSheet.optional()}).optional(),summary:z.string().optional()},async(args,signal)=>{
  const room=await callRevit('revit.room.get',{roomId:args.roomId,documentIdentity:args.documentIdentity,...(args.expectedRevision!==undefined?{expectedRevision:args.expectedRevision}:{})},signal);
  if(room.documentIdentity!==args.documentIdentity)throw new Error('The active room project changed. Read context again.');
  if(args.expectedRevision!==undefined&&room.documentRevision!==args.expectedRevision)throw new Error('The requested room revision changed. Read context again.');
  const typeInfo=await callRevit('revit.inspect',{documentIdentity:args.documentIdentity,expectedRevision:room.documentRevision,elementIds:[...new Set([args.symbolId,...(args.switches||[]).map(s=>s.symbolId)])]},signal);
  const symbol=typeInfo.items.find(item=>item.summary?.id===args.symbolId)?.summary;
  if(!symbol || symbol.className!=='FamilySymbol' || symbol.categoryId!==-2001120)throw new Error('Choose an existing LightingFixtures family type from the current project. No placement plan was created.');
  if(!['OneLevelBased','WorkPlaneBased'].includes(symbol.placement))throw new Error('This room grid supports level-based lights or the explicitly preserved legacyPoint placement for a WorkPlaneBased light.');
  if(args.placementMode!==undefined&&symbol.placement!=='WorkPlaneBased')throw new Error('legacyPoint cannot be applied to this family placement type.');
  const lightingInput=symbol.placement==='WorkPlaneBased'?{...args,placementMode:'legacyPoint'}:args;
  for(const requested of args.switches||[]){
    const type=typeInfo.items.find(item=>item.summary?.id===requested.symbolId)?.summary;
    // Values verified against the installed Revit 2027 BuiltInCategory enum.
    if(!type||type.className!=='FamilySymbol'||type.categoryId!==-2008087)throw new Error('Choose an existing LightingDevices switch type; no preview was created.');
    if(!['OneLevelBasedHosted','WorkPlaneBased'].includes(type.placement))throw new Error('This scene requires a wall-hosted or wall-face-based switch with an explicit host.');
  }
  const proposal=buildLightingScene(room,lightingInput);
  const plan=await modelingCall(args)('revit.plan.create',{documentIdentity:args.documentIdentity,expectedRevision:room.documentRevision,summary:args.summary || ('房间 '+room.number+' 灯具布置预览'),source:'room-lighting',operations:proposal.operations},signal);
  if(plan.documentIdentity!==args.documentIdentity||plan.documentRevision!==room.documentRevision){await callRevit('revit.plan.cancel',{planId:plan.planId},signal);throw new Error('The project changed while creating this preview. No model write was requested.');}
  return {plan,layout:proposal.layout,expected:proposal.expected,warnings:proposal.warnings,notes:proposal.notes};
});
const cooperativeBudgetSchema=z.object({
  uiBudgetMs:z.number().int().min(1000).max(600000).optional(),
  maxUnits:z.number().int().min(1).max(500000).optional(),
  cursor:z.union([z.number().int().min(0),z.string().regex(/^\d+$/)]).optional(),
  documentIdentity:z.string().min(1).max(200).optional(),
  expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional()
}).strict();
register('revit.search','Search current model or types. category accepts OST_... or an exact localized name. family/type require exact names; query is substring. Supports pagination and optional cooperative UI budget; query includes mark/room number, and mark/number filters are exact.',{query:z.string().optional(),mark:z.string().optional(),number:z.string().optional(),category:z.string().optional(),family:z.string().optional(),type:z.string().optional(),types:z.boolean().optional(),levelId:z.number().int().positive().optional(),limit:z.number().int().min(1).max(500).optional(),offset:z.number().int().min(0).optional(),cooperative:cooperativeBudgetSchema.optional(),...documentPinFields},(args,signal)=>callRevit('revit.search',args,signal));
register('revit.families.audit','Read-only current-project exact family/type catalog. Reports found, missing, partial and not-scanned families; no family files are loaded and no model changes occur.',familyAuditSchema,(args,signal)=>auditFamilies(args,callRevit,signal));
register('revit.changes.get','Read document transaction names and added/modified/deleted element ids since a revision. Explain stale plans; never bypass revision validation.',{documentIdentity:z.string().optional(),sinceRevision:z.number().int().min(0).optional(),limit:z.number().int().min(1).max(100).optional()},(args,signal)=>callRevit('revit.changes.get',args,signal));
register('revit.saved.verify','Read current saved/unsaved state and bounded document change history. Never saves, opens another RVT or creates a plan.',savedVerificationSchema,(args,signal)=>verifySaved(args,callRevit,signal));
register('revit.parameter_import.preview','Read a CSV/TSV/XLSX/JSON parameter table and create a pinned preview plan only. Mapping is explicit; no automatic family/type guessing or save.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),summary:z.string().optional(),planningMode:z.enum(['explicit','ask','assisted']).optional(),assumptions:z.array(z.string().trim().min(1)).max(50).optional(),input:parameterImportRequestInputSchema.optional()},(args,signal)=>previewParameterImport(args,callRevit,signal));
register('revit.connector.resolve','Resolve one unique physical connector by explicit domain, shape, point and tolerance. Zero or multiple matches are returned as status, never guessed.',{elementId:z.number().int().positive(),domain:z.enum(['DomainPiping','DomainHvac','DomainElectrical','DomainCableTrayConduit']).optional(),shape:z.enum(['Round','Rectangular','Oval','Invalid']).optional(),point:scenePoint.optional(),toleranceMm:z.number().finite().positive().max(10000),documentIdentity:z.string().optional(),expectedRevision:z.number().int().min(0).optional()},(args,signal)=>callRevit('revit.connector.resolve',args,signal));
register('revit.mep.crossing_stock.preflight','Read-only conservative crossing-stock or vertical-band preflight. Borrowable stock must already be proven straight and same-service up to a preserved connection; do not count an owned fitting or a different network. No native route or authorization is inferred.',{
 request:z.discriminatedUnion('kind',[
  z.object({kind:z.literal('stock'),gapMm:z.number().finite().nonnegative().max(30000),
   borrowBeforeMm:z.number().finite().nonnegative().max(30000).optional(),borrowAfterMm:z.number().finite().nonnegative().max(30000).optional(),
   shiftMm:z.number().finite().min(-500).max(500),angle:z.union([z.literal(45),z.literal(90)]),
   straightReserveMm:z.number().finite().nonnegative().max(4000)}).strict(),
  z.object({kind:z.literal('bands'),centerMm:z.number().finite(),heightMm:z.number().finite().positive(),
   obstacleBottomMm:z.number().finite(),obstacleTopMm:z.number().finite(),floorTopMm:z.number().finite(),ceilingBottomMm:z.number().finite(),
   clearanceMm:z.number().finite().min(2200).optional(),separationMm:z.number().finite().nonnegative().optional(),
   maxShiftMm:z.number().finite().nonnegative().max(300).optional()}).strict()
 ])
},({request:{kind,...input}})=>kind==='stock'?offsetStockFit(input):verticalCrossingBands(input));
const visualMm=z.number().finite().min(-1e9).max(1e9);
const visualPoint=z.tuple([visualMm,visualMm,visualMm]);
const visualName=z.string().trim().min(1).max(160);
const visualId=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
register('revit.mep.visual_topology.review','Read-only geometry review of a reciprocal ordered MEP chain or an aligned sprinkler row. Returns advisory candidates only and never grants write authority. A header requires a continuous CAD transversal and documented same-system feed. Always independently confirm CAD, protected anchors, clash, headroom and connectors.',{
  request:z.discriminatedUnion('kind',[
    z.object({kind:z.literal('horizontal_return'),points:z.array(z.object({xMm:visualMm,yMm:visualMm,zMm:visualMm}).strict()).min(4).max(512),
      toleranceMm:z.number().finite().gt(0).max(5).optional()}).strict(),
    z.object({kind:z.literal('sprinkler_header'),ports:z.array(z.object({owner:visualId,id:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
      x:visualMm,y:visualMm,z:visualMm,dx:z.number().finite().min(-1).max(1),dy:z.number().finite().min(-1).max(1),dz:z.number().finite().min(-1).max(1),
      open:z.boolean(),domain:z.literal('DomainPiping'),classification:z.literal('FireProtectWet'),service:z.literal('sprinkler'),shape:z.literal('Round'),system:visualName,
      w:z.number().finite().positive().max(10000),h:z.number().finite().positive().max(10000)}).strict()).max(512),
      cad:z.array(z.object({continuous:z.boolean(),system:visualName,ref:visualName,startMm:visualPoint,endMm:visualPoint}).strict()).max(512).optional(),
      feeds:z.array(z.object({system:visualName,cadRef:visualName,ref:visualName,elementId:visualId,pointMm:visualPoint,documented:z.boolean()}).strict()).max(512).optional(),
      toleranceMm:z.number().finite().gt(0).max(50).optional(),minSpacingMm:z.number().finite().gt(0).max(2000).optional()}).strict()
  ])
},({request})=>{
  const {kind,points,ports,...options}=request;
  if(kind==='horizontal_return')return alignHorizontalReturnPreview(points,options);
  return {reviewOnly:true,candidates:sprinklerHeaderReview(ports,options)};
});
register('revit.mep.delivery_wave.review','Screen reviewed closure, accessories, insulation or support candidates without changing the model or certifying installation.',{kind:z.enum(['terminal','accessory','insulation','support']),rows:z.array(obj).max(512),policy:z.array(obj).max(64).optional()},reviewDeliveryWave);
register('revit.mep.service_identification.plan','Plan a new explicit pipe or tray plus a verified service label in instance comments. Uses Simplified Chinese defaults; does not infer or change native system membership.',{create:obj,service:z.enum(['hydrant','sprinkler','domestic','fireTray','powerTray','weakTray']),explicitLabel:z.string().min(1).max(120).optional()},args=>({operations:serviceIdentificationPlan(args)}));
register('revit.mep.service_palette.plan','Build the standard MEP coordination filter preset from verified native system-name or service-comment evidence. Returns a bounded reviewable operation list, not a write or authority to infer discipline.',{
 viewIds:z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(20),
 existingFilterNames:z.array(z.string().min(1).max(128)).max(256).optional(),
 classes:z.record(z.string().max(40),z.array(z.object({
   filterName:z.string().min(1).max(128).optional(),
   categories:z.array(z.string().regex(/^OST_\w+$/)).min(1).max(20),
   rules:z.array(z.object({parameterName:z.enum(['ALL_MODEL_INSTANCE_COMMENTS','RBS_SYSTEM_NAME_PARAM']),
     evaluator:z.enum(['equals','notEquals','contains','notContains','beginsWith']),value:z.string().trim().min(1).max(200)}).strict()).min(1).max(20),
   logicalOp:z.enum(['and','or']).optional()
 }).strict()).min(1).max(20))
},args=>palettePlan(args));
register('revit.mep.elevation_zoning.plan','Read-only vertical coordination envelopes by verified floor top, lowest structural underside and service outside heights on one datum. This is not geometric collision clearance or authorization to build. Returns electric above duct above water, or the vertical shortfall without suggested elevations.',{
 minClearanceMm:z.number().finite().min(2200).max(5000),sourceStockSetbackMm:z.number().finite().min(0).max(6000).optional().optional(),
 structureReserveMm:z.number().finite().min(0).max(2000).optional(),
 interLayerGapMm:z.number().finite().min(0).max(2000).optional(),
 zones:z.array(z.object({
  key:z.string().trim().min(1).max(80),floorTopMm:z.number().finite(),
  structuralUndersidesMm:z.array(z.number().finite()).min(1).max(100),
  runs:z.array(z.object({discipline:z.enum(['electrical','duct','water']),outsideHeightMm:z.number().finite().min(1).max(5000),
    allowanceAboveMm:z.number().finite().min(0).max(2000).optional(),allowanceBelowMm:z.number().finite().min(0).max(2000).optional()}).strict()).min(1).max(100)
 }).strict()).min(1).max(100)
},args=>planMepElevationZoning(args));
register('revit.mep.tray_adaptive_angle.review','Screen coordination angles against exact reviewed profile-specific native elbow takeout; no model write or claimed collision approval.',{
 profileKey:z.string().trim().min(1).max(120),stockStartMm:z.number().finite(),stockEndMm:z.number().finite(),
 obstacleStartMm:z.number().finite(),obstacleEndMm:z.number().finite(),offsetZMm:z.number().finite(),
 clearanceMm:z.number().finite(),paddingMm:z.number().finite().optional(),minStraightMm:z.number().finite().optional(),
 measurements:z.array(obj).max(4)
},args=>planTrayAdaptiveAngle(args));
register('revit.mep.tray_horizontal_detour.review','Screen a bounded horizontal tray offset candidate with preserved anchors and native evidence. No Revit write.',{request:obj},({request})=>computeTrayHorizontalDetour(request));
register('revit.mep.continuous_elevation.review','Screen a whole verified route for a shared elevation and 45 degree anchor stock. Results are read-only candidates; no model approval or write.',{
 sections:z.array(z.object({service:z.string().trim().min(1).max(120),nativeEnvelopeVerified:z.literal(true),
   cadContinuityVerified:z.literal(true),floorTopMm:z.number().finite(),ceilingBottomMm:z.number().finite(),
   heightMm:z.number().finite().positive(),obstacleTopMm:z.number().finite().nullable()}).strict()).min(1).max(100),
 anchors:z.tuple([z.object({externalConnectionVerified:z.literal(true),availableMm:z.number().finite().nonnegative()}).strict(),
   z.object({externalConnectionVerified:z.literal(true),availableMm:z.number().finite().nonnegative()}).strict()]),
 takeoutMm:z.number().finite().positive(),originalElevationMm:z.number().finite(),
 minClearanceMm:z.number().finite().min(2200).optional(),separationMm:z.number().finite().nonnegative().optional()
},args=>continuousElevationWindow(args));
register('revit.mep.crossing.scan','Read-only native facing-port pairing and virtual solid obstacle scan. Specify the reviewed scope of open connector keys or omit it for bounded whole-document discovery. Results are not authorization to join or assume CAD topology.',{
 documentIdentity:z.string().min(1),expectedRevision:z.number().int().nonnegative(),
 portKeys:z.array(z.string().regex(/^[1-9][0-9]{0,15}:[0-9]{1,10}$/)).min(1).max(512).optional()
},async ({portKeys,...pin},signal)=>{
 const info=await callRevit('revit.bridge.info',{},signal);
 if(!info.features?.includes(crossingGapFeature))throw new Error('The current Revit bridge does not support MEP crossing surveys.');
 if(portKeys&&new Set(portKeys).size!==portKeys.length)throw new Error('Repeated connector key.');
 const native=await callRevit('revit.inspect',{...pin,mepCrossingScan:portKeys?{portKeys}:{}},signal);
 return {...native,pairs:native.pairs.map(p=>({...p,alternatives:crossingAlternatives(p)}))};
});
register('revit.mep.topology.review','Review native candidate L, T and eccentric MEP gaps in an exact scope. Accepts reviewed open connector keys and optional reviewed straight main IDs. No plan or write; native axis review is not CAD evidence or proof of clearance.',{
 documentIdentity:z.string().min(1),expectedRevision:z.number().int().nonnegative(),
 portKeys:z.array(z.string().regex(/^[1-9][0-9]{0,15}:[0-9]{1,10}$/)).min(1).max(512),
 runIds:z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).max(512).optional()
},async ({portKeys,runIds,...pin},signal)=>{
 const info=await callRevit('revit.bridge.info',{},signal);
 if(!info.features?.includes(crossingGapFeature))throw new Error('The current Revit bridge does not support MEP crossing surveys.');
 if(new Set(portKeys).size!==portKeys.length)throw new Error('Repeated connector key.');
 return readCrossingTopologyReview((method,args)=>callRevit(method,args,signal),pin,{portKeys,runIds});
});
import {steelBearingSchema,inspectSteelBearing} from './steel-bearing.mjs';
register('revit.inspect','Inspect existing element parameters and connector ids/positions. Optional steelBearing returns only a pinned two-sided joint check. Provide distinct lines through the seat toward each member and the column, in mm. Use both sides even for one continuous member. Optional splice rays must point from side 1 to side 2 centered on the design axis, with clearanceEachSideMm from the drawing. Misses remain unknown. Optional includeBounds reads conservative native boxes (model or explicit boundsViewId), not exact solids or engineering clearance. Bounds require explicit document pins and 1..20 distinct safe IDs. connectionStatusSupported=false means unknown, not disconnected; other connector and circuit data are retained.',{steelBearing:steelBearingSchema.optional(),elementIds:z.array(z.number().int().positive()).min(1).max(100),...documentPinFields,includeBounds:z.boolean().optional(),boundsViewId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional()},(args,signal)=>{
  if(args.steelBearing)return inspectSteelBearing(args,callRevit,signal);
  const invalid=message=>Object.assign(new Error(message),{code:'invalid_element_bounds_request'});
  if(args.boundsViewId!==undefined&&args.includeBounds!==true) throw invalid('boundsViewId requires includeBounds=true.');
  if(args.includeBounds===true){
    if(args.documentIdentity===undefined||args.expectedRevision===undefined) throw invalid('Bounds require explicit documentIdentity and expectedRevision.');
    if(args.elementIds.length>20||new Set(args.elementIds).size!==args.elementIds.length||args.elementIds.some(id=>!Number.isSafeInteger(id)))
      throw invalid('Bounds require 1..20 distinct positive safe elementIds.');
  }
  return callRevit('revit.inspect',args,signal);
});
register('revit.stairs.connections','Read one explicitly pinned existing stair and its bounded native run/landing connection records, endpoint types, unknown reads and reciprocal evidence. No geometric inference, whole-stair physical acceptance, model plan, write or save.',stairConnectionsRequestSchema,(args,signal)=>readStairConnections(args,callRevit,signal),{outputSchema:stairConnectionsResponseSchema});
register('revit.element.dependencies','Read bounded native logical dependents and Family-to-symbol membership for 1..20 explicitly selected elements, pinned to the reviewed document identity/revision and unchanged document state. Unknown and known-empty evidence remain distinct; this relationship query does not certify all model side effects. No model writes, deletion, preview plan or automatic save.',elementDependenciesRequestSchema,(args,signal)=>readElementDependencies(args,callRevit,signal),{outputSchema:elementDependenciesResponseSchema});
register('revit.element.storage_schemas','Read bounded Extensible Storage schema definitions attached to 1..20 explicitly selected elements, pinned to the reviewed document identity/revision and unchanged document state. Returns only schema identifiers, ownership/access metadata and field definitions; never reads Entity values, creates plans, writes models or saves.',elementStorageAuditRequestSchema,(args,signal)=>readElementStorageSchemas(args,callRevit,signal),{outputSchema:elementStorageAuditResponseSchema});
register('revit.document.version_diff','Read complete bounded created/modified/deleted element ID differences from an explicit base DocumentVersion GUID to the current document. Pins active document identity/revision; no element values, plans, writes or saves. Non-workshared documents do not track deleted IDs, and ID differences do not explain property changes or causality.',documentVersionDiffRequestSchema,(args,signal)=>readDocumentVersionDiff(args,callRevit,signal),{outputSchema:documentVersionDiffResponseSchema});
register('revit.sheet.layout','Read one explicit sheet\'s native outline, title-block, viewport, schedule, TextNote and IndependentTag bounds. Legacy outOfSheet uses ViewSheet.Outline; independent titleBlockContainment compares one known native titleblock box and reports unknown for missing, multiple or unusable frames. Also reports positive-area intersection candidates. Native boxes do not certify printable area or a clean PNG; axis-grid labels and visual review remain separate.',sheetLayoutSchema,(args,signal)=>diagnoseSheetLayout(args,callRevit,signal));
const datumPaperRect=z.object({minX:z.number().finite(),minY:z.number().finite(),maxX:z.number().finite(),maxY:z.number().finite()}).strict();
register('revit.drawing.datum_bubble_plan','Offline lanes for measured grid/level boxes in paper mm. For optional atomic plan draft use writeScope from datum_layout_evidence, head id elementId:end and all boxes in view-local right/up paper mm, not rotated sheet coordinates. Set datumAxis opposite to movement axis along for transverse elbow leaders. No write; review rendered results.',z.object({frame:datumPaperRect,heads:z.array(z.object({id:z.string().trim().min(1).max(100),box:datumPaperRect,along:z.enum(['x','y']),datumAxis:z.enum(['x','y']).optional(),offsetsMm:z.array(z.number().finite().min(-200).max(200)).max(32),priority:z.number().finite().optional()}).strict()).max(500),obstacles:z.array(z.object({id:z.string().max(100).optional(),box:datumPaperRect}).strict()).max(2000).optional(),gapMm:z.number().finite().min(0).max(20).optional(),
  writeScope:z.object({documentIdentity:z.string().trim().min(1),documentRevision:z.number().int().nonnegative().safe(),
    coordinateSpace:z.literal('view_origin_right_up_paper_mm'),truncated:z.literal(false),
    viewId:z.number().int().positive().safe(),scale:z.number().int().positive().max(24000),
    items:z.array(z.object({elementId:z.number().int().positive().safe(),end:z.union([z.literal(0),z.literal(1)]),
      visibility:z.string().optional(),extent:z.string().optional(),curveCount:z.number().int().optional(),
      displayedStraightCurveEndpoint:z.object({xMm:z.number().finite(),yMm:z.number().finite()}).nullish(),
      leader:z.unknown().optional()})).max(1000)}).optional()
}).strict(),args=>planDatumBubbleLanes(args));
register('revit.drawing.datum_layout_evidence','Read native grid and level endpoints and leader projections in a reviewed plan, section or elevation, in view-local paper mm. Does not measure glyph footprints or prove collision-free sheets; inspect actual rendered glyphs separately.',{documentIdentity:z.string().trim().min(1),expectedRevision:z.number().int().nonnegative().safe(),viewId:z.number().int().positive().safe()},(args,signal)=>callRevit('revit.drawing.datum_layout_evidence',args,signal));
register('revit.lifecycle.prepare','Prepare a new ten-minute lifecycle preview for the one administrator-registered local test copy. Reads its fixed document, file, process, plugin and evidence scopes; never saves, exits, opens a document or acquires an execution lease. Each invocation creates a distinct operation ID and immutable preview evidence for explicit chat approval; do not recreate after an uncertain response.',lifecyclePrepareSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.prepare',args,callRevit,signal),{idempotent:false,outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.get','Read the immutable request and bounded lifecycle status for one exact operation ID and digest. Does not advance a phase, retry an action or infer successful save/exit/open from a disconnected request.',lifecycleRequestSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.get',args,callRevit,signal),{outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.verify_scope','Read the next fixed registered evidence recipe by its index while the exact lifecycle lease remains active. Preserves complete native snapshots and checks read identity, revision, pagination and membership; advances the immutable read-progress state once. Do not replay a consumed index after an uncertain response; observe get. No arbitrary query, new element IDs, model write or phase action is accepted.',lifecycleVerifyScopeSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.verify_scope',args,callRevit,signal),{idempotent:false,outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.save_once','After explicit chat approval of the exact fixed test-copy lifecycle preview and verified backup, request its single save phase. An already-saved copy uses an explicit no-op. Save has no hard cancellation; timeout or lost receipt is unknown and must never cause another save or exit. Ordinary model plans never save automatically.',lifecycleRequestSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.save_once',args,callRevit,signal),{readOnly:false,idempotent:false,outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.post_exit_once','After the exact approved lifecycle request has verified its save and two complete evidence rounds, post one normal Revit exit. EXIT_POSTED is only queued evidence; an external supervisor must verify the fixed process naturally exited. Never retry, kill the process or dismiss dialogs.',lifecycleRequestSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.post_exit_once',args,callRevit,signal),{readOnly:false,idempotent:false,outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.open_saved_copy_once','Use the exact approved lifecycle continuation permit to open its fixed saved test copy once in the externally verified new Revit process. No arbitrary file path, executable, command or old model plan is accepted. Unknown results never cause another open.',lifecycleRequestSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.open_saved_copy_once',args,callRevit,signal),{readOnly:false,idempotent:false,outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.stop','Permanently stop subsequent automatic actions for the exact lifecycle operation and digest. This changes its permission state; it cannot undo a save, interrupt a synchronous native call, retract an already-posted exit, close a document or kill Revit.',lifecycleRequestSchema,(args,signal)=>callDocumentLifecycle('revit.lifecycle.stop',args,callRevit,signal),{readOnly:false,idempotent:false,outputSchema:lifecycleResponseSchema});
register('revit.lifecycle.checkpoint_prepare','Preview an identity/revision-bound stage checkpoint for the active fixed local RVT. Does not write a backup or save; native health is checked before execution.',checkpointPrepareSchema,(args,signal)=>callStageCheckpoint('checkpoint_prepare',args,callRevit,signal));
register('revit.lifecycle.checkpoint_get','Read this exact stage checkpoint receipt; no save or automatic retry. Unknown outcomes need manual inspection.',checkpointGetSchema,(args,signal)=>callStageCheckpoint('checkpoint_get',args,callRevit,signal));
register('revit.lifecycle.checkpoint_save_once','Finish a named stage with the exact preview. Send authorization:null when the enabled UI preference covers this mode (legacy: fast only; explicit fast_and_precision: both modes). Otherwise obtain express approval for this exact preview before sending the one-time token. Verifies native health, copies and hashes the existing RVT, and saves in place once without opening or closing Revit.',checkpointSaveSchema,(args,signal)=>callStageCheckpoint('checkpoint_save_once',args,callRevit,signal),{readOnly:false,idempotent:false});
register('revit.lifecycle.checkpoint_preference_set','Persist the independent stage checkpoint preference only when the operator explicitly requests a change; never enable it merely to complete a blocked save. To opt in to both modes explicitly select modeScope=fast_and_precision. An omitted scope retains the legacy fast_only behavior. This does not save a project.',checkpointPreferenceSchema,(args,signal)=>callStageCheckpoint('checkpoint_preference_set',args,callRevit,signal),{readOnly:false,destructive:false});
register('revit.material.quantities','Read non-paint model material area and volume for 1 to 20 selected elements in the pinned document. Missing or unavailable fields are reported separately from zero. Read-only.',{
  elementIds:z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(20)
    .refine(ids=>new Set(ids).size===ids.length,'Element IDs must be distinct.'),
  documentIdentity:z.string().trim().min(1).max(200),
  expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)
},(args,signal)=>callRevit('revit.material.quantities',args,signal));
register('revit.coordination.continuity_review','Read-only detailed-coordination candidate analysis. Trace scoped CAD endpoints without inferring crossing connections; separately rank raise/lower, lateral offset and evidenced detour. Proposals do not authorize model writes; check exact native fitting, clash, clearance and rollback first.',continuityInputShape,(args,signal)=>runContinuityReview(args,callRevit,signal));
register('revit.coordination.continuity_corridor','Read-only native solid sweep for one pinned open tray or pressure pipe anchor and a proposed route. Includes insulation, but does not certify fittings or issue writes.',{
 documentIdentity:z.string().trim().min(1).max(200),expectedRevision:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
 sourceElementId:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),sourceConnectorId:z.number().int().nonnegative().max(2147483647),
 route:z.array(z.tuple([z.number().finite().min(-1e7).max(1e7),z.number().finite().min(-1e7).max(1e7),z.number().finite().min(-1e7).max(1e7)])).min(2).max(9),
 minClearanceMm:z.number().finite().min(2200).max(5000),sourceStockSetbackMm:z.number().finite().min(0).max(6000).optional()
},(args,signal)=>callRevit('revit.coordination.continuity_corridor',args,signal));
register('revit.coordination.wave2_audit','Read-only detailed-coordination review: maintenance spaces, installation gaps, native headroom rays, sprinkler coverage screening, and flow/size evidence. An unknown is not a pass; this tool never alters a model.',wave2InputShape,(args,signal)=>auditWave2(args,callRevit,signal));
register('revit.links.list','Read-only bounded inventory of Revit links, linked CAD files, and imported CAD instances in the pinned document. Never opens, reloads, unloads, or saves links.',linksListRequestSchema,(args,signal)=>listLinks(args,callRevit,signal));
register('revit.links.elements','Read-only bounded list of elements inside an explicitly selected loaded RevitLinkInstance, with optional category filter and 8-corner transformed host bounds. Never modifies or saves the linked document.',linksElementsRequestSchema,(args,signal)=>readLinkElements(args,callRevit,signal));
const linkedProbeId=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const linkedProbeCoordinate=z.number().finite().min(-1e7).max(1e7);
register('revit.links.vertical_probe','Read-only vertical solid intersections at an explicit XY in the host frame. Checks only listed native linked candidates; no hit is not evidence that the whole linked model is empty.',{
  documentIdentity:z.string().min(1).max(200),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  linkInstanceId:linkedProbeId,linkedElementIds:z.array(linkedProbeId).min(1).max(20).refine(ids=>new Set(ids).size===ids.length),
  xMm:linkedProbeCoordinate,yMm:linkedProbeCoordinate,minZMm:linkedProbeCoordinate,maxZMm:linkedProbeCoordinate
},(args,signal)=>{
  const span=args.maxZMm-args.minZMm;
  if(span<50||span>30000)throw Object.assign(new Error('Vertical probe span must be 50 to 30000 mm.'),{code:'invalid_linked_vertical_probe'});
  return callRevit('revit.links.vertical_probe',args,signal);
});
register('revit.links.cad_geometry','Native geometry extractor for a linked or imported CAD ImportInstance inside Revit (zero AutoCAD dependency). Recursively unfolds nested CAD blocks into Revit project-origin millimeters, preserves CAD layer names, supports layer allowlists and XY cropBounds or cropViewId, and can write complete geometry to a new .jsonl file inside the package exports directory.',cadGeometryRequestSchema,(args,signal)=>readCadGeometry(args,callRevit,signal),{readOnly:false,idempotent:false,destructive:false});
register('revit.cad.mapping_draft','Multi-discipline mapping candidate. An optional .json artifact must be new and inside the package exports directory. Inspects preflight.json and/or geometry.jsonl to classify Arch/Struct/MEP layers and estimate wall/beam/duct/cable-tray double-line widths plus column/foundation sizes, outputting a reusable human-reviewable mapping-spec.json.',{preflightJsonPath:z.string().trim().min(1).max(1024).optional(),geometryJsonlPath:z.string().trim().min(1).max(1024).optional(),primitives:z.array(obj).max(50000).optional(),cropBounds:z.object({min:z.object({xMm:z.number().finite(),yMm:z.number().finite()}).strict(),max:z.object({xMm:z.number().finite(),yMm:z.number().finite()}).strict()}).strict().optional(),markPrefix:z.string().trim().min(1).max(40).optional(),outputSpecPath:z.string().trim().min(1).max(1024).optional()},args=>draftCadMappingSpec(args),{readOnly:false,idempotent:false,destructive:false});
register('revit.cad.semantic_extract','Universal CAD semantic extractor for commercial-grade BIM modeling. Scans 1..20 extracted geometry.jsonl files (plans, elevations/sections, door/window schedules, stair details, structural drawings) and returns: unified opening schedule (with sillHeightMm) & plan tag inventory (fire doors, double-leaf >=1400mm doors, louvers, fire shutters, door-window combos, curtain walls), guardrail vs parapet callout audit with numeric heightCallouts, spot elevation callouts (arch/struct), elevation facade material palette, structural concrete/steel/slab/pile/cap specs, room name coordinates, and an automated commercial modeling checklist.',{geometryJsonlPath:z.string().trim().min(1).max(1024).optional(),geometryJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),primitives:z.array(obj).max(100000).optional(),scopeOptions:cadScopeOptionsSchema.optional(),outputJsonPath:z.string().trim().min(1).max(1024).optional()},args=>extractCadSemantics(args),{readOnly:false,idempotent:false,destructive:false});
register('revit.cad.solve_topology','Deterministic Architecture + Structure 2D CAD-to-BIM candidate solver. Optional .svg and .csv artifacts must be new and inside the package exports directory. Solves walls (off-axis fix, width+-tolerance interval subtraction, gap bridging with noBridgeZones, exact L/T/X corner intersections, per-end join flags, optional wallLocationLine), columns (single symbol or multi-size columnSymbolMap with 90-degree swap), structural beams (centerline or double-line with column-center and girder-centerline snapping + primary/secondary priority), isolated foundations and circular piles with size/diameter symbol mapping, structural floor slabs (structural flag, offsetMm, and automatic/explicit innerLoops void cutouts), footprint roofs with wall/curb perimeter join_geometry, chained standalone railings (collapsing CAD double-line strokes) with optional coordinated flush curb walls, native join_geometry pairs (skipIfUnjoinable), deterministic exterior column/beam facade paint_face planning (facadeFinishZones preserving structural concrete core), semantic door/window host binding (tag/code/width symbol maps, per-opening openingSillMap, and >=1400mm double-leaf routing), room placements, plus optional 2D SVG connectivity preview and CSV component table.',{geometryJsonlPath:z.string().trim().min(1).max(1024).optional(),primitives:z.array(obj).max(100000).optional(),calibration:obj.optional(),cropBounds:obj.optional(),wallLayers:z.array(z.string()).max(200).optional(),curtainWallLayers:z.array(z.string()).max(200).optional(),columnLayers:z.array(z.string()).max(200).optional(),beamLayers:z.array(z.string()).max(200).optional(),foundationLayers:z.array(z.string()).max(200).optional(),pileLayers:z.array(z.string()).max(200).optional(),railingLayers:z.array(z.string()).max(200).optional(),floorLayers:z.array(z.string()).max(200).optional(),floorOpeningLayers:z.array(z.string()).max(200).optional(),autoNestFloorVoids:z.boolean().optional(),roofLayers:z.array(z.string()).max(200).optional(),doorLayers:z.array(z.string()).max(200).optional(),windowLayers:z.array(z.string()).max(200).optional(),wallThicknessRules:z.array(obj).max(100).optional(),beamWidthRules:z.array(obj).max(100).optional(),beamExtractionMode:z.enum(['auto','centerline','double_line']).optional(),defaultBeamWidthMm:z.number().finite().positive().optional(),alignFoundationsToColumns:z.boolean().optional(),bridgeGapRangeMm:z.tuple([z.number().finite().min(0),z.number().finite().min(0)]).optional(),bridgeMode:z.enum(['bimify_range','evidence_only']).optional(),noBridgeZones:z.array(obj).max(100).optional(),fixOffAxisDegrees:z.number().finite().min(0).max(5).optional(),cornerExtendMaxMm:z.number().finite().min(10).max(3000).optional(),columnSnapMaxMm:z.number().finite().min(10).max(3000).optional(),beamSnapMaxMm:z.number().finite().min(10).max(3000).optional(),minPairOverlapMm:z.number().finite().min(10).max(1000).optional(),minWallLengthMm:z.number().finite().min(10).max(2000).optional(),minBeamLengthMm:z.number().finite().min(10).max(2000).optional(),levelId:z.number().int().positive().optional(),topLevelId:z.number().int().positive().optional(),beamLevelId:z.number().int().positive().optional(),roofLevelId:z.number().int().positive().optional(),levelElevationMm:z.number().finite().optional(),beamElevationMm:z.number().finite().optional(),foundationElevationMm:z.number().finite().optional(),roofElevationMm:z.number().finite().optional(),heightMm:z.number().finite().positive().optional(),baseOffsetMm:z.number().finite().optional(),topOffsetMm:z.number().finite().optional(),wallLocationLine:z.enum(['WallCenterline','CoreCenterline','FinishFaceExterior','FinishFaceInterior','CoreFaceExterior','CoreFaceInterior']).optional(),columnSymbolId:z.number().int().positive().optional(),columnSymbolMap:z.record(z.string(),z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).optional(),requireExactColumnSizeMap:z.boolean().optional(),beamSymbolId:z.number().int().positive().optional(),foundationSymbolId:z.number().int().positive().optional(),foundationSymbolMap:z.record(z.string(),z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).optional(),pileSymbolId:z.number().int().positive().optional(),pileSymbolMap:z.record(z.string(),z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).optional(),collapseDoubleLineRailings:z.boolean().optional(),chainRailingSegments:z.boolean().optional(),railingChainToleranceMm:z.number().finite().positive().max(200).optional(),railingTypeId:z.number().int().positive().optional(),railingOffsetMm:z.number().finite().optional(),railingCurbWallTypeId:z.number().int().positive().optional(),railingCurbHeightMm:z.number().finite().positive().max(2000).optional(),railingCurbThicknessMm:z.number().finite().positive().max(1000).optional(),floorTypeId:z.number().int().positive().optional(),floorStructural:z.boolean().optional(),floorOffsetMm:z.number().finite().optional(),roofTypeId:z.number().int().positive().optional(),roofEdgeSlope:z.number().finite().min(0).max(12).optional(),switchWallRoofJoinOrder:z.boolean().optional(),ensureWallCutsRoof:z.boolean().optional(),ensureColumnCutsWall:z.boolean().optional(),curtainWallTypeId:z.number().int().positive().optional(),curtainWallGridConfig:obj.optional(),fireShutterSymbolId:z.number().int().positive().optional(),fireShutterWallTypeId:z.number().int().positive().optional(),decomposeDoorWindowCombos:z.boolean().optional(),comboDoorWidthMm:z.number().finite().min(600).max(3000).optional(),slopedWalls:z.array(obj).max(200).optional(),doorSymbolId:z.number().int().positive().optional(),doubleDoorSymbolId:z.number().int().positive().optional(),doorSymbolMap:z.record(z.string(),z.number().int().positive()).optional(),windowSymbolId:z.number().int().positive().optional(),windowSymbolMap:z.record(z.string(),z.number().int().positive()).optional(),openingSillMap:z.record(z.string(),z.number().finite()).optional(),defaultWindowSillMm:z.number().finite().optional(),facadeFinishZones:z.array(obj).max(100).optional(),exteriorColumnFinishMaterialId:z.number().int().positive().optional(),exteriorBeamFinishMaterialId:z.number().int().positive().optional(),exteriorBeamSoffitMaterialId:z.number().int().positive().optional(),paintBeamSoffits:z.boolean().optional(),paintColumnRevealCheeks:z.boolean().optional(),roomLabels:z.array(obj).max(500).optional(),roomNumberPrefix:z.string().trim().min(1).max(20).optional(),emitJoinGeometry:z.boolean().optional(),outputSvgPath:z.string().trim().min(1).max(1024).optional(),outputCsvPath:z.string().trim().min(1).max(1024).optional()},args=>solveCadTopology(args),{readOnly:false,idempotent:false,destructive:false});
register('revit.cad.orchestrate_multistory','Multi-story cross-discipline CAD-to-BIM orchestrator. Auto-splits multi-plan DWG geometry.jsonl files into per-floor drawing frames (filtering out drawing-catalog tables and detail sub-plans), extracts 3-tier grid bubbles (attributed INSERT, CIRCLE+TEXT, axis LINE+TEXT), auto-registers shared grid origins across full and partial floors without manual ox/oy calibration (with per-floor residualMaxMm verification), optionally aligns structural framing/column/slab CAD drawings and stair detail CAD drawings onto the same architectural globalGridTable, fuses validated structural beams/columns and create_stair+create_opening operations, produces per-floor door/window/room BOM reconciliation reports against schedule perFloorQty, and outputs self-contained <=900-op batches ready for revit.plan.create. Optional .json artifact must be new and inside the package exports directory.',{geometryJsonlPath:z.string().trim().min(1).max(1024).optional(),geometryJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),scheduleJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),structJsonlPath:z.string().trim().min(1).max(1024).optional(),structJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),stairJsonlPath:z.string().trim().min(1).max(1024).optional(),stairJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),primitives:z.array(obj).max(100000).optional(),structPrimitives:z.array(obj).max(100000).optional(),stairPrimitives:z.array(obj).max(100000).optional(),archLevels:z.array(obj).max(100).optional(),beamSymbolMap:z.record(z.string(),z.number().int().positive()).optional(),defaultBeamSymbolId:z.number().int().positive().optional(),beamTopOffsetMm:z.number().finite().optional(),emitStructuralColumns:z.boolean().optional(),stairTypeId:z.number().int().positive().optional(),stairLandingMode:z.enum(['none','automaticBetweenRuns','sketched']).optional(),emitStairShaftOpenings:z.boolean().optional(),discipline:z.enum(['arch','structure','all']).optional(),includeDetails:z.boolean().optional(),defaultFloorKey:z.string().trim().min(1).max(40).optional(),minRecordsPerFrame:z.number().int().min(1).max(10000).optional(),scaleMmPerUnit:z.number().finite().positive().optional(),originGridX:z.string().trim().min(1).max(20).optional(),originGridY:z.string().trim().min(1).max(20).optional(),referenceGrids:z.object({vertical:z.record(z.string(),z.number().finite()).optional(),horizontal:z.record(z.string(),z.number().finite()).optional()}).strict().optional(),cropMarginMm:z.number().finite().min(0).max(50000).optional(),floorsFilter:z.array(z.string().trim().min(1).max(40)).max(100).optional(),solveFloors:z.boolean().optional(),autoPlaceRooms:z.boolean().optional(),includeOperations:z.boolean().optional(),maxOpsPerBatch:z.number().int().min(50).max(1000).optional(),solverDefaults:obj.optional(),floorConfigs:z.record(z.string(),obj).optional(),outputPlanPath:z.string().trim().min(1).max(1024).optional()},args=>orchestrateMultiStoryCad(args),{readOnly:false,idempotent:false,destructive:false});
register('revit.cad.align_structure','Cross-discipline structural CAD aligner & framing solver. Detects 2D structural beam/column/slab plans (titleblock attributes, captions, and spot-elevation matching), registers each structural plan onto an architectural referenceGrids table without manual ox/oy, collapses double-line beams and binds GB 22G101/PKPM/YJK/EN beam callouts (KL/WKL/L/JL/section sizes/H-beams/elevation offsets) plus slab thicknesses and column tags, emitting validated create_structural_beam and optional create_structural_column operations grouped by floor.',{structJsonlPath:z.string().trim().min(1).max(1024).optional(),structJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),primitives:z.array(obj).max(100000).optional(),referenceGrids:z.object({vertical:z.record(z.string(),z.number().finite()).optional(),horizontal:z.record(z.string(),z.number().finite()).optional()}).strict().optional(),archLevels:z.array(obj).max(100).optional(),beamSymbolMap:z.record(z.string(),z.number().int().positive()).optional(),defaultBeamSymbolId:z.number().int().positive().optional(),columnSymbolMap:z.record(z.string(),z.number().int().positive()).optional(),defaultColumnSymbolId:z.number().int().positive().optional(),beamTopOffsetMm:z.number().finite().optional(),emitStructuralColumns:z.boolean().optional(),includeStairStruct:z.boolean().optional(),includeFoundation:z.boolean().optional()},args=>alignAndSolveStructuralCad({...args,extractFrameGridSystem}),{readOnly:true,idempotent:true,destructive:false});
register('revit.cad.solve_stairs','Stair detail CAD solver. Merges split single-baseline stair captions and spot elevations, detects stair plan frames, extracts parallel tread-line flights (tread depth, run width, riser count), resolves ascending direction from spot elevations or UP/DN markers, pairs multi-flight U-turn/L-turn runs with landing and stairwell shaft opening polygons, aligns onto architectural referenceGrids, runs stair code pre-checks, and emits validated create_stair + create_opening operations.',{stairJsonlPath:z.string().trim().min(1).max(1024).optional(),stairJsonlPaths:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024)}).strict()])).max(20).optional(),primitives:z.array(obj).max(100000).optional(),referenceGrids:z.object({vertical:z.record(z.string(),z.number().finite()).optional(),horizontal:z.record(z.string(),z.number().finite()).optional()}).strict().optional(),calibration:obj.optional(),archLevels:z.array(obj).max(100).optional(),stairTypeId:z.number().int().positive().optional(),landingMode:z.enum(['none','automaticBetweenRuns','sketched']).optional(),geometryToleranceMm:z.number().finite().positive().max(100).optional(),hostToleranceMm:z.number().finite().positive().max(100).optional(),emitShaftOpenings:z.boolean().optional()},args=>solveStairDetails({...args,extractFrameGridSystem}),{readOnly:true,idempotent:true,destructive:false});
register('revit.cad.build_pipeline','End-to-end commercial CAD-to-RVT build pipeline. Accepts an inputDir, CAD file list (.jsonl/.dwg/.dxf), or inline sourceRecords; auto-classifies files by content (arch_plan, arch_elev_sec, arch_notes_schedule, arch_stair_detail, struct_framing, mep_plan) using geometry, layer names, titles and MEP filename hints; optionally discovers a catalog using read-only Revit queries; auto-extracts the building level table from elevation/section CAD drawings; runs unified multi-story Arch + Struct + Stair grid alignment & solving; compiles a dependency-ordered execution plan (Datums -> Structure -> Architecture & Openings -> Stairs & Shafts -> Rooms -> MEP Runs & Fittings -> opt-in Delivery Views, Schedules & Sheets) passing 100% validateOperations(); reports completeness score, BOM reconciliation, and explicit missing-catalog/foundation blockers; and optionally exports manifest.json, report.md, and stages/*.json into a new directory under package exports.',{inputDir:z.string().trim().min(1).max(1024).optional(),files:z.array(z.union([z.string().trim().min(1).max(1024),z.object({label:z.string().trim().min(1).max(120).optional(),path:z.string().trim().min(1).max(1024),role:z.enum(['arch_plan','arch_elev_sec','arch_notes_schedule','arch_stair_detail','struct_framing','mep_plan']).optional()}).strict()])).max(50).optional(),sourceRecords:z.array(z.object({label:z.string().trim().min(1).max(120).optional(),role:z.enum(['arch_plan','arch_elev_sec','arch_notes_schedule','arch_stair_detail','struct_framing','mep_plan']).optional(),records:z.array(obj).max(100000)}).strict()).max(20).optional(),extractDwg:z.boolean().optional(),revitCatalog:obj.optional(),useLiveRevitCatalog:z.boolean().default(false),includeMaterials:z.boolean().optional(),facadeMaterialStage:facadeMaterialStageOptions.optional(),facadeMaterialStage:facadeMaterialStageOptions.optional(),includeFoundations:z.boolean().optional(),foundationElevationMm:z.number().finite().min(-1e8).max(1e8).optional(),autoCreateOpeningTypes:z.boolean().optional(),revitCatalogPath:z.string().trim().min(1).max(1024).optional(),floorsFilter:z.array(z.string().trim().min(1).max(40)).max(100).optional(),solveFloors:z.boolean().optional(),autoPlaceRooms:z.boolean().optional(),autoConnectMep:z.boolean().optional(),includeDelivery:z.boolean().optional(),planScale:z.number().int().min(1).max(24000).optional(),includeSchedules:z.boolean().optional(),includeSheets:z.boolean().optional(),mepDefaultOffsetMm:z.number().finite().optional(),autoCloseSlabsAndRoofs:z.boolean().default(true),autoCloseSlabsAndRoofs:z.boolean().default(true),mergeAdjacentContours:z.boolean().optional(),autoConfigureLouverPattern:z.boolean().optional(),louverMaterialId:z.number().int().positive().optional(),louverPatternName:z.string().trim().min(1).max(120).optional(),louverColor:obj.optional(),louverPatternColor:obj.optional(),facadeFinishZones:z.array(obj).optional(),facadeDefaultColumnMaterialId:z.number().int().positive().optional(),facadeDefaultBeamMaterialId:z.number().int().positive().optional(),paintFacadeBeamSoffits:z.boolean().optional(),paintFacadeColumnRevealCheeks:z.boolean().optional(),emitJoinGeometry:z.boolean().optional(),emitStructuralColumns:z.boolean().optional(),defaultFloorHeightMm:z.number().finite().min(1800).max(12000).optional(),gridMarginMm:z.number().finite().min(500).max(50000).optional(),maxOpsPerBatch:z.number().int().min(50).max(1000).optional(),includeOperations:z.boolean().optional(),solverDefaults:obj.optional(),floorConfigs:z.record(z.string(),obj).optional(),scopeOptions:cadScopeOptionsSchema.optional(),outputDir:z.string().trim().min(1).max(1024).optional()},async(args,signal)=>{
  if (args.facadeMaterialStage !== undefined && args.revitCatalog === undefined && args.revitCatalogPath === undefined)
    throw Object.assign(new Error('Facade material planning requires an explicit project catalog and reviewed facade evidence.'), {code:'facade_catalog_required'});
  if (args.useLiveRevitCatalog && args.revitCatalog === undefined && args.facadeMaterialStage === undefined) {
    args = {...args,revitCatalog:await fetchLiveRevitCatalog({
      includeMaterials:args.includeMaterials,
      includeOpeningTypeParams:args.autoCreateOpeningTypes !== false,
      callRevitImpl:(method,params)=>callRevit(method,params,signal)
    })};
  }
  return runCadBuildPipeline(args);
},{readOnly:false,idempotent:false,destructive:false});
register('revit.mep.autoconnect_plan','3D MEP auto-connect candidate planner. An optional .svg artifact must be new and inside the package exports directory. Supports all 4 system curve domains (pipe, duct, cable_tray, conduit). Accepts explicit 3D runs OR CAD geometryJsonlPath/primitives (centerline or double-line extraction), optionally generates vertical risers between differing Z elevations, snaps endpoints into shared 3D nodes, splits T-junction mains, emits straight runs plus elbow/tee/cross/union/transition fittings and existing-equipment connections, and reports non-connectable junctions without aborting valid runs.',{domain:z.enum(['pipe','duct','cable_tray','conduit']),runs:z.array(obj).max(500).optional(),floorInputs:z.array(obj).min(2).max(16).optional(),geometryJsonlPath:z.string().trim().min(1).max(1024).optional(),primitives:z.array(obj).max(100000).optional(),layers:z.array(z.string()).max(200).optional(),extractionMode:z.enum(['auto','centerline','double_line']).optional(),operationIdPrefix:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,23}$/u).optional(),widthRules:z.array(obj).max(100).optional(),calibration:obj.optional(),cropBounds:obj.optional(),levelId:z.number().int().positive().optional(),elevationMm:z.number().finite().optional(),systemTypeId:z.number().int().positive().optional(),pipeTypeId:z.number().int().positive().optional(),ductTypeId:z.number().int().positive().optional(),cableTrayTypeId:z.number().int().positive().optional(),conduitTypeId:z.number().int().positive().optional(),diameterMm:z.number().finite().positive().optional(),widthMm:z.number().finite().positive().optional(),heightMm:z.number().finite().positive().optional(),existingTargets:z.array(obj).max(200).optional(),autoGenerateRisers:z.boolean().optional(),riserXyToleranceMm:z.number().finite().positive().max(1).optional(),junctionToleranceMm:z.number().finite().positive().max(500).optional(),connectorToleranceMm:z.number().finite().positive().max(1000).optional(),minSegmentLengthMm:z.number().finite().positive().max(2000).optional(),fixOffAxisDegrees:z.number().finite().min(0).max(5).optional(),outputSvgPath:z.string().trim().min(1).max(1024).optional()},args=>planMepAutoConnect(args),{readOnly:false,idempotent:false,destructive:false});
register('revit.delivery.export','Write a new multi-discipline BIM delivery bundle in a unique run directory under package exports: Architecture & Structural geometry audit report (including beam endpoint gaps), optional MEP open-connector & electrical circuit audits, rendered Revit schedule CSV files, and optional rollback-safe IFC4/IFC2x3 export. Never modifies or saves the RVT model.',deliveryExportRequestSchema,(args,signal)=>exportDeliveryPackage(args,callRevit,signal),{readOnly:false,idempotent:false,destructive:false});
register('revit.schedule.data','Read-only paginated rendered table data (columns, body rows, row kinds, and optional merged-cell metadata) for an explicitly selected ViewSchedule. Failed cell renders return null.',scheduleDataRequestSchema,(args,signal)=>readScheduleData(args,callRevit,signal));
register('revit.mep.disconnects','Read-only bounded scan of MEPCurve and MEP FamilyInstance elements for open physical End connectors, with optional domain filter and explicit graphical viewId scope. Unknown connector reads stay separate.',mepDisconnectsRequestSchema,(args,signal)=>readMepDisconnects(args,callRevit,signal));
register('revit.mep.connectivity_acceptance','Read-only acceptance of a pinned, explicit MEP inventory: distinguishes declared boundary ports, intended unwired electrical ends, internal breaks, reciprocal links and unknown evidence. Never repairs the model.',mepScopeConnectivitySchema,(args,signal)=>readScopedMepConnections(args,callRevit,signal));
register('revit.mep.penetration_collision_split','Read-only classifier separating registered non-load-bearing OST_Walls penetrations (linked model untouched, no holes cut) from blocking unregistered structural/MEP hard collisions.',mepPenetrationSplitSchema,args=>splitWallPenetrationCollisions(args.collisions,args.registry));
register('revit.cad.preflight_window','Extract one bounded ModelSpace DWG selection window and return a confined resume manifest. This is partial evidence, not full geometry or semantic coverage; the source DWG is never modified.',CAD_WINDOW_ARGS,(args,signal)=>runCadWindow(args,signal),{idempotent:false});
register('revit.structural.analytical_audit','Read-only audit of structural AnalyticalMember and AnalyticalPanel elements, reporting connected vs. dangling endpoints for PKPM/ETABS/Robot export readiness.',{},(args,signal)=>callRevit('revit.structural.analytical_audit',args,signal));
register('revit.mep.system_balance','Read-only balance summary of MechanicalSystem and PipingSystem elements including flow, static pressure, element counts, and unassigned base equipment warnings.',{},(args,signal)=>callRevit('revit.mep.system_balance',args,signal));
register('revit.cad.trace_index','Read-only index of Revit elements carrying RevitAutoCadTraceMetadata (cad_source_uid, cad_hash, cad_layer) for CAD v1->v2 incremental Diff synchronization.',{category:z.string().trim().min(1).max(80).optional(),limit:z.number().int().min(1).max(10000).optional(),schemaGuid:z.string().trim().min(1).max(64).optional()},(args,signal)=>callRevit('revit.cad.trace_index',args,signal));
register('revit.cad.diff_plan','Compute a controlled incremental sync plan by diffing incoming CAD modeling items against existing Revit elements tracked via cad_source_uid/cad_hash. Never mutates or saves the model.',{incomingItems:z.array(obj).max(1000),existingTraceItems:z.array(obj).max(10000).optional(),includeDeletes:z.boolean().optional(),attachTraceMetadata:z.boolean().optional(),toleranceMm:z.number().finite().positive().max(50).optional()},async(args,signal)=>{
  let existing = args.existingTraceItems;
  if (!Array.isArray(existing)) {
    const idx = await callRevit('revit.cad.trace_index', {}, signal);
    existing = idx.items ?? [];
  }
  return diffCadAgainstRevitTrace({
    incomingItems: args.incomingItems,
    existingTraceItems: existing,
    options: { includeDeletes: args.includeDeletes === true, attachTraceMetadata: args.attachTraceMetadata !== false, toleranceMm: args.toleranceMm ?? 1 }
  });
},{readOnly:true,idempotent:true,destructive:false});
register('revit.visual.qa_bundle','Export read-only PNG snapshots of selected Revit views alongside geometry, analytical, and MEP system audits into a confined exports/ folder with visual-qa-manifest.json for multimodal VLM review.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0),viewIds:z.array(z.number().int().positive()).min(1).max(16),outputDirectory:z.string().trim().min(1).max(1024),includeAnalyticalAudit:z.boolean().optional(),includeMepBalance:z.boolean().optional(),pixelSize:z.number().int().min(400).max(4096).optional()},(args,signal)=>collectVisualQaBundle({callRevit,...args},signal),{readOnly:false,idempotent:false,destructive:false});
register('revit.visual.repair_plan','Compile multimodal visual QA or geometry audit findings into a validated controlled repair plan (preview-ready operations + manualReviewItems). Never writes or saves.',{documentIdentity:z.string().min(1).optional(),expectedRevision:z.number().int().min(0).optional(),summary:z.string().min(1).optional(),findings:z.array(obj).min(1).max(200)},args=>buildVisualRepairPlan(args),{readOnly:true,idempotent:true,destructive:false});
register('revit.coordination.system_islands','Read-only bounded native connectivity components, source claims and ranked same-service island repair candidates. Requires detailed coordination. No write or inferred topology.',islandInputShape,(args,signal)=>readIslands(args,callRevit,signal));
const trayProofPoint=z.tuple([z.number().finite(),z.number().finite(),z.number().finite()]);
const trayProofPort=z.object({ownerId:z.number().int().positive().safe(),connectorId:z.number().int().nonnegative().safe(),xyz:trayProofPoint,outward:trayProofPoint,
  width:z.number().positive().finite(),height:z.number().positive().finite(),service:z.string().min(1).max(100),
  domain:z.literal('DomainCableTrayConduit'),connected:z.literal(false)}).strict();
register('revit.coordination.port_led_tray_preflight','Offline geometry preflight for three actual fitting connector axes, ordered legs, and measured native elbow takeout. Not native or write authorization.',{
  fitting:z.object({ownerId:z.number().int().positive().safe(),center:trayProofPoint,service:z.string().min(1).max(100)}).strict(),
  revision:z.object({documentIdentity:z.string().min(1).max(100),expectedRevision:z.number().int().nonnegative().safe()}).strict(),
  legs:z.array(z.object({near:trayProofPort,far:trayProofPort,waypoints:z.array(trayProofPoint).max(12),
    minimumStockMm:z.number().min(1).max(1000).optional(),takeouts:z.array(z.object({
      symbolId:z.number().int().positive().safe(),angleDegrees:z.number().finite(),inMm:z.number().nonnegative().finite(),outMm:z.number().nonnegative().finite(),
      nativeWitness:z.literal(true),width:z.number().positive().finite(),height:z.number().positive().finite()}).strict()).max(12)}).strict()).length(3)
},args=>({readOnly:true,nativeApproval:false,legs:reviewPortLedTray(args)}));
register('revit.coordination.fabrication_register','Read-only deep-coordination fabrication register from pinned Revit geometry and reciprocal connectors. Model dimensions are not shop-cut allowances; unverified material, mass and flange details remain open.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0),elementIds:z.array(z.number().int().positive()).min(1).max(100)},(args,signal)=>readFabricationRegister({callRevit,...args},signal));
register('revit.boq.extract','Read-only native BOQ quantity takeoff aggregating physical Revit elements by discipline, level, category, family/type, and primary material with metric length (m), area (m2), and volume (m3). Returns additive door/window opening widths, heights, area, source and BOQ health diagnostics; original areaM2 and totals retain their existing meanings. Never modifies or saves the model.',{documentIdentity:z.string().min(1).optional(),expectedRevision:z.number().int().min(0).optional(),disciplines:z.array(z.string().trim().min(1)).max(10).optional(),categories:z.array(z.string().trim().min(1)).max(60).optional(),levels:z.array(z.string().trim().min(1)).max(200).optional(),includeDetails:z.boolean().optional(),maxDetailRows:z.number().int().min(1).max(5000).optional()},(args,signal)=>callRevit('revit.boq.extract',args,signal));
register('revit.boq.export','Export a read-only BOQ takeoff workbook (.xlsx with 4 worksheets and live SUM formulas, optional 5th cost-estimate sheet and material/labor/equipment regional analysis sheet when pricingRules/pricingCsvPath are supplied, plus UTF-8 BOM .csv, .json and optional offline interactive HTML cost dashboard) into a confined exports/ folder. template=standard (default) preserves the original sheets; gb50500 adds two CNY sheets with discipline subtotals, net quantities and a waste-adjusted materials summary. Pricing rules/CSV accept projectName, featureDesc, 12-digit text boqCode (quotaCode fallback), materialCost/laborCost/equipmentCost, keywords, excludeKeywords, and optional materialUnitPrice; pricingOptions supports regionModifiers (or regionModifiersCsvPath + regionCode), indirectRate/profitRate, minMatchConfidence (TBD fallback), grossFloorAreaM2, and estimateClass. For door/window area pricing use the measured or clearly labeled code-fallback opening area when available. Native health evidence adds a BOQ health sheet. Optionally pass expectedScopeLedger for a preliminary expected-versus-modeled count comparison. Uses live revit.boq.extract unless pre-extracted boqData is supplied.',{documentIdentity:z.string().min(1).optional(),expectedRevision:z.number().int().min(0).optional(),outputDirectory:z.string().trim().min(1).max(1024),filePrefix:z.string().trim().min(1).max(80).optional(),disciplines:z.array(z.string().trim().min(1)).max(10).optional(),categories:z.array(z.string().trim().min(1)).max(60).optional(),levels:z.array(z.string().trim().min(1)).max(200).optional(),includeDetails:z.boolean().optional(),maxDetailRows:z.number().int().min(1).max(5000).optional(),template:z.enum(['standard','gb50500']).optional(),boqData:obj.optional(),expectedScopeLedger:obj.optional(),pricingRules:z.array(obj).max(500).optional(),pricingCsvPath:z.string().trim().min(1).max(1024).optional(),pricingOptions:obj.optional(),regionModifiersCsvPath:z.string().trim().min(1).max(1024).optional(),regionCode:z.string().trim().min(1).max(80).optional(),exportHtmlDashboard:z.boolean().optional()},(args,signal)=>exportBoqWorkbook({callRevit,...args},signal),{readOnly:false,idempotent:false,destructive:false});
register('revit.sheet_set.plan','Plan a batch of Revit sheets with automatic titleblock assignment and non-overlapping viewport placement inside A0-A4 usable drawing frames (avoiding bottom-right titleblock). Returns validated create_sheet + place_viewport preview operations without mutating the model.',{titleBlockId:z.number().int().positive(),views:z.array(obj).max(200).optional(),customSheets:z.array(obj).max(100).optional(),paperSize:z.enum(['A0','A1','A2','A3','A4']).optional(),viewsPerSheet:z.number().int().min(1).max(4).optional(),sheetNumberPrefix:z.string().trim().min(1).max(20).optional(),startNumber:z.number().int().min(0).max(99999).optional()},args=>planSheetSet(args),{readOnly:true,idempotent:true,destructive:false});
register('revit.sheet_set.export','Read-only batch export of selected Revit sheets to native PDF and/or DWG delivery package under exports/, accompanied by sheet-index.csv, sheet-index.json, and sheet-set-manifest.json.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0),sheets:z.array(z.union([z.number().int().positive(),obj])).min(1).max(100),outputDirectory:z.string().trim().min(1).max(1024),bundleName:z.string().trim().min(1).max(80).optional(),exportPdf:z.boolean().optional(),exportDwg:z.boolean().optional(),combinePdf:z.boolean().optional(),dwgVersion:z.enum(['R2013','R2018']).optional(),dwgUnit:z.enum(['Millimeter','Meter','Foot','Inch']).optional()},(args,signal)=>exportSheetSetBundle({callRevit,...args},signal),{readOnly:false,idempotent:false,destructive:false});
register('revit.cad.preflight','CAD drawing inspection and completeness judgment before Revit modeling. DWG extraction writes a separate evidence folder. Inspects layers, text/MTEXT, dimensions, grids, levels/elevations, blocks, geometry and proxy entities on an isolated copy without modifying the DWG or Revit. Returns an explicit complete/incomplete verdict, missing-items list, skills-confirmation check, and a mandatory two-branch user confirmation gate (complete: user confirms Yes to start modeling; incomplete: user chooses proceed anyway or supplement drawings).',cadPreflightRequestSchema,(args,signal)=>runCadPreflight(args,signal),{readOnly:false,idempotent:false,destructive:false});
register('revit.operations.list','List operation types and the example guide. Earlier step output references use @stepId or one-key $ref objects on supported ElementId fields; the latter require plan-step-ref-v1.',{},async()=>({executionAuthorization:executionAuthorization.summary(),operations:[...OPERATIONS],units:'mm, absolute Z from internal project origin',required:'Read resources revit-custom://operation-guide, revit-custom://safety and revit-custom://cad-preflight-guide. Specify known ids; @id references can point to earlier operations.'}));
register('revit.workflow.list','List the controlled legacy-to-Revit-2027 workflow registry, migration state, planning modes, required read queries, affected categories and safety boundary. No model access or mutation.',{},async()=>({workflows:listWorkflows(),scriptExecution:'not-exposed',runtime:'Revit 2025/2026 (.NET 8), Revit 2027 (.NET 10); feature availability follows the connected host'}));
const planOperationInput=z.looseObject({
  operationType:z.string().min(1),
  roomTopologyProbeOnly:z.literal(true).optional().describe('A two-operation pinned atomic Room topology probe that always rolls back before Room creation.'),
  reviewedViewId:z.number().int().positive().safe().optional(),
  reviewedPhaseId:z.number().int().nonnegative().safe().optional(),
  expectedAreaM2:z.number().positive().finite().max(1e8).optional().describe('Optional independently reviewed Room area in m2; supply together with areaToleranceM2.'),
  areaToleranceM2:z.number().positive().finite().max(1).optional().describe('Optional Room area gate tolerance in m2, at most 5% of expected area and 1m2.'),
  createCoordinationPanelDistribution:z.literal(true).optional().describe("Allow exact 380/220 V Wye definition creation only with one reviewed existing wall panel replacement."),
  hostFace:z.enum(['bottom','top','left','right']).optional().describe('Existing straight rectangular Duct face; requires explicit XYZ point.'),
  segmentId:z.number().int().positive().optional(),
  segmentName:z.string().min(1).optional(),
  sourceSegmentId:z.number().int().positive().optional(),
  scheduleTypeId:z.number().int().positive().optional(),
  newSegmentName:z.string().min(1).optional(),
  pressureClass:z.string().optional().describe('Coordination label only; not equipment certification.'),
  groupKey:z.string().min(1).max(80)
    .refine(key=>key===key.trim()&&!/^[\$@]|[\x00-\x1f\x7f-\x9f]/.test(key), 'groupKey must be trimmed, without control characters or a reserved $/@ prefix.')
    .describe('Optional isolation key; dependent operations must share a key. In group_isolated, omitted keys are singletons.')
    .optional()
});
const domesticRouteGate=z.object({minClearanceMm:z.number().min(2200),domesticColdRoute:z.object({
 reviewedMetadataIds:z.array(z.number().int().positive().safe()).max(8).optional(),
 pressureZoneKey:z.string().trim().min(1).max(120),
 anchorPorts:z.array(z.object({elementId:z.number().int().positive().safe(),connectorId:z.number().int().nonnegative().safe(),
   zoneKey:z.string().trim().min(1).max(120),cadReference:z.string().trim().min(1).max(120),
   systemTypeId:z.number().int().positive().safe(),pipeTypeId:z.number().int().positive().safe()}).strict()).min(2).max(16),
 insulationTypeId:z.number().int().positive().safe(),insulationMm:z.number().positive().finite(),
 continuation:z.object({pipeAlias:z.string().startsWith('@').min(2).max(81),pointMm:trayProofPoint,
   direction:trayProofPoint,cadReference:z.string().trim().min(1).max(120)}).strict().nullable()
}).strict()}).strict();
const planInput = {...modeKickoffFields,coordinationFirstArticleProbe:z.boolean().optional(),rfiChanges:z.array(z.object({reference:z.string().min(1).max(1000),original:z.string().min(1).max(1000),adjusted:z.string().min(1).max(1000),basis:z.string().min(1).max(1000)}).strict()).min(1).max(100).optional(),mepRouteGate:z.object({minClearanceMm:z.number().min(2200),anchorElementIds:z.array(z.number().int().positive()).min(2).max(16),closePorts:z.array(z.object({elementId:z.number().int().positive(),connectorId:z.number().int().nonnegative()}).strict()).min(1).max(32),watchTrayFittingTypeIds:z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(8).refine(validWatchedTrayFittingTypeIds).optional(),registeredTrayPartitions:z.array(z.object({trayAlias:z.string().trim().min(1).max(80),registrationId:z.string().trim().min(1).max(100),linkInstanceId:z.number().int().positive(),linkedHostId:z.number().int().positive()}).strict()).min(1).max(8).optional(),adjacentTrayFittingIds:z.array(z.number().int().positive()).min(2).max(12).optional(),followAnchorTagIds:z.array(z.number().int().positive().max(Number.MAX_SAFE_INTEGER)).min(1).max(16).refine(ids=>new Set(ids).size===ids.length).optional(),pipeWallSleeve:z.object({pipeAlias:z.string().min(1),symbolId:z.number().int().positive(),levelId:z.number().int().positive(),registrationId:z.string().trim().min(1).max(100),linkInstanceId:z.number().int().positive(),linkedHostId:z.number().int().positive(),xMm:z.number().min(-1e8).max(1e8),yMm:z.number().min(-1e8).max(1e8),zMm:z.number().min(-1e8).max(1e8),thicknessMm:z.number().positive().max(1000),diameterMm:z.number().positive().max(100)}).strict().optional(),trayWallSleeve:z.object({trayAlias:z.string().min(1),symbolId:z.number().int().positive(),levelId:z.number().int().positive(),registrationId:z.string().trim().min(1).max(100),linkInstanceId:z.number().int().positive(),linkedHostId:z.number().int().positive(),xMm:z.number().min(-1e8).max(1e8),yMm:z.number().min(-1e8).max(1e8),zMm:z.number().min(-1e8).max(1e8),thicknessMm:z.number().positive().max(10000),widthMm:z.number().positive().max(10000),heightMm:z.number().positive().max(10000)}).strict().optional()}).strict().or(z.object({sprinklerProbeOnly:z.literal(true),commitReviewedSprinkler:z.literal(true).optional(),sourcePipeId:z.number().int().positive().safe(),referenceHeadId:z.number().int().positive().safe(),targetDuctId:z.number().int().positive().safe(),auditWitnessIds:z.array(z.number().int().positive().safe()).min(1).max(32).refine(ids=>new Set(ids).size===ids.length).optional(),minClearanceMm:z.number().min(2200)}).strict()).or(domesticRouteGate).optional(),executionMode:z.enum(['atomic','group_isolated']).describe('Default atomic; group_isolated commits independent groups and rolls back failed groups. BIM governance requires atomic.').optional(),diagnosticPreviewOnly:z.boolean().optional(),summary:z.string().min(1),documentIdentity:z.string().min(1),source:z.string().optional(),expectedRevision:z.number().int().min(0).optional(),topologicalWallOrder:z.boolean().optional(),topologicalBuildOrder:z.boolean().optional(),operations:z.array(planOperationInput).min(1).max(1000)};
register('revit.plan.create','Validate and preview a proposed plan without changing elements. Missing types, hosts and unit errors are rejected. An operator-approved modelingKickoffId and modelingScope are required for any executable preview. DiagnosticPreviewOnly permits inspection of BIM governance operations without a kickoff; those previews cannot be executed. Document identity/revision must still match. Native coordination operations, including bridge_mep_crossing_gap, each require one standalone atomic operation and exact document pins. They use an in-transaction native quality gate. For delete_element, optional allowedDeletionIds lists the complete explicitly approved exact cascade including the root (1–512 IDs); one standalone atomic plan, explicit revision and exact approval required. Native deletion and post-commit change audit must match or the transaction group rolls back. Expiry is returned by the native plan.',planInput,async(args,signal)=>{args={...args,operations:args.operations.map(applyFamilyNameDefault)};const checked=inspectPlanStepReferences(args.operations,{executionMode:args.executionMode,project:true});validateOperations(checked.operations,{mepRouteGate:args.mepRouteGate}); const created=await callRevit('revit.plan.create',args,signal); return {...created,impactPreview:buildImpactPreviewPayload(created,args.operations)};});
register('revit.plan.get','Get status of an existing plan, especially after a timeout. Committed plans return their receipt; pending plans never write.',{planId:z.string().min(1)},(args,signal)=>callRevit('revit.plan.get',args,signal));
async function commitWithIdempotency(method,args,signal){
  const key=typeof args?.planId==='string' && /^[a-f0-9]{32}$/.test(args.planId)
    ? `commit:${method}:${args.planId}` : null;
  if(!key) return executionAuthorization.commit(method,args,signal);

  const claimed=idempotencyLedger.claim(key,{method,payload:args,planId:args.planId});
  if(claimed.action==='replay'){
    return {...(claimed.receipt??{}),idempotency:{replayed:true,key:claimed.key,outcome:claimed.outcome,completedAtUtc:claimed.completedAtUtc}};
  }
  if(claimed.action==='in_doubt' || claimed.action==='reject'){
    throw Object.assign(new Error(claimed.message),{code:claimed.code,details:claimed});
  }
  try {
    const committed=await executionAuthorization.commit(method,args,signal);
    idempotencyLedger.complete(key,{outcome:'committed',receipt:committed});
    return committed;
  } catch (error) {
    try {
      const outcome=classifyCommitErrorOutcome(error);
      if(outcome==='in_doubt') idempotencyLedger.leaveInDoubt(key);
      else if(outcome==='rolled_back') idempotencyLedger.complete(key,{outcome:'rolled_back',errorCode:error?.code ?? 'rolled_back'});
      else idempotencyLedger.abortNotStarted(key);
    } catch {
      // Cleanup must never mask the primary rejection error.
    }
    throw error;
  }
}
register('revit.plan.confirm','After explicit user chat approval of the unchanged previewed plan, execute once without any Revit confirmation dialog. For BIM governance operations and strict cascade deletion pass approvedPlanId equal to planId after exact chat approval. One transaction group, no automatic save.',{planId:z.string().min(1),approvedPlanId:z.string().regex(/^[a-f0-9]{32}$/).optional()},(args,signal)=>commitWithIdempotency('revit.plan.confirm',args,signal),{readOnly:false});
register('revit.plan.cancel','Cancel a pending preview. A committed plan cannot be cancelled; use Revit Undo instead.',{planId:z.string().min(1)},(args,signal)=>callRevit('revit.plan.cancel',args,signal));
register('revit.workflow.run','Run a registered read-only audit/verification or create a preview only from the controlled legacy-to-Revit-2027 workflow registry. The audit workflow pins the reviewed identity/revision and rejects project, revision, path or saved-state changes during reads. For pump_room.build/route/connect use planningMode=explicit when the user supplied all key constraints; use planningMode=ask when intent is ambiguous; use planningMode=assisted only when the user allows inference and provides assumptions. Ask mode returns questions and creates no plan. Assisted mode returns a candidate preview with assumptions and still requires chat approval.',{...modeKickoffFields,name:z.string().min(1),summary:z.string().optional(),documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),planningMode:z.enum(['explicit','ask','assisted']).optional(),assumptions:z.array(z.string().min(1)).max(50).optional(),input:obj.optional()},async(args,signal)=>{
  const workflow=assertWorkflowEnabled(args.name);
  if(args.planningMode && !workflow.planningModes.includes(args.planningMode)) throw new Error('Planning mode '+args.planningMode+' is not supported by workflow '+args.name+'.');
  if(args.name==='families.text_notes')return runFamilyTextWorkflow(args,modelingCall(args),signal);
  if(args.name==='families.external_audit')return runExternalFamilyMetadataWorkflow(args,modelingCall(args),signal);
  if(pumpReadOnlyWorkflowIds.includes(args.name))return runPumpReadOnlyWorkflow(args,modelingCall(args),signal);
  if(diagnosticsWorkflowIds.includes(args.name))return runDiagnosticsWorkflow(args,modelingCall(args),signal);
  if(pumpWorkflowIds.includes(args.name))return previewPumpWorkflow(args,modelingCall(args),signal);
  if(args.name==='openings.create')return previewOpeningsWorkflow(args,modelingCall(args),signal);
  if(args.name==='architecture.stairs')return previewStairWorkflow(args,modelingCall(args),signal);
  if(CANDIDATE_WORKFLOWS.includes(args.name))return previewCandidateImport(args,modelingCall(args),signal);
  if(args.name==='imports.cad_preflight')return runCadPreflight(args.input||{},signal);
  if(args.name==='audit')return runModelAuditWorkflow(args,modelingCall(args),signal);
  if(['electrical.audit','audit.electrical'].includes(args.name))return runElectricalAuditWorkflow(args,modelingCall(args),signal);
  if(args.name==='families.load')return previewFamilyLoads(args,modelingCall(args),signal);
  if(args.name==='imports.parameter_table') {
    return previewParameterImport({documentIdentity:args.documentIdentity,expectedRevision:args.expectedRevision,summary:args.summary,planningMode:args.planningMode,assumptions:args.assumptions,input:args.input||{}},modelingCall(args),signal);
  }
  if(args.name==='verification.saved') {
    const input=savedVerificationInputSchema.parse(args.input||{});
    if(input.documentIdentity && input.documentIdentity!==args.documentIdentity) throw new Error('Conflicting workflow and saved-state document identities.');
    if(input.expectedRevision!==undefined && args.expectedRevision!==undefined && input.expectedRevision!==args.expectedRevision) throw new Error('Conflicting workflow and saved-state revisions.');
    return verifySaved({...input,documentIdentity:args.documentIdentity,expectedRevision:args.expectedRevision??input.expectedRevision},modelingCall(args),signal);
  }
  if(args.name==='families.audit') {
    const input=familyAuditSchema.parse(args.input||{});
    if(input.documentIdentity && input.documentIdentity!==args.documentIdentity) throw new Error('Conflicting workflow and audit document identities.');
    if(input.expectedRevision!==undefined && args.expectedRevision!==undefined && input.expectedRevision!==args.expectedRevision) throw new Error('Conflicting workflow and audit revisions.');
    return auditFamilies({...input,documentIdentity:args.documentIdentity,expectedRevision:args.expectedRevision??input.expectedRevision},modelingCall(args),signal);
  }
  return previewRegisteredWriteWorkflow(args,workflow,modelingCall(args),signal);
});
register('revit.import.preview','Read CSV/TSV/XLSX/JSON parameter tables with explicit field mapping. DWG uses active AutoCAD read-only or extracted JSON. Images use assistant-reviewed candidates. Drawing/image results are candidates only, never directly committed.',{...modeKickoffFields,format:z.enum(['json','csv','tsv','xlsx','dwg','image']).optional(),filePath:z.string().optional(),sheetName:z.string().optional(),rows:z.array(obj).optional(),mapping:z.record(z.string(),z.string()).optional(),defaults:obj.optional(),calibration:obj.optional(),layerMapping:z.record(z.string(),obj).optional(),candidates:z.array(obj).max(10000).optional(),documentIdentity:z.string().min(1),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),summary:z.string().optional()},async(args,signal)=>{
  const extension=args.filePath?path.extname(args.filePath).toLowerCase():null;
  const format=args.format==='dwg'||extension==='.dwg'||extension==='.json'&&(args.calibration!==undefined||args.layerMapping!==undefined)?'dwg':args.format==='image'||['.png','.jpg','.jpeg','.webp'].includes(extension)?'image':null;
  if(format&&['rows','mapping','defaults','sheetName'].some(key=>args[key]!==undefined))throw new Error('Drawing/image previews do not accept table rows, field mappings, defaults or sheet names; use the reviewed candidate layer mapping workflow.');
  if(format)return previewCandidateImport({name:format==='image'?'imports.image_candidate':'imports.dwg_candidate',planningMode:'explicit',documentIdentity:args.documentIdentity,expectedRevision:args.expectedRevision,input:{...Object.fromEntries(['filePath','candidates','calibration','layerMapping'].filter(key=>args[key]!==undefined).map(key=>[key,args[key]])),format}},modelingCall(args),signal);
  const input=Object.fromEntries(['format','filePath','sheetName','rows','mapping','defaults']
    .filter(key=>args[key]!==undefined).map(key=>[key,args[key]]));
  return previewParameterImport({
    documentIdentity:args.documentIdentity,
    expectedRevision:args.expectedRevision,
    summary:args.summary,
    planningMode:'explicit',
    input
  },modelingCall(args),signal);
});
register('revit.import.commit','After explicit user chat approval, commit a previously validated table-import plan without any Revit confirmation dialog. DWG/image candidates must first be reviewed through plan.create.',{planId:z.string().min(1),approvedPlanId:z.string().regex(/^[a-f0-9]{32}$/).optional()},(args,signal)=>commitWithIdempotency('revit.import.commit',args,signal),{readOnly:false});
register('revit.electrical.audit','Read-only bounded circuit, terminal member, native panel relation and parameter evidence. Pins the reviewed document/revision and freezes native UI-thread data. Unknown, known-null and truncated evidence remain distinct; no repairs, capacity guesses, model writes or compliance certification.',electricalAuditSchema,(args,signal)=>auditElectrical(args,callRevit,signal));
register('revit.audit.run','Read-only model warning, electrical mark, tri-state equipment-port audit (connected, unconnected, unknown), and architectural geometry self-audit (wall-floor/roof vertical gaps, stairs/railings exceeding roof, wall-column endpoint gaps, floating hosted door/window walls, opening-column/perpendicular-wall collisions, isolated short wall stubs, close parallel double-wall corridor boxes, undersized stair runs, missing doors/parapets/site ground, and steel-template-family mismatch on concrete columns/beams). Commercial screening includes structural floor flags, facade walls and columns, curtain mullions, standalone guardrails, wide single-leaf doors, material appearance and room/foundation inventory when supported by the loaded DLL. Does not certify compliance. includeBimHealth adds explainable health, family complexity proxies and Top N view-owned/visible line diagnostics. deepSteelGeometry opts into a deeper bounded native solid scan; truncated and unknown evidence never means pass. auditScope defaults to full. overview reads counts and warnings, architecture adds building geometry, completeness reads only the CAD completeness snapshot. Check auditCoverage for skipped sections.',{
  ...documentPinFields,includeBimHealth:z.boolean().optional(),bimHealthTopN:z.number().int().min(1).max(100).optional(),
  completenessOptions:nativeCompletenessOptionsSchema.optional(),deepSteelGeometry:z.boolean().optional(),
  auditScope:z.enum(['full','overview','architecture','completeness']).optional()
},(args,signal)=>callRevit('revit.audit.run',args,signal,{requiredFeatures:args.deepSteelGeometry?['steel-geometry-audit-v1']:[]}));
register('revit.flow.diagnose','Read-only PipingSystem flow-direction diagnostic. Reads current system members, base connector, connector direction/flow when supported, and calculated flow errors; never modifies or saves the model.',{documentIdentity:z.string().min(1),expectedRevision:z.number().int().nonnegative().optional(),systemId:z.number().int().positive()},(args,signal)=>callRevit('revit.flow.diagnose',args,signal));
register('revit.collision.check','Read-only collision and conservative clearance-candidate audit. Include OST_GenericModel and/or OST_StructConnections explicitly in candidateCategories to check those categories; the default scan remains unchanged. Target group and explicit exclusions are not external candidates. Exact solid intersections, expanded bounding-box candidates, and unknown geometry are separate; no code compliance or exact-distance certification, no model modification or save.',collisionInputSchema,(args,signal)=>callRevit('revit.collision.check',args,signal,{requiredFeatures:collisionRequiredFeatures(args)}));
server.registerResource('modeling-mode','revit-custom://modeling-mode',{mimeType:'text/markdown'},async uri=>({contents:[{uri:uri.href,text:"## 开工前选择建模模式\n\n每次独立建模任务先通过 `revit_context_get` 读取活动文档、修订及 `modelingMode`，然后显式问操作者本次沿用快速出模还是切换精细建模。读到 fast 并不等于同意开工，原有项目执行授权不替代选模式。用户在聊天中明确确认后，Agent 调用开工接口，用用户选择、任务范围和刚读取的文档/修订同步模式并领取开工凭证。面板仅显示和点选模式，点选立即保存，不设二次确认按钮。若用户先在面板换模式，Agent 重新读取上下文。非本次模型、过期凭证、模式变化、拒绝或无回应均不得开工。开工确认不替代具体写入计划的审批。只读盘点可先行。\n\n- **快速出模（默认）**：明确尺寸标注优先于 CAD 图元量测，次要缺省可采用有依据的常规构造；一类样板通过后连续批量推进。逐项记录《自动裁决与假设清单》，包括来源、影响与回读。轴网、标高与主体定位继续执行 0.1 / 1 mm 原门槛及零新增警告：修复真实硬碰撞、悬空脱节和图纸明确的核心次构件漏项；不得以回缩端头伪造无碰撞。可登记的豁免仅限原族固有偏差、无实体原族或完全缺图，不得把未知或真实碰撞写成通过。\n- **精细建模**：在文字和图元冲突、原族偏差、缺省参数、样板完成时分别提交证据与建议，经操作者逐项书面确认再继续。\n\n模式仅影响协作节奏，不降低几何容差、不授权覆盖任何文件、不授权绕过模型审批。\n"+modelingModeGuide}]}));
server.registerResource('safety','revit-custom://safety',{mimeType:'text/plain'},async uri=>({contents:[{uri:uri.href,text:executionAuthorization.instructions('Official Autodesk MCP must use the Read profile. Model modifications are allowed only through this custom add-in. Preview is non-mutating, current project identity/revision must match, require explicit user chat approval of the reviewed plan, no Revit confirmation dialog and no repeated prompt for the same approved plan, unknown types/units/hosts are errors, ordinary model plans perform no automatic save, no arbitrary C# tool, localhost with token. The separate local-test-copy lifecycle is an explicit approved exception for one registered test copy: preview, verified backup, single save/exit/open phases and external process supervision. Its read tools do not advance actions; uncertain save/open results, dialogs or timeouts stop subsequent automation without retries or forced termination. A failed or disconnected request must not be recreated blindly; query revit.plan.get. Undoing a commit does not reset its idempotency receipt: create a new reviewed plan to redo. Ordinary transaction warnings are returned to chat; errors roll back. The trusted assistant/client must verify the human chat approval because the Revit backend cannot read the conversation. Primary createdElementIds/changedElementIds describe operation results only, not complete native model changes. Review nativeChanges when present: extra ids, unknown/unreported modifications, deletions and truncation. Absent nativeChanges means unknown evidence, not no side effects; captureComplete does not certify net model differences or harmlessness. Failed stair execution may report rollbackStatus and cleanupEvidence instead of rolledBack. Cancel returning is not verified model restoration. A scope-commit-returned-unverified result requires native inspection; never automatically retry or recreate it.')}]}));
server.registerResource('operation-guide','revit-custom://operation-guide',{mimeType:'application/json'},async uri=>({contents:[{uri:uri.href,text:JSON.stringify({
  notes:['tee uses first/second as the main run and third as the branch; cross uses first/second and third/fourth as ordered pairs. No endpoint reordering is inferred. Each endpoint needs its own exact selection. allowUnassignedEquipmentPort is an explicit connect_elements-only boolean for existing inspected MechanicalEquipment and Pipe owners; unknown native reads are refused, actual assignment and reciprocal connection are rechecked. Both new branches require their loaded feature and are not yet real-model accepted.','Every create may have id for later @references. IDs must be taken from the current context, not hardcoded from a different RVT.','CAD-true family selection: never substitute default template steel families (e.g. UC-普通柱-柱, 热轧H型钢, M_W-Wide Flange) for reinforced-concrete columns/beams (KZ/KL/JL/L) specified in CAD drawings. Check revit_context_get first; if true rectangular concrete families (混凝土-矩形-柱 / 混凝土-矩形梁) are absent, load matching native .rfa families via load_family before creating structural elements, and verify architectureGeometryAudit.structuralFamilyMismatchTotalCount === 0 via revit_audit_run.','levelId or exact level is required for geometry placements. Coordinates in mm with absolute Z.','Parameters use BIP:ENUM or an unambiguous localized name. Double values require explicit unit objects. Annotation create_tag/create_dimension reject unknown top-level fields; optional type IDs must be positive IDs or prior references. Dimension references require 2..128 distinct nonblank native stable-reference strings, each at most 4096 characters; they are not normalized or repaired. Existing Grid inspect snapshots can expose a round-tripped local datum reference and its bounded model line; this does not certify visibility or dimension suitability. Dimensions verify native identity/type/view, reference membership and supporting line before and after commit; measurement and layout are separate.','Hosted families need an explicit host. Inspected WorkPlaneBased lighting fixtures may use placementMode=legacyPoint to preserve the old XYZ-only overload; no level/host association is promised. legacyPoint may not be combined with a host. Wall-face placement needs hostElementId, hostSide=interior|exterior and reviewed projection tolerance.','Connections require exactly one reviewed ConnectorId or Connector criteria on each side. Criteria require domain, shape, full project XYZ in mm and toleranceMm; unique native matching is repeated at execution. For newly created pipe/duct references use criteria, never predicted port IDs. Inspect connector orientation, diameters and system classification first.','For lighting views, read revit.view.get on an explicit working reference and use configure_view or newView.referenceViewId. Copy only reviewed settings to same-level/type untemplated views; nonrectangular/split crops or differing frames are errors. Source/model elements are never changed.','For an explicit local crop, configure_view may include cropBounds:{min:{xMm,yMm},max:{xMm,yMm}} and settings must include crop. Bounds use project XY in mm, no Z/rotation/unknown fields; widths and heights are at least 1 mm. Only project-aligned rectangular FloorPlan targets are supported. This activates target crop and hides its border, preserves native Z and never copies or changes the reference crop. Older plugins reject this feature before planning.'],
  stagedModuleNotes:{structure:'structure.build supports staged beams, isolatedFoundations and wallFoundations; read the exact loaded feature before preview. All IDs below are examples, not current project objects.',reinforcement:'structure.reinforcement supports explicit rebarSets/stirrups with controlled-rebar-creation; supported shape/layout slices are not universal reinforcement design.',ceilings:'architecture.ceilings requires controlled-ceiling-creation, an existing CeilingType/Level and one explicit absolute-XYZ polygon. These new modules remain natively unaccepted until checked in the target document.',annotations:'documentation.annotations requires controlled-2d-annotations, an existing graphical viewId (within 1 mm of view plane), explicit TextNoteType or Projection OST_Lines GraphicsStyle IDs, and no same-plan type/view mutation.',electricalRuns:'mep.electrical_runs requires controlled-electrical-runs, existing CableTrayType/ConduitType and Level IDs, and explicit widthMm/heightMm or diameterMm.'},
  examples:[
    {operationType:'create_family_instance',id:'light1',symbolId:123,levelId:311,xMm:3000,yMm:4000,zMm:3000,mark:'L01'},
    {operationType:'duplicate_type',id:'panelType',sourceTypeId:125,name:'LB101-AI-380V',parameters:{'极数':3,'配电盘电压':{value:380,unit:'V'}}},
    {operationType:'create_family_instance',id:'panel1',symbolId:'@panelType',hostElementId:456,levelId:311,xMm:6000,yMm:4000,zMm:1400,mark:'AL1-AI'},
    {operationType:'create_circuit',id:'circuit1',elementIds:['@light1'],panelId:'@panel1',name:'照明回路'},
    {operationType:'create_view_plan',id:'view1',viewFamilyTypeId:128,levelId:311,name:'AI_照明平面',scale:100},
    {operationType:'configure_view',viewId:'@view1',referenceViewId:135,settings:['viewRange','crop','discipline','lightingCategories'],discipline:'Electrical'},
    {operationType:'configure_view',viewId:136,referenceViewId:135,settings:['viewRange','crop','discipline','detailLevel'],discipline:'Mechanical',cropBounds:{min:{xMm:32000,yMm:16000},max:{xMm:38000,yMm:22000}}},
    {operationType:'create_wire',firstElementId:'@panel1',secondElementId:'@light1',viewId:'@view1',wireTypeId:129},
    {operationType:'create_wall',id:'wall1',wallTypeId:130,levelId:311,topLevelId:312,topOffsetMm:0,locationLine:'FinishFaceExterior',start:{xMm:0,yMm:0,zMm:0},end:{xMm:6000,yMm:0,zMm:0},disallowJoinStart:false,disallowJoinEnd:false,joinTypeEnd:'miter'},
    {operationType:'create_wall',id:'slopedWall1',wallTypeId:130,levelId:311,profile:[{xMm:0,yMm:0,zMm:0},{xMm:6000,yMm:0,zMm:0},{xMm:6000,yMm:0,zMm:1500},{xMm:0,yMm:0,zMm:4500}],disallowJoin:true},
    {operationType:'create_railing',id:'rail1',railingTypeId:160,levelId:311,offsetMm:400,path:[{xMm:0,yMm:0},{xMm:6000,yMm:0}]},
    {operationType:'configure_curtain_wall_type',wallTypeId:161,verticalGridLayout:'fixed_distance',verticalGridSpacingMm:1500,horizontalGridLayout:'fixed_distance',horizontalGridSpacingMm:2400,verticalInteriorMullionTypeId:162,horizontalInteriorMullionTypeId:162,curtainPanelTypeId:163,automaticallyEmbed:true},
    {operationType:'configure_railing_type',railingTypeId:160,topRailHeightMm:1100,useTopRail:true,topRailTransitions:'simple',topRailMaterialId:154,isolateSubTypes:true},
    {operationType:'join_geometry',firstElementId:'@wall1',secondElementId:140,action:'join',ignoreAlreadyJoined:true},
    {operationType:'create_floor',floorTypeId:131,levelId:311,structural:true,offsetMm:0,boundary:[{xMm:0,yMm:0},{xMm:6000,yMm:0},{xMm:6000,yMm:4000},{xMm:0,yMm:4000}],innerLoops:[[{xMm:1500,yMm:1000},{xMm:3000,yMm:1000},{xMm:3000,yMm:2500},{xMm:1500,yMm:2500}]]},
    {operationType:'create_structural_beam',symbolId:145,levelId:311,start:{xMm:0,yMm:0,zMm:4000},end:{xMm:4000,yMm:0,zMm:4500},rotationDegrees:0,disallowJoin:true},
    {operationType:'create_isolated_foundation',symbolId:146,levelId:311,point:{xMm:0,yMm:0,zMm:-500},rotationDegrees:0},
    {operationType:'create_wall_foundation',hostElementId:147,foundationTypeId:148},
    {operationType:'create_rebar_set',hostElementId:149,barTypeId:150,start:{xMm:0,yMm:0,zMm:200},end:{xMm:2000,yMm:0,zMm:200},normal:{x:0,y:1,z:0},allowNewShape:false,layout:{rule:'Single'}},
    {operationType:'create_rebar_stirrup',hostElementId:149,barTypeId:150,shapeId:151,origin:{xMm:0,yMm:0,zMm:200},xDirection:{x:1,y:0,z:0},yDirection:{x:0,y:1,z:0},layout:{rule:'Single'}},
    {operationType:'create_ceiling',ceilingTypeId:152,levelId:311,boundary:[{xMm:0,yMm:0,zMm:3000},{xMm:4000,yMm:0,zMm:3000},{xMm:4000,yMm:3000,zMm:3000},{xMm:0,yMm:3000,zMm:3000}]},
    {operationType:'create_footprint_roof',roofTypeId:153,levelId:311,boundary:[{xMm:0,yMm:0,zMm:4000},{xMm:4000,yMm:0,zMm:4000},{xMm:4000,yMm:3000,zMm:4000},{xMm:0,yMm:3000,zMm:4000}],edgeSlopes:[0.5,0,0.5,0]},
    {operationType:'create_material',name:'Example concrete shade',materialClass:'Concrete',color:{red:130,green:140,blue:150},transparency:0,syncAppearanceAsset:true},
    {operationType:'duplicate_material',sourceMaterialId:154,name:'Example material copy',color:{red:90,green:95,blue:100},syncAppearanceAsset:true},
    {operationType:'assign_material',elementId:155,materialId:154,parameter:'BIP:STRUCTURAL_MATERIAL_PARAM'},
    {operationType:'set_compound_layer_material',typeId:130,layerIndex:0,materialId:154},
    {operationType:'set_compound_layer_width',typeId:130,layerIndex:0,widthMm:250},
    {operationType:'set_compound_layers',typeId:130,layers:[{function:'Finish1',widthMm:30,materialId:154,isCore:false},{function:'Structure',widthMm:200,materialId:154,isCore:true}]},
    {operationType:'set_material_appearance',materialId:154,color:{red:184,green:92,blue:56},transparency:0,syncAppearanceAsset:true},
    {operationType:'paint_face',elementId:155,action:'paint',faceFilter:'exterior',materialId:154},
    {operationType:'move_elements',elementIds:[155],translation:{xMm:500,yMm:0,zMm:0}},
    {operationType:'rotate_elements',elementIds:[155],origin:{xMm:1000,yMm:1000,zMm:0},angleDegrees:90},
    {operationType:'copy_elements',elementIds:[155],translation:{xMm:0,yMm:3000,zMm:0}},
    {operationType:'mirror_elements',elementIds:[155],planeOrigin:{xMm:5000,yMm:0,zMm:0},planeNormal:{x:1,y:0,z:0},copy:true},
    {operationType:'create_direct_shape',category:'OST_GenericModel',name:'CustomExtrusion',boundary:[{xMm:0,yMm:0,zMm:0},{xMm:2000,yMm:0,zMm:0},{xMm:2000,yMm:1000,zMm:0},{xMm:0,yMm:1000,zMm:0}],extrusionDepthMm:300,materialId:154},
    {operationType:'edit_slab_shape',elementId:160,points:[{xMm:0,yMm:0,zMm:0},{xMm:6000,yMm:0,zMm:-300}]},
    {operationType:'create_toposolid',toposolidTypeId:161,levelId:311,boundary:[{xMm:0,yMm:0},{xMm:20000,yMm:0},{xMm:20000,yMm:20000},{xMm:0,yMm:20000}],points:[{xMm:10000,yMm:10000,zMm:-600}]},
    {operationType:'create_room_separation',viewId:135,path:[{xMm:0,yMm:0},{xMm:6000,yMm:0}]},
    {operationType:'create_model_line',start:{xMm:0,yMm:0,zMm:0},end:{xMm:5000,yMm:0,zMm:3000}},
    {operationType:'create_filled_region',viewId:135,filledRegionTypeId:162,boundary:[{xMm:0,yMm:0},{xMm:4000,yMm:0},{xMm:4000,yMm:3000},{xMm:0,yMm:3000}]},
    {operationType:'create_view_3d',name:'AI_SE_Zoom',perspective:false,displayStyle:'ShadingWithEdges',sectionBox:{min:{xMm:40000,yMm:-2000,zMm:-1000},max:{xMm:67000,yMm:12000,zMm:13000}}},
    {operationType:'create_view_section',name:'AI_Sec_SE',start:{xMm:42000,yMm:2000},end:{xMm:66000,yMm:2000},minZMm:-1000,maxZMm:13000,depthMm:6000,scale:100},
    {operationType:'set_view_display',viewId:135,displayStyle:'ShadingWithEdges',detailLevel:'Fine'},
    {operationType:'create_text_note',viewId:135,textTypeId:156,text:'Check pump clearance',point:{xMm:1000,yMm:2000,zMm:0},widthMm:150,rotationDegrees:0},
    {operationType:'create_detail_line',viewId:135,start:{xMm:0,yMm:0,zMm:0},end:{xMm:1000,yMm:0,zMm:0},lineStyleId:157},
    {operationType:'create_cable_tray',cableTrayTypeId:158,levelId:311,start:{xMm:0,yMm:0,zMm:3200},end:{xMm:4000,yMm:0,zMm:3200},widthMm:300,heightMm:100},
    {operationType:'create_conduit',conduitTypeId:159,levelId:311,start:{xMm:0,yMm:500,zMm:3000},end:{xMm:0,yMm:3500,zMm:3000},diameterMm:25},
    {operationType:'create_pipe',id:'pipe1',pipeTypeId:132,systemTypeId:133,levelId:311,start:{xMm:0,yMm:0,zMm:1000},end:{xMm:4000,yMm:0,zMm:1000},diameterMm:100},
    {operationType:'connect_elements',firstElementId:140,firstConnectorId:3,secondElementId:'@pipe1',secondConnector:{domain:'DomainPiping',shape:'Round',point:{xMm:0,yMm:0,zMm:1000},toleranceMm:1}},
    {operationType:'create_fitting',fittingType:'tee',firstElementId:141,firstConnectorId:0,secondElementId:142,secondConnectorId:1,thirdElementId:143,thirdConnectorId:0},
    {operationType:'create_fitting',fittingType:'cross',firstElementId:141,firstConnectorId:0,secondElementId:142,secondConnectorId:1,thirdElementId:143,thirdConnectorId:0,fourthElementId:144,fourthConnectorId:1},
    {operationType:'create_schedule',id:'schedule1',category:'OST_LightingFixtures',name:'AI 灯具表',fields:['族与类型','标记']},
    {operationType:'create_sheet',id:'sheet1',titleBlockId:134,number:'AI-E101',name:'AI 一层照明'},
    {operationType:'place_viewport',viewId:'@view1',sheetId:'@sheet1',xMm:420,yMm:280,zMm:0}
  ]},null,2)}]}));
server.registerResource('cad-preflight-guide','revit-custom://cad-preflight-guide',{mimeType:'application/json'},async uri=>({contents:[{uri:uri.href,text:JSON.stringify(CAD_PREFLIGHT_GUIDE,null,2)}]}));
const {penetrationDeliveryFields,createPenetrationDelivery}=await import('./penetration-delivery.mjs');
register('revit.delivery.penetrations','登记穿越专图与明细。深化协调下按当前版次核对原生套管中心；不改模型或开洞。',penetrationDeliveryFields,(args,signal)=>createPenetrationDelivery(args,callRevit,signal));
const {corridorSectionFields,planCorridorSections}=await import('./drawing-050.mjs');
register('revit.drawing.coordination_sections_plan','Read-only deep-coordination planning for native 1:20 or 1:30 section views with reviewed Revit geometry.',corridorSectionFields,(args,signal)=>planCorridorSections(args,callRevit,signal));
const {coordinationSheetIndexFields,planCoordinationSheetIndex}=await import('./drawing-050.mjs');
register('revit.drawing.coordination_sheet_index_plan','Plan a reserved A1 sheet index from current native sheet bounds and real drawing numbers. Deep coordination, no write.',coordinationSheetIndexFields,(args,signal)=>planCoordinationSheetIndex(args,callRevit,signal));
const {cadModelReviewSchema,runCadModelReview}=await import('./cad-model-review.mjs');
register('revit.cad.model_review','Read-only CAD vs Revit concrete quantity, level, material and geometry review. Reports beam and column matches, direct vs inferred sections, conflicting labels, unpaired items and coverage. Set deepSteelGeometry=true for an extended native endpoint scan. Use outputDir under exports for complete Markdown, JSON and Excel evidence. Interactive lists are sampled. Never creates a plan, modifies, or saves the model.',cadModelReviewSchema,(args,signal)=>runCadModelReview(args,callRevit,signal),{readOnly:true,destructive:false,idempotent:false});
register('revit.repair_memory','Host-resident failure memory and quarantine gate. List, query advice, observe failures, record remedies, or quarantine/release repeating failure call shapes without touching Revit.',repairMemoryInputShape,args=>repairMemoryStore.handle(args),{readOnly:false,destructive:false,idempotent:false});
register('revit.template_kit','Host-resident self-describing Revit template kit manifest tool (revit-auto.template-kit/1). Load, validate, search by mm dimensions, or build a template catalog offline without querying Revit.',templateKitInputShape,args=>handleTemplateKit(args),{readOnly:true,destructive:false,idempotent:true});
const documentBatchModelSchema=z.object({
  filePath:z.string().min(1).max(500),
  detach:z.boolean().optional(),
  expectedVersion:z.string().min(4).max(40).optional(),
  reads:z.array(z.enum(['document_info','counts','warnings','health_summary'])).min(1).max(4).optional(),
  close:z.literal('discard').optional()
}).strict();
register('revit.document.batch','Read-only closed-document batch inspection for 1..100 local .rvt files. Opens workshared copies detached by default, never touches already-open documents, never saves, and always closes opened copies.',{models:z.array(documentBatchModelSchema).min(1).max(100),dryRun:z.boolean().optional(),uiBudgetMs:z.number().int().min(1000).max(600000).optional()},(args,signal)=>callRevit('revit.document.batch',args,signal,{requiredFeatures:['document-batch-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.export.mesh_json','Export triangulated model geometry in meters with elementId/uniqueId provenance to a new local JSON file without modifying the Revit model.',{outputPath:z.string().min(1).max(500),categories:z.array(z.string().min(1).max(120)).max(100).optional(),skipDirectShape:z.boolean().optional(),...documentPinFields},(args,signal)=>callRevit('revit.export.mesh_json',args,signal,{requiredFeatures:['horizun-inspired-ops-v1']}),{readOnly:true,destructive:false,idempotent:false});
register('revit.family.inspect','Read-only inspection of a loadable Revit family internal parameters, formulas, types, and subcategories without modifying the model.',{familyId:z.number().int().positive(),...documentPinFields},(args,signal)=>callRevit('revit.family.inspect',args,signal,{requiredFeatures:['family-edit-and-reload-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.bcf.exchange','Read or write buildingSMART BCF 2.1/3.0 (.bcf/.bcfzip) coordination issue archives offline, or export revit_collision_check findings directly to BCF.',bcfExchangeInputShape,args=>handleBcfExchange(args),{readOnly:false,destructive:false,idempotent:false});
register('revit.federation.audit','Read-only federated model alignment audit comparing host Project Base Point, Survey Point, True North, levels, and grids against all loaded RVT links.',{toleranceMm:z.number().finite().min(0.1).max(1000).optional(),...documentPinFields},(args,signal)=>callRevit('revit.federation.audit',args,signal,{requiredFeatures:['federation-and-coord-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.audit.support_access','Read-only structural support connectivity (unsupported beam ends, rooms without floor) and accessibility audit (door clear width).',{minDoorClearWidthMm:z.number().finite().positive().max(5000).optional(),maxRampSlopeRatio:z.number().finite().positive().max(1).optional(),minHeadroomMm:z.number().finite().positive().max(10000).optional(),...documentPinFields},(args,signal)=>callRevit('revit.audit.support_access',args,signal,{requiredFeatures:['federation-and-coord-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.deliver.ifc','One-stop IFC delivery audit combining Pset/InventoryCode coverage, georeference checks, and buildingSMART IDS validation into one auditable receipt.',deliverIfcInputShape,(args,signal)=>runDeliverIfc(args,signal),{readOnly:true,destructive:false,idempotent:true});
register('revit.ifc.to_bim_plan','Offline IFC STEP geometry extractor for walls, columns, beams, slabs, doors, windows, and storeys in millimeter coordinates ready for revit_plan_create mapping.',ifcToBimInputShape,args=>buildIfcToBimPlan(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.mep.fixture_connect_plan','Read-only plumbing/MEP fixture branch routing planner with optional P-trap drop, gravity slope, headroom check, and candidate create_pipe operations.',mepFixtureConnectInputShape,args=>planMepFixtureConnections(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.rebar.plan','Read-only structural beam/column rebar layout planner computing reinforcement ratio, clear spacing checks, steel tonnage, and create_rebar_set/stirrup candidate operations.',rebarPlanInputShape,args=>planStructuralRebar(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.rebar.audit','Read-only native Revit rebar audit checking missing hosts, minimum clear spacing, concrete cover, and total estimated rebar weight.',{minCoverMm:z.number().finite().min(5).max(200).optional(),minClearSpacingMm:z.number().finite().min(10).max(200).optional(),...documentPinFields},(args,signal)=>callRevit('revit.rebar.audit',args,signal,{requiredFeatures:['rebar-audit-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.point_cloud.sample','Read-only bounded sampling of points (in mm) from a linked Revit PointCloudInstance inside an optional regionBoxMm.',{pointCloudInstanceId:z.number().int().positive().optional(),averageDistanceMm:z.number().finite().min(5).max(2000).optional(),maxPoints:z.number().int().min(100).max(50000).optional(),regionBoxMm:z.object({min:scenePoint,max:scenePoint}).strict().optional(),...documentPinFields},(args,signal)=>callRevit('revit.point_cloud.sample',args,signal,{requiredFeatures:['point-cloud-sample-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.point_cloud.plan','Offline RANSAC point-cloud segmentation (.ply/.xyz/.pts/.las or sampled pointsMm) detecting walls, slabs, and cylindrical pipes/columns with RMSE confidence.',pointCloudPlanInputShape,args=>planPointCloudToBim(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.landxml.toposolid_plan','Offline LandXML TIN surface parser generating convex-hull boundary, elevation points (mm), and candidate create_toposolid operations.',landXmlToposolidInputShape,args=>planLandXmlToposolid(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.schedule.4d_link','Offline 4D construction schedule linker (MS Project MSPDI XML or CSV) generating ElementId-guarded set_parameter operations by WBS code.',schedule4dLinkInputShape,args=>planSchedule4dLink(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.budget.compare','Offline BOQ vs budget reconciliation flagging quantity variances above threshold, missing items, and extra items. Refuses partial BOQ inputs.',budgetCompareInputShape,args=>compareBudgetAgainstBoq(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.selection.validate_ids','Read-only ElementId/UniqueId revalidation with anti-swap protection: callers without expectedUniqueId receive holderUniqueId (identifies=false) rather than a trusted uniqueId.',{items:z.array(z.object({elementId:z.number().int().positive(),expectedUniqueId:z.string().min(1).max(120).optional(),expectedCategory:z.string().min(1).max(120).optional()}).strict()).min(1).max(500),...documentPinFields},(args,signal)=>callRevit('revit.selection.validate_ids',args,signal,{requiredFeatures:['validate-ids-and-workshared-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.geometry.inspect','Read-only native element relation graph (mode="relations": joined/cut/host/dependents/near) or exact solid measurement (mode="measure": volume m3, area m2, bbox mm, curve endpoints, face normals; unreadable elements named, never 0).',{mode:z.enum(['relations','measure']),elementIds:z.array(z.number().int().positive()).min(1).max(100),nearRadiusMm:z.number().finite().min(0).max(5000).optional(),maxNearPerElement:z.number().int().min(1).max(50).optional(),includeFaceNormals:z.boolean().optional(),...documentPinFields},(args,signal)=>callRevit('revit.geometry.inspect',args,signal,{requiredFeatures:['model-relations-measure-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.geometry.support_top_faces','Read-only exact native horizontal support face coverage for pinned element IDs and target rectangles (mm), with real face loops, holes, native Boolean union/intersection; fail closed on unknown. Geometric evidence only.',{documentIdentity:z.string().trim().min(1).max(200),expectedRevision:z.number().int().nonnegative(),elementIds:z.array(z.number().int().positive()).min(1).max(16),topZMm:z.number().finite().min(-1e8).max(1e8),rectangles:z.array(z.object({minXMm:z.number().finite().min(-1e8).max(1e8),minYMm:z.number().finite().min(-1e8).max(1e8),maxXMm:z.number().finite().min(-1e8).max(1e8),maxYMm:z.number().finite().min(-1e8).max(1e8)}).strict().refine(r=>r.maxXMm-r.minXMm>=2&&r.maxYMm-r.minYMm>=2)).min(1).max(16)},(args,signal)=>callRevit('revit.geometry.support_top_faces',args,signal,{requiredFeatures:['native-support-top-faces-v1']}),{readOnly:true,destructive:false,idempotent:true});
register('revit.gb.code_check','Offline declarative Chinese GB building code check (GB 50096/55031 headroom & daylighting, GB 55019/50016 door clear width & egress screening) with customRules override and strict tri-state pass/fail/not_decidable verdicts.',gbCodeCheckInputShape,args=>evaluateGbCodeCheck(args),{readOnly:true,destructive:false,idempotent:true});
register('revit.excel.table','Zero-COM pure-Node .xlsx reader and guarded writer/appender with automatic dated backups and mandatory post-write readback verification.',excelTableInputShape,args=>handleExcelTable(args,{defaultBackupDir:path.join(profileRuntimeDir,'xlsx-backups')}),{readOnly:false,destructive:false,idempotent:false});
register('revit.model.snapshot_diff','Save/list/compare cross-delivery model snapshots (added/deleted/parameter-modified elements + quality trend) and generate candidate color-override plans without modifying Revit.',modelSnapshotDiffInputShape,args=>handleModelSnapshotDiff(args,{defaultDir:path.join(profileRuntimeDir,'model-snapshots')}),{readOnly:false,destructive:false,idempotent:false});
register('revit.workshared.relinquish','Relinquish current user borrowed worksets and elements without syncing to central. Defaults to dryRun=true rehearsal.',{dryRun:z.boolean().optional(),...documentPinFields},(args,signal)=>callRevit('revit.workshared.relinquish',args,signal,{requiredFeatures:['validate-ids-and-workshared-v1']}),{readOnly:false,destructive:false,idempotent:true});
server.registerResource('tool-contract',new ResourceTemplate('revit-custom://contract/tools/{name}',{list:undefined}),{mimeType:'application/json',description:'Exact full JSON Schema contract for any revit-auto MCP tool on demand.'},async(uri,{name})=>({contents:[{uri:uri.href,mimeType:'application/json',text:JSON.stringify(toolProfiles.describe(String(name)),null,2)}]}));
registerMcpPrompts(server);
registerImpactPreviewApp(server);
registerQaViewerApps(server);
installParentLifetimeGuard();
// The stdio proxy consumes this private metadata before forwarding the result.
// Include implicit pins and failed writes as well as explicit target switches.
toolProfiles.start((exposedName,config,callback)=>server.registerTool(exposedName,config,
  process.env.REVIT_AUTO_HOT_STATE_V1!=='1' ? callback : async (...args)=>{
    const response=await callback(...args);
    return {...response,_meta:{...response._meta,'revit-auto/hotState':{
      target:pinnedRevitIdentity(), partialWrite:partialWriteGate.status().armed,
      local:toolProfileConfig.mode==='local'
    }}};
  }));
await server.connect(new StdioServerTransport());
