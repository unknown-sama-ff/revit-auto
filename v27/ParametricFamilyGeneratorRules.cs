using System.Text.Json;

namespace RevitAutoV27;

// Pure validation rules for Slice #41 (+ R21 double_door upgrade): generate_parametric_family.
internal static class ParametricFamilyGeneratorRules
{
    // VoltageType stores electrical setting values in volts. Connector parameters instead
    // use Revit's ordinary electrical units; do not apply their conversion to VoltageType.
    internal static bool MatchesElectricalSettingVoltage(double? storedVolts,double nominalVolts) =>
        storedVolts is double value && double.IsFinite(value) && double.IsFinite(nominalVolts) &&
        nominalVolts > 0 && Math.Abs(value-nominalVolts) <= .1;

    public static readonly string[] GeometryKinds = ["box_extrusion", "canopy_extrusion", "louver_array", "double_door", "round_pile", "rectangular_cap", "polygon_cap", "mep_support_frame", "coordination_lighting_connector_retrofit", "mep_inline_pipe_accessory", "mep_inline_duct_accessory", "mep_duct_terminal_flush", "mep_penetration_sleeve_round", "mep_penetration_sleeve_rectangular", "autonomous_coordination_device", "mep_mixed_tray_tee"];

    internal static bool IsGeneratedName(string name) =>
        name.StartsWith("RA_Gen_", StringComparison.Ordinal) && name.Length > 7 && name.All(c=>char.IsAsciiLetterOrDigit(c) || c is '_' or '-') ||
        name.StartsWith("RA_自建_", StringComparison.Ordinal) && name.Length > 6 && name.All(c=>char.IsAsciiLetterOrDigit(c) || c is '_' or '-' || c is >= '一' and <= '鿿');
    private static BridgeException Invalid(string message) => new("invalid_operation", message);

