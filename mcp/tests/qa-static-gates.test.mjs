import test from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import {
  scanStaticEnumArrayInitializers,
  extractRouterRoutes,
  checkReadOnlyRouterHonesty,
  auditMcpAppHtml,
  runStaticGates,
} from '../../tools/qa-static-gates.mjs';

const repoRoot = path.resolve(import.meta.dirname, '../..');

test('static enum array initializer scanner detects risky static arrays and ignores comments', () => {
  const hits = scanStaticEnumArrayInitializers([
    {
      file: 'Safe.cs',
      content: `
        // static readonly BuiltInParameter[] Ignored = new[] { BuiltInParameter.ALL_MODEL_MARK };
        internal static IEnumerable<BuiltInCategory> SafeCats() => new[] { BuiltInCategory.OST_Walls };
        private static BuiltInCategory[] SafeProp => new List<BuiltInCategory> { BuiltInCategory.OST_Walls }.ToArray();
      `,
    },
    {
      file: 'Risky.cs',
      content: `
        internal static class Bad {
          private static readonly BuiltInParameter[] Params = new BuiltInParameter[] { BuiltInParameter.ALL_MODEL_MARK };
        }
      `,
    },
  ]);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].file, 'Risky.cs');
});

test('readOnlyHint honesty check flags mutating router arms and allows rollback-only exemptions', () => {
  const router = `
    return method switch {
      "revit.safe.read" => CommandResult.Success(Query(doc)),
      "revit.fake.read" => CommandResult.Success(doc.Delete(id)),
      "revit.view.inspect_region" => CommandResult.Success(doc.Delete(id)),
      _ => null,
    };
  `;
  const routes = extractRouterRoutes(router);
  const violations = checkReadOnlyRouterHonesty(
    ['revit.safe.read', 'revit.fake.read', 'revit.view.inspect_region'],
    routes,
  );
  assert.equal(violations.length, 1);
  assert.equal(violations[0].command, 'revit.fake.read');
});

test('MCP App HTML self-containment check rejects external URLs, wrong MIME, and innerHTML', () => {
  const bad = '<script src="https://cdn.example/x.js"></script><script>a.innerHTML=1;</script>';
  const errs = auditMcpAppHtml('bad-app', bad, 'text/html');
  assert(errs.some(e => e.includes('MIME')));
  assert(errs.some(e => e.includes('external')));
  assert(errs.some(e => e.includes('innerHTML')));
  assert(errs.some(e => e.includes('lifecycle')));

  const good = '<script>window.parent.postMessage({method:"ui/notifications/initialized"}, "*");window.addEventListener("message",e=>{if(e.data.method==="ui/notifications/tool-result")x.textContent="ok";});</script>';
  assert.deepEqual(auditMcpAppHtml('good-app', good, 'text/html;profile=mcp-app'), []);
});

test('repo passes all static QA/QC gates with zero failures', async () => {
  const report = await runStaticGates(repoRoot);
  assert.equal(report.ok, true, JSON.stringify(report.failures, null, 2));
  assert.equal(report.summary.readOnlyHonestyViolations, 0);
  assert.equal(report.summary.staticEnumArrayInitializers, 0);
  assert.equal(report.summary.failurePreprocessorCount, 1);
  assert.equal(report.summary.deleteWarningOutsideKernel, 0);
  assert.equal(report.summary.roslynAnalyzerWired, true);
  assert.equal(report.summary.mcpAppErrors, 0);
  assert.equal(report.summary.domainErrors, 0);
  assert(report.summary.domainSopCount >= 7);
});
