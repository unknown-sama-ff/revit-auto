import {createHash} from 'node:crypto';
import {z} from 'zod';
import {isSupportedIfcOccurrenceClass,readIfcStep} from './ifc-step-reader.mjs';
import {readIdsFile} from './ifc-step-syntax.mjs';
import {parseIdsXml} from './ifc-ids-xml.mjs';

// The XML reader normalizes to the same contract. No arbitrary JS, XPath,
// network resolution or IFC file paths are accepted as constraint operators.
const count = z.number().int().nonnegative().safe();
const hash = z.string().regex(/^[0-9a-f]{64}$/u);
export const ifcIdsReceiptSchema = z.strictObject({
  schemaVersion:z.literal(1), ifcSha256:hash, idsSha256:hash,
  verdict:z.enum(['pass','fail','partial']),
  specificationCount:count, passedSpecifications:count, failedSpecifications:count,
  partialSpecifications:count, applicableEntities:count, failedEntities:count,
});

const text = z.string().min(1).max(4096);
const scalar = z.union([text,z.number().finite(),z.boolean()]);
const number = z.number().finite().optional();
const restriction = z.strictObject({
  base:text.optional(), enumeration:z.array(scalar).min(1).max(256).optional(),
  pattern:text.optional(), length:count.optional(), minLength:count.optional(), maxLength:count.optional(),
  minInclusive:number, minExclusive:number, maxInclusive:number, maxExclusive:number,
  // Recognized but unsupported XSD operators invalidate the check, never silently ignored.
  fractionDigits:count.optional(), totalDigits:count.optional(), whiteSpace:text.optional(),
}).refine(obj => Object.keys(obj).some(k => k!=='base'), 'Empty restriction');
const value = z.union([scalar,z.strictObject({simpleValue:scalar}),restriction,z.strictObject({restriction})]);
const entity = z.strictObject({name:value,predefinedType:value.optional()});
const fields = new Map([
  ['entity',['name','predefinedType']], ['attribute',['name','value']],
  ['property',['propertySet','baseName','value','dataType']],
  ['classification',['system','value']], ['material',['value']],
  ['partOf',['entity','predefinedType','relation']],
]);
const facet = z.strictObject({
  facet:z.string().trim().min(1).max(64),
  cardinality:z.enum(['required','optional','prohibited']).optional(),
  minOccurs:count.max(1).optional(), maxOccurs:z.union([count.max(1),z.literal('unbounded')]).optional(),
  name:value.optional(),predefinedType:value.optional(),value:value.optional(),
  propertySet:value.optional(),baseName:value.optional(),dataType:text.optional(),system:value.optional(),
  entity:z.union([entity,value]).optional(),relation:text.optional(),
}).superRefine((f,ctx)=>{
  const allowed=fields.get(f.facet);
  const issue=message=>ctx.addIssue({code:'custom',message});
  if(!allowed) return; // unknown extension => partial, not pass
  for(const key of Object.keys(f))
    if(!['facet','cardinality','minOccurs','maxOccurs',...allowed].includes(key)) issue('Unexpected facet field: '+key);
  for(const key of allowed)
    if(!['predefinedType','value','relation','dataType'].includes(key) && f[key]===undefined) issue('Missing facet field: '+key);
  if(f.cardinality && (f.minOccurs!==undefined||f.maxOccurs!==undefined)) issue('Use cardinality or occurrence bounds, not both');
  if(f.minOccurs===1 && f.maxOccurs===0) issue('Contradictory occurrence bounds');
  if(f.entity?.predefinedType!==undefined && f.predefinedType!==undefined) issue('Duplicate predefinedType');
});
const specSchema = z.strictObject({
  name:z.string().trim().min(1).max(512),
  ifcVersion:z.union([text,z.array(text).min(1).max(16)]).optional(),
  minOccurs:count.optional(),maxOccurs:z.union([count,z.literal('unbounded')]).optional(),
  applicability:z.array(facet).max(64), requirements:z.array(facet).max(64).optional(),
}).refine(s=>typeof s.maxOccurs!=='number'||(s.minOccurs??0)<=s.maxOccurs,'Invalid occurrence range')
  .refine(s=>s.applicability.every(f=>f.cardinality===undefined&&f.minOccurs===undefined&&f.maxOccurs===undefined),
    'Set applicability occurrence bounds on the specification');
