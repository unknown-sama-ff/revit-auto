using System.Text.Json;
using System.Text.Json.Serialization;

namespace RevitAutoV27;

internal sealed class FiniteDoubleJsonConverter : JsonConverter<double>
{
    public override double Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var value = reader.GetDouble();
        if (!double.IsFinite(value))
            throw new JsonException($"Non-finite double value ({value}) is forbidden in strict JSON.");
        return value;
    }

    public override void Write(Utf8JsonWriter writer, double value, JsonSerializerOptions options)
    {
        if (!double.IsFinite(value))
            throw new JsonException($"Non-finite double value ({value}) is forbidden in strict JSON.");
        writer.WriteNumberValue(value);
    }
}

internal sealed class FiniteFloatJsonConverter : JsonConverter<float>
{
    public override float Read(ref Utf8JsonReader reader, Type typeToConvert, JsonSerializerOptions options)
    {
        var value = reader.GetSingle();
        if (!float.IsFinite(value))
            throw new JsonException($"Non-finite float value ({value}) is forbidden in strict JSON.");
        return value;
    }

    public override void Write(Utf8JsonWriter writer, float value, JsonSerializerOptions options)
    {
        if (!float.IsFinite(value))
            throw new JsonException($"Non-finite float value ({value}) is forbidden in strict JSON.");
        writer.WriteNumberValue(value);
    }
}

internal static class JsonDefaults
{
    public static readonly JsonSerializerOptions Options = CreateOptions();

    private static JsonSerializerOptions CreateOptions()
    {
        var options = new JsonSerializerOptions
        {
            PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
            PropertyNameCaseInsensitive = true,
            DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull
        };
        options.Converters.Add(new FiniteDoubleJsonConverter());
        options.Converters.Add(new FiniteFloatJsonConverter());
        return options;
    }
    public static double RequireFinite(double value, string label) =>
        double.IsFinite(value) ? value : throw new BridgeException("non_finite_numeric_value", $"{label} must be a finite number.");
    public static double? FiniteOrNull(double value) => double.IsFinite(value) ? value : null;
    public static JsonElement Empty { get; } = JsonDocument.Parse("{}").RootElement.Clone();
    public static bool Has(JsonElement e, string name) => e.ValueKind == JsonValueKind.Object && e.TryGetProperty(name, out var v) && v.ValueKind != JsonValueKind.Null;
    public static JsonElement Get(JsonElement e, string name) => Has(e, name) ? e.GetProperty(name) : default;
    public static string? String(JsonElement e, string name) => Get(e, name) is { ValueKind: JsonValueKind.String } v ? v.GetString() : null;
    public static string StringOr(JsonElement e, string name, string fallback) => String(e, name) ?? fallback;
    public static long? Int64(JsonElement e, string name) => Get(e, name).ValueKind == JsonValueKind.Number && Get(e, name).TryGetInt64(out var n) ? n : null;
    public static double? Double(JsonElement e, string name) => Get(e, name).ValueKind == JsonValueKind.Number && Get(e, name).TryGetDouble(out var n) && double.IsFinite(n) ? n : null;
    public static bool Bool(JsonElement e, string name) => Get(e, name).ValueKind == JsonValueKind.True;
    public static JsonElement ObjectOrEmpty(JsonElement e, string name) => Get(e, name).ValueKind == JsonValueKind.Object ? Get(e, name) : Empty;
    public static IEnumerable<JsonElement> Array(JsonElement e, string name) => Get(e, name).ValueKind == JsonValueKind.Array ? Get(e, name).EnumerateArray().Select(x => x.Clone()) : [];
    public static double InternalToMm(double value) => UnitMath.FeetToMm(value, "internalFeet");
    public static double SquareMeters(double value) => UnitMath.SqFeetToSqMeters(value, "squareFeet");
}

