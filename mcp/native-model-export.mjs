import {z} from 'zod';

const safeId=z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
const pin={documentIdentity:z.string().trim().min(1).max(200),expectedRevision:z.number().int().min(0).max(Number.MAX_SAFE_INTEGER)};
const dir=z.string().min(1).max(1024).refine(p=>/^[a-z]:[\\/]/i.test(p)&&!p.slice(2).includes(':')&&!p.split(/[\\/]/).some(x=>x==='..'||x==='.'||/[\x00-\x1f]/.test(x)),'Use an absolute local path under the configured export directory.');
export const ifcRequest=z.object({...pin,outputDirectory:dir,fileName:z.string().regex(/^[\p{L}\p{N}_ -]{1,80}\.ifc$/iu),viewId:safeId.optional(),inventoryPset:z.boolean().optional(),inventoryScope:z.literal('allDisciplines').optional(),ifcVersion:z.enum(['IFC2x3CV2','IFC4','IFC4RV','IFC4DTV']).optional(),
 inventoryProbeDigest:z.string().regex(/^[a-f0-9]{64}$/).optional(),inventoryProbeCount:z.number().int().min(1).max(15000).optional(),
 inventoryIncrementIds:z.array(safeId).min(1).max(2000).refine(ids=>new Set(ids).size===ids.length).optional(),
 inventoryProtectedDigest:z.string().regex(/^[a-f0-9]{64}$/).optional()}).strict().superRefine((r,ctx)=>{
 const probe=r.inventoryProbeDigest!==undefined||r.inventoryProbeCount!==undefined;
 const inc=r.inventoryIncrementIds!==undefined||r.inventoryProtectedDigest!==undefined;
 if(r.inventoryScope && (!r.inventoryPset || !r.viewId || r.ifcVersion==='IFC2x3CV2'))
  ctx.addIssue({code:'custom',message:'All-discipline inventory requires a scoped IFC4 Pset.'});
 if(probe&&(!r.inventoryProbeDigest||!r.inventoryProbeCount||r.inventoryPset!==true||r.viewId===undefined)||
    inc&&(!probe||!r.inventoryIncrementIds||!r.inventoryProtectedDigest||r.inventoryIncrementIds.length>=r.inventoryProbeCount))
  ctx.addIssue({code:'custom',message:'Require a scoped rollback probe and exact protected incremental inventory.'});
});
export const dwgRequest=z.object({...pin,outputDirectory:dir,viewId:safeId.optional(),fileNamePrefix:z.string().regex(/^[\p{L}\p{N}_ -]{1,80}$/u).optional(),acadVersion:z.enum(['Default','R2013','R2018']).optional()}).strict();

const failure=(code,message)=>Object.assign(new Error(message),{code});
export const gfcRequest=z.object({
  ...pin, outputPath:dir.refine(s=>/[\\/][^\\/]+\.gfc2?$/i.test(s),'Supply a .gfc or .gfc2 filename.'),
  format:z.enum(['gfc31','gfc20']).optional(),
  scopeMode:z.enum(['all','selectedFloors','selectedElements']).optional(),
  selectedElementIds:z.array(safeId).min(1).max(20000).refine(ids=>new Set(ids).size===ids.length).optional(),
  mappingPath:z.union([z.literal(''),dir.refine(s=>/\.json$/i.test(s))]).optional(),
  checkTopology:z.boolean().optional()
}).strict().superRefine(({scopeMode='all',selectedElementIds,format,outputPath},ctx)=>{
  if(/\.gfc2$/i.test(outputPath)&&format!=='gfc20')
    ctx.addIssue({code:'custom',path:['outputPath'],message:'.gfc2 requires gfc20.'});
  if((scopeMode==='all'&&selectedElementIds)||(scopeMode==='selectedFloors'&&!selectedElementIds))
    ctx.addIssue({code:'custom',message:'Use native Level IDs for selectedFloors and no IDs for all.'});
});

const feature={requiredFeatures:['native-model-export-v1']};
export async function exportNativeModel(format,args,call,signal){
  const ifc=format==='ifc';
  if(!ifc&&format!=='dwg')throw new Error('Unsupported model export format.');
  const {viewId,...request}=(ifc?ifcRequest:dwgRequest).parse(args);
  let selected=viewId;
  if(!ifc&&selected===undefined){
    // Probe the native feature before reading the active view; no fallback to legacy cores.
    const info=await call('revit.bridge.info',{},signal);
    if(!info?.features?.includes('native-model-export-v1'))throw failure('feature_not_loaded','The active Revit core does not expose native model exports.');
    const d=await call('revit.context.get',{},signal);
    if(d.document?.identity!==request.documentIdentity||d.document?.revision!==request.expectedRevision)
      throw failure('document_revision_changed','The active document or revision does not match the request.');
    selected=safeId.parse(d.activeView?.id??d.view?.id);
  }
  const native=await call('revit.export.'+format,{...request,...(ifc?(selected===undefined?{}:{filterViewId:selected}):{viewIds:[selected]})},signal,feature);
  const files=ifc?[native]:native?.files;
  const exactExportRollback=ifc&&request.inventoryPset!==true&&native?.emptyExportRollback===true&&
    native.documentRequestedRevision===request.expectedRevision&&native.documentRevision-1===request.expectedRevision;
  if(native?.documentIdentity!==request.documentIdentity||(native.documentRevision!==request.expectedRevision && !exactExportRollback && !(ifc&&request.inventoryPset===true&&native.inventoryModelStateVerified===true&&native.inventoryRequestedRevision===request.expectedRevision))||
    native.exported!==true||native.saved!==false||typeof native.documentModifiedBefore!=='boolean'||native.documentModifiedBefore!==native.documentModifiedAfter||
    !Array.isArray(files)||!files.length||files.some(f=>!f||typeof f.outputPath!=='string'||!f.outputPath.toLowerCase().endsWith('.'+format)||
      !Number.isSafeInteger(f.bytes)||f.bytes<=0||!(/^[a-f0-9]{64}$/i).test(f.sha256)))
    throw failure('native_model_export_unverified','Native export receipt did not prove artifacts and unchanged model state.');
  return {...native,files:files.map(({outputPath,bytes,sha256})=>({outputPath,bytes,sha256,exists:true})),modelUnchanged:true};
}
