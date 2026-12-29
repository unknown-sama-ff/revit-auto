#!/usr/bin/env node
// Static QA/QC gates for revit-auto (P0–P3 governance).
// Checks:
//   1. Tool annotation completeness & readOnlyHint honesty vs C# router/handlers
//   2. Node callRevit('revit.*') <-> C# router dispatch coverage
//   3. C# static-field Revit enum array literals (RuntimeHelpers.InitializeArray crash risk)
//   4. MCP Apps single-file self-containment (MIME, zero external URLs, zero innerHTML)
//   5. Domain SOP frontmatter & README coverage parity (when domain/ exists)
//   6. Experimental gate isolation (zero overlap with stable tools)
//   7. Revit API baseline patch warning check (advisory)

import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DEFAULT_REPO_ROOT = path.resolve(import.meta.dirname, '..');

function stripCsComments(src) {
  let out = '';
  let i = 0;
  let inString = false;
  let inVerbatim = false;
  let inLine = false;
  let inBlock = false;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLine) {
      if (ch === '\n') { inLine = false; out += ch; }
      i++; continue;
    }
    if (inBlock) {
      if (ch === '*' && next === '/') { inBlock = false; i += 2; continue; }
      if (ch === '\n') out += ch;
      i++; continue;
    }
    if (inVerbatim) {
      out += ch;
      if (ch === '"' && next === '"') { out += next; i += 2; continue; }
      if (ch === '"') inVerbatim = false;
      i++; continue;
    }
    if (inString) {
      out += ch;
      if (ch === '\\' && i + 1 < src.length) { out += next; i += 2; continue; }
      if (ch === '"') inString = false;
      i++; continue;
    }
    if (ch === '/' && next === '/') { inLine = true; i += 2; continue; }
    if (ch === '/' && next === '*') { inBlock = true; i += 2; continue; }
    if (ch === '@' && next === '"') { inVerbatim = true; out += '@"'; i += 2; continue; }
    if (ch === '"') { inString = true; out += ch; i++; continue; }
    out += ch;
    i++;
  }
  return out;
}

/** Rollback-only or explicitly exempted read-only router commands (must state concrete reason). */
export const READONLY_AUDIT_EXEMPTIONS = Object.freeze({
  'revit.view.inspect_region': 'Temporarily adjusts crop/scale inside a Transaction and unconditionally rolls back; verified via emptyRollbackVerified.',
});