const file = z.string().trim().min(1).max(4096);
export const ifcIdsInputSchema = z.strictObject({
  ifcPath:file, idsPath:file.optional(), specifications:z.array(specSchema).min(1).max(256).optional(),
  maxFailuresPerSpec:count.min(1).max(200).default(30),
}).refine(v => (v.idsPath===undefined)!==(v.specifications===undefined),'Provide exactly one of idsPath or specifications');

class Unverified extends Error {}
const unsafe = () => {throw new Unverified('unsupported_or_unsafe_regex_pattern');};

// Whole-value XML patterns. Build finite sequences of *single character*
// matchers and use a sliding window of reachable prefix positions. This is
// O(pattern atoms × Unicode codepoints), even for a*a*a*... on failing input.
// Never pass a user-supplied quantified expression to JS's backtracking VM.
function compilePattern(pattern,fold) {
  if (pattern.length>256) unsafe();
  const p=Array.from(pattern), flags=fold?'iu':'u';
  let i=0, atoms=0;
  const escape=(inClass=false)=>{
    const code=p[i++];
    if(!code || !'dDsSwWnrt\\|.-^$?*+{}()[]'.includes(code)) unsafe();
    if(code==='d'||code==='D') return code==='d'?'\\p{Nd}':'\\P{Nd}';
    if(code==='s') return inClass?' \\t\\r\\n':'[ \\t\\r\\n]';
    if(inClass && 'SwW'.includes(code)) unsafe();
    if(code==='S') return '[^ \\t\\r\\n]';
    if(code==='w'||code==='W') return code==='w'?'[^\\p{P}\\p{Z}\\p{C}]':'[\\p{P}\\p{Z}\\p{C}]';
    if(code==='-') return '\\x2d';
    return '\\'+code;
  };
  function atom() {
    const c=p[i++];
    let expr=c;
    if(c==='[') {
      if(p[i]==='^'){expr+='^'; i++;}
      const start=i;
      while(i<p.length && p[i]!==']') {
        const ch=p[i++];
        if(ch==='[') unsafe();
        expr+=ch==='\\'?escape(true):ch;
      }
      if(i===start || p[i++]!==']') unsafe();
      expr+=']';
    } else if(c==='\\') expr=escape();
    else if(c==='.') expr='[^\\r\\n]';
    else if(c==='^'||c==='$') expr='\\'+c; // XSD has no start/end anchors
    else if('*+?{}]'.includes(c)) unsafe();
    let matcher;
    try { matcher=new RegExp(expr,flags); } catch { unsafe(); }
    let min=1,max=1;
    if(p[i]==='*'||p[i]==='+'||p[i]==='?') {
      min=p[i]==='+'?1:0;
      max=p[i++]==='?'?1:Infinity;
    } else if(p[i]==='{') {
      const matched=/^\{(\d{1,5})(?:,(\d{0,5}))?\}/u.exec(p.slice(i).join(''));
      if(!matched) unsafe();
      min=Number(matched[1]);
      max=matched[2]===undefined?min:matched[2]===''?Infinity:Number(matched[2]);
      if(max<min) unsafe();
      i+=matched[0].length;
    }
    return {matcher,min,max};
  }
  function alternatives(depth) {
    if(depth>12) unsafe();
    let branches=[],current=[[]];
    while(i<p.length && p[i]!==')') {
      if(p[i]==='|'){
        if(!current[0].length) unsafe();
        branches.push(...current);current=[[]];i++;
      } else if(p[i]==='(') {
        i++;
        const sub=alternatives(depth+1);
        if(p[i++]!==')'||current.length*sub.length>32) unsafe();
        current=current.flatMap(a=>sub.map(b=>[...a,...b]));
      } else {
        const token=atom();
        for(const branch of current) branch.push(token);
      }
      if(branches.length+current.length>32) unsafe();
    }
    if(!current[0].length) unsafe();
    return [...branches,...current];
  }
  const branches=alternatives(0);
  if(i!==p.length) unsafe();
  for(const branch of branches) atoms+=branch.length;
  if(atoms>512) unsafe();
  return (input,budget)=>{
    if(input.length>16384) unsafe();
    budget((input.length+1)*atoms);
    const chars=Array.from(input),n=chars.length;
    for(const branch of branches) {
      let prev=new Uint8Array(n+1),next=new Uint8Array(n+1);
      prev[0]=1;
      for(const {matcher,min,max} of branch) {
        let active=0,runStart=0;
        for(let j=0;j<=n;j++){
          if(j && !matcher.test(chars[j-1])) {active=0;runStart=j;}
          if(j-min>=runStart) active+=prev[j-min];
          if(j-max-1>=runStart) active-=prev[j-max-1];
          next[j]=active>0?1:0;
        }
        [prev,next]=[next,prev];
      }
      if(prev[n]) return true;
    }
    return false;
  };
}

