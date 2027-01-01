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

const RACY_STAT_WINDOW_NS = 2_000_000_000n;
const MAX_POLICY_CACHE_ENTRIES = 16;

const policyFileCache = new Map();
const frozenPolicies = new WeakSet();
const policyToolSets = new WeakMap();

function normalizeToolName(toolName) {
  const str = String(toolName || '');
  return str.includes('.') ? str.replaceAll('.', '_') : str;
}

function freezeEnterprisePolicy(policy) {
  if (Array.isArray(policy.settings.allowedTools)) Object.freeze(policy.settings.allowedTools);
  if (Array.isArray(policy.settings.deniedTools)) Object.freeze(policy.settings.deniedTools);
  Object.freeze(policy.settings);
  Object.freeze(policy);
  frozenPolicies.add(policy);
  return policy;
}

function isFrozenDataPropertyOrAbsent(obj, key) {
  if (!Object.hasOwn(obj, key)) return !(key in obj);
  const desc = Object.getOwnPropertyDescriptor(obj, key);
  return Boolean(desc && !desc.get && !desc.set && !desc.writable && !desc.configurable);
}

function isFrozenPolicy(policy) {
  if (frozenPolicies.has(policy)) return true;
  if (!policy || typeof policy !== 'object' || !Object.isFrozen(policy)) return false;
  if (!isFrozenDataPropertyOrAbsent(policy, 'settings')) return false;
  const s = policy.settings;
  if (!s || typeof s !== 'object' || !Object.isFrozen(s)) return false;
  if (!isFrozenDataPropertyOrAbsent(s, 'deniedTools') || !isFrozenDataPropertyOrAbsent(s, 'allowedTools')) return false;
  if (Array.isArray(s.deniedTools) && !Object.isFrozen(s.deniedTools)) return false;
  if (Array.isArray(s.allowedTools) && !Object.isFrozen(s.allowedTools)) return false;
  frozenPolicies.add(policy);
  return true;
}

function buildToolSets(settings) {
  let deniedSet = null;
  if (Array.isArray(settings.deniedTools) && settings.deniedTools.length > 0) {
    deniedSet = new Set();
    for (let i = 0; i < settings.deniedTools.length; i += 1) {
      deniedSet.add(normalizeToolName(settings.deniedTools[i]));
    }
  }
  let allowedSet = null;
  if (Array.isArray(settings.allowedTools) && settings.allowedTools.length > 0) {
    allowedSet = new Set();
    for (let i = 0; i < settings.allowedTools.length; i += 1) {
      allowedSet.add(normalizeToolName(settings.allowedTools[i]));
    }
  }
  return { deniedSet, allowedSet };
}

function getPolicyToolSets(policy) {
  if (!isFrozenPolicy(policy)) return null;
  let sets = policyToolSets.get(policy);
  if (!sets) {
    sets = buildToolSets(policy.settings);
    policyToolSets.set(policy, sets);
  }
  return sets;
}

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
  return freezeEnterprisePolicy(parsed);
}

export function loadEnterprisePolicy(policyPath) {
  if (!policyPath) return null;
  const resolvedPath = path.resolve(policyPath);
  let stat;
  try {
    stat = fs.statSync(resolvedPath, { throwIfNoEntry: false, bigint: true });
  } catch (err) {
    policyFileCache.delete(resolvedPath);
    throw err;
  }
  if (!stat) {
    policyFileCache.delete(resolvedPath);
    return null;
  }

  const nowNs = BigInt(Date.now()) * 1_000_000n;
  const isAged = stat.isFile()
    && stat.mtimeNs <= nowNs
    && stat.ctimeNs <= nowNs
    && (nowNs - stat.mtimeNs) >= RACY_STAT_WINDOW_NS
    && (nowNs - stat.ctimeNs) >= RACY_STAT_WINDOW_NS;
  const statKey = isAged
    ? `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`
    : null;

  if (isAged) {
    const cached = policyFileCache.get(resolvedPath);
    if (cached && cached.statKey === statKey) {
      return cached.policy;
    }
  } else {
    policyFileCache.delete(resolvedPath);
  }

  let policy;
  try {
    const text = fs.readFileSync(resolvedPath, 'utf8');
    policy = parseEnterprisePolicy(JSON.parse(text));
  } catch (err) {
    policyFileCache.delete(resolvedPath);
    throw err;
  }

  if (isAged) {
    if (!policyFileCache.has(resolvedPath) && policyFileCache.size >= MAX_POLICY_CACHE_ENTRIES) {
      const oldestKey = policyFileCache.keys().next().value;
      policyFileCache.delete(oldestKey);
    }
    policyFileCache.set(resolvedPath, { statKey, policy });
  }
  return policy;
}

export function evaluateEnterprisePolicy(policy, toolName, { isWorkshared = false } = {}) {
  if (!policy) return { allowed: true };
  const s = policy.settings;
  const canonical = normalizeToolName(toolName);

  if (s.mcpPaused && canonical !== 'revit_bridge_health' && canonical !== 'revit_repair_memory') {
    return {
      allowed: false,
      code: 'enterprise_policy_paused',
      message: `MCP session is paused by enterprise policy '${policy.policyId}'.`
    };
  }

  const toolSets = getPolicyToolSets(policy);
  if (toolSets) {
    if (toolSets.deniedSet?.has(canonical)) {
      return {
        allowed: false,
        code: 'enterprise_policy_denied',
        message: `Tool '${canonical}' is explicitly denied by enterprise policy '${policy.policyId}'.`
      };
    }

    if (toolSets.allowedSet && !toolSets.allowedSet.has(canonical)) {
      return {
        allowed: false,
        code: 'enterprise_policy_not_allowed',
        message: `Tool '${canonical}' is outside the enterprise policy '${policy.policyId}' allowlist.`
      };
    }
  } else {
    if (Array.isArray(s.deniedTools) && s.deniedTools.some(t => normalizeToolName(t) === canonical)) {
      return {
        allowed: false,
        code: 'enterprise_policy_denied',
        message: `Tool '${canonical}' is explicitly denied by enterprise policy '${policy.policyId}'.`
      };
    }

    if (Array.isArray(s.allowedTools) && s.allowedTools.length > 0 && !s.allowedTools.some(t => normalizeToolName(t) === canonical)) {
      return {
        allowed: false,
        code: 'enterprise_policy_not_allowed',
        message: `Tool '${canonical}' is outside the enterprise policy '${policy.policyId}' allowlist.`
      };
    }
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
