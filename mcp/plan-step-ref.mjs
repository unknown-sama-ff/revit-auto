
export const stepRefFeature='plan-step-ref-v1';
const syntax=/^([\p{L}\p{Nd}_-]{1,80})\.(?:elementId|(?:created|changed)\[(?:0|[1-9]\d{0,3})\]|evidence\.(?:elementId|viewId|sheetId|viewportId|typeId|roomId|levelId|materialId|fittingId|scheduleId))$/u;
const fail=message=>{throw Object.assign(new Error(message),{code:'invalid_plan_reference'});};

// Feature gating and a validation-only projection. The original object always
// goes over the wire. The native validator owns the permitted field positions,
// expected ElementId storage types, and resolution against actual receipts.
export function inspectPlanStepReferences(operations,{executionMode,project=false}={}) {
  if(!Array.isArray(operations)) return {hasReferences:false,operations};
  const prior=new Map();
  const aliases=new WeakMap();
  let hasReferences=false, visited=0;
  for(const op of operations){
    const pending=[{node:op,depth:0}];
    while(pending.length){
      const {node,depth}=pending.pop();
      if(++visited>250000) fail('Operation tree is too large for bounded reference scanning.');
      if(!node || typeof node!=='object') continue;
      if(!Array.isArray(node)&&Object.hasOwn(node,'$ref')){
        if(depth===0||depth>12||Object.keys(node).length!==1||typeof node.$ref!=='string')
          fail('A step reference must be a single-key object at depth 1..12.');
        const match=syntax.exec(node.$ref);
        if(!match||!prior.has(match[1])) fail('A step reference must use a supported path and name an earlier step.');
        if(executionMode==='group_isolated' && (!op.groupKey||prior.get(match[1])!==op.groupKey))
          fail('Step references cannot cross isolated groups.');
        hasReferences=true;
        aliases.set(node,'@'+match[1]);
      } else for(const child of Object.values(node)) if(child && typeof child==='object')pending.push({node:child,depth:depth+1});
    }
    if(typeof op?.id==='string')prior.set(op.id,op.groupKey);
  }
  if(!hasReferences||!project)return {hasReferences,operations};
  const copy=Array(operations.length), queue=[[operations,copy]];
  for(let index=0;index<queue.length;index++){
    const [source,target]=queue[index];
    for(const [key,value] of Object.entries(source)){
      let replacement=value;
      if(value&&typeof value==='object'&&!aliases.has(value)){
        replacement=Array.isArray(value)?Array(value.length):{};
        queue.push([value,replacement]);
      } else if(value&&typeof value==='object')replacement=aliases.get(value);
      Object.defineProperty(target,key,{value:replacement,enumerable:true,writable:true,configurable:true});
    }
  }
  return {hasReferences,operations:copy};
}