internal sealed class BridgeException(string code, string message, object? details = null) : Exception(message)
{
    public string Code { get; } = code;
    public object? Details { get; } = details;
}
internal sealed record ApiError(string Code, string Message, object? Details = null);
internal sealed record CommandResult(bool Ok, object? Result, ApiError? Error)
{
    private string? preparedSerialization;
    public static CommandResult Success(object? result = null) => new(true, result, null);
    public static CommandResult Failure(string code, string message, object? details = null) => new(false, null, new(code, message, details));
    private string SerializeEnvelope() => JsonSerializer.Serialize(new { protocol = "revit-auto-2027-v2", ok = Ok, result = Result, error = Error }, JsonDefaults.Options);
    // Writes check the real envelope while their transaction group can still roll back.
    // Never use Serialize's transport fallback as evidence that a receipt is encodable.
    public CommandResult PrepareBounded(int reservedBytes = 0)
    {
        string encoded;
        try { encoded = SerializeEnvelope(); }
        catch (Exception exception) when (exception is ArgumentException or JsonException or NotSupportedException)
        { throw new BridgeException("response_serialization_failed", "The complete prospective receipt cannot be encoded; roll back before ending the transaction group.", new { exceptionType = exception.GetType().Name }); }
        CommandResponseBudget.RequireFits(encoded, reservedBytes);
        return this with { preparedSerialization = encoded };
    }
    public string Serialize()
    {
        if (preparedSerialization is not null) return preparedSerialization;
        try { return SerializeEnvelope(); }
        catch (Exception exception) when (exception is ArgumentException or JsonException or NotSupportedException)
        {
            // Return a valid envelope before the stream is disposed. The result/receipt
            // remains in native memory: a client must query its same plan ID, never retry writes.
            return JsonSerializer.Serialize(new { protocol="revit-auto-2027-v2", ok=false, error=new ApiError("response_serialization_failed", "The response could not be encoded as JSON. For a write, query the same planId; do not recreate or retry the write.", new { exceptionType=exception.GetType().Name }) }, JsonDefaults.Options);
        }
    }
}
internal static class CommandResponseBudget
{
    public const int MaxWireBytes = 16 * 1024 * 1024;
    // StreamWriter uses CRLF on Windows. Reserve both bytes even on other test hosts.
    public static void RequireFits(string encodedEnvelope, int reservedBytes = 0)
    {
        if (reservedBytes < 0) throw new ArgumentOutOfRangeException(nameof(reservedBytes));
        long bytes = System.Text.Encoding.UTF8.GetByteCount(encodedEnvelope);
        if (bytes + reservedBytes + 2 > MaxWireBytes)
            throw new BridgeException("response_too_large", "The complete plan or execution receipt exceeds the bounded bridge response. Narrow the reviewed plan; do not retry this failed write.", new { encodedBytes = bytes, reservedBytes, maxWireBytes = MaxWireBytes });
    }
}
internal sealed record BridgeSettings(int Port, string Token)
{
    public int PlanLifetimeMinutes { get; init; } = PlanLifetimePolicy.DefaultMinutes;
}
internal sealed record CommandEnvelope(string RequestId, string Method, JsonElement Params, long DeadlineUnixMs);
internal sealed class ModelPlan
{
    public string PlanId { get; } = Guid.NewGuid().ToString("N");
    public required string DocumentIdentity { get; init; }
    public required long DocumentRevision { get; init; }
    public required string Summary { get; init; }
    public string Source { get; init; } = "assistant";
    public required List<JsonElement> Operations { get; init; }
    public FamilyHostGeometryPreflight? FamilyHostGeometryPreflight { get; init; }
    public object? ElbowPreflight { get; init; }
    public string ExecutionMode { get; init; } = PlanExecutionRules.Atomic;
    public JsonElement? MepRouteGate { get; init; }
    public JsonElement? RfiChanges { get; init; }
    public bool DiagnosticPreviewOnly { get; init; }
    public bool CoordinationFirstArticleProbe { get; init; }
    public JsonElement[]? BimOperationPreviews { get; init; }
    public List<string> Warnings { get; } = [];
    public string Status { get; set; } = "pending";
    public DateTime ExpiresAtUtc { get; init; } = PlanLifetimePolicy.Expires(DateTime.UtcNow);
    public object? Receipt { get; set; }
    public object View() => ViewState(Status, Receipt);
    public object ProspectiveCommittedView(object receipt) => ViewState("committed", receipt);
    private object ViewState(string status, object? receipt) => new
    {
        planId = PlanId, documentIdentity = DocumentIdentity, documentRevision = DocumentRevision,
        source = Source, summary = Summary, operations = Operations, executionMode = ExecutionMode, mepRouteGate = MepRouteGate, rfiChanges=RfiChanges,
        familyHostGeometryPreflight = FamilyHostGeometryPreflight, elbowPreflight = ElbowPreflight,
        affectedCategories = Operations.Select(o => JsonDefaults.String(o, "category") ?? JsonDefaults.String(o, "operationType")).Distinct(),
        diagnosticPreviewOnly = DiagnosticPreviewOnly, coordinationFirstArticleProbe = CoordinationFirstArticleProbe, bimOperationPreviews = BimOperationPreviews, requiresExactBimApproval = BimOperationPreviews is not null || Operations.Any(StrictDeletionRules.Requested),
        warnings = Warnings, requiresConfirmation = true, confirmation = "User approval in chat",
        confirmationMode = "chat", requiresRevitConfirmation = false,
        status, expiresAtUtc = ExpiresAtUtc, receipt
    };
}

