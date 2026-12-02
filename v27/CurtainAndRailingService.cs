using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Architecture;

namespace RevitAutoV27;

internal static class CurtainAndRailingService
{
    private static BridgeException Invalid(string message) => new("invalid_operation", message);
    private static double Mm(double value) => UnitUtils.ConvertToInternalUnits(value, UnitTypeId.Millimeters);

    public static void Validate(Document doc, JsonElement op, Func<JsonElement, Element?> checkElement)
    {
        CurtainAndRailingRules.Validate(op);
        var kind = JsonDefaults.String(op, "operationType");
        if (kind == "configure_curtain_wall_type")
        {
            var wtEl = checkElement(JsonDefaults.Get(op, "wallTypeId"));
            if (wtEl is not null)
            {
                if (wtEl is not WallType wt || wt.Kind != WallKind.Curtain)
                    throw Invalid($"wallTypeId {wtEl.Id.Value} must be a Curtain WallType.");
            }
            foreach (var mf in new[]
            {
                "verticalInteriorMullionTypeId", "verticalBorder1MullionTypeId", "verticalBorder2MullionTypeId",
                "horizontalInteriorMullionTypeId", "horizontalBorder1MullionTypeId", "horizontalBorder2MullionTypeId"
            })
            {
                if (op.TryGetProperty(mf, out var mv) && mv.ValueKind != JsonValueKind.Null)
                {
                    var mEl = checkElement(mv);
                    if (mEl is not null && mEl is not MullionType)
                        throw Invalid($"{mf} ({mEl.Id.Value}) must refer to a MullionType.");
                }
            }
            if (op.TryGetProperty("curtainPanelTypeId", out var pv) && pv.ValueKind != JsonValueKind.Null)
            {
                var pEl = checkElement(pv);
                if (pEl is not null && pEl is not (PanelType or FamilySymbol or WallType))
                    throw Invalid($"curtainPanelTypeId ({pEl.Id.Value}) must refer to a PanelType, FamilySymbol, or WallType.");
            }
        }
        else if (kind == "configure_railing_type")
        {
            var rtEl = checkElement(JsonDefaults.Get(op, "railingTypeId"));
            if (rtEl is not null && rtEl is not RailingType)
                throw Invalid($"railingTypeId {rtEl.Id.Value} must refer to a RailingType.");
            foreach (var mf in new[] { "topRailMaterialId", "handRailMaterialId", "balusterMaterialId" })
            {
                if (op.TryGetProperty(mf, out var mv))
                {
                    var mEl = checkElement(mv);
                    if (mEl is not null && mEl is not Material)
                        throw Invalid($"{mf} ({mEl.Id.Value}) must refer to a Material.");
                }
            }
        }
    }

    public static OperationReceipt Execute(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        CurtainAndRailingRules.Validate(op);
        return JsonDefaults.String(op, "operationType") switch
        {
            "configure_curtain_wall_type" => ExecuteConfigureCurtainWallType(doc, op, resolveId),
            "configure_railing_type" => ExecuteConfigureRailingType(doc, op, resolveId),
            var kind => throw Invalid($"Unsupported curtain/railing operation '{kind}'.")
        };
    }