const present = v => v!==undefined && v!==null && v!=='';
const decimal = /^[+-]?(?:[0-9]+(?:\.[0-9]*)?|\.[0-9]+)(?:[eE][+-]?[0-9]+)?$/u;
function numeric(v) {
  if (typeof v==='number') return v;
  if (typeof v!=='string' || !decimal.test(v)) return NaN;
  const n=Number(v);
  return Number.isFinite(n)?n:NaN;
}
const booleanValue = v => ['true','1'].includes(String(v)) ? true : ['false','0'].includes(String(v)) ? false : null;
const numericTypes = new Set(['integer','int','long','float','double','decimal','nonNegativeInteger','positiveInteger']);
function constraint(value,budget,fold=false) {
  if (value===undefined) return present;
  const rule=value?.restriction??value;
  const specified=typeof rule!=='object'?[rule]:rule.simpleValue!==undefined?[rule.simpleValue]:rule.enumeration;
  const r=typeof rule==='object'?rule:{}, type=r.base?.replace(/^(?:xs|xsd):/u,'');
  if (type && !numericTypes.has(type) && !['string','boolean'].includes(type)
      || r.fractionDigits!==undefined || r.totalDigits!==undefined || r.whiteSpace!==undefined)
    throw new Unverified('unsupported_xsd_restriction');
  const pattern=r.pattern===undefined?null:compilePattern(r.pattern,fold);
  const stringKey=v=>fold?String(v).toUpperCase():String(v);
  const strings=specified && new Set(specified.map(stringKey));
  const numbers=specified && new Set(specified.map(numeric).filter(Number.isFinite));
  const booleans=specified && new Set(specified.map(booleanValue).filter(v=>v!==null));
  const checkLength=r.length!==undefined||r.minLength!==undefined||r.maxLength!==undefined;
  const checkNumber=numericTypes.has(type)||[r.minInclusive,r.minExclusive,r.maxInclusive,r.maxExclusive].some(v=>v!==undefined);
  return v=>{
    if(!present(v)) return false;
    const s=String(v);
    budget(1+Math.floor(s.length/16));
    if(checkLength) {
      const len=Array.from(s).length;
      if(r.length!==undefined && len!==r.length || len<r.minLength || len>r.maxLength) return false;
    }
    if(checkNumber || typeof v==='number' && !type) {
      const n=numeric(v);
      if(!Number.isFinite(n) || n<r.minInclusive || n<=r.minExclusive || n>r.maxInclusive || n>=r.maxExclusive) return false;
      if(['integer','int','long','nonNegativeInteger','positiveInteger'].includes(type)&&!Number.isSafeInteger(n)) return false;
      if(type==='positiveInteger'&&n<=0 || type==='nonNegativeInteger'&&n<0 || numbers&&!numbers.has(n)) return false;
    } else if(type==='boolean' || typeof v==='boolean' && !type) {
      const b=booleanValue(v);
      if(b===null||booleans&&!booleans.has(b)) return false;
    } else if(strings&&!strings.has(stringKey(s))) return false;
    return !pattern || pattern(s,budget);
  };
}