internal static class ViewConfigurationRules
{
    public static readonly HashSet<string> Allowed = new(StringComparer.Ordinal) { "viewRange", "crop", "discipline", "lightingCategories", "displayStyle", "detailLevel", "partsVisibility" };
    public static HashSet<string> Settings(JsonElement op)
    {
        var values=JsonDefaults.Get(op,"settings");
        if(values.ValueKind!=JsonValueKind.Array || values.GetArrayLength()==0 || values.GetArrayLength()>Allowed.Count)
            throw new BridgeException("invalid_view_settings","Provide an explicit non-empty settings list.");
        var selected=new HashSet<string>(StringComparer.Ordinal);
        foreach(var value in values.EnumerateArray())
            if(value.ValueKind!=JsonValueKind.String || !Allowed.Contains(value.GetString()!) || !selected.Add(value.GetString()!))
                throw new BridgeException("invalid_view_settings","Unknown or duplicate view setting.");
        if(JsonDefaults.Has(op,"discipline") && (!selected.Contains("discipline") || JsonDefaults.String(op,"discipline") is not ("Architectural" or "Structural" or "Mechanical" or "Electrical" or "Plumbing" or "Coordination")))
            throw new BridgeException("invalid_view_settings","Explicit discipline requires the discipline setting and a valid native name.");
        if(JsonDefaults.Has(op,"viewportId") != JsonDefaults.Has(op,"paperPoint")) throw new BridgeException("invalid_view_settings","Viewport recentering requires viewportId and paperPoint together.");
        if(JsonDefaults.Has(op,"paperPoint")) { var point=JsonDefaults.Get(op,"paperPoint"); PlanRules.Point(point); if(JsonDefaults.Double(point,"zMm") is double z && z!=0)throw new BridgeException("invalid_view_settings","Paper points use XY; requested zMm must be zero."); }
        if(JsonDefaults.Has(op,"parameters")) throw new BridgeException("invalid_view_settings","Use a separate explicit set_parameter operation; configure_view never ignores a parameter map.");
        if (op.TryGetProperty("cropBounds", out _))
        {
            if (!selected.Contains("crop")) throw new BridgeException("invalid_crop_bounds", "cropBounds requires the explicit crop setting.");
            CropBounds(op);
        }
        if (op.TryGetProperty("annotationCropActive", out _))
        {
            if (!selected.Contains("crop")) throw new BridgeException("invalid_view_settings", "annotationCropActive requires the explicit crop setting.");
            AnnotationCropActive(op);
        }
        return selected;
    }
    public static bool? AnnotationCropActive(JsonElement op)
    {
        if (!op.TryGetProperty("annotationCropActive", out var value)) return null;
        if (value.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw new BridgeException("invalid_view_settings", "annotationCropActive must be an explicit boolean.");
        return value.GetBoolean();
    }
    public static (double MinX, double MinY, double MaxX, double MaxY)? CropBounds(JsonElement op)
    {
        if (!op.TryGetProperty("cropBounds", out var bounds)) return null;
        ExactKeys(bounds, "min", "max");
        var min = JsonDefaults.Get(bounds, "min"); var max = JsonDefaults.Get(bounds, "max");
        ExactKeys(min, "xMm", "yMm"); ExactKeys(max, "xMm", "yMm");
        var x0 = PlanRules.Number(min, "xMm"); var y0 = PlanRules.Number(min, "yMm");
        var x1 = PlanRules.Number(max, "xMm"); var y1 = PlanRules.Number(max, "yMm");
        if (x1-x0 < 1 || y1-y0 < 1) throw new BridgeException("invalid_crop_bounds", "Crop rectangle must be ordered and at least 1 mm wide and high.");
        return (x0,y0,x1,y1);
    }
    private static void ExactKeys(JsonElement value, params string[] keys)
    {
        if (value.ValueKind != JsonValueKind.Object) throw new BridgeException("invalid_crop_bounds", "cropBounds must contain only min/max project XY points.");
        var names = value.EnumerateObject().Select(p=>p.Name).ToArray();
        if (names.Length != keys.Length || names.Distinct(StringComparer.Ordinal).Count() != keys.Length || keys.Any(k=>!names.Contains(k,StringComparer.Ordinal)))
            throw new BridgeException("invalid_crop_bounds", "Crop points accept only xMm/yMm; Z, rotation and unknown fields are rejected.");
    }
}

internal static class RevitCapabilities
{
    public const string PenetrationSleeveGeneration = "parametric-penetration-sleeve-family-v1";
    public static IReadOnlyList<string> MepAuthoring { get; } = Array.AsReadOnly(new[]
    {
        "mep-inline-accessory-family-v1", "duct-face-hosting-v1", "pipe-type-segments-v1"
    });
    public static IReadOnlyList<string> Native036 { get; } = Array.AsReadOnly(new[]
    {
        "mep-system-type-config-v1", "view-parameter-filter-v1", "mep-curve-endpoint-nudge-v1", "mep-flush-terminal-family-v1", "mep-sloped-pipe-v1", "mep-routing-preferences-v1", "mep-curve-resize-v1", "mep-penetration-sleeves-v1", "native-model-export-v1"
    });
}

internal static class StrictDeletionRules
{
    internal const string Feature = "strict-cascade-deletion-v1";
    internal const int Limit = 512;
    internal static bool Requested(JsonElement op) => JsonDefaults.String(op,"operationType") == "delete_element" && op.TryGetProperty("allowedDeletionIds",out _);
    internal static long[] Read(JsonElement op)
    {
        if (!Requested(op)) return [];
        var ids = op.GetProperty("allowedDeletionIds");
        const long maxSafe = 9007199254740991L;
        if (JsonDefaults.Int64(op,"elementId") is not long root || root is <= 0 or > maxSafe ||
            ids.ValueKind != JsonValueKind.Array || ids.GetArrayLength() is < 1 or > Limit)
            throw new BridgeException("invalid_strict_delete","Supply the exact existing root ID and 1–512 explicitly reviewed deletion IDs.");
        var result = new HashSet<long>();
        foreach(var item in ids.EnumerateArray())
            if(item.ValueKind != JsonValueKind.Number || !item.TryGetInt64(out var id) || id is <= 0 or > maxSafe || !result.Add(id))
                throw new BridgeException("invalid_strict_delete","Deletion IDs must be distinct positive safe integers.");
        if(!result.Contains(root))
            throw new BridgeException("invalid_strict_delete","The reviewed deletion set must include the root element.");
        return result.Order().ToArray();
    }
    // Only the immutable preview operation can declare a delete. Never widen it from Changed.
    internal static long[] Intent(JsonElement op)
    {
        if (JsonDefaults.String(op,"operationType") != "delete_element") return [];
        if (Requested(op)) return Read(op);
        if (JsonDefaults.Int64(op,"elementId") is not long root || root is <= 0 or > 9007199254740991L)
            throw new BridgeException("invalid_strict_delete","Deletion requires an existing positive root ID.");
        return [root];
    }

    internal static void VerifyIntent(IReadOnlyCollection<long> ids, NativeChangeEvidence audit,
        string documentIdentity, long revision, Func<long,bool> absent)
    {
        if (ids.Count == 0) return;
        if (audit.DocumentIdentity != documentIdentity || audit.StartRevision != revision ||
            !audit.CaptureComplete || !audit.RevisionCoverageComplete || audit.ObservedEventCount == 0 ||
            ids.Except(audit.ObservedDeletedElementIds).Any() || !ids.All(absent))
            throw new BridgeException("delete_intent_unverified","Deletion lacks matching document, revision, event or absence evidence.");
    }

