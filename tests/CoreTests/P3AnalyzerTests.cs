using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.Diagnostics;
using RevitAuto.Analyzers;

internal static class P3AnalyzerTests
{
    private const string RevitStubs = """
        using System;
        namespace Autodesk.Revit.DB
        {
            public enum BuiltInCategory { OST_Walls = -2000011, OST_Floors = -2000032 }
            public enum BuiltInParameter { ALL_MODEL_MARK = -1001203 }
            public enum FailureProcessingResult { Continue, ProceedWithRollBack }
            public enum TransactionStatus { Started, Committed, RolledBack }
            public interface IFailuresPreprocessor { FailureProcessingResult PreprocessFailures(FailuresAccessor a); }
            public class FailuresAccessor { public void DeleteWarning(object f) {} }
            public class FailureHandlingOptions { public FailureHandlingOptions SetFailuresPreprocessor(IFailuresPreprocessor p) => this; }
            public class Document { public void Delete(object id) {} public void Save() {} public void SaveAs(string p) {} public void Close() {} }
            public class Transaction : IDisposable
            {
                public Transaction(Document d, string n) {}
                public TransactionStatus Start() => TransactionStatus.Started;
                public TransactionStatus Commit() => TransactionStatus.Committed;
                public TransactionStatus RollBack() => TransactionStatus.RolledBack;
                public FailureHandlingOptions GetFailureHandlingOptions() => new();
                public void SetFailureHandlingOptions(FailureHandlingOptions o) {}
                public void Dispose() {}
            }
            public class TransactionGroup : IDisposable
            {
                public TransactionGroup(Document d, string n) {}
                public TransactionStatus Assimilate() => TransactionStatus.Committed;
                public TransactionStatus RollBack() => TransactionStatus.RolledBack;
                public void Dispose() {}
            }
            public class FilteredElementCollector : IDisposable
            {
                public FilteredElementCollector(Document d) {}
                public FilteredElementCollector WherePasses(ElementFilter f) => this;
                public void Dispose() {}
            }
            public class Options : IDisposable { public void Dispose() {} }
            public class Outline : IDisposable { public void Dispose() {} }
            public abstract class ElementFilter : IDisposable { public void Dispose() {} }
            public class ElementOwnerViewFilter : ElementFilter { public ElementOwnerViewFilter(int id) {} }
        }
        namespace RevitAutoV27
        {
            using Autodesk.Revit.DB;
            [AttributeUsage(AttributeTargets.Class | AttributeTargets.Method)]
            internal sealed class ReadOnlyRevitCommandAttribute : Attribute {}
            internal sealed class UnifiedFailureKernel : IFailuresPreprocessor
            {
                public FailureProcessingResult PreprocessFailures(FailuresAccessor a) { a.DeleteWarning(new object()); return FailureProcessingResult.Continue; }
            }
            internal static class RevitTransactionRunner
            {
                public static UnifiedFailureKernel Start(Transaction t) => new();
            }
        }
        """;

    private static readonly MetadataReference[] BaseReferences = ((string)AppContext.GetData("TRUSTED_PLATFORM_ASSEMBLIES")!)
        .Split(Path.PathSeparator)
        .Select(file => (MetadataReference)MetadataReference.CreateFromFile(file))
        .ToArray();

    private static ImmutableArray<Diagnostic> Analyze(string source)
    {
        var compilation = CSharpCompilation.Create(
            "AnalyzerTestAssembly",
            [CSharpSyntaxTree.ParseText(RevitStubs), CSharpSyntaxTree.ParseText(source)],
            BaseReferences,
            new CSharpCompilationOptions(OutputKind.DynamicallyLinkedLibrary));

        var analyzers = ImmutableArray.Create<DiagnosticAnalyzer>(new RevitAutoArchitectureAnalyzer());
        var withAnalyzers = compilation.WithAnalyzers(analyzers);
        return withAnalyzers.GetAnalyzerDiagnosticsAsync().GetAwaiter().GetResult();
    }

    public static void Run(Action<string, Action> test)
    {
        test("P3: RA001 rejects scattered IFailuresPreprocessor, direct DeleteWarning, and unprotected Transactions", () =>
        {
            const string bad = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal sealed class RoguePreprocessor : IFailuresPreprocessor
                    {
                        public FailureProcessingResult PreprocessFailures(FailuresAccessor a)
                        {
                            a.DeleteWarning(new object());
                            return FailureProcessingResult.Continue;
                        }
                    }
                    internal static class BadTx
                    {
                        public static void Run(Document d)
                        {
                            using var tx = new Transaction(d, "raw");
                            tx.Start();
                            tx.Commit();
                        }
                    }
                }
                """;
            var diags = Analyze(bad).Where(d => d.Id == RevitAutoArchitectureAnalyzer.FailureKernelRuleId).ToArray();
            if (diags.Length != 3 || diags.Any(d => d.Severity != DiagnosticSeverity.Error))
                throw new Exception($"Expected 3 RA001 errors, got {diags.Length}: {string.Join("; ", diags.Select(d => d.GetMessage()))}");

            const string good = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class GoodTx
                    {
                        public static void Run(Document d)
                        {
                            using var tx = new Transaction(d, "safe");
                            RevitTransactionRunner.Start(tx);
                            tx.Commit();
                        }
                    }
                }
                """;
            var goodDiags = Analyze(good).Where(d => d.Id == RevitAutoArchitectureAnalyzer.FailureKernelRuleId).ToArray();
            if (goodDiags.Length != 0)
                throw new Exception($"Expected 0 RA001 errors on compliant code, got {goodDiags.Length}.");
        });