const relations=new Set(['IFCRELAGGREGATES','IFCRELASSIGNSTOGROUP','IFCRELNESTS',
  'IFCRELCONTAINEDINSPATIALSTRUCTURE','IFCRELVOIDSELEMENT','IFCRELFILLSELEMENT']);
function partOfPredicate(graph,relation,match,budget) {
  const selected=relation?.trim().toUpperCase().split(/\s+/u);
  if(selected && (selected.some(v=>!relations.has(v)) ||
    selected.length>1 && selected.join(' ')!=='IFCRELVOIDSELEMENT IFCRELFILLSELEMENT'))
    throw new Unverified('unsupported_part_of_relation');
  return product=>{
    const stack=[{node:product,index:0}],active=new Set([product.stepId]),done=new Set();
    let found=false;
    while(stack.length) {
      const frame=stack.at(-1),edge=frame.node.parents[frame.index++];
      if(!edge){
        stack.pop();
        active.delete(frame.node.stepId);
        done.add(frame.node.stepId);
        continue;
      }
      budget(1);
      if(selected && !selected.includes(edge.relation)) continue;
      if(!relations.has(edge.relation)) throw new Unverified('unsupported_part_of_relation');
      if(active.has(edge.stepId)) throw new Unverified('cyclic_part_of_relation');
      if(done.has(edge.stepId)) continue;
      const parent=graph.byId.get(edge.stepId);
      if(!parent) throw new Unverified('unindexed_part_of_reference');
      active.add(edge.stepId);
      if(done.size+active.size>4096) throw new Unverified('part_of_limit_exceeded');
      stack.push({node:parent,index:0});
      if(match(parent)) found=true;
    }
    return {exists:done.size>1,matched:found};
  };
}
function entityPredicate(f,budget) {
  const name=constraint(f.name,budget,true),predefined=constraint(f.predefinedType,budget,true);
  if(literalValues(f.name)?.some(n=>!isSupportedIfcOccurrenceClass(n)))
    throw new Unverified('unsupported_entity_scope');
  return p=>name(p.entity) && (f.predefinedType===undefined || predefined(p.predefinedType) ||
    p.predefinedType==='USERDEFINED' && predefined(p.elementType||p.objectType));
}
const dimensionAttributes=['OverallHeight','OverallWidth','Elevation'];
const indexedAttributes=['Name','Description','Tag','GlobalId','ObjectType','LongName','PredefinedType',...dimensionAttributes];
const literalValues = v=>typeof v==='object'?(v.simpleValue!==undefined?[v.simpleValue]:(v.restriction??v).enumeration):[v];
function propertyValueMatches(prop,expected,test,budget) {
  if(expected!==undefined && prop.units==='raw') throw new Unverified('unresolved_ifc_property_units');
  const vals=Array.isArray(prop.value)?prop.value:[prop.value];
  const rule=expected?.restriction??expected;
  const lower=rule?.minExclusive!==undefined || rule?.minInclusive!==undefined;
  const upper=rule?.maxExclusive!==undefined || rule?.maxInclusive!==undefined;
  budget(vals.length);
  if(prop.bounds && expected!==undefined){
    const {lower:lo,upper:hi}=prop.bounds;
    if(lower&&!present(lo) || upper&&!present(hi)) return false;
    const values=literalValues(expected);
    if(values && !lower && !upper && (typeof lo==='number'||typeof hi==='number')){
      return values.some(v=>{
        budget(1);
        const n=numeric(v);
        return Number.isFinite(n) && n>=(lo??-Infinity) && n<=(hi??Infinity) && test(v);
      });
    }
  }
  if(lower||upper) return vals.length>0 && vals.every(test);
  return vals.some(test);
}
function prepareFacet(f,graph,budget) {
  if(!fields.has(f.facet)) throw new Unverified('unsupported_ids_facet');
  const testValue=constraint(f.value,budget);
  let test;
  switch(f.facet){
    case 'entity': {
      const match=entityPredicate(f,budget);
      test=p=>({exists:true,matched:match(p)});
      break;
    }
    case 'attribute': {
      const name=constraint(f.name,budget);
      const names=literalValues(f.name);
      if(names?.some(n=>!indexedAttributes.includes(n))) throw new Unverified('unsupported_ifc_attribute');
      const keys=indexedAttributes.filter(name);
      if(!keys.length) throw new Unverified('unsupported_ifc_attribute');
      test=p=>{
        if(f.value!==undefined && keys.some(k=>dimensionAttributes.includes(k)&&present(p.attributes[k])))
          throw new Unverified('unresolved_ifc_attribute_units');
        const values=keys.map(k=>p.attributes[k]).filter(present);
        return {exists:values.length>0,matched:values.length>0 && values.every(testValue)};
      };
      break;
    }
    case 'property': {
      const set=constraint(f.propertySet,budget),base=constraint(f.baseName,budget);
      test=p=>{
        let exists=false,matched=true;
        for(const prop of p.properties){
          budget(1);
          if(!set(prop.propertySet)||!base(prop.baseName)) continue;
          exists=true;
          if(f.dataType && prop.dataType!==f.dataType.toUpperCase() ||
             !propertyValueMatches(prop,f.value,testValue,budget)) matched=false;
        }
        return {exists,matched:exists && matched};
      };
      break;
    }
    case 'classification': {
      const system=constraint(f.system,budget);
      test=p=>{
        let exists=false,matched=false;
        for(const c of p.classifications){
          budget(1);
          if(!system(c.system)) continue;
          exists=true;
          if(testValue(c.value)) matched=true;
        }
        return {exists,matched};
      };
      break;
    }
    case 'material':
      test=p=>({exists:p.materials.length>0,matched:p.materials.some(m=>{
        budget(1);
        return f.value===undefined || testValue(m.name) || testValue(m.category);
      })});
      break;
    case 'partOf': {
      const target=f.entity?.name!==undefined?f.entity:{name:f.entity};
      test=partOfPredicate(graph,f.relation,entityPredicate({
        name:target.name,predefinedType:target.predefinedType??f.predefinedType,
      },budget),budget);
      break;
    }
  }
  const cardinality=f.cardinality??(f.maxOccurs===0?'prohibited':f.minOccurs===0?'optional':'required');
  return p=>{
    budget(1);
    const {exists,matched}=test(p);
    if(cardinality==='prohibited'){
      if(f.value===undefined && ['property','classification'].includes(f.facet)) return !exists;
      return !matched;
    }
    return matched || cardinality==='optional' && !exists;
  };
}

