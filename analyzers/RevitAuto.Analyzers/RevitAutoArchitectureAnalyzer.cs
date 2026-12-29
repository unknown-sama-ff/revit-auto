using System.Collections.Immutable;
using Microsoft.CodeAnalysis;
using Microsoft.CodeAnalysis.CSharp;
using Microsoft.CodeAnalysis.CSharp.Syntax;
using Microsoft.CodeAnalysis.Diagnostics;

namespace RevitAuto.Analyzers;

/// <summary>
/// Compile-time architectural invariants for RevitAutoV27 (P3):
/// RA001: Unified Failure & Transaction Kernel enforcement (single IFailuresPreprocessor, zero blind DeleteWarning, no unprotected Transactions).
/// RA002: Native Revit IDisposable wrapper ownership enforcement (FilteredElementCollector, Options, SolidOptions, Outline, ElementFilter).
/// RA003: AL-008 static BuiltInCategory/BuiltInParameter array initializer prohibition.
/// RA004: Compile-time read-only service honesty guard (forbids Commit/Assimilate/Delete/Save/SaveAs/Close in read-only services).
/// RA005: Strict finite JSON & exact unit conversion guard (forbids AllowNamedFloatingPointLiterals and approximate 3.2808/0.00328 literals).
/// </summary>
[DiagnosticAnalyzer(LanguageNames.CSharp)]
public sealed class RevitAutoArchitectureAnalyzer : DiagnosticAnalyzer
{
    public const string FailureKernelRuleId = "RA001";
    public const string NativeDisposeRuleId = "RA002";
    public const string StaticEnumArrayRuleId = "RA003";
    public const string ReadOnlyHonestyRuleId = "RA004";
    public const string PrecisionAndFiniteRuleId = "RA005";