    private static void ValidateMixedTrayTee(JsonElement op)
    {
        string[] keys=["westWidthMm","eastWidthMm","branchWidthMm","westHeightMm","eastHeightMm","branchHeightMm","armExtensionMm"];
        ValidateAllowed(op,["operationType","id","dependencies","geometryKind","familyName","templatePath","saveRfaPath","loadIntoProject",..keys]);
        if(!IsGeneratedName(JsonDefaults.String(op,"familyName")??"")||(JsonDefaults.String(op,"familyName")??"").Length>64||
           JsonDefaults.Get(op,"loadIntoProject").ValueKind!=JsonValueKind.False||
           string.IsNullOrWhiteSpace(JsonDefaults.String(op,"templatePath"))||string.IsNullOrWhiteSpace(JsonDefaults.String(op,"saveRfaPath"))||
           keys.Any(k=>!op.TryGetProperty(k,out var p)||!p.TryGetDouble(out double n)||!double.IsFinite(n)||
               n<30||n>(k=="armExtensionMm"?300:k.Contains("Height")?600:2400)))
            throw Invalid("Mixed tray tee requires three explicit rectangular profiles, 30..300 mm terminal extensions and a new unloaded standalone RFA.");
    }
    public static void Validate(JsonElement op)
    {
        var type = JsonDefaults.String(op, "operationType");
        if (type != "generate_parametric_family")
            throw Invalid($"Unsupported parametric family operation '{type}'.");

        if(JsonDefaults.String(op,"geometryKind")=="mep_mixed_tray_tee"){ ValidateMixedTrayTee(op);return; }
        ValidateAllowed(op, [
            "operationType", "id", "dependencies", "familyName", "templatePath",
            "geometryKind", "widthMm", "depthMm", "heightMm", "count", "spacingMm",
            "loadIntoProject", "saveRfaPath", "frameWidthMm", "leafThicknessMm", "types", "profileMm", "materialName", "diameterMm", "lengthMm", "systemType", "pressureClass",
             "innerDiameterMm", "innerWidthMm", "innerHeightMm", "wallThicknessMm", "connectorKind", "autonomous", "mountDatum", "inletFace", "inletHeightMm", "voltageV", "poles", "apparentLoadVa", "powerFactor", "sourceFamilyId", "seismicBrace"
        ]);

        var name = JsonDefaults.String(op, "familyName");
        if (string.IsNullOrWhiteSpace(name) || name.Length > 64 || !name.All(c => char.IsLetterOrDigit(c) || c is '_' or '-'))
            throw Invalid("generate_parametric_family familyName must be 1..64 chars of letters, digits, '_', or '-'.");

        var geomKind = JsonDefaults.String(op, "geometryKind") ?? "box_extrusion";
        if(op.TryGetProperty("seismicBrace",out var brace) &&
            (geomKind!="mep_support_frame" || brace.ValueKind!=JsonValueKind.String ||
             brace.GetString() is not ("left" or "right") || !name.StartsWith("RA_自建_抗震支吊架",StringComparison.Ordinal) ||
             (JsonDefaults.String(op,"saveRfaPath")??"").Replace('\\','/').Split('/').Last()!=name+".rfa"))
            throw Invalid("Seismic coordination requires a named, isolated support with a lateral side.");
        if(JsonDefaults.Has(op,"sourceFamilyId") && geomKind!="coordination_lighting_connector_retrofit") throw Invalid("sourceFamilyId belongs only to an isolated lighting retrofit.");
        if(geomKind!="autonomous_coordination_device" && new[]{"voltageV","poles","apparentLoadVa","powerFactor"}.Any(x=>op.TryGetProperty(x,out _))) throw Invalid("Electrical properties require a power connector.");
        if(op.TryGetProperty("inletFace",out var face) &&
            (geomKind!="autonomous_coordination_device" || JsonDefaults.String(op,"connectorKind")!="wall_hydrant_dn65" ||
             face.ValueKind!=JsonValueKind.String || face.GetString() is not ("bottom" or "top" or "left" or "right")))
            throw Invalid("inletFace only supports bottom/top/left/right for a wall hydrant DN65.");
        if(op.TryGetProperty("inletHeightMm",out var inletHeight) &&
            (geomKind!="autonomous_coordination_device" || JsonDefaults.String(op,"connectorKind")!="wall_hydrant_dn65" ||
             JsonDefaults.String(op,"inletFace") is not ("left" or "right") || inletHeight.ValueKind!=JsonValueKind.Number ||
             !inletHeight.TryGetDouble(out double station) || !double.IsFinite(station) || station<35 ||
             station>PlanRules.Number(op,"heightMm")-35))
            throw Invalid("Explicit inletHeightMm requires a side inlet and at least 35 mm to both cabinet edges.");
        if (op.TryGetProperty("mountDatum", out _) && geomKind != "autonomous_coordination_device")
            throw Invalid("mountDatum requires an autonomous coordination envelope.");
        if (!GeometryKinds.Contains(geomKind, StringComparer.Ordinal))
            throw Invalid($"generate_parametric_family geometryKind must be one of: {string.Join(", ", GeometryKinds)}.");

        if (geomKind == "autonomous_coordination_device")
        {
            if (JsonDefaults.Get(op, "autonomous").ValueKind != JsonValueKind.True ||
                !IsGeneratedName(name))
                throw Invalid("Autonomous coordination generation requires autonomous:true and a valid RA_自建_ or legacy RA_Gen_ family name.");
            var connectorKind = JsonDefaults.String(op, "connectorKind");
            if (connectorKind is not ("none" or "round_pipe" or "rectangular_duct" or "wall_hydrant_dn65" or "lighting_power" or "panel_power"))
                throw Invalid("Unsupported autonomous connectorKind.");
            if (op.TryGetProperty("mountDatum", out var datum) && (connectorKind is not ("none" or "wall_hydrant_dn65" or "lighting_power" or "panel_power") || datum.ValueKind != JsonValueKind.String || datum.GetString() != "wall_back_bottom"))
                throw Invalid("mountDatum accepts wall_back_bottom only on wall envelopes.");
            if (connectorKind=="wall_hydrant_dn65" &&
                (JsonDefaults.String(op,"mountDatum")!="wall_back_bottom" || PlanRules.Number(op,"widthMm")<70 ||
                 PlanRules.Number(op,"depthMm")<70 || (JsonDefaults.String(op,"inletFace") is "left" or "right" && PlanRules.Number(op,"heightMm")<70)))
                throw Invalid("Wall hydrant requires a wall_back_bottom datum and at least 70 mm width/depth to contain the DN65 port.");
            bool electrical = connectorKind is "lighting_power" or "panel_power";
            if (electrical)
            {
                if(op.TryGetProperty("powerFactor",out _) && (connectorKind!="lighting_power" || PlanRules.Number(op,"powerFactor") is <=0 or >1)) throw Invalid("Power factor requires a lighting load and must be in (0,1].");
                double voltage = PlanRules.Number(op,"voltageV"), poles = PlanRules.Number(op,"poles"), va = PlanRules.Number(op,"apparentLoadVa");
                if (voltage is < 12 or > 1000 || poles is not (1 or 2 or 3) || (connectorKind=="lighting_power" ? va is <=0 or >10000 : va!=0) ||
                    (connectorKind=="panel_power") != op.TryGetProperty("mountDatum",out _))
                    throw Invalid("Electrical coordination requires explicit voltage, poles, apparent load and a flush datum only for the panel.");
            }
            else if (new[]{"voltageV","poles","apparentLoadVa","powerFactor"}.Any(x=>op.TryGetProperty(x,out _)))
                throw Invalid("Electrical properties require a power connector.");
            var mapped = MapAutonomousDevice(op);
            Validate(mapped);
            if (JsonDefaults.Get(op,"loadIntoProject").ValueKind != JsonValueKind.False ||
                !string.Equals(JsonDefaults.String(op,"saveRfaPath")?.Replace('\\','/').Split('/').Last(),name+".rfa",StringComparison.Ordinal))
                throw Invalid("Autonomous coordination generation requires loadIntoProject:false and a new matching RA_Gen_ RFA filename.");
            return;
        }
        if (geomKind == "coordination_lighting_connector_retrofit")
        {
            ValidateAllowed(op, ["operationType","id","dependencies","familyName","geometryKind","sourceFamilyId","saveRfaPath","loadIntoProject"]);
            var path=JsonDefaults.String(op,"saveRfaPath");
            if(JsonDefaults.Int64(op,"sourceFamilyId") is not (>0 and <=9007199254740991) || JsonDefaults.Get(op,"loadIntoProject").ValueKind!=JsonValueKind.False ||
               path is null || !string.Equals(path.Replace('\\','/').Split('/').Last(),name+".rfa",StringComparison.Ordinal) || !IsGeneratedName(name) || name.Length>64)
                throw Invalid("Lighting retrofit requires an exact existing source family and a new matching standalone generated RFA.");
            return;
        }
        if (geomKind == "mep_support_frame")
        {
            ValidateAllowed(op, ["operationType", "id", "dependencies", "familyName", "geometryKind",
                "templatePath", "saveRfaPath", "loadIntoProject", "widthMm", "depthMm", "heightMm", "frameWidthMm", "seismicBrace"]);
            ValidateDimension(op, "widthMm", 200, 6000);
            ValidateDimension(op, "depthMm", 20, 200);
            ValidateDimension(op, "heightMm", 100, 5000);
            ValidateDimension(op, "frameWidthMm", 8, 80);
            if(op.TryGetProperty("seismicBrace",out _) &&
               (PlanRules.Number(op,"heightMm")-PlanRules.Number(op,"depthMm")<200 ||
                PlanRules.Number(op,"frameWidthMm")>PlanRules.Number(op,"depthMm")))
                throw Invalid("Insufficient seismic coordination envelope.");
            if (PlanRules.Number(op, "heightMm") <= PlanRules.Number(op, "depthMm") ||
                JsonDefaults.Get(op,"loadIntoProject").ValueKind != JsonValueKind.False ||
                !(JsonDefaults.String(op,"templatePath")?.EndsWith(".rft",StringComparison.OrdinalIgnoreCase) ?? false) ||
                !(JsonDefaults.String(op,"saveRfaPath")?.EndsWith(".rfa",StringComparison.OrdinalIgnoreCase) ?? false))
                throw Invalid("Support frame requires open height, explicit template and a new unloaded RFA.");
            return;
        }
        if (IsSleeve(geomKind))
        {
            var round = geomKind == "mep_penetration_sleeve_round";
            string[] common = ["operationType", "id", "dependencies", "familyName", "geometryKind",
                "templatePath", "saveRfaPath", "loadIntoProject", "wallThicknessMm", "lengthMm"];
            ValidateAllowed(op, round ? [.. common, "innerDiameterMm"] : [.. common, "innerWidthMm", "innerHeightMm"]);
            _ = ReadSleeveDimensions(op);
            if (JsonDefaults.Get(op, "loadIntoProject").ValueKind != JsonValueKind.False)
                throw Invalid("Sleeve generation requires loadIntoProject:false; load the new RFA separately.");
            var output = JsonDefaults.String(op, "saveRfaPath");
            if (string.IsNullOrWhiteSpace(output) || !output.EndsWith(".rfa", StringComparison.OrdinalIgnoreCase))
                throw Invalid("Sleeve generation requires a new saveRfaPath ending in .rfa.");
            if (op.TryGetProperty("templatePath", out var template) &&
                (template.ValueKind != JsonValueKind.String || !template.GetString()!.EndsWith(".rft", StringComparison.OrdinalIgnoreCase)))
                throw Invalid("Optional sleeve templatePath must identify a local .rft file.");
            return;
        }
        if (IsIsolatedArtifact(geomKind))
        {
            var pipe = geomKind == "mep_inline_pipe_accessory";
            var flush = geomKind == "mep_duct_terminal_flush";
            ValidateAllowed(op, flush ? ["operationType","id","dependencies","familyName","geometryKind","templatePath","saveRfaPath","loadIntoProject","widthMm","heightMm","depthMm","systemType"] : pipe
                ? ["operationType","id","dependencies","familyName","geometryKind","templatePath","saveRfaPath","loadIntoProject","lengthMm","diameterMm","systemType","pressureClass"]
                : ["operationType","id","dependencies","familyName","geometryKind","templatePath","saveRfaPath","loadIntoProject","lengthMm","widthMm","heightMm","systemType"]);
            if (flush) ValidateDimension(op, "depthMm", 1, 500);
            else ValidateDimension(op, "lengthMm", 20, 50000);
            ValidateDimension(op, pipe ? "diameterMm" : "widthMm", 20, 50000);
            if (!pipe) ValidateDimension(op, "heightMm", 20, 50000);
            var system = JsonDefaults.String(op, "systemType");
            if (pipe ? system is not ("FireProtectWet" or "DomesticColdWater" or "Sanitary")
                     : !(system is "ExhaustAir" or "SupplyAir" || (flush && system == "ReturnAir")))
                throw Invalid("Isolated MEP family systemType is missing or incompatible.");
            if (op.TryGetProperty("pressureClass", out var pressure) &&
                (pressure.ValueKind != JsonValueKind.String || pressure.GetString() is not ("PN10" or "PN16" or "PN25" or "PN40")))
                throw Invalid("pressureClass must be an acknowledged coordination label: PN10, PN16, PN25 or PN40.");
            if (!op.TryGetProperty("loadIntoProject", out var load) || load.ValueKind != JsonValueKind.False)
                throw Invalid("Isolated MEP family generation requires loadIntoProject:false.");
            foreach (var (field, extension) in new[] { ("templatePath", ".rft"), ("saveRfaPath", ".rfa") })
            {
                var path = JsonDefaults.String(op, field);
                if (string.IsNullOrWhiteSpace(path) || !path.EndsWith(extension, StringComparison.OrdinalIgnoreCase))
                    throw Invalid($"Isolated MEP family requires explicit {field} ending in {extension}.");
            }
            return;
        }
        foreach (var field in new[] { "connectorKind", "autonomous", "diameterMm", "lengthMm", "systemType", "pressureClass", "innerDiameterMm", "innerWidthMm", "innerHeightMm", "wallThicknessMm" })
            if (op.TryGetProperty(field, out _)) throw Invalid($"'{field}' is exclusive to supported standalone MEP geometry.");
        ValidateDimension(op, "widthMm", 20.0, 50000.0);
        ValidateDimension(op, "depthMm", 20.0, 50000.0);
        ValidateDimension(op, "heightMm", 20.0, geomKind == "round_pile" ? 200000.0 : 50000.0);
        var isFoundation = IsFoundation(geomKind);
        if (isFoundation)
        {
            if (!op.TryGetProperty("loadIntoProject", out var foundationLoad) || foundationLoad.ValueKind != JsonValueKind.False ||
                !op.TryGetProperty("saveRfaPath", out _) || !op.TryGetProperty("templatePath", out _))
                throw Invalid("Foundation generation requires an explicit structural .rft, new .rfa output, and loadIntoProject:false.");
            foreach (var field in new[] { "types", "count", "spacingMm", "frameWidthMm", "leafThicknessMm" })
                if (op.TryGetProperty(field, out _)) throw Invalid($"'{field}' cannot be used for structural foundation generation.");
            if (op.TryGetProperty("materialName", out var material) && (material.ValueKind != JsonValueKind.String ||
                string.IsNullOrWhiteSpace(material.GetString()) || material.GetString()!.Length > 100))
                throw Invalid("Foundation materialName must be a non-empty material name of up to 100 characters.");
            if (geomKind == "round_pile" && Math.Abs(PlanRules.Number(op, "widthMm") - PlanRules.Number(op, "depthMm")) > 1e-8)
                throw Invalid("round_pile requires matching widthMm and depthMm as diameter.");
            if (geomKind == "polygon_cap") _ = FoundationProfile(op);
            else if (op.TryGetProperty("profileMm", out _)) throw Invalid("profileMm is exclusive to polygon_cap.");
        }
        else if (op.TryGetProperty("profileMm", out _) || op.TryGetProperty("materialName", out _))
            throw Invalid("Foundation-only fields are not accepted by existing geometry kinds.");


        if (op.TryGetProperty("templatePath", out var tp))
        {
            var s = tp.ValueKind == JsonValueKind.String ? tp.GetString() : null;
            if (string.IsNullOrWhiteSpace(s) || !s.EndsWith(".rft", StringComparison.OrdinalIgnoreCase))
                throw Invalid("generate_parametric_family templatePath must end with .rft.");
        }
        if (op.TryGetProperty("saveRfaPath", out var srp))
        {
            var s = srp.ValueKind == JsonValueKind.String ? srp.GetString() : null;
            if (string.IsNullOrWhiteSpace(s) || !s.EndsWith(".rfa", StringComparison.OrdinalIgnoreCase))
                throw Invalid("generate_parametric_family saveRfaPath must end with .rfa.");
        }
        if (op.TryGetProperty("count", out var cnt))
        {
            if (cnt.ValueKind != JsonValueKind.Number || !cnt.TryGetInt32(out var cv) || cv < 1 || cv > 50)
                throw Invalid("generate_parametric_family count must be an integer in [1, 50].");
        }
        if (op.TryGetProperty("spacingMm", out _))
            ValidateDimension(op, "spacingMm", 20.0, 10000.0);
        if (op.TryGetProperty("frameWidthMm", out _))
            ValidateDimension(op, "frameWidthMm", 20.0, 200.0);
        if (op.TryGetProperty("leafThicknessMm", out _))
            ValidateDimension(op, "leafThicknessMm", 20.0, 120.0);
        if (op.TryGetProperty("loadIntoProject", out var lip) && lip.ValueKind is not (JsonValueKind.True or JsonValueKind.False))
            throw Invalid("generate_parametric_family loadIntoProject must be a boolean.");

        if (op.TryGetProperty("types", out var typesEl))
        {
            if (typesEl.ValueKind != JsonValueKind.Array)
                throw Invalid("generate_parametric_family types must be an array.");
            var count = 0;
            var seenNames = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            foreach (var item in typesEl.EnumerateArray())
            {
                if (++count > 30)
                    throw Invalid("generate_parametric_family types supports at most 30 entries.");
                if (item.ValueKind != JsonValueKind.Object)
                    throw Invalid("Every entry in types must be an object.");
                ValidateAllowed(item, ["name", "widthMm", "heightMm", "depthMm"]);
                var tn = JsonDefaults.String(item, "name");
                if (string.IsNullOrWhiteSpace(tn) || tn.Length > 100)
                    throw Invalid("Each type entry requires a non-empty name (<=100 chars).");
                if (!seenNames.Add(tn))
                    throw Invalid($"Duplicate type name '{tn}' in generate_parametric_family.types.");
                ValidateDimension(item, "widthMm", 200.0, 20000.0);
                ValidateDimension(item, "heightMm", 200.0, 20000.0);
                if (item.TryGetProperty("depthMm", out _))
                    ValidateDimension(item, "depthMm", 20.0, 2000.0);
            }
            if (count == 0)
                throw Invalid("generate_parametric_family types must not be empty when provided.");
        }
    }