    internal static void RequireExact(long[] expected, IEnumerable<long> actual)
    {
        var observed=actual.Distinct().Order().ToArray();
        if(!expected.SequenceEqual(observed))
            throw new BridgeException("strict_delete_set_mismatch","Native deletions differ from the reviewed exact set; abort the transaction.",new {
                unexpectedIds=observed.Except(expected).Take(Limit).ToArray(), missingIds=expected.Except(observed).ToArray(),
                observedCount=observed.Length, expectedCount=expected.Length });
    }
    internal static void VerifyEffects(long[] expected, NativeChangeEvidence scope, bool noWarnings, bool allAbsent)
    {
        RequireExact(expected,scope.ObservedDeletedElementIds);
        if(!scope.CaptureComplete || scope.ObservedEventCount==0 || !noWarnings || !allAbsent ||
           scope.ObservedAddedElementIds.Length!=0 || scope.ObservedModifiedElementIds.Except(expected).Any())
            throw new BridgeException("strict_delete_effect_unverified","Native delete produced additional changes, warnings or incomplete evidence; roll back.");
    }
}

internal static class PlanRules
{
    public const int MaxOperations = 1000;
    public static readonly HashSet<string> Supported = new(StringComparer.Ordinal)
    {
        "move_lighting_fixtures", "adjust_structural_endpoints",
        "create_family_instance", "duplicate_type", "duplicate_architecture_type", "set_parameter", "delete_element", "rollback_ai_batch", "refresh_qa_coordination_view", "place_qa_issue_markers", "clear_qa_issue_markers", "load_family",
        "create_level", "create_grid", "create_structural_column", "create_structural_beam", "create_isolated_foundation", "create_wall_foundation", "create_rebar_set", "create_rebar_stirrup", "create_ceiling", "create_wall", "create_floor", FloorProfileRepairRules.Operation, FloorProfileRepairRules.ReplaceOperation, "create_opening", "create_room_finishes", "split_multilayer_wall", "split_multilayer_floor", "excavate_toposolid", LegendGenerationRules.Operation, "create_room", "create_stair", "create_railing", "configure_curtain_wall_type", "configure_railing_type", "create_material", "duplicate_material", "create_footprint_roof", "assign_material", "set_compound_layer_material", "set_compound_layer_width", "set_compound_layers", "create_fill_pattern", "set_material_appearance", "paint_face", "create_direct_shape", "edit_slab_shape", "create_toposolid", "create_room_separation", "create_model_line", "create_filled_region", "move_elements", "rotate_elements", "copy_elements", "mirror_elements", "join_geometry",
        "create_circuit", "create_wire", "create_cable_tray", "create_conduit", "create_view_plan", "create_view_3d", Wave2HeatmapViewRules.Operation, "create_drawing_projection", "create_drawing_dimension", "create_view_section", "set_view_display", "create_elevation_views", "create_callout_view", "apply_view_template", "set_view_filter_override", "edit_curtain_grid", "create_wall_sweep", "switch_join_order", "unjoin_geometry", "cut_geometry_void", "create_toposolid_subdivision", "set_toposolid_stability", "bind_shared_parameter", "write_element_storage_metadata", "place_duct_end_cap", ColdWaterRiserTerminalRules.Operation, "break_mep_curve", "insert_inline_accessory", "duplicate_mep_insulation_type", "add_mep_insulation", "create_flex_mep", "create_extrusion_roof", "create_roof_edge_element", "create_shaft_opening", "create_ramp", "create_spot_annotation", "configure_color_fill_scheme", "create_revision_cloud", "configure_schedule_formatting", "configure_project_coordinates", "create_model_group", "place_model_group", "purge_unused_elements", "create_area_reinforcement", "create_path_reinforcement", "create_beam_system", "create_structural_truss", "create_structural_brace", "generate_parametric_family", "configure_pipe_type", "configure_mep_system_type", "adjust_mep_curve_endpoint", "reshape_tray_route_stock", "connect_mixed_tray_tee_outward", RefinedCoordinationRfi.AdaptiveJunction, MepCoordinationExecutionRules.Bridge, MepCoordinationExecutionRules.Offset, MepCoordinationExecutionRules.Branch, MepCoordinationExecutionRules.Reduce, "configure_duct_type", "configure_cable_tray_type", "resize_mep_run", "place_penetration_sleeves", "activate_coordination_sleeve_symbol", "configure_wall_cross_section", "set_coreless_compound_layers", "create_analytical_member", "create_analytical_panel", "create_mep_space", "create_hvac_zone", "create_mep_system", "set_element_phase", "manage_design_option", "create_sheet", "create_schedule",
        "create_panel_schedule", "configure_view", "place_viewport", "move_drawing_placement", "move_viewport_label", "change_titleblock_type", "move_datum_bubble", "change_hosted_opening_type", "create_pipe", "create_duct", "connect_elements", "create_fitting", "create_tag", "create_dimension", "create_text_note", "create_detail_line"
    };
    private static bool IsExtendedSupportedOperation(string type) =>
        HorizunInspiredOpsRules.IsWriteOperation(type)
        || FramingAndDetailingOpsRules.IsWriteOperation(type)
        || type == FamilyEditRules.EditOperation
        || type == FederationAndCoordRules.CopyFromLinkOperation
        || WorksharedAndValidateRules.IsExtendedOp(type);