export function scanStaticEnumArrayInitializers(csFiles) {
  const findings = [];
  // Match only static field initializers (`=` not `=>`), never expression-bodied properties or methods.
  const typedFieldArray = /\bstatic\s+(?:readonly\s+)?(?:Autodesk\.Revit\.DB\.)?(?:BuiltInCategory|BuiltInParameter)\s*\[\s*\]\s+\w+\s*=(?!>)/g;
  const inferredFieldArray = /\bstatic\s+(?:readonly\s+)?[A-Za-z0-9_<>.,\s]+\b\w+\s*=(?!>)\s*(?:new\s+(?:Autodesk\.Revit\.DB\.)?(?:BuiltInCategory|BuiltInParameter)\s*\[\s*\]\s*\{|new\s*\[\s*\]\s*\{[^;]*?(?:BuiltInCategory|BuiltInParameter)\.|\[[^\]]*(?:BuiltInCategory|BuiltInParameter)\.)/g;
  for (const { file, content } of csFiles) {
    const clean = stripCsComments(content);
    for (const rx of [typedFieldArray, inferredFieldArray]) {
      rx.lastIndex = 0;
      let m;
      while ((m = rx.exec(clean)) !== null) {
        const line = clean.slice(0, m.index).split('\n').length;
        findings.push({ file, line, snippet: m[0].slice(0, 120).replace(/\s+/g, ' ').trim() });
      }
    }
  }
  const seen = new Set();
  return findings.filter(f => {
    const k = `${f.file}:${f.line}`;
    if (seen.has(k)) return false;
    seen.add(k);
    return true;
  });
}

export function extractRouterRoutes(routerSource) {
  const clean = stripCsComments(routerSource);
  const routes = new Map();
  // Match switch expression arm: "revit.foo.bar" => <expr>,
  const exprRe = /"(revit\.[a-z0-9_.]+)"\s*=>\s*([^;\n]+(?:(?:\n(?!\s*"revit\.|\s*_\s*=>|\s*\};).+){0,4}))/gi;
  let m;
  while ((m = exprRe.exec(clean)) !== null) {
    routes.set(m[1], m[2]);
  }
  // Also match case "revit.foo.bar":
  const caseRe = /case\s+"(revit\.[a-z0-9_.]+)"\s*:([\s\S]{0,600}?)(?=\bcase\s+"|\bdefault\s*:|\bbreak\s*;)/gi;
  while ((m = caseRe.exec(clean)) !== null) {
    if (!routes.has(m[1])) routes.set(m[1], m[2]);
  }
  return routes;
}

export function extractNodeBridgeCalls(jsFiles) {
  const calls = new Map();
  const re = /\bcallRevit\(\s*['"](revit\.[a-z0-9_.]+)['"]/gi;
  for (const { file, content } of jsFiles) {
    let m;
    while ((m = re.exec(content)) !== null) {
      if (!calls.has(m[1])) calls.set(m[1], []);
      calls.get(m[1]).push(file);
    }
  }
  return calls;
}

export function checkReadOnlyRouterHonesty(readOnlyCommands, routes) {
  const violations = [];
  const mutatingTokens = /\.\s*(?:Commit|Delete|Save|SaveAs|Create|Close)\s*\(/;
  for (const cmd of readOnlyCommands) {
    if (Object.hasOwn(READONLY_AUDIT_EXEMPTIONS, cmd)) continue;
    const arm = routes.get(cmd);
    if (!arm) continue;
    if (mutatingTokens.test(arm) && !/\bRollBack\s*\(/.test(arm)) {
      violations.push({ command: cmd, snippet: arm.replace(/\s+/g, ' ').trim().slice(0, 140) });
    }
  }
  return violations;
}

export function auditMcpAppHtml(name, html, mimeType) {
  const errors = [];
  if (mimeType !== 'text/html;profile=mcp-app') {
    errors.push(`${name}: invalid MIME type "${mimeType}"`);
  }
  const externalRef = /(?:src|href)\s*=\s*["']https?:\/\/|url\(\s*["']?https?:\/\//i;
  if (externalRef.test(html)) {
    errors.push(`${name}: contains external http(s) asset reference (must be self-contained)`);
  }
  if (/\.innerHTML\s*=/.test(html)) {
    errors.push(`${name}: uses innerHTML assignment (prefer DOM createElement + textContent)`);
  }
  if (!html.includes('ui/notifications/initialized') || !html.includes('ui/notifications/tool-result')) {
    errors.push(`${name}: missing MCP Apps postMessage lifecycle hooks`);
  }
  return errors;
}

export function auditDomainDirectory(domainDir) {
  const errors = [];
  if (!fs.existsSync(domainDir)) return { skipped: true, errors, count: 0 };
  const files = fs.readdirSync(domainDir).filter(f => f.endsWith('.md') && f !== 'README.md').sort();
  const readmePath = path.join(domainDir, 'README.md');
  const readme = fs.existsSync(readmePath) ? fs.readFileSync(readmePath, 'utf8') : '';
  if (!readme) errors.push('domain/README.md is missing');
  for (const f of files) {
    const body = fs.readFileSync(path.join(domainDir, f), 'utf8');
    if (!body.startsWith('---\n') && !body.startsWith('---\r\n')) {
      errors.push(`domain/${f}: missing YAML frontmatter`);
    } else {
      const end = body.indexOf('\n---', 3);
      const fm = end > 0 ? body.slice(0, end) : '';
      for (const field of ['name:', 'description:', 'version:', 'updated:']) {
        if (!fm.includes(field)) errors.push(`domain/${f}: frontmatter missing "${field}"`);
      }
    }
    if (readme && !readme.includes(f)) {
      errors.push(`domain/${f}: not indexed in domain/README.md`);
    }
  }
  const refs = [...readme.matchAll(/\]\((?:\.\/)?([a-z0-9_-]+\.md)\)/gi)].map(m => m[1]);
  for (const ref of refs) {
    if (ref !== 'README.md' && !files.includes(ref)) {
      errors.push(`domain/README.md links to missing file "${ref}"`);
    }
  }
  return { skipped: false, errors, count: files.length };
}

export function auditCsprojApiBaseline(csprojPath) {
  if (!fs.existsSync(csprojPath)) return { warning: null };
  const text = fs.readFileSync(csprojPath, 'utf8');
  if (!text.includes('Nice3point.Revit.Api') && text.includes('\\RevitAPI.dll')) {
    return {
      warning: 'v27/RevitAutoV27.csproj references local $(RevitInstallDir)\\RevitAPI.dll rather than pinned .0 baseline NuGet packages. Avoid calling APIs added only in later point releases (e.g. .2/.3) without runtime probing or version guards.',
    };
  }
  return { warning: null };
}

export async function runStaticGates(repoRoot = DEFAULT_REPO_ROOT) {
  const failures = [];
  const warnings = [];
  const summary = {};

  // 1. Read C# files under v27/ (excluding bin/obj)
  const v27Dir = path.join(repoRoot, 'v27');
  const csFiles = [];
  if (fs.existsSync(v27Dir)) {
    const walk = dir => {
      for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
        if (ent.name === 'bin' || ent.name === 'obj') continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full);
        else if (ent.name.endsWith('.cs')) csFiles.push({ file: path.relative(repoRoot, full), content: fs.readFileSync(full, 'utf8') });
      }
    };
    walk(v27Dir);
  }

  // 2. Static enum array literal check (hard gate: AL-008)
  const staticEnums = scanStaticEnumArrayInitializers(csFiles);
  summary.staticEnumArrayInitializers = staticEnums.length;
  for (const hit of staticEnums) {
    failures.push(`Static Revit enum array initializer at ${hit.file}:${hit.line}: ${hit.snippet}`);
  }

  // 2b. Unified Failure Kernel & Roslyn Analyzer hard architectural gates (P1/P3)
  let failurePreprocessorCount = 0;
  let deleteWarningOutsideKernel = 0;
  for (const { file, content } of csFiles) {
    const clean = stripCsComments(content);
    const norm = file.replaceAll('\\', '/');
    const preMatches = clean.match(/:\s*[^{;\n]*\bIFailuresPreprocessor\b/g) || [];
    failurePreprocessorCount += preMatches.length;
    if (norm !== 'v27/UnifiedFailureKernel.cs' && /\bDeleteWarning\s*\(/.test(clean)) {
      deleteWarningOutsideKernel++;
      failures.push(`Forbidden DeleteWarning() outside UnifiedFailureKernel in ${norm}`);
    }
  }
  summary.failurePreprocessorCount = failurePreprocessorCount;
  summary.deleteWarningOutsideKernel = deleteWarningOutsideKernel;
  if (failurePreprocessorCount !== 1) {
    failures.push(`Expected exactly 1 IFailuresPreprocessor implementation (UnifiedFailureKernel), found ${failurePreprocessorCount}`);
  }
  const csprojPath = path.join(v27Dir, 'RevitAutoV27.csproj');
  const csprojText = fs.existsSync(csprojPath) ? fs.readFileSync(csprojPath, 'utf8') : '';
  const roslynAnalyzerWired = csprojText.includes('RevitAuto.Analyzers.csproj') && csprojText.includes('OutputItemType="Analyzer"');
  summary.roslynAnalyzerWired = roslynAnalyzerWired;
  if (!roslynAnalyzerWired) {
    failures.push('v27/RevitAutoV27.csproj must wire RevitAuto.Analyzers.csproj with OutputItemType="Analyzer"');
  }

  // 3. Router routes vs Node callRevit() calls
  const routerPath = path.join(v27Dir, 'RevitCommandRouter.cs');
  const routes = fs.existsSync(routerPath) ? extractRouterRoutes(fs.readFileSync(routerPath, 'utf8')) : new Map();
  const mcpDir = path.join(repoRoot, 'mcp');
  const jsFiles = fs.existsSync(mcpDir)
    ? fs.readdirSync(mcpDir).filter(f => f.endsWith('.mjs')).map(f => ({
        file: path.join('mcp', f),
        content: fs.readFileSync(path.join(mcpDir, f), 'utf8'),
      }))
    : [];
  const bridgeCalls = extractNodeBridgeCalls(jsFiles);
  const unmapped = [];
  for (const [cmd, files] of bridgeCalls.entries()) {
    if (!routes.has(cmd)) unmapped.push({ command: cmd, files });
  }
  summary.routerRoutes = routes.size;
  summary.nodeBridgeCalls = bridgeCalls.size;
  summary.unmappedBridgeCalls = unmapped.length;
  for (const item of unmapped) {
    warnings.push(`callRevit("${item.command}") in ${item.files[0]} has no top-level literal arm in RevitCommandRouter.cs (verify dynamic/delegated dispatch).`);
  }

  // 4. Read-only router honesty check
  const revitCustomPath = path.join(mcpDir, 'revit-custom.mjs');
  const readOnlyCommands = [];
  if (fs.existsSync(revitCustomPath)) {
    const src = fs.readFileSync(revitCustomPath, 'utf8');
    const regRe = /register\(\s*['"](revit\.[a-z0-9_.]+)['"][\s\S]{0,1600}?callRevit\(\s*['"](revit\.[a-z0-9_.]+)['"]/g;
    let m;
    while ((m = regRe.exec(src)) !== null) {
      const seg = m[0];
      if (!/readOnly\s*:\s*false/.test(seg)) readOnlyCommands.push(m[2]);
    }
  }
  const roViolations = checkReadOnlyRouterHonesty([...new Set(readOnlyCommands)], routes);
  summary.readOnlyHonestyViolations = roViolations.length;
  for (const v of roViolations) {
    failures.push(`readOnlyHint dishonesty: "${v.command}" appears to mutate in router arm: ${v.snippet}`);
  }

  // 5. MCP Apps self-containment check
  const impactMod = await import(pathToFileURL(path.join(mcpDir, 'impact-preview-app.mjs')).href);
  const qaMod = await import(pathToFileURL(path.join(mcpDir, 'qa-viewer-apps.mjs')).href);
  const appErrors = [
    ...auditMcpAppHtml('impact-preview', impactMod.renderImpactPreviewHtml(), impactMod.IMPACT_PREVIEW_MIME_TYPE),
    ...auditMcpAppHtml('collision-viewer', qaMod.renderCollisionViewerHtml(), qaMod.MCP_APP_MIME_TYPE),
    ...auditMcpAppHtml('completeness-viewer', qaMod.renderCompletenessViewerHtml(), qaMod.MCP_APP_MIME_TYPE),
  ];
  summary.mcpAppsChecked = 3;
  summary.mcpAppErrors = appErrors.length;
  failures.push(...appErrors);

  // 6. Experimental gate overlap check
  const expMod = await import(pathToFileURL(path.join(mcpDir, 'experimental-gate.mjs')).href);
  const profMod = await import(pathToFileURL(path.join(mcpDir, 'tool-profiles.mjs')).href);
  expMod.assertNoExperimentalOverlap(Object.keys(profMod.TOOL_GROUP_BY_NAME));
  summary.stableToolCount = Object.keys(profMod.TOOL_GROUP_BY_NAME).length;
  summary.experimentalToolCount = expMod.EXPERIMENTAL_TOOL_NAMES.length;

  // 7. Domain SOP check
  const domainAudit = auditDomainDirectory(path.join(repoRoot, 'domain'));
  summary.domainSopCount = domainAudit.count;
  summary.domainErrors = domainAudit.errors.length;
  failures.push(...domainAudit.errors);

  // 8. Revit API baseline advisory
  const apiCheck = auditCsprojApiBaseline(path.join(v27Dir, 'RevitAutoV27.csproj'));
  if (apiCheck.warning) warnings.push(apiCheck.warning);

  return { ok: failures.length === 0, summary, failures, warnings };
}

if (import.meta.url === pathToFileURL(process.argv[1] || '').href) {
  const report = await runStaticGates();
  console.log(JSON.stringify(report, null, 2));
  process.exit(report.ok ? 0 : 1);
}