    // Readback values are measured in family coordinates, not taken from the requested inputs.
    internal static bool FlushEnvelopeMatches(double minZMm, double maxZMm, double depthMm,
        double portDistanceMm, double normalZ, int count) =>
        double.IsFinite(minZMm) && double.IsFinite(maxZMm) && double.IsFinite(depthMm) &&
        double.IsFinite(portDistanceMm) && double.IsFinite(normalZ) && count == 1 &&
        Math.Abs(minZMm) <= .001 && Math.Abs(maxZMm - depthMm) <= .001 &&
        portDistanceMm is >= 0 and <= .01 && normalZ is >= -1.000001 and <= -.999999;

    internal static bool IsSleeve(string kind) =>
        kind is "mep_penetration_sleeve_round" or "mep_penetration_sleeve_rectangular";

    internal static (double InnerWidthMm, double InnerHeightMm, double WallThicknessMm, double LengthMm) ReadSleeveDimensions(JsonElement op)
    {
        var kind = JsonDefaults.String(op, "geometryKind");
        if (kind is null || !IsSleeve(kind)) throw Invalid("Expected a penetration sleeve geometryKind.");
        var round = kind == "mep_penetration_sleeve_round";
        static double Bounded(JsonElement row, string name, double min, double max)
        {
            var n = PlanRules.Number(row, name);
            if (!double.IsFinite(n) || n < min || n > max)
                throw Invalid($"Sleeve {name} must be finite and in [{min}, {max}] mm.");
            return n;
        }
        var length = Bounded(op, "lengthMm", 1, 10000);
        var wall = op.TryGetProperty("wallThicknessMm", out _) ? Bounded(op, "wallThicknessMm", .5, 100) : 3;
        var width = Bounded(op, round ? "innerDiameterMm" : "innerWidthMm", 1, 10000);
        var height = round ? width : Bounded(op, "innerHeightMm", 1, 10000);
        if (width + 2 * wall > 10000 || height + 2 * wall > 10000)
            throw Invalid("Sleeve outside diameter or cross-section dimensions must not exceed 10000 mm.");
        return (width, height, wall, length);
    }

