const kinds = new Map([
  [-2008000, 'duct'], [-2008010, 'duct_fitting'], [-2008016, 'duct_accessory'],
  [-2008044, 'pipe'], [-2008049, 'pipe_fitting'], [-2008055, 'pipe_accessory'],
]);
const uid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}-[0-9a-f]{8}$/i;
const positive = x => Number.isFinite(x) && x > 0;
const vector = val => Array.isArray(val) && val.length === 3 && val.every(Number.isFinite);
const dot = (a,b) => a.reduce((sum,n,k)=>sum+n*b[k],0);
const length = a => Math.hypot(...a);
const unit = a => vector(a) && length(a) > 0 ? a.map(n=>n/length(a)) : null;
const delta = (a,b) => a.map((n,j)=>n-b[j]);
const reduceAngle = (a,b) => Math.acos(Math.max(-1, Math.min(1, -dot(a,b)))) * 180 / Math.PI;

export function pieceCode(uniqueId) {
  if (typeof uniqueId !== 'string' || !uid.test(uniqueId)) throw new Error('invalid_fabrication_unique_id');
  return `RA-${uniqueId.toUpperCase()}`;
}

function endProfile(p) {
  if(p.shape==='Round' && positive(p.diameterMm)) return {shape:p.shape,diameterMm:p.diameterMm};
  if(['Rectangular','Oval'].includes(p.shape) && positive(p.widthMm) && positive(p.heightMm))
    return {shape:p.shape,widthMm:p.widthMm,heightMm:p.heightMm};
  return {shape:p.shape??null};
}
function sectionLabel(p) {
  return p.diameterMm!=null ? `DN${p.diameterMm}` : p.widthMm!=null ? `${p.widthMm}x${p.heightMm}` : null;
}
function flangeEvidence(label) {
  return /\u6cd5\u5170|flang(?:e|ed)\b/i.test(label) && !/\u65e0\u6cd5\u5170|\u975e\u6cd5\u5170|flangeless|non[- ]?flanged/i.test(label)
    ? 'named_flange_confirm_vendor_pattern' : 'unverified';
}

/** Uses Revit model-space geometry, not fabricated stock allowances or guessed HVAC material. */
export function buildFabricationRegister(geometry, topology) {
  if(!Array.isArray(geometry)||!Array.isArray(topology)||geometry.length<1||geometry.length>100||geometry.length!==topology.length)
    throw new Error('invalid_fabrication_scope');
  const byId = new Map(topology.map(x=>[x.summary?.id,x]));
  const codes=new Set(), result=[];
  if(byId.size!==geometry.length) throw new Error('duplicate_or_missing_fabrication_inspection');
  for(const g of geometry){
    const i=byId.get(g.id), kind=kinds.get(g.categoryId);
    if(!kind || !i || i.summary.uniqueId!==g.uniqueId) throw new Error('fabrication_geometry_identity_or_category_mismatch');
    const code=pieceCode(g.uniqueId);
    if(codes.has(code)) throw new Error('duplicate_fabrication_piece_code');
    codes.add(code);
    const ports=(g.connectors??[]).map(p=>{
      const end=(i.connectors??[]).find(x=>x.connectorId===p.id);
      return {portId:p.id,originMm:p.originMm,outward:p.outward,widthAxis:p.widthAxis,profile:endProfile(p),
        connected:end?.connectionStatusSupported===true ? end.connected===true : null,
        peers:end?.peerReferencesSupported===true ? end.peers : null};
    }).sort((a,b)=>a.portId-b.portId);
    const pair=ports.length===2 && ports.every(p=>vector(p.originMm) && unit(p.outward));
    const chord=pair ? delta(ports[1].originMm,ports[0].originMm) : null;
    const faceSpanMm=chord ? length(chord) : null;
    const bendAngleDegrees=pair ? reduceAngle(unit(ports[0].outward),unit(ports[1].outward)) : null;
    const axis=unit(g.axis);
    const straight=Boolean((kind==='duct'||kind==='pipe') && axis && chord && positive(faceSpanMm) &&
      Math.abs(dot(axis,unit(chord)))>=0.999999 && ports.every(p=>Math.abs(dot(axis,unit(p.outward)))>=0.999999) &&
      bendAngleDegrees<0.01 && sectionLabel(ports[0].profile) && sectionLabel(ports[0].profile)===sectionLabel(ports[1].profile));
    const placedLinks=ports.flatMap(p=>(p.peers??[]).map(k=>{
      const match=byId.get(k.elementId);
      const peerEnd=(match?.connectors??[]).find(x=>x.connectorId===k.connectorId);
      const reciprocal=match ? p.connected===true && peerEnd?.connected===true && peerEnd?.peerReferencesSupported===true &&
          peerEnd.peers.some(back=>back.elementId===g.id && back.connectorId===p.portId) : null;
      return {portId:p.portId,peerElementId:k.elementId,peerPortId:k.connectorId,withinScope:!!match,reciprocal};
    }));
    const materials=Array.isArray(g.materialNames)?g.materialNames.filter(n=>typeof n==='string' && n.trim()):[];
    result.push({pieceCode:code,elementId:g.id,uniqueId:g.uniqueId,kind,typeName:g.nativeTypeName??null,
      systemName:i.serviceIdentity?.systemName??null,systemTypeId:i.serviceIdentity?.systemTypeId??null,
      materialNames:[...new Set(materials)],flange:flangeEvidence([g.nativeTypeName,i.summary.familyName,i.summary.name].join(' ')),
      ports,placedLinks,faceSpanMm,bendAngleDegrees,straightCutReferenceMm:straight?faceSpanMm:null,
      massKg:null,massStatus:'manufacturer_geometry_thickness_density_unverified',
      approval:'coordination_reference_not_production_cut_list'});
  }
  return result.sort((a,b)=>a.pieceCode.localeCompare(b.pieceCode));
}

export async function readFabricationRegister({callRevit,documentIdentity,expectedRevision,elementIds},signal) {
  if(typeof documentIdentity!=='string'||!documentIdentity.trim()||
    !Number.isSafeInteger(expectedRevision)||expectedRevision<0||
    !Array.isArray(elementIds)||elementIds.length<1||elementIds.length>100||
    new Set(elementIds).size!==elementIds.length || elementIds.some(n=>!Number.isSafeInteger(n)||n<=0))
    throw new Error('invalid_fabrication_scope_or_pin');
  const pin={documentIdentity,expectedRevision};
  const context=async()=>{
    const res=await callRevit('revit.context.get',{},signal);
    if(res.document?.identity!==documentIdentity||res.document?.revision!==expectedRevision)
      throw new Error('fabrication_document_revision_changed');
    if(res.coordinationMode?.mode!=='coordination') throw new Error('deep_coordination_required');
    return res;
  };
  await context();
  const source=await callRevit('revit.drawing.source',{...pin,elementIds},signal);
  if(source.readOnly!==true) throw new Error('fabrication_source_read_only_unverified');
  const inspect=await callRevit('revit.inspect',{...pin,elementIds,compactMepRead:true},signal);
  await context();
  if(source.elements?.length!==elementIds.length||source.elements.some(x=>!elementIds.includes(x.id)))
    throw new Error('fabrication_geometry_scope_mismatch');
  return {readOnly:true,saved:false,documentIdentity,revision:expectedRevision,components:buildFabricationRegister(source.elements,inspect.items)};
}