    public static List<JsonElement> Validate(JsonElement input, string executionMode = PlanExecutionRules.Atomic)
    {
        if (input.ValueKind != JsonValueKind.Array) throw new BridgeException("invalid_plan", "operations must be an array.");
        var operations = input.EnumerateArray().Select(x => x.Clone()).ToList();
        if (operations.Count != 1 && operations.Any(o => JsonDefaults.String(o, "operationType") == "set_active_workset"))
            throw BimOperationRules.Invalid("set_active_workset must be a standalone plan because it changes session state.");
        if (operations.Count is < 1 or > MaxOperations) throw new BridgeException("invalid_plan", $"A plan needs 1..{MaxOperations} operations.");
        var strippedOperations = PlanReferenceRules.ValidateOrder(operations, executionMode)
            .Select(PlanExecutionRules.StripMetadata)
            .Select(rawOp =>
            {
                _ = ElementIdentityGuardRules.Parse(rawOp);
                return ElementIdentityGuardRules.StripGuardFields(rawOp);
            })
            .ToList();
        var known = new HashSet<string>(StringComparer.Ordinal);
        foreach (var op in strippedOperations)
        {
            var type = JsonDefaults.String(op, "operationType");
            if (type is null || (!Supported.Contains(type) && !BimOperationRules.IsOperation(type) && !IsExtendedSupportedOperation(type))) throw new BridgeException("unsupported_operation", $"Unsupported operation '{type}'.");
            if (JsonDefaults.Has(op, "createCoordinationPanelDistribution") && (type != "create_family_instance" || operations.Count != 1))
                throw new BridgeException("invalid_coordination_panel_distribution", "Creating a coordination panel distribution requires one exact panel replacement.");
            if (op.TryGetProperty("allowedDeletionIds",out _) && (type != "delete_element" || operations.Count!=1))
                throw new BridgeException("invalid_strict_delete","An exact deletion allowlist belongs to a standalone delete_element operation.");
            CheckReferences(op, known);
            var key = JsonDefaults.String(op, "id");
            if (op.TryGetProperty("allowUnassignedEquipmentPort", out _) && type != "connect_elements")
                throw new BridgeException("invalid_connection_input", "allowUnassignedEquipmentPort belongs only to connect_elements.");
            if (key is not null && (key.Length > 80 || !known.Add(key) || string.IsNullOrWhiteSpace(key)))
                throw new BridgeException("invalid_operation_id", $"Duplicate or invalid operation id '{key}'.");
            if (BimOperationRules.IsOperation(type)) { BimOperationRules.Validate(op, type); continue; }
            if (HorizunInspiredOpsRules.IsWriteOperation(type)) { HorizunInspiredOpsRules.ValidateOperationJson(type, op); continue; }
            if (FramingAndDetailingOpsRules.IsWriteOperation(type)) { FramingAndDetailingOpsRules.ValidateOperationJson(type, op); continue; }
            if (type == FamilyEditRules.EditOperation) { _ = FamilyEditRules.Parse(op); continue; }
            if (type == FederationAndCoordRules.CopyFromLinkOperation) { _ = FederationAndCoordRules.ParseCopyFromLink(op); continue; }
            if (WorksharedAndValidateRules.IsExtendedOp(type)) { WorksharedAndValidateRules.ValidateExtendedOp(type, op); continue; }
            switch (type)
            {
                case "move_lighting_fixtures": LightingMoveRules.Parse(op); break;
                case "adjust_structural_endpoints": StructuralEndpointRules.Operation(op); break;
                case "load_family": FamilyLibraryRules.Operation(op); break;
                case "create_family_instance":
                    MepCoordinationExecutionRules.ValidateDevice(op);
                    RequireAny(op, "symbolId", "family");
                    if (!JsonDefaults.Has(op, "symbolId")) Require(op, "type");
                    Point(JsonDefaults.Has(op, "point") ? JsonDefaults.Get(op, "point") : op);
                    if (JsonDefaults.Has(op, "placementMode") && (JsonDefaults.String(op, "placementMode") != "legacyPoint" || JsonDefaults.Has(op, "hostElementId")))
                        throw new BridgeException("invalid_placement", "legacyPoint is the only supported explicit placementMode and cannot be combined with a hostElementId.");
                    if (JsonDefaults.Has(op, "fixedStructuralRole") && (JsonDefaults.String(op, "fixedStructuralRole") is not ("column" or "beam")
                        || JsonDefaults.Has(op, "placementMode") || JsonDefaults.Has(op, "hostElementId")))
                        throw new BridgeException("invalid_placement", "Fixed structural placement requires an explicit column or beam role with no host or alternate placement mode.");
                    if (op.TryGetProperty("hostFace", out _)) ValidateDuctHostFace(op);
                    if (JsonDefaults.Has(op, "linkedFloorUnderside")) _ = FamilyHostGeometryRules.ParseLinkedFloor(op);
                    if (op.TryGetProperty("steelSeatNormal", out var seatNormal))
                    {
                        if (seatNormal.ValueKind != JsonValueKind.Object || seatNormal.EnumerateObject().Count() != 3 ||
                            !JsonDefaults.Has(op, "hostElementId") || JsonDefaults.Has(op, "placementMode") ||
                            JsonDefaults.Has(op, "fixedStructuralRole") || JsonDefaults.Has(op, "rotationDegrees"))
                            throw new BridgeException("invalid_placement", "Steel seat mode requires a host and an exact three-component normal, without alternative modes or rotation.");
                        var x = Number(seatNormal, "x");
                        var y = Number(seatNormal, "y");
                        var z = Number(seatNormal, "z");
                        if (Math.Abs(x*x + y*y + z*z - 1) > 1e-8)
                            throw new BridgeException("invalid_placement", "Steel seat normal must be a finite unit vector.");
                    }
                    break;
                case "refresh_qa_coordination_view": case "place_qa_issue_markers": case "clear_qa_issue_markers":
                    QaCoordinationRules.Validate(op); break;
                case "create_level": Number(op, "elevationMm"); Require(op, "name"); break;
                case "create_structural_column": ArchitectureRules.StructuralColumn(op); break;
                case "create_structural_beam": case "create_isolated_foundation": StructuralElementRules.Validate(op); break;
                case "create_wall_foundation": WallFoundationRules.Validate(op); break;
                case "create_rebar_set": case "create_rebar_stirrup": RebarCreationRules.Validate(op); break;
                case "create_ceiling": CeilingCreationRules.Validate(op); break;
                case "create_material": case "duplicate_material": MaterialCreationRules.Validate(op); break;
                case "assign_material": MaterialCreationRules.ValidateAssignment(op); break;
                case "set_compound_layer_material": MaterialCreationRules.ValidateCompoundLayerAssignment(op); break;
                case "create_footprint_roof": RoofCreationRules.Validate(op); break;
                case "create_text_note": case "create_detail_line": AnnotationCreationRules.Validate(op); break;
                case "create_cable_tray": case "create_conduit": ElectricalRunRules.Validate(op); break;
                case "create_grid": ArchitectureRules.Grid(op); break;
                case "create_wall":
                    Require(op, "wallTypeId");
                    if (JsonDefaults.Has(op, "profile"))
                    {
                        ArchitecturePrimaryReadbackRules.ValidateWallProfile(op);
                    }
                    else
                    {
                        Point(JsonDefaults.Get(op, "start")); Point(JsonDefaults.Get(op, "end"));
                        if (JsonDefaults.Has(op, "topLevelId"))
                        {
                            if (JsonDefaults.Has(op, "heightMm")) Positive(op, "heightMm");
                            if (JsonDefaults.Has(op, "topOffsetMm")) Number(op, "topOffsetMm");
                        }
                        else Positive(op, "heightMm");
                    }
                    GeometryJoinRules.ValidateWallJoinFields(op);
                    _ = ArchitecturePrimaryReadbackRules.WallLocationLine(op);
                    if (op.TryGetProperty("topologyPriority", out _)) Number(op, "topologyPriority");
                    break;
                case "create_pipe": case "create_duct":
                    Point(JsonDefaults.Get(op, "start")); Point(JsonDefaults.Get(op, "end"));
                    if (type == "create_pipe")
                    {
                        Require(op, "pipeTypeId"); Require(op, "systemTypeId"); Positive(op, "diameterMm");
                        var a = JsonDefaults.Get(op, "start"); var b = JsonDefaults.Get(op, "end");
                        var sloped = JsonDefaults.Has(op, "slopePercent") || JsonDefaults.Has(op, "invertElevationMm") ||
                            JsonDefaults.Get(op, "verifySlope").ValueKind == JsonValueKind.True;
                        if (sloped) { _ = Number(a, "zMm"); _ = Number(b, "zMm"); }
                        var dx = Number(b, "xMm") - Number(a, "xMm"); var dy = Number(b, "yMm") - Number(a, "yMm");
                        _ = MepSlopedPipeRules.Parse(op, Math.Sqrt(dx * dx + dy * dy),
                            (JsonDefaults.Double(b, "zMm") ?? 0) - (JsonDefaults.Double(a, "zMm") ?? 0));
                    }
                    else if (JsonDefaults.Has(op, "slopePercent") || JsonDefaults.Has(op, "invertElevationMm") || JsonDefaults.Has(op, "verifySlope"))
                        throw new BridgeException("invalid_pipe_slope", "Slope verification fields belong to create_pipe.");
                    if (type == "create_duct") { Require(op, "ductTypeId"); Require(op, "systemTypeId"); DuctDimensions(op); }
                    break;
                case "create_railing": RailingCreationRules.Validate(op); break;
                case "configure_curtain_wall_type": case "configure_railing_type": CurtainAndRailingRules.Validate(op); break;
                case "move_elements": case "rotate_elements": case "copy_elements": case "mirror_elements": ElementTransformRules.Validate(op); break;
                case "paint_face": case "create_fill_pattern": case "set_material_appearance": case "set_compound_layer_width": case "set_compound_layers": case "create_direct_shape": case "edit_slab_shape": case "create_toposolid": case "create_room_separation": case "create_model_line": case "create_filled_region": SurfaceAndShapeRules.Validate(op); break;
                case Wave2HeatmapViewRules.Operation: _=Wave2HeatmapViewRules.Parse(op); break;
                case "create_drawing_projection": Drawing040Rules.Validate(op); break;
                case "create_drawing_dimension": Drawing040Rules.ValidateDimension(op); break;
                case "create_view_3d": case "create_view_section": case "set_view_display": ViewCreationAndDisplayRules.Validate(op); break;
                case "create_elevation_views": case "create_callout_view": case "apply_view_template": case "set_view_filter_override": ViewDocumentationUpgradeRules.Validate(op); break;
                case "edit_curtain_grid": CurtainGridEditRules.Validate(op); break;
                case "create_room_finishes": case "split_multilayer_wall": case "split_multilayer_floor": case "excavate_toposolid": ArchitectureFinishAndSiteRules.Validate(op); break;
                case LegendGenerationRules.Operation: _ = LegendGenerationRules.Parse(op); break;
                case "create_wall_sweep": WallSweepRules.Validate(op); break;
                case "switch_join_order": case "unjoin_geometry": case "cut_geometry_void": GeometryCutAndJoinRules.Validate(op); break;
                case "create_toposolid_subdivision": case "set_toposolid_stability": case "bind_shared_parameter": case "write_element_storage_metadata": SiteAndMetadataUpgradeRules.Validate(op); break;
                case ColdWaterRiserTerminalRules.Operation: ColdWaterRiserTerminalRules.ValidateOperation(op); break;
                case "place_duct_end_cap": case "break_mep_curve": case "insert_inline_accessory": case "duplicate_mep_insulation_type": case "add_mep_insulation": case "create_flex_mep": MepAdvancedRoutingRules.Validate(op); break;
                case "create_extrusion_roof": case "create_roof_edge_element": case "create_shaft_opening": case "create_ramp": RoofShaftRampRules.Validate(op); break;
                case "create_spot_annotation": case "configure_color_fill_scheme": case "create_revision_cloud": case "configure_schedule_formatting": DocumentationAdvancedRules.Validate(op); break;
                case "configure_project_coordinates": case "create_model_group": case "place_model_group": case "purge_unused_elements": ProjectCoordinationAndPurgeRules.Validate(op); break;
                case "create_area_reinforcement": case "create_path_reinforcement": case "create_beam_system": case "create_structural_truss": case "create_structural_brace": StructuralAdvancedRules.Validate(op); break;
                case "configure_pipe_type": _ = ConfigurePipeTypeRules.Parse(op); break;
                case "configure_mep_system_type": _ = MepSystemTypeConfigRules.Parse(op); break;
                case RefinedCoordinationRfi.AdaptiveJunction:
                case MepCoordinationExecutionRules.Bridge:
                case MepCoordinationExecutionRules.Reduce:
                case MepCoordinationExecutionRules.Offset:
                case MepCoordinationExecutionRules.Branch: MepCoordinationExecutionRules.Validate(op); break;
                case "adjust_mep_curve_endpoint": _ = MepCurveEndpointNudgeRules.Parse(op); break;
                case "configure_duct_type": _ = MepRoutingPreferencesRules.Parse(op); break;
                case "configure_cable_tray_type": _ = MepRoutingPreferencesRules.Parse(op); break;
                case "resize_mep_run": _ = MepCurveResizeRules.Parse(op); break;
                case "activate_coordination_sleeve_symbol":
                    if(op.EnumerateObject().Count()!=2 || JsonDefaults.Int64(op,"symbolId") is not >0)
                        throw new BridgeException("invalid_sleeve_activation","One exact sleeve symbol ID is required.");
                    break;
                case "place_penetration_sleeves": _ = MepPenetrationSleevesRules.Parse(op); break;
                case "generate_parametric_family":
                    ParametricFamilyGeneratorRules.Validate(op);
                    if (ParametricFamilyGeneratorRules.IsIsolatedArtifact(JsonDefaults.String(op, "geometryKind") ?? "") && operations.Count != 1)
                        throw new BridgeException("invalid_plan", "Isolated MEP RFA generation must be a standalone atomic plan; file creation is outside the project transaction.");
                    if (ParametricFamilyGeneratorRules.IsFoundation(JsonDefaults.String(op, "geometryKind") ?? "") && operations.Count != 1)
                        throw new BridgeException("invalid_plan", "Foundation RFA generation must be a standalone plan because file creation is not a project transaction.");
                    break;
                case "configure_wall_cross_section": case "set_coreless_compound_layers": WallCrossSectionUpgradeRules.Validate(op); break;
                case "create_analytical_member": case "create_analytical_panel": StructuralAnalyticalRules.Validate(op); break;
                case "create_mep_space": case "create_hvac_zone": case "create_mep_system": MepSystemsAndSpacesRules.Validate(op); break;
                case "set_element_phase": case "manage_design_option": PhaseAndDesignOptionRules.Validate(op); break;
                case "join_geometry": GeometryJoinRules.Validate(op); break;
                case "create_floor":
                    _ = ArchitecturePrimaryReadbackRules.FloorStructural(op);
                    _ = ArchitecturePrimaryReadbackRules.FloorOffsetMm(op);
                    _ = ArchitecturePrimaryReadbackRules.FloorInnerLoops(op);
                    if (JsonDefaults.Array(op, "boundary").Count() < 3) throw new BridgeException("invalid_geometry", "Floor boundary needs 3+ points.");
                    foreach (var p in JsonDefaults.Array(op, "boundary")) Point(p); break;
                case "create_opening": OpeningRules.Validate(op); break;
                case "create_room": RequireRoomIdentity(op, "name"); RequireRoomIdentity(op, "number"); Point(op); _ = RoomCreationReadbackRules.ValidateAreaExpectation(op); break;
                case "create_stair": StairRules.Validate(op); break;
                case FloorProfileRepairRules.Operation: _=FloorProfileRepairRules.Parse(op); break;
                case FloorProfileRepairRules.ReplaceOperation: _=FloorProfileRepairRules.ParseReplacement(op); break;
                case "delete_element": Require(op, "elementId"); _ = StrictDeletionRules.Read(op); break;
                case "set_parameter": Require(op, "elementId"); Require(op, "parameter"); Require(op, "value"); break;
                case "duplicate_type": Require(op, "sourceTypeId"); Require(op, "name"); break;
                case "duplicate_architecture_type": ArchitectureTypeCopyRules.Validate(op); break;
                case "create_circuit":
                    if (!JsonDefaults.Array(op, "elementIds").Any()) throw new BridgeException("invalid_circuit", "A circuit needs loads in elementIds.");
                    Require(op, "panelId"); break;
                case "create_wire": Require(op, "firstElementId"); Require(op, "secondElementId"); Require(op, "viewId"); Require(op, "wireTypeId"); break;
                case "create_sheet": Require(op, "number"); Require(op, "name"); break;
                case "create_schedule": Require(op, "category"); Require(op, "fields"); break;
                case "create_panel_schedule": Require(op, "panelId"); break;
                case "configure_view": Require(op,"viewId"); Require(op,"referenceViewId"); ViewConfigurationRules.Settings(op); break;
                case "create_tag": AnnotationInputRules.Validate(op); Require(op, "viewId"); Require(op, "elementId"); Point(op); TagLeaderRules.Requested(op); break;
                case "create_dimension": AnnotationInputRules.Validate(op); Require(op, "viewId"); Point(JsonDefaults.Get(op, "start")); Point(JsonDefaults.Get(op, "end")); break;
                case "place_viewport": Require(op, "sheetId"); Require(op, "viewId"); Point(op); break;
                case "move_drawing_placement": DrawingPlacementRules.Validate(op); break;
                case "move_viewport_label": ViewportLabelRules.Validate(op); break;
                case "move_datum_bubble": DatumBubbleRules.Parse(op); break;
                case "change_titleblock_type": TitleBlockChangeRules.Validate(op); break;
                case "change_hosted_opening_type":
                    if (JsonDefaults.Int64(op, "elementId") is not > 0 || JsonDefaults.Int64(op, "typeId") is not > 0 ||
                        op.EnumerateObject().Any(p => p.Name is not ("operationType" or "id" or "dependencies" or "elementId" or "typeId" or "allowSizeChange" or "requireFlushFrame" or "expectedWindowFrameNormalOffsetMm")) ||
                        (op.TryGetProperty("allowSizeChange", out var allowResize) && allowResize.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) ||
                        (op.TryGetProperty("requireFlushFrame", out var flush) && flush.ValueKind is not (JsonValueKind.True or JsonValueKind.False)) ||
                        (op.TryGetProperty("expectedWindowFrameNormalOffsetMm", out var windowOffset) &&
                         (windowOffset.ValueKind != JsonValueKind.Number || !windowOffset.TryGetDouble(out var offsetMm) ||
                          !double.IsFinite(offsetMm) || Math.Abs(offsetMm) > 100 ||
                          allowResize.ValueKind == JsonValueKind.True || flush.ValueKind == JsonValueKind.True)))
                        throw new BridgeException("invalid_hosted_opening_type_change", "Use explicit existing elementId and typeId; a window-frame offset requires an unchanged opening and excludes flush-frame flags.");
                    break;
                case "connect_elements": case "create_fitting": MepConnectionInputRules.Validate(op); break;
            }
        }
        ConnectionPortReservationRules.ValidatePlan(strippedOperations);
        WallFoundationRules.ValidatePlan(strippedOperations);
        RebarCreationRules.ValidatePlan(strippedOperations);
        CeilingCreationRules.ValidatePlan(strippedOperations);
        MaterialCreationRules.ValidatePlan(strippedOperations);
        RoofCreationRules.ValidatePlan(strippedOperations);
        AnnotationCreationRules.ValidatePlan(strippedOperations);
        ElectricalRunRules.ValidatePlan(strippedOperations);
        DrawingPlacementRules.ValidatePlan(strippedOperations);
        ViewportLabelRules.ValidatePlan(strippedOperations);
        DatumBubbleRules.ValidatePlan(strippedOperations);
        LightingMoveRules.ValidatePlan(strippedOperations);
        TitleBlockChangeRules.ValidatePlan(strippedOperations);
        ArchitectureRules.ValidatePlan(strippedOperations);
        ArchitectureTypeCopyRules.ValidatePlan(strippedOperations);
        return operations;
    }
    private static void CheckReferences(JsonElement op, HashSet<string> known)
    {
        foreach (var property in op.EnumerateObject())
        {
            if (property.Name is "expectedUniqueId" or "expectedUniqueIds") continue;
            if (property.Name=="reviewedPhaseId" && JsonDefaults.String(op,"operationType")=="create_room" && JsonDefaults.Bool(op,"roomTopologyProbeOnly")) continue;
            if (property.Name=="batchId" && JsonDefaults.String(op,"operationType") is ("rollback_ai_batch" or "place_qa_issue_markers" or "clear_qa_issue_markers")) continue;
            if (property.Name == "worksetId" && BimOperationRules.IsWorkset(JsonDefaults.String(op, "operationType") ?? "")) continue;
            // Built-in category IDs are negative constants, not element references. The load schema validates them.
            if (JsonDefaults.String(op, "operationType") == "load_family" && property.Name == "expectedCategoryId") continue;
            if (JsonDefaults.String(op, "operationType") == "set_material_appearance" &&
                SurfaceAndShapeRules.PatternIdFields.Contains(property.Name, StringComparer.Ordinal) &&
                property.Value.ValueKind == JsonValueKind.Number && property.Value.TryGetInt64(out var patternId) && patternId == -1) continue;
            if (property.Name.EndsWith("ConnectorId", StringComparison.Ordinal))
            {
                if (property.Value.ValueKind != JsonValueKind.Number || !property.Value.TryGetInt32(out var port) || port < 0) throw new BridgeException("invalid_connector", "Connector ids must be nonnegative integers.");
            }
            else if (property.Name.EndsWith("Id", StringComparison.Ordinal)) CheckReference(property.Value, known);
            if (property.Name.EndsWith("Ids", StringComparison.Ordinal) && property.Value.ValueKind == JsonValueKind.Array)
                foreach (var v in property.Value.EnumerateArray()) CheckReference(v, known);
        }
        foreach (var dep in JsonDefaults.Array(op, "dependencies"))
            if (dep.ValueKind != JsonValueKind.String || !known.Contains(dep.GetString()!))
                throw new BridgeException("invalid_dependency", "dependencies must name earlier operation ids.");
    }
    private static void CheckReference(JsonElement v, HashSet<string> known)
    {
        if (v.ValueKind == JsonValueKind.Null) return;
        if (v.ValueKind == JsonValueKind.Number && v.TryGetInt64(out var n) && n > 0) return;
        if (v.ValueKind == JsonValueKind.String && v.GetString() is { } s && s.StartsWith('@') && known.Contains(s[1..])) return;
        throw new BridgeException("invalid_reference", "Element ids must be positive integer ids or @references to earlier operations.");
    }
    public static void Require(JsonElement op, string name)
    {
        if (!JsonDefaults.Has(op, name) || (JsonDefaults.Get(op, name).ValueKind == JsonValueKind.String && string.IsNullOrWhiteSpace(JsonDefaults.String(op, name))))
            throw new BridgeException("missing_field", $"{JsonDefaults.String(op, "operationType")}: {name} is required.");
    }
    private static void RequireRoomIdentity(JsonElement op, string field)
    {
        if (!op.TryGetProperty(field, out var value))
            throw new BridgeException("missing_field", $"create_room: {field} is required.");
        var text = value.ValueKind == JsonValueKind.String ? value.GetString() : null;
        if (text is null || string.IsNullOrWhiteSpace(text) || !string.Equals(text, text.Trim(), StringComparison.Ordinal))
            throw new BridgeException("invalid_room_identity", $"create_room: {field} must be a nonblank string without leading or trailing whitespace.");
    }
    private static void RequireAny(JsonElement op, params string[] names)
    {
        if (!names.Any(n => JsonDefaults.Has(op, n))) throw new BridgeException("missing_field", $"Specify {string.Join(" or ", names)}.");
    }
    public static double Number(JsonElement op, string name)
    {
        var number = JsonDefaults.Double(op, name);
        if (number is null || Math.Abs(number.Value) > 100_000_000) throw new BridgeException("invalid_number", $"{name} must be a finite number, in millimeters for geometry.");
        return number.Value;
    }
    private static void Positive(JsonElement op, string name)
    {
        if (Number(op, name) <= 0) throw new BridgeException("invalid_number", $"{name} must be positive.");
    }
    private static void ValidateDuctHostFace(JsonElement op)
    {
        if (JsonDefaults.String(op, "hostFace") is not ("bottom" or "top" or "left" or "right") ||
            JsonDefaults.Get(op, "hostElementId").ValueKind != JsonValueKind.Number ||
            JsonDefaults.Int64(op, "hostElementId") is not > 0 ||
            new[] { "hostSide", "linkedFloorUnderside", "steelSeatNormal", "placementMode", "fixedStructuralRole",
                "xMm", "yMm", "zMm" }.Any(field => op.TryGetProperty(field, out _)))
            throw new BridgeException("invalid_placement", "hostFace requires an existing positive Duct id, explicit point and no alternative placement mode.");
        var p = JsonDefaults.Get(op, "point");
        if (p.ValueKind != JsonValueKind.Object || p.EnumerateObject().Count() != 3)
            throw new BridgeException("invalid_placement", "hostFace requires an explicit point with xMm, yMm and zMm.");
        foreach (var field in new[] { "xMm", "yMm", "zMm" }) _ = Number(p, field);
        if (op.TryGetProperty("rotationDegrees", out _)) _ = Number(op, "rotationDegrees");
        if (op.TryGetProperty("hostToleranceMm", out _) && Number(op, "hostToleranceMm") is <= 0 or > 50)
            throw new BridgeException("invalid_placement", "hostToleranceMm must be greater than zero and at most 50 mm.");
    }
    private static void DuctDimensions(JsonElement op)
    {
        var diameter = op.TryGetProperty("diameterMm", out _);
        var width = op.TryGetProperty("widthMm", out _);
        var height = op.TryGetProperty("heightMm", out _);
        foreach (var field in new[] { "diameterMm", "widthMm", "heightMm" })
            if (op.TryGetProperty(field, out _)) Positive(op, field);
        if (diameter ? width || height : !width || !height)
            throw new BridgeException("invalid_duct_dimensions", "Duct requires either diameterMm or paired widthMm and heightMm, without mixing specifications.");
    }
    public static void Point(JsonElement p)
    {
        Number(p, "xMm"); Number(p, "yMm");
        if (JsonDefaults.Has(p, "zMm")) Number(p, "zMm");
    }
}