    private static OperationReceipt ExecuteConfigureCurtainWallType(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var wtId = resolveId(JsonDefaults.Get(op, "wallTypeId"));
        var wt = doc.GetElement(wtId) as WallType ?? throw Invalid($"WallType {wtId.Value} was not found.");
        if (wt.Kind != WallKind.Curtain)
            throw Invalid($"WallType '{wt.Name}' ({wt.Id.Value}) is {wt.Kind}, not a Curtain WallType.");

        var applied = new List<string>();
        var verify = new List<Action>();
        Parameter Writable(BuiltInParameter bip, StorageType storage)
        {
            if (wt.get_Parameter(bip) is not { IsReadOnly: false } parameter || parameter.StorageType != storage)
                throw Invalid($"Curtain WallType '{wt.Name}' has no writable {storage} parameter {bip}.");
            return parameter;
        }
        void RequireMatch(bool matches, string label)
        {
            if (!matches) throw Invalid($"Native curtain wall type setting '{label}' differs from the request; roll back.");
        }
        void SetIntParam(BuiltInParameter bip, int value, string label)
        {
            var p = Writable(bip, StorageType.Integer);
            if (p.AsInteger() != value && !p.Set(value)) throw Invalid($"Revit rejected {label}={value} on WallType '{wt.Name}'.");
            verify.Add(() => RequireMatch(wt.get_Parameter(bip)?.AsInteger() == value, label));
            applied.Add(label);
        }
        void SetDoubleParam(BuiltInParameter bip, double internalValue, string label)
        {
            var p = Writable(bip, StorageType.Double);
            if (Math.Abs(p.AsDouble() - internalValue) > 1e-8 && !p.Set(internalValue))
                throw Invalid($"Revit rejected {label} on WallType '{wt.Name}'.");
            verify.Add(() => RequireMatch(wt.get_Parameter(bip) is { HasValue: true } actual &&
                Math.Abs(actual.AsDouble() - internalValue) <= 1e-8, label));
            applied.Add(label);
        }
        void SetElementIdParam(BuiltInParameter bip, ElementId id, string label)
        {
            var p = Writable(bip, StorageType.ElementId);
            if (p.AsElementId() != id && !p.Set(id)) throw Invalid($"Revit rejected {label}={id.Value} on WallType '{wt.Name}'.");
            verify.Add(() => RequireMatch(wt.get_Parameter(bip)?.AsElementId() == id, label));
            applied.Add(label);
        }

        if (JsonDefaults.String(op, "verticalGridLayout") is { } vl)
            SetIntParam(BuiltInParameter.SPACING_LAYOUT_VERT, CurtainAndRailingRules.ParseGridLayout(vl), "verticalGridLayout");
        if (op.TryGetProperty("verticalGridSpacingMm", out _))
            SetDoubleParam(BuiltInParameter.SPACING_LENGTH_VERT, Mm(PlanRules.Number(op, "verticalGridSpacingMm")), "verticalGridSpacingMm");
        if (JsonDefaults.String(op, "horizontalGridLayout") is { } hl)
            SetIntParam(BuiltInParameter.SPACING_LAYOUT_HORIZ, CurtainAndRailingRules.ParseGridLayout(hl), "horizontalGridLayout");
        if (op.TryGetProperty("horizontalGridSpacingMm", out _))
            SetDoubleParam(BuiltInParameter.SPACING_LENGTH_HORIZ, Mm(PlanRules.Number(op, "horizontalGridSpacingMm")), "horizontalGridSpacingMm");

        (string Field, BuiltInParameter Bip)[] mullionBindings =
        [
            ("verticalInteriorMullionTypeId", BuiltInParameter.AUTO_MULLION_INTERIOR_VERT),
            ("verticalBorder1MullionTypeId", BuiltInParameter.AUTO_MULLION_BORDER1_VERT),
            ("verticalBorder2MullionTypeId", BuiltInParameter.AUTO_MULLION_BORDER2_VERT),
            ("horizontalInteriorMullionTypeId", BuiltInParameter.AUTO_MULLION_INTERIOR_HORIZ),
            ("horizontalBorder1MullionTypeId", BuiltInParameter.AUTO_MULLION_BORDER1_HORIZ),
            ("horizontalBorder2MullionTypeId", BuiltInParameter.AUTO_MULLION_BORDER2_HORIZ)
        ];
        foreach (var (field, bip) in mullionBindings)
        {
            if (!op.TryGetProperty(field, out var val)) continue;
            var id = val.ValueKind == JsonValueKind.Null ? ElementId.InvalidElementId : resolveId(val);
            if (id != ElementId.InvalidElementId && doc.GetElement(id) is not MullionType)
                throw Invalid($"{field} ({id.Value}) is not a valid MullionType.");
            SetElementIdParam(bip, id, field);
        }

        if (op.TryGetProperty("curtainPanelTypeId", out var panelVal))
        {
            var id = panelVal.ValueKind == JsonValueKind.Null ? ElementId.InvalidElementId : resolveId(panelVal);
            if (id != ElementId.InvalidElementId && doc.GetElement(id) is not (PanelType or FamilySymbol or WallType))
                throw Invalid($"curtainPanelTypeId ({id.Value}) is not a valid curtain panel type.");
            SetElementIdParam(BuiltInParameter.AUTO_PANEL_WALL, id, "curtainPanelTypeId");
        }
        if (op.TryGetProperty("automaticallyEmbed", out var embedVal))
            SetIntParam(BuiltInParameter.ALLOW_AUTO_EMBED, embedVal.GetBoolean() ? 1 : 0, "automaticallyEmbed");
        if (JsonDefaults.String(op, "joinCondition") is { } jc)
            SetIntParam(BuiltInParameter.AUTO_JOIN_CONDITION, CurtainAndRailingRules.ParseJoinCondition(jc), "joinCondition");

        doc.Regenerate();
        foreach (var check in verify) check();

        return new([], [wt.Id.Value])
        {
            Evidence = new
            {
                wallTypeId = wt.Id.Value,
                wallTypeName = wt.Name,
                appliedSettings = applied.ToArray(),
                verticalGridLayout = wt.get_Parameter(BuiltInParameter.SPACING_LAYOUT_VERT)?.AsInteger(),
                verticalGridSpacingMm = wt.get_Parameter(BuiltInParameter.SPACING_LENGTH_VERT) is { HasValue: true } vs ? Math.Round(JsonDefaults.InternalToMm(vs.AsDouble()), 2) : (double?)null,
                horizontalGridLayout = wt.get_Parameter(BuiltInParameter.SPACING_LAYOUT_HORIZ)?.AsInteger(),
                horizontalGridSpacingMm = wt.get_Parameter(BuiltInParameter.SPACING_LENGTH_HORIZ) is { HasValue: true } hs ? Math.Round(JsonDefaults.InternalToMm(hs.AsDouble()), 2) : (double?)null,
                verticalInteriorMullionTypeId = wt.get_Parameter(BuiltInParameter.AUTO_MULLION_INTERIOR_VERT)?.AsElementId().Value,
                horizontalInteriorMullionTypeId = wt.get_Parameter(BuiltInParameter.AUTO_MULLION_INTERIOR_HORIZ)?.AsElementId().Value,
                curtainPanelTypeId = wt.get_Parameter(BuiltInParameter.AUTO_PANEL_WALL)?.AsElementId().Value,
                nativeReadbackVerified = true
            }
        };
    }

