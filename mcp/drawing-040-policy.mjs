import {z} from 'zod';
// Values are project-supplied, never built-in manufacturing allowances.
export const toleranceRule=z.object({sourceDocument:z.string().trim().min(1).max(160),edition:z.string().trim().min(1).max(50),clause:z.string().trim().min(1).max(80),applicableTypeId:z.number().int().positive(),profile:z.enum(['Round','Rectangular','Oval']),dimension:z.enum(['width','height','diameter']),aboveMm:z.number().min(0),throughMm:z.number().positive(),plusMm:z.number().nonnegative(),minusMm:z.number().nonnegative(),approvalRef:z.string().trim().min(1).max(100)}).strict().refine(r=>r.throughMm>r.aboveMm);
export function resolveTolerance(element,rules=[]){
 const candidates=[];
 for(const raw of rules){const rule=toleranceRule.parse(raw);
  if(element.typeId!==rule.applicableTypeId)continue;
  const vals=new Set(element.connectors.filter(c=>c.shape===rule.profile).map(c=>c[rule.dimension+'Mm']).filter(Number.isFinite));
  if(vals.size!==1)continue;
  const [n]=vals;if(n>rule.aboveMm&&n<=rule.throughMm)candidates.push({rule,n});
 }
 if(candidates.length!==1)return {status:'review_required',reason:candidates.length?'Ambiguous applicable rules':'No uniquely applicable project-approved rule.'};
 const {rule:r,n}=candidates[0];return {status:'project_rule_match',citation:[r.sourceDocument,r.edition,r.clause,r.approvalRef].join(' / '),text:r.dimension+' '+n+' mm: +'+r.plusMm+' / -'+r.minusMm+' mm ('+[r.sourceDocument,r.edition,r.clause].join(', ')+')'};
}