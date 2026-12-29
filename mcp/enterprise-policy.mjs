import fs from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { TOOL_GROUPS, TOOL_PROFILES } from './tool-profiles.mjs';

export const ENTERPRISE_POLICY_SCHEMA = 'revit-auto.enterprise-policy/1';

const settingsSchema = z.object({
  permissionProfile: z.enum(['read_only', 'safe_write', 'full_write']).optional(),
  mcpPaused: z.boolean().optional(),
  forceReadOnlyOnWorkshared: z.boolean().optional(),
  requireUniqueIdOnDelete: z.boolean().optional(),
  toolProfile: z.string().min(1).max(120).optional(),
  allowedTools: z.array(z.string().min(1).max(120)).max(300).optional(),
  deniedTools: z.array(z.string().min(1).max(120)).max(300).optional()
}).strict();

export const enterprisePolicySchema = z.object({
  schema: z.literal(ENTERPRISE_POLICY_SCHEMA),
  policyId: z.string().min(1).max(120),
  version: z.string().min(1).max(60),
  settings: settingsSchema
}).strict();

const WRITE_TOOL_NAMES = new Set([
  'revit_plan_create', 'revit_plan_confirm', 'revit_plan_cancel',
  'revit_import_preview', 'revit_import_commit',
  'revit_lifecycle_save_once', 'revit_lifecycle_checkpoint_save_once',
  'revit_export_dwg', 'revit_export_ifc', 'revit_export_families', 'revit_export_gfc'
]);

export function parseEnterprisePolicy(rawObject) {
  const parsed = enterprisePolicySchema.parse(rawObject);
  const tp = parsed.settings.toolProfile;
  if (tp) {
    const validProfile = Object.hasOwn(TOOL_PROFILES, tp)
      || tp.split(',').every(g => TOOL_GROUPS.includes(g.trim()));
    if (!validProfile) {
      throw Object.assign(new Error(`Invalid enterprise policy toolProfile '${tp}'.`), { code: 'invalid_enterprise_policy' });
    }
  }
  return parsed;
}

export function loadEnterprisePolicy(policyPath) {
  if (!policyPath || !fs.existsSync(policyPath)) return null;
  const text = fs.readFileSync(policyPath, 'utf8');
  return parseEnterprisePolicy(JSON.parse(text));
}

export function evaluateEnterprisePolicy(policy, toolName, { isWorkshared = false } = {}) {
  if (!policy) return { allowed: true };
  const s = policy.settings;
  const canonical = String(toolName || '').replaceAll('.', '_');

  if (s.mcpPaused && canonical !== 'revit_bridge_health' && canonical !== 'revit_repair_memory') {
    return {
      allowed: false,
      code: 'enterprise_policy_paused',
      message: `MCP session is paused by enterprise policy '${policy.policyId}'.`
    };
  }

  if (Array.isArray(s.deniedTools) && s.deniedTools.some(t => t.replaceAll('.', '_') === canonical)) {
    return {
      allowed: false,
      code: 'enterprise_policy_denied',
      message: `Tool '${canonical}' is explicitly denied by enterprise policy '${policy.policyId}'.`
    };
  }

  if (Array.isArray(s.allowedTools) && s.allowedTools.length > 0 && !s.allowedTools.some(t => t.replaceAll('.', '_') === canonical)) {
    return {
      allowed: false,
      code: 'enterprise_policy_not_allowed',
      message: `Tool '${canonical}' is outside the enterprise policy '${policy.policyId}' allowlist.`
    };
  }

  if (s.permissionProfile === 'read_only' && WRITE_TOOL_NAMES.has(canonical)) {
    return {
      allowed: false,
      code: 'enterprise_policy_read_only',
      message: `Write tool '${canonical}' is blocked under enterprise policy '${policy.policyId}' (permissionProfile=read_only).`
    };
  }

  if (s.forceReadOnlyOnWorkshared && isWorkshared && WRITE_TOOL_NAMES.has(canonical)) {
    return {
      allowed: false,
      code: 'enterprise_policy_workshared_readonly',
      message: `Write tool '${canonical}' is blocked on workshared models by enterprise policy '${policy.policyId}'.`
    };
  }

  return { allowed: true };
}