const versionsOf = version => version===undefined?[]:[version].flat().flatMap(v=>v.toUpperCase().trim().split(/\s+/u));
function evaluateSpec(raw,graph,limits) {
  const result={name:raw.name.slice(0,512),ifcVersion:versionsOf(raw.ifcVersion),
    applicableCount:0,passedCount:0,failedCount:0,status:'partial',failedEntities:[],
    failedEntitiesTruncated:false,incomplete:[],reasons:[]};
  try {
    if(raw.unsupported) throw new Unverified(raw.unsupported);
    const parsed=specSchema.safeParse(raw);
    if(!parsed.success) throw new Unverified('unsupported_ids_construct');
    const spec=parsed.data,requirements=spec.requirements??[];
    const applies=spec.applicability.map(f=>prepareFacet(f,graph,limits.budget));
    const tests=requirements.map(f=>prepareFacet(f,graph,limits.budget));
    if(result.ifcVersion.some(v=>!/^IFC(?:2X3|4|4X3)(?:_ADD[12])?(?:_TC1)?$/u.test(v)))
      throw new Unverified('unsupported_ifc_version');
    if(result.ifcVersion.length && !result.ifcVersion.some(v=>v===graph.schema||graph.schema.startsWith(v+'_'))){
      result.status='not_applicable';
      result.reasons.push('ifc_version_mismatch');
      return result;
    }
    // An unindexed relationship/type/geometry occurrence is not evidence
    // that "prohibited" was respected. Check the raw record histogram too.
    const scope=spec.applicability.filter(f=>f.facet==='entity').map(f=>constraint(f.name,limits.budget,true));
    if(scope.length) for(const entity of graph.entityCounts.keys()) {
      if(!graph.indexedProductClasses.has(entity) && scope.every(matches=>matches(entity)))
        throw new Unverified('unsupported_entity_scope');
    }
    const min=spec.minOccurs??(spec.maxOccurs===0?0:1);
    const max=typeof spec.maxOccurs==='number'?spec.maxOccurs:Infinity;
    for(const p of graph.products) {
      limits.budget(1);
      if(!applies.every(check=>check(p))) continue;
      result.applicableCount++;
      const sample=result.failedEntities.length<limits.maxFailuresPerSpec && limits.samplesRemaining>0;
      const reasons=[];
      if(max===0) reasons.push('prohibited_applicability');
      else for(let j=0;j<tests.length;j++) {
        if(tests[j](p)) continue;
        reasons.push('requirements['+j+'].'+requirements[j].facet+': '+(requirements[j].cardinality??
          (requirements[j].maxOccurs===0?'prohibited':requirements[j].minOccurs===0?'optional':'required')));
        if(!sample||reasons.length>=12) break;
      }
      if(!reasons.length){result.passedCount++;continue;}
      result.failedCount++;
      if(sample){
        limits.samplesRemaining--;
        result.failedEntities.push({stepId:p.stepId,globalId:p.globalId?.slice(0,128)??null,
          entity:p.entity,name:p.name?.slice(0,256)??null,reasons});
      } else result.failedEntitiesTruncated=true;
    }
    if(result.applicableCount<min) result.reasons.push('minOccurs_not_met');
    if(result.applicableCount>max) result.reasons.push('maxOccurs_exceeded');
    if(graph.incomplete.length) result.incomplete.push('ifc_index_incomplete');
    else if(result.failedCount || result.reasons.length) result.status='fail';
    else result.status=!result.applicableCount && max!==0?'not_applicable':'pass';
  } catch(e) {
    if(!(e instanceof Unverified)) throw e;
    result.incomplete.push(e.message);
  }
  return result;
}

export async function validateIfcIds(args,signal) {
  const {ifcPath,idsPath,specifications:inline,maxFailuresPerSpec}=ifcIdsInputSchema.parse(args);
  const ids=idsPath?await readIdsFile(idsPath,{signal}):null;
  const idsSha256=ids?.sha256??createHash('sha256').update(JSON.stringify(inline)).digest('hex');
  const source=ids?parseIdsXml(ids.text):{specifications:inline,incomplete:[]};
  const graph=await readIfcStep(ifcPath,{signal});
  const issues=new Set([...graph.incomplete,...source.incomplete]);
  let left=30_000_000;
  const limits={maxFailuresPerSpec,samplesRemaining:2000,budget(n){
    left-=n;
    if(left<0) throw new Unverified('ids_evaluation_limit');
  }};
  const specifications=[];
  for(const spec of source.specifications){
    signal?.throwIfAborted();
    const result=evaluateSpec(spec,graph,limits);
    specifications.push(result);
    for(const issue of result.incomplete) issues.add(issue);
  }
  const n=status=>specifications.filter(s=>s.status===status).length;
  const sum=key=>specifications.reduce((acc,s)=>acc+s[key],0);
  const passedSpecifications=n('pass'),failedSpecifications=n('fail'),partialSpecifications=n('partial');
  if(!passedSpecifications && !failedSpecifications && !partialSpecifications) issues.add('no_applicable_specification');
  const verdict=failedSpecifications?'fail':issues.size||partialSpecifications?'partial':'pass';
  const deliveryReceipt=ifcIdsReceiptSchema.parse({
    schemaVersion:1,ifcSha256:graph.sha256,idsSha256,verdict,specificationCount:specifications.length,
    passedSpecifications,failedSpecifications,partialSpecifications,applicableEntities:sum('applicableCount'),
    failedEntities:sum('failedCount'),
  });
  return {verdict,specifications,incomplete:[...issues],deliveryReceipt};
}