    internal static bool IsAutonomousDevice(string kind) => kind == "autonomous_coordination_device";
    internal static JsonElement MapAutonomousDevice(JsonElement op)
    {
        var kind = JsonDefaults.String(op,"connectorKind") switch { "round_pipe"=>"mep_inline_pipe_accessory", "rectangular_duct"=>"mep_inline_duct_accessory", _=>"box_extrusion" };
        var fields = op.EnumerateObject().Where(p=>p.Name is not ("geometryKind" or "connectorKind" or "autonomous" or "mountDatum" or "inletFace" or "inletHeightMm" or "voltageV" or "poles" or "apparentLoadVa" or "powerFactor")).ToDictionary(p=>p.Name,p=>p.Value);
        fields["geometryKind"] = JsonSerializer.SerializeToElement(kind);
        if (kind == "box_extrusion")
            ValidateAllowed(op, ["operationType","id","dependencies","familyName","geometryKind","templatePath","saveRfaPath","loadIntoProject","widthMm","depthMm","heightMm","connectorKind","autonomous","mountDatum","inletFace","inletHeightMm","voltageV","poles","apparentLoadVa","powerFactor"]);
        return JsonSerializer.SerializeToElement(fields);
    }
    internal static bool IsIsolatedArtifact(string kind) => kind=="mep_mixed_tray_tee" || IsAutonomousDevice(kind) || IsSleeve(kind) || IsInlineAccessory(kind) || kind is "mep_duct_terminal_flush" or "mep_support_frame" or "coordination_lighting_connector_retrofit";
    internal static bool IsInlineAccessory(string kind) => kind is "mep_inline_pipe_accessory" or "mep_inline_duct_accessory";