    private static readonly DiagnosticDescriptor RA001Preprocessor = new(
        FailureKernelRuleId,
        "Scattered IFailuresPreprocessor implementation",
        "Type '{0}' must not implement IFailuresPreprocessor directly; route all transactions through UnifiedFailureKernel via RevitTransactionRunner",
        "RevitAuto.Architecture",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA001DeleteWarning = new(
        FailureKernelRuleId,
        "Direct FailuresAccessor.DeleteWarning outside UnifiedFailureKernel",
        "Direct call to FailuresAccessor.DeleteWarning outside UnifiedFailureKernel is forbidden; use UnifiedFailureKernel allowlist policy",
        "RevitAuto.Architecture",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA001RawTransaction = new(
        FailureKernelRuleId,
        "Unprotected Revit Transaction without UnifiedFailureKernel",
        "Raw 'new Transaction(...)' must be started or attached through RevitTransactionRunner.Start/Attach to enforce UnifiedFailureKernel",
        "RevitAuto.Architecture",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA002Dispose = new(
        NativeDisposeRuleId,
        "Un-disposed native Revit IDisposable wrapper",
        "Native Revit disposable '{0}' must be owned by a 'using' declaration/statement or returned to caller (or wrapped in NativeCollector.Run)",
        "RevitAuto.Reliability",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA003StaticEnumArray = new(
        StaticEnumArrayRuleId,
        "Static Revit enum array initializer (AL-008)",
        "Static field '{0}' must not initialize a BuiltInCategory/BuiltInParameter array at type load time (AL-008 RuntimeHelpers.InitializeArray / cross-version .cctor crash risk)",
        "RevitAuto.CrossVersion",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA004ReadOnlyMutation = new(
        ReadOnlyHonestyRuleId,
        "Mutating Revit API invoked inside read-only service",
        "Read-only service '{0}' must not invoke mutating Revit API '{1}'",
        "RevitAuto.Honesty",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA005NamedFloats = new(
        PrecisionAndFiniteRuleId,
        "Non-finite JSON floating-point serialization enabled",
        "JsonNumberHandling.AllowNamedFloatingPointLiterals is forbidden; serialize strictly finite numbers via JsonDefaults",
        "RevitAuto.Precision",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly DiagnosticDescriptor RA005ApproxUnit = new(
        PrecisionAndFiniteRuleId,
        "Approximate imperial/metric unit conversion literal",
        "Approximate unit conversion literal '{0}' is forbidden; use exact UnitMath.MmToFeet / UnitMath.FeetToMm (304.8 mm/ft)",
        "RevitAuto.Precision",
        DiagnosticSeverity.Error,
        isEnabledByDefault: true);

    private static readonly ImmutableHashSet<string> NativeDisposableTypeNames = ImmutableHashSet.Create(
        StringComparer.Ordinal,
        "Autodesk.Revit.DB.FilteredElementCollector",
        "Autodesk.Revit.DB.Options",
        "Autodesk.Revit.DB.SolidOptions",
        "Autodesk.Revit.DB.Outline");

    private static readonly ImmutableHashSet<string> ReadOnlyServiceTypeNames = ImmutableHashSet.Create(
        StringComparer.Ordinal,
        "RevitQueryService",
        "CollisionCheckService",
        "AuditService",
        "ArchitecturalGeometryAuditService",
        "CompletenessAuditService",
        "FederationAndCoordService",
        "BoqExtractService",
        "ElementDependencyService",
        "DocumentVersionDiffService",
        "LinkedModelService",
        "PointCloudReadService",
        "RebarAuditService",
        "SupportAccessAuditService",
        "MepDiagnosticsService",
        "MepConnectivityService",
        "MepSystemBalanceService",
        "ElectricalAuditService",
        "GbCodeCheckService",
        "DrawingAuditService",
        "FamilyAuditService",
        "StructuralAuditService",
        "CoordinationAuditService",
        "StairConnectionService",
        "ElementStorageSchemaService",
        "SheetLayoutService",
        "DrawingSourceService",
        "SavedVerifyService",
        "ModelOutlierService",
        "CadTraceIndexService",
        "ScheduleDataService");

    private static readonly ImmutableHashSet<string> ForbiddenReadOnlyMembers = ImmutableHashSet.Create(
        StringComparer.Ordinal,
        "Autodesk.Revit.DB.Transaction.Commit",
        "Autodesk.Revit.DB.TransactionGroup.Assimilate",
        "Autodesk.Revit.DB.Document.Delete",
        "Autodesk.Revit.DB.Document.Save",
        "Autodesk.Revit.DB.Document.SaveAs",
        "Autodesk.Revit.DB.Document.Close");

    public override ImmutableArray<DiagnosticDescriptor> SupportedDiagnostics => ImmutableArray.Create(
        RA001Preprocessor,
        RA001DeleteWarning,
        RA001RawTransaction,
        RA002Dispose,
        RA003StaticEnumArray,
        RA004ReadOnlyMutation,
        RA005NamedFloats,
        RA005ApproxUnit);

    public override void Initialize(AnalysisContext context)
    {
        context.ConfigureGeneratedCodeAnalysis(GeneratedCodeAnalysisFlags.None);
        context.EnableConcurrentExecution();

        context.RegisterSymbolAction(AnalyzeNamedType, SymbolKind.NamedType);
        context.RegisterSyntaxNodeAction(AnalyzeInvocation, SyntaxKind.InvocationExpression);
        context.RegisterSyntaxNodeAction(AnalyzeObjectCreation, SyntaxKind.ObjectCreationExpression, SyntaxKind.ImplicitObjectCreationExpression);
        context.RegisterSyntaxNodeAction(AnalyzeFieldDeclaration, SyntaxKind.FieldDeclaration);
        context.RegisterSyntaxNodeAction(AnalyzeMemberAccess, SyntaxKind.SimpleMemberAccessExpression);
        context.RegisterSyntaxNodeAction(AnalyzeNumericLiteral, SyntaxKind.NumericLiteralExpression);
    }

    private static void AnalyzeNamedType(SymbolAnalysisContext context)
    {
        if (context.Symbol is not INamedTypeSymbol type || type.TypeKind is not (TypeKind.Class or TypeKind.Struct))
            return;
        if (string.Equals(type.Name, "UnifiedFailureKernel", StringComparison.Ordinal))
            return;

        foreach (var iface in type.AllInterfaces)
        {
            if (iface.ToDisplayString() == "Autodesk.Revit.DB.IFailuresPreprocessor")
            {
                var location = type.Locations.FirstOrDefault() ?? Location.None;
                context.ReportDiagnostic(Diagnostic.Create(RA001Preprocessor, location, type.Name));
                return;
            }
        }
    }

    private static void AnalyzeInvocation(SyntaxNodeAnalysisContext context)
    {
        var invocation = (InvocationExpressionSyntax)context.Node;
        var symbol = context.SemanticModel.GetSymbolInfo(invocation, context.CancellationToken).Symbol as IMethodSymbol;
        if (symbol is null) return;

        var containingType = symbol.ContainingType?.ToDisplayString();
        var fullMember = containingType is null ? symbol.Name : $"{containingType}.{symbol.Name}";

        // RA001: Direct FailuresAccessor.DeleteWarning outside UnifiedFailureKernel
        if (fullMember == "Autodesk.Revit.DB.FailuresAccessor.DeleteWarning" &&
            !IsInsideType(context.ContainingSymbol, "UnifiedFailureKernel"))
        {
            context.ReportDiagnostic(Diagnostic.Create(RA001DeleteWarning, invocation.GetLocation()));
        }

        // RA004: Mutating Revit API inside read-only services
        if (ForbiddenReadOnlyMembers.Contains(fullMember))
        {
            var enclosing = context.ContainingSymbol?.ContainingType;
            if (enclosing is not null && IsReadOnlyContext(context.ContainingSymbol, enclosing))
            {
                context.ReportDiagnostic(Diagnostic.Create(RA004ReadOnlyMutation, invocation.GetLocation(), enclosing.Name, fullMember));
            }
        }
    }

    private static void AnalyzeObjectCreation(SyntaxNodeAnalysisContext context)
    {
        var creation = (BaseObjectCreationExpressionSyntax)context.Node;
        var type = context.SemanticModel.GetTypeInfo(creation, context.CancellationToken).Type as INamedTypeSymbol;
        if (type is null) return;

        var fullName = type.ToDisplayString();

        // RA001: Every new Transaction(...) outside RevitTransactionRunner must route through RevitTransactionRunner
        if (fullName == "Autodesk.Revit.DB.Transaction" &&
            !IsInsideType(context.ContainingSymbol, "RevitTransactionRunner"))
        {
            var scope = FindEnclosingExecutableBlock(creation);
            if (scope is not null && !ScopeUsesFailureKernel(scope))
            {
                context.ReportDiagnostic(Diagnostic.Create(RA001RawTransaction, creation.GetLocation()));
            }
            return;
        }

        // RA002: Native Revit IDisposable wrappers must be owned by using or transferred via return
        if (IsTrackedNativeDisposable(type) && !IsProperlyOwnedDisposable(creation))
        {
            context.ReportDiagnostic(Diagnostic.Create(RA002Dispose, creation.GetLocation(), type.Name));
        }
    }

    private static void AnalyzeFieldDeclaration(SyntaxNodeAnalysisContext context)
    {
        var fieldDecl = (FieldDeclarationSyntax)context.Node;
        if (!fieldDecl.Modifiers.Any(m => m.IsKind(SyntaxKind.StaticKeyword)))
            return;

        foreach (var variable in fieldDecl.Declaration.Variables)
        {
            if (variable.Initializer is null) continue;
            if (context.SemanticModel.GetDeclaredSymbol(variable, context.CancellationToken) is not IFieldSymbol field)
                continue;

            if (IsRevitEnumArrayType(field.Type) || InitializerCreatesRevitEnumArray(variable.Initializer.Value, context.SemanticModel, context.CancellationToken))
            {
                context.ReportDiagnostic(Diagnostic.Create(RA003StaticEnumArray, variable.Identifier.GetLocation(), field.Name));
            }
        }
    }

    private static void AnalyzeMemberAccess(SyntaxNodeAnalysisContext context)
    {
        var member = (MemberAccessExpressionSyntax)context.Node;
        if (member.Name.Identifier.ValueText != "AllowNamedFloatingPointLiterals") return;
        var symbol = context.SemanticModel.GetSymbolInfo(member, context.CancellationToken).Symbol;
        if (symbol?.ContainingType?.ToDisplayString() == "System.Text.Json.Serialization.JsonNumberHandling")
        {
            context.ReportDiagnostic(Diagnostic.Create(RA005NamedFloats, member.GetLocation()));
        }
    }

    private static void AnalyzeNumericLiteral(SyntaxNodeAnalysisContext context)
    {
        var literal = (LiteralExpressionSyntax)context.Node;
        var text = literal.Token.Text.TrimEnd('d', 'D', 'f', 'F', 'm', 'M');
        if (text.StartsWith("3.2808", StringComparison.Ordinal) ||
            text.StartsWith("0.00328", StringComparison.Ordinal))
        {
            context.ReportDiagnostic(Diagnostic.Create(RA005ApproxUnit, literal.GetLocation(), literal.Token.Text));
        }
    }

    private static bool IsInsideType(ISymbol? symbol, string typeName)
    {
        for (var cur = symbol as INamedTypeSymbol ?? symbol?.ContainingType; cur is not null; cur = cur.ContainingType)
        {
            if (string.Equals(cur.Name, typeName, StringComparison.Ordinal)) return true;
        }
        return false;
    }

    private static bool IsReadOnlyContext(ISymbol? member, INamedTypeSymbol enclosingType)
    {
        if (ReadOnlyServiceTypeNames.Contains(enclosingType.Name))
            return true;
        if (member is not null && HasReadOnlyAttribute(member))
            return true;
        return HasReadOnlyAttribute(enclosingType);
    }

    private static bool HasReadOnlyAttribute(ISymbol symbol) =>
        symbol.GetAttributes().Any(a =>
            a.AttributeClass?.Name is "ReadOnlyRevitCommandAttribute" or "ReadOnlyRevitCommand");

    private static SyntaxNode? FindEnclosingExecutableBlock(SyntaxNode node)
    {
        for (var cur = node.Parent; cur is not null; cur = cur.Parent)
        {
            if (cur is BaseMethodDeclarationSyntax or LocalFunctionStatementSyntax or AnonymousFunctionExpressionSyntax)
                return cur;
        }
        return null;
    }

    private static bool ScopeUsesFailureKernel(SyntaxNode scope)
    {
        foreach (var inv in scope.DescendantNodes().OfType<InvocationExpressionSyntax>())
        {
            var text = inv.Expression.ToString();
            if (text.Contains("RevitTransactionRunner.Start", StringComparison.Ordinal) ||
                text.Contains("RevitTransactionRunner.Attach", StringComparison.Ordinal) ||
                text.EndsWith(".SetFailuresPreprocessor", StringComparison.Ordinal))
                return true;
        }
        return false;
    }

    private static bool IsTrackedNativeDisposable(INamedTypeSymbol type)
    {
        if (NativeDisposableTypeNames.Contains(type.ToDisplayString()))
            return true;
        for (var b = type.BaseType; b is not null; b = b.BaseType)
        {
            if (b.ToDisplayString() == "Autodesk.Revit.DB.ElementFilter")
                return true;
        }
        return false;
    }

    private static bool IsProperlyOwnedDisposable(BaseObjectCreationExpressionSyntax creation)
    {
        SyntaxNode current = creation;
        // Walk up fluent chains (e.g., new FilteredElementCollector(doc).OfClass(...).WhereElementIsNotElementType())
        while (current.Parent is MemberAccessExpressionSyntax or InvocationExpressionSyntax or ParenthesizedExpressionSyntax or ConditionalExpressionSyntax)
        {
            current = current.Parent;
        }

        // Owned by `using var x = ...;`
        if (current.Parent is EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax { Parent: VariableDeclarationSyntax { Parent: LocalDeclarationStatementSyntax localDecl } } } &&
            localDecl.UsingKeyword.IsKind(SyntaxKind.UsingKeyword))
            return true;

        // Owned by `using (var x = ...)` or `using (new ...)`
        if (current.Parent is UsingStatementSyntax)
            return true;
        if (current.Parent is EqualsValueClauseSyntax { Parent: VariableDeclaratorSyntax { Parent: VariableDeclarationSyntax { Parent: UsingStatementSyntax } } })
            return true;

        // Ownership explicitly transferred to caller via return / expression body (e.g., NativeCollector or Options factory)
        if (current.Parent is ReturnStatementSyntax or ArrowExpressionClauseSyntax)
            return true;

        return false;
    }

    private static bool IsRevitEnumArrayType(ITypeSymbol type) =>
        type is IArrayTypeSymbol array && IsRevitEnum(array.ElementType);

    private static bool IsRevitEnum(ITypeSymbol type) =>
        type.ToDisplayString() is "Autodesk.Revit.DB.BuiltInCategory" or "Autodesk.Revit.DB.BuiltInParameter";

    private static bool InitializerCreatesRevitEnumArray(ExpressionSyntax expr, SemanticModel model, CancellationToken ct)
    {
        if (expr is ArrayCreationExpressionSyntax or ImplicitArrayCreationExpressionSyntax or CollectionExpressionSyntax)
        {
            var typeInfo = model.GetTypeInfo(expr, ct);
            if (typeInfo.Type is IArrayTypeSymbol arr && IsRevitEnum(arr.ElementType))
                return true;
            if (typeInfo.ConvertedType is IArrayTypeSymbol carr && IsRevitEnum(carr.ElementType))
                return true;
        }
        return false;
    }
}