        test("P3: RA002 rejects un-disposed FilteredElementCollector, Options, Outline, and ElementFilter subclasses", () =>
        {
            const string bad = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class Leaky
                    {
                        public static void Scan(Document d)
                        {
                            var c = new FilteredElementCollector(d).WherePasses(new ElementOwnerViewFilter(1));
                            var o = new Options();
                            var b = new Outline();
                        }
                    }
                }
                """;
            var diags = Analyze(bad).Where(d => d.Id == RevitAutoArchitectureAnalyzer.NativeDisposeRuleId).ToArray();
            if (diags.Length != 4)
                throw new Exception($"Expected 4 RA002 errors, got {diags.Length}: {string.Join("; ", diags.Select(d => d.GetMessage()))}");

            const string good = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class Clean
                    {
                        public static Options CreateOptions() => new Options();
                        public static void Scan(Document d)
                        {
                            using var f = new ElementOwnerViewFilter(1);
                            using var c = new FilteredElementCollector(d).WherePasses(f);
                            using var o = new Options();
                            using var b = new Outline();
                        }
                    }
                }
                """;
            var goodDiags = Analyze(good).Where(d => d.Id == RevitAutoArchitectureAnalyzer.NativeDisposeRuleId).ToArray();
            if (goodDiags.Length != 0)
                throw new Exception($"Expected 0 RA002 errors on compliant code, got {goodDiags.Length}.");
        });

        test("P3: RA003 rejects AL-008 static BuiltInCategory/BuiltInParameter array initializers", () =>
        {
            const string bad = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class StaticEnumCrash
                    {
                        private static readonly BuiltInCategory[] Cats = new[] { BuiltInCategory.OST_Walls };
                        private static readonly BuiltInParameter[] Params = [BuiltInParameter.ALL_MODEL_MARK];
                    }
                }
                """;
            var diags = Analyze(bad).Where(d => d.Id == RevitAutoArchitectureAnalyzer.StaticEnumArrayRuleId).ToArray();
            if (diags.Length != 2)
                throw new Exception($"Expected 2 RA003 errors, got {diags.Length}.");

            const string good = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class SafeEnums
                    {
                        private static BuiltInCategory[] Cats() => [BuiltInCategory.OST_Walls];
                    }
                }
                """;
            var goodDiags = Analyze(good).Where(d => d.Id == RevitAutoArchitectureAnalyzer.StaticEnumArrayRuleId).ToArray();
            if (goodDiags.Length != 0)
                throw new Exception($"Expected 0 RA003 errors on method-scoped enums, got {goodDiags.Length}.");
        });

        test("P3: RA004 enforces read-only honesty on query services and [ReadOnlyRevitCommand] methods", () =>
        {
            const string bad = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class RevitQueryService
                    {
                        public static void Sneaky(Document d)
                        {
                            d.Delete(1);
                            d.Save();
                            using var tx = new Transaction(d, "sneaky");
                            RevitTransactionRunner.Start(tx);
                            tx.Commit();
                        }
                    }
                }
                """;
            var diags = Analyze(bad).Where(d => d.Id == RevitAutoArchitectureAnalyzer.ReadOnlyHonestyRuleId).ToArray();
            if (diags.Length != 3)
                throw new Exception($"Expected 3 RA004 errors, got {diags.Length}: {string.Join("; ", diags.Select(d => d.GetMessage()))}");

            const string good = """
                using Autodesk.Revit.DB;
                namespace RevitAutoV27
                {
                    internal static class RevitQueryService
                    {
                        public static void RollbackOnlyProbe(Document d)
                        {
                            using var tx = new Transaction(d, "probe");
                            RevitTransactionRunner.Start(tx);
                            tx.RollBack();
                        }
                    }
                }
                """;
            var goodDiags = Analyze(good).Where(d => d.Id == RevitAutoArchitectureAnalyzer.ReadOnlyHonestyRuleId).ToArray();
            if (goodDiags.Length != 0)
                throw new Exception($"Expected 0 RA004 errors on rollback-only probe, got {goodDiags.Length}.");
        });

        test("P3: RA005 forbids AllowNamedFloatingPointLiterals and approximate 3.2808/0.00328 literals", () =>
        {
            const string bad = """
                using System.Text.Json.Serialization;
                namespace RevitAutoV27
                {
                    internal static class Imprecise
                    {
                        public static JsonNumberHandling Mode => JsonNumberHandling.AllowNamedFloatingPointLiterals;
                        public static double ToFeet(double m) => m * 3.28084;
                        public static double MmToFeetApprox(double mm) => mm * 0.00328084;
                    }
                }
                """;
            var diags = Analyze(bad).Where(d => d.Id == RevitAutoArchitectureAnalyzer.PrecisionAndFiniteRuleId).ToArray();
            if (diags.Length != 3)
                throw new Exception($"Expected 3 RA005 errors, got {diags.Length}: {string.Join("; ", diags.Select(d => d.GetMessage()))}");
        });
    }
}