    internal static bool IsFoundation(string kind) => kind is "round_pile" or "rectangular_cap" or "polygon_cap";

    internal static (double X, double Y)[] FoundationProfile(JsonElement op)
    {
        if (!op.TryGetProperty("profileMm", out var profile) || profile.ValueKind != JsonValueKind.Array ||
            profile.GetArrayLength() is < 3 or > 128)
            throw Invalid("polygon_cap requires 3..128 ordered local XY vertices, without a repeated closing vertex.");
        var vertices = profile.EnumerateArray().Select(item =>
        {
            if (item.ValueKind != JsonValueKind.Object) throw Invalid("Every profile vertex must be an object.");
            ValidateAllowed(item, ["xMm", "yMm"]);
            return (X: PlanRules.Number(item, "xMm"), Y: PlanRules.Number(item, "yMm"));
        }).ToArray();
        var n = vertices.Length;
        static double Cross((double X, double Y) a, (double X, double Y) b, (double X, double Y) c) =>
            (b.X - a.X) * (c.Y - a.Y) - (b.Y - a.Y) * (c.X - a.X);
        static bool Overlap(double a, double b, double c, double d) =>
            Math.Max(Math.Min(a, b), Math.Min(c, d)) <= Math.Min(Math.Max(a, b), Math.Max(c, d));
        double twiceArea = 0;
        for (var i = 0; i < n; i++)
        {
            var a = vertices[i]; var b = vertices[(i + 1) % n];
            if (!double.IsFinite(a.X) || !double.IsFinite(a.Y) || Math.Abs(a.X) > 50000 || Math.Abs(a.Y) > 50000 ||
                Math.Pow(b.X - a.X, 2) + Math.Pow(b.Y - a.Y, 2) < 1)
                throw Invalid("polygon_cap profile vertices must be finite/bounded; edges must be at least 1 mm.");
            twiceArea += a.X * b.Y - a.Y * b.X;
            var previous = vertices[(i + n - 1) % n];
            if (Math.Abs(Cross(previous, a, b)) < 1e-8 &&
                (previous.X - a.X) * (b.X - a.X) + (previous.Y - a.Y) * (b.Y - a.Y) > 0)
                throw Invalid("polygon_cap has adjacent overlapping edges.");
            for (var j = i + 2; j < n; j++)
            {
                if (i == 0 && j == n - 1) continue;
                var c = vertices[j]; var d = vertices[(j + 1) % n];
                if (Overlap(a.X,b.X,c.X,d.X) && Overlap(a.Y,b.Y,c.Y,d.Y) &&
                    Cross(a,b,c)*Cross(a,b,d) <= 0 && Cross(c,d,a)*Cross(c,d,b) <= 0)
                    throw Invalid("polygon_cap profile self-intersects.");
            }
        }
        if (Math.Abs(twiceArea) < 2) throw Invalid("polygon_cap profile has zero/insufficient area.");
        if (Math.Abs(vertices.Max(v => v.X) - vertices.Min(v => v.X) - PlanRules.Number(op, "widthMm")) > 0.01 ||
            Math.Abs(vertices.Max(v => v.Y) - vertices.Min(v => v.Y) - PlanRules.Number(op, "depthMm")) > 0.01)
            throw Invalid("polygon_cap widthMm/depthMm must match its exact local profile bounds.");
        if (twiceArea < 0) Array.Reverse(vertices);
        return vertices;
    }

    private static void ValidateDimension(JsonElement op, string field, double min, double max)
    {
        var v = PlanRules.Number(op, field);
        if (v < min || v > max)
            throw Invalid($"generate_parametric_family {field} must be in [{min}, {max}].");
    }

    private static void ValidateAllowed(JsonElement obj, string[] allowed)
    {
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var p in obj.EnumerateObject())
            if (!allowed.Contains(p.Name, StringComparer.Ordinal) || !seen.Add(p.Name))
                throw Invalid($"Unsupported or duplicate field '{p.Name}'.");
    }
}