    private static OperationReceipt ExecuteConfigureRailingType(Document doc, JsonElement op, Func<JsonElement, ElementId> resolveId)
    {
        var rtId = resolveId(JsonDefaults.Get(op, "railingTypeId"));
        var rt = doc.GetElement(rtId) as RailingType ?? throw Invalid($"RailingType {rtId.Value} was not found.");
        var isolateSubTypes = !op.TryGetProperty("isolateSubTypes", out var isoEl) || isoEl.GetBoolean();
        var changed = new List<long> { rt.Id.Value };
        var applied = new List<string>();
        long? copiedTopRailFromId = null;
        long? copiedHandRailFromId = null;
        var handMaterials = new List<(bool IsPrimary, ElementId TypeId, ElementId MaterialId)>();
        void SetRailMaterial(ElementType type, ElementId materialId)
        {
            if (type.get_Parameter(BuiltInParameter.CONTINUOUSRAIL_MATERIALS_PARAM) is not
                { StorageType: StorageType.ElementId } parameter ||
                (parameter.AsElementId() != materialId && (parameter.IsReadOnly || !parameter.Set(materialId))))
                throw Invalid($"Revit refused material assignment on rail subtype '{type.Name}'.");
        }
        static ElementId? ReadRailMaterial(ElementType? type) =>
            type?.get_Parameter(BuiltInParameter.CONTINUOUSRAIL_MATERIALS_PARAM) is { StorageType: StorageType.ElementId } parameter
                ? parameter.AsElementId() : null;

        if (op.TryGetProperty("useTopRail", out var utrEl))
        {
            var p = rt.get_Parameter(BuiltInParameter.RAILING_SYSTEM_HAS_TOP_RAIL);
            var expected = utrEl.GetBoolean() ? 1 : 0;
            if (p is not { StorageType: StorageType.Integer } || (p.AsInteger() != expected && (p.IsReadOnly || !p.Set(expected))))
                throw Invalid($"Revit refused useTopRail on RailingType '{rt.Name}'.");
            applied.Add("useTopRail");
        }
        if (op.TryGetProperty("topRailHeightMm", out _))
        {
            var heightMm = PlanRules.Number(op, "topRailHeightMm");
            rt.TopRailHeight = Mm(heightMm);
            applied.Add("topRailHeightMm");
        }

        // Handle TopRailType transitions and/or material with optional exclusive isolation
        var wantTopTransition = JsonDefaults.String(op, "topRailTransitions");
        RailTransitionOption? expectedTransition = null;
        ElementId? expectedTopRailType = null;
        var wantTopMat = op.TryGetProperty("topRailMaterialId", out var topMatEl) ? resolveId(topMatEl) : ElementId.InvalidElementId;
        if (wantTopMat != ElementId.InvalidElementId && doc.GetElement(wantTopMat) is not Material)
            throw Invalid($"topRailMaterialId {wantTopMat.Value} is not a Material.");

        if (wantTopTransition is not null || wantTopMat != ElementId.InvalidElementId)
        {
            var trTypeId = rt.TopRailType;
            if (trTypeId == ElementId.InvalidElementId || doc.GetElement(trTypeId) is not TopRailType trType)
                throw Invalid($"RailingType '{rt.Name}' has no TopRailType assigned.");
            if (isolateSubTypes)
            {
                var peers = new FilteredElementCollector(doc).OfClass(typeof(RailingType)).Cast<RailingType>()
                    .Count(other => other.Id != rt.Id && other.TopRailType == trType.Id);
                if (peers > 0)
                {
                    var dup = trType.Duplicate($"AI_TopRail_{rt.Id.Value}_{Guid.NewGuid():N}") as TopRailType
                        ?? throw Invalid("Revit failed to duplicate TopRailType for exclusive isolation.");
                    copiedTopRailFromId = trType.Id.Value;
                    rt.TopRailType = dup.Id;
                    trType = dup;
                }
            }
            if (wantTopTransition is not null)
            {
                expectedTransition = wantTopTransition switch
                {
                    "none" => RailTransitionOption.None,
                    "gooseneck" => RailTransitionOption.Gooseneck,
                    "simple" => RailTransitionOption.Simple,
                    _ => throw Invalid($"Unsupported topRailTransitions '{wantTopTransition}'.")
                };
                trType.Transition = expectedTransition.Value;
                applied.Add("topRailTransitions");
            }
            if (wantTopMat != ElementId.InvalidElementId)
            {
                SetRailMaterial(trType, wantTopMat);
                applied.Add("topRailMaterialId");
            }
            changed.Add(trType.Id.Value);
            expectedTopRailType = trType.Id;
        }

        if (op.TryGetProperty("handRailMaterialId", out var hrMatEl))
        {
            var hrMatId = resolveId(hrMatEl);
            if (doc.GetElement(hrMatId) is not Material)
                throw Invalid($"handRailMaterialId {hrMatId.Value} is not a Material.");
            foreach (var isPrimary in new[] { true, false })
            {
                var hrTypeId = isPrimary ? rt.PrimaryHandrailType : rt.SecondaryHandrailType;
                if (hrTypeId == ElementId.InvalidElementId || doc.GetElement(hrTypeId) is not HandRailType hrType) continue;
                if (isolateSubTypes)
                {
                    var peers = new FilteredElementCollector(doc).OfClass(typeof(RailingType)).Cast<RailingType>()
                        .Count(other => other.Id != rt.Id && (other.PrimaryHandrailType == hrType.Id || other.SecondaryHandrailType == hrType.Id));
                    if (peers > 0)
                    {
                        var dup = hrType.Duplicate($"AI_HandRail_{rt.Id.Value}_{Guid.NewGuid():N}") as HandRailType
                            ?? throw Invalid("Revit failed to duplicate HandRailType for exclusive isolation.");
                        copiedHandRailFromId ??= hrType.Id.Value;
                        if (isPrimary) rt.PrimaryHandrailType = dup.Id; else rt.SecondaryHandrailType = dup.Id;
                        hrType = dup;
                    }
                }
                SetRailMaterial(hrType, hrMatId);
                handMaterials.Add((isPrimary, hrType.Id, hrMatId));
                applied.Add(isPrimary ? "primaryHandRailMaterialId" : "secondaryHandRailMaterialId");
                changed.Add(hrType.Id.Value);
            }
            if (handMaterials.Count == 0) throw Invalid($"RailingType '{rt.Name}' has no handrail assigned.");
        }

        // Update NonContinuousRailStructure (intermediate horizontal rails) material when requested
        var railMatId = op.TryGetProperty("balusterMaterialId", out var balMatEl)
            ? resolveId(balMatEl)
            : ElementId.InvalidElementId;
        var updatedNonContinuousRails = 0;
        if (railMatId != ElementId.InvalidElementId)
        {
            if (doc.GetElement(railMatId) is not Material)
                throw Invalid($"balusterMaterialId {railMatId.Value} is not a Material.");
            var structure = rt.RailStructure;
            if (structure is not null)
            {
                var count = structure.GetNonContinuousRailCount();
                for (var i = 0; i < count; i++)
                {
                    var railInfo = structure.GetNonContinuousRail(i);
                    if (railInfo is not { IsValidObject: true } || !railInfo.IsValidNonContinuousRailMaterial(railMatId))
                        throw Invalid($"Revit refused material on non-continuous rail {i} of '{rt.Name}'.");
                    railInfo.MaterialId = railMatId;
                    updatedNonContinuousRails++;
                }
                if (updatedNonContinuousRails > 0) applied.Add("nonContinuousRailMaterials");
            }
            if (updatedNonContinuousRails == 0)
                throw Invalid($"RailingType '{rt.Name}' has no non-continuous rails to receive the requested material.");
        }

        doc.Regenerate();

        var finalTopRail = rt.TopRailType != ElementId.InvalidElementId ? doc.GetElement(rt.TopRailType) as TopRailType : null;
        if ((expectedTopRailType is not null && finalTopRail?.Id != expectedTopRailType) ||
            (expectedTransition is not null && finalTopRail?.Transition != expectedTransition) ||
            (wantTopMat != ElementId.InvalidElementId && ReadRailMaterial(finalTopRail) != wantTopMat) ||
            (op.TryGetProperty("topRailHeightMm", out _) && Math.Abs(rt.TopRailHeight - Mm(PlanRules.Number(op, "topRailHeightMm"))) > 1e-8) ||
            (op.TryGetProperty("useTopRail", out _) &&
                rt.get_Parameter(BuiltInParameter.RAILING_SYSTEM_HAS_TOP_RAIL)?.AsInteger() != (utrEl.GetBoolean() ? 1 : 0)))
            throw Invalid("Native top rail differs from the requested configuration; roll back.");
        foreach (var (isPrimary, handType, material) in handMaterials)
        {
            var actualType = isPrimary ? rt.PrimaryHandrailType : rt.SecondaryHandrailType;
            if (actualType != handType || ReadRailMaterial(doc.GetElement(actualType) as HandRailType) != material)
                throw Invalid("Native handrail type or material differs from the request; roll back.");
        }
        if (updatedNonContinuousRails > 0)
        {
            var structure = rt.RailStructure;
            if (structure is null || structure.GetNonContinuousRailCount() != updatedNonContinuousRails ||
                Enumerable.Range(0, updatedNonContinuousRails).Any(i => structure.GetNonContinuousRail(i)?.MaterialId != railMatId))
                throw Invalid("Native non-continuous rail material differs from the request; roll back.");
        }
        return new([], changed.Distinct().ToList())
        {
            Evidence = new
            {
                railingTypeId = rt.Id.Value,
                railingTypeName = rt.Name,
                topRailHeightMm = Math.Round(JsonDefaults.InternalToMm(rt.TopRailHeight), 2),
                topRailTypeId = rt.TopRailType == ElementId.InvalidElementId ? (long?)null : rt.TopRailType.Value,
                topRailTransitions = finalTopRail?.Transition.ToString(),
                topRailMaterialId = ReadRailMaterial(finalTopRail)?.Value,
                nonContinuousRailMaterialId = updatedNonContinuousRails > 0 ? railMatId.Value : (long?)null,
                copiedTopRailFromId,
                copiedHandRailFromId,
                updatedNonContinuousRails,
                appliedSettings = applied.ToArray(),
                nativeReadbackVerified = true
            }
        };
    }
}
