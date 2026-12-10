using System.Text.Json;
namespace RevitAutoV27;

internal static class MepCoordinationExecutionRules
{
    public const string Offset = "split_and_offset_mep_run";
    public const string Reduce = "split_and_reduce_duct_run";
    public const string ReduceFeature = "mep-bottom-aligned-duct-reduction-v1";
    public const string DeviceFeature = "coordination-device-guard-v1";
    public const string Bridge = "bridge_mep_crossing_gap";
    public const string BridgeFeature = "mep-crossing-gap-v1";
    public const string HydrantBranch = "connect_wall_hydrant_branch";
    public const string HydrantBranchFeature = "wall-hydrant-branch-v1";
    public const string Branch = "connect_duct_terminal_branch";
    public const string Feature = "mep-coordination-executors-v1";
    public static bool IsOperation(string? name) => name is Offset or Branch or Reduce or Bridge or HydrantBranch or RefinedCoordinationRfi.AdaptiveJunction;
    internal static bool Device(JsonElement op) => JsonDefaults.String(op,"operationType")=="create_family_instance" && JsonDefaults.Has(op,"coordinationDeviceKind");
    internal static IEnumerable<int> WallSearchOffsetsMm() => new[]{0}.Concat(Enumerable.Range(1,8).SelectMany(i=>new[]{100*i,-100*i}));
    internal static void ValidateDevice(JsonElement op)
    {
        if (!Device(op)) {
            if(JsonDefaults.Has(op,"replaceElementId")||JsonDefaults.Has(op,"hydrantBranch"))throw new BridgeException("invalid_coordination_device","replaceElementId requires wall hydrant coordination placement.");
            return;
        }
        if(JsonDefaults.Has(op,"hydrantBranch")){
            var branch=JsonDefaults.Get(op,"hydrantBranch");
            if(JsonDefaults.Int64(op,"replaceElementId") is not >0 || branch.ValueKind!=JsonValueKind.Object ||
               branch.EnumerateObject().Any(x=>x.Name is not ("pipeId" or "pipeConnectorId" or "minClearanceMm" or "trimMm")) ||
               branch.EnumerateObject().GroupBy(x=>x.Name).Any(g=>g.Count()!=1) ||
               JsonDefaults.Int64(branch,"pipeId") is not (>0 and <=9007199254740991) ||
               JsonDefaults.Int64(branch,"pipeConnectorId") is not (>=0 and <=int.MaxValue) ||
               JsonDefaults.Double(branch,"minClearanceMm") is not (>=2200 and <=10000) ||
               (JsonDefaults.Has(branch,"trimMm") && JsonDefaults.Double(branch,"trimMm") is not (>=0 and <=300)))
                throw new BridgeException("invalid_wall_hydrant_branch","Nested branch is valid only on an exact cabinet replacement with reviewed pipe port and bounded trim.");
        }
        var role=JsonDefaults.String(op,"coordinationDeviceKind");
        var host=JsonDefaults.Get(op,"coordinationHost");
        if (role is not ("wall" or "overhead") ||
            JsonDefaults.Int64(op,"symbolId") is not >0 || JsonDefaults.Int64(op,"levelId") is not >0 ||
            JsonDefaults.Get(op,"point").ValueKind!=JsonValueKind.Object ||
            JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS") is not string marker ||
            (marker!="RevitAuto_Coord_QuickDefault" && !marker.StartsWith("RevitAuto_Coord_QuickDefault: ",StringComparison.Ordinal)) ||
            new[]{"hostElementId","linkedFloorUnderside","hostFace","fixedStructuralRole","steelSeatNormal","clearanceMm"}.Any(k=>JsonDefaults.Has(op,k)) ||
            (role=="wall" && (host.ValueKind!=JsonValueKind.Object || host.EnumerateObject().Any(p=>p.Name is not ("linkInstanceId" or "linkedWallId" or "searchAlongFace")) ||
                (host.TryGetProperty("searchAlongFace",out var search) && (search.ValueKind!=JsonValueKind.True || !WallDeviceDatumMm(marker).HasValue)) ||
                JsonDefaults.Int64(host,"linkInstanceId") is not >0 || JsonDefaults.Int64(host,"linkedWallId") is not >0)) ||
            (role=="overhead" && JsonDefaults.Has(op,"coordinationHost")) ||
            (JsonDefaults.Has(op,"replaceElementId") && (JsonDefaults.Int64(op,"replaceElementId") is not >0 ||
                role!="wall" || WallDeviceDatumMm(marker)!=1100 || JsonDefaults.Has(host,"searchAlongFace"))))
            throw new BridgeException("invalid_coordination_device","Device placement requires one exact native type, point, level, coordination label and a linked wall for wall-mounted units.");
    }
    internal static double? WallDeviceDatumMm(string? marker) => marker switch
    {
        "RevitAuto_Coord_QuickDefault: wall_hydrant" => 1100,
        "RevitAuto_Coord_QuickDefault: wall_panel" => 1500,
        "RevitAuto_Coord_QuickDefault: wall_evacuation_sign" => 500,
        _ => null
    };

    internal static void ValidateBridge(JsonElement op)
    {
        BridgeException Invalid() => new("invalid_mep_gap_bridge","One exact pair, a reviewed route reference, and a bounded bridge strategy are required.");
        var strategy=JsonDefaults.String(op,"strategy");
        string[] extra=strategy switch {
            "straight" or "corner"=>[], "offset"=>["startDistMm","endDistMm","offsetZMm","angleDegrees"],
            "reduce"=>["widthMm","heightMm","transitionLengthMm"], "yield"=>["yieldRun"], _=>throw Invalid()
        };
        string[] common=["operationType","firstElementId","firstConnectorId","secondElementId","secondConnectorId","strategy","reviewedRouteRef","minClearanceMm"];
        var fields=op.EnumerateObject().Select(x=>x.Name).ToArray();
        if(fields.Length!=common.Length+extra.Length || !common.Concat(extra).ToHashSet().SetEquals(fields))throw Invalid();
        double N(string key,double lo,double hi){
            if(!op.TryGetProperty(key,out var t)||t.ValueKind!=JsonValueKind.Number||!t.TryGetDouble(out var v)||!double.IsFinite(v)||v<lo||v>hi)throw Invalid();
            return v;
        }
        long I(string key,long lo,long hi)=>JsonDefaults.Int64(op,key) is long v&&v>=lo&&v<=hi?v:throw Invalid();
        var a=I("firstElementId",1,9007199254740991); var b=I("secondElementId",1,9007199254740991);
        if(a==b)throw Invalid();
        _=I("firstConnectorId",0,int.MaxValue);_=I("secondConnectorId",0,int.MaxValue);
        var clear=N("minClearanceMm",MepCoordinationPriorityRules.MinimumHeadroomMm,10000);
        var route=JsonDefaults.String(op,"reviewedRouteRef");
        if(string.IsNullOrWhiteSpace(route) || route.Length>120 || route.Any(char.IsControl))throw Invalid();
        if(strategy=="offset" && (N("endDistMm",1,30000)<=N("startDistMm",1,30000) ||
            N("angleDegrees",45,90) is not (45 or 90) || Math.Abs(N("offsetZMm",-300,300))<1))throw Invalid();
        if(strategy=="reduce"){_=N("widthMm",20,5000);_=N("heightMm",20,5000);_=N("transitionLengthMm",100,5000);}
        if(strategy=="yield"){
            var sub=JsonDefaults.Get(op,"yieldRun");
            if(sub.ValueKind!=JsonValueKind.Object || JsonDefaults.String(sub,"operationType")!=Offset ||
                (JsonDefaults.Int64(sub,"elementId") is not long y || y==a || y==b) ||
                JsonDefaults.Has(sub,"offsetLateralMm") || JsonDefaults.Has(sub,"wallRegistration") ||
                JsonDefaults.Has(sub,"wallLinkId") || JsonDefaults.Has(sub,"wallElementId"))throw Invalid();
            Validate(sub);
            if(sub.GetProperty("minClearanceMm").GetDouble()!=clear)throw Invalid();
        }
    }

    public static void Validate(JsonElement op)
    {
        var kind = JsonDefaults.String(op, "operationType");
        if (kind == HydrantBranch) {
            string[] required=["operationType","hydrantId","hydrantConnectorId","pipeId","pipeConnectorId","minClearanceMm"];
            var fields=op.EnumerateObject().Select(x=>x.Name).ToArray();
            if(fields.Distinct().Count()!=fields.Length || required.Any(k=>!fields.Contains(k)) ||
              fields.Any(k=>k!="trimMm"&&!required.Contains(k)) ||
              new[]{"hydrantId","pipeId"}.Any(k=>JsonDefaults.Int64(op,k) is not (>0 and <=9007199254740991)) ||
              JsonDefaults.Int64(op,"hydrantId")==JsonDefaults.Int64(op,"pipeId") ||
              new[]{"hydrantConnectorId","pipeConnectorId"}.Any(k=>JsonDefaults.Int64(op,k) is not (>=0 and <=int.MaxValue)) ||
              JsonDefaults.Double(op,"minClearanceMm") is not (>=2200 and <=10000) ||
              (JsonDefaults.Has(op,"trimMm") && JsonDefaults.Double(op,"trimMm") is not (>=0 and <=300)))
                throw new BridgeException("invalid_wall_hydrant_branch","Expected exact distinct fixture and pipe ports, clearance, and optional bounded trim.");
            return;
        }
        if (kind == Bridge) { ValidateBridge(op); return; }
        if(kind==RefinedCoordinationRfi.AdaptiveJunction){
            string[] exact=["operationType","mainInId","mainInPort","mainOutId","mainOutPort","branchId","branchPort","maxSetbackMm","minClearanceMm"];
            var fields=op.EnumerateObject().Select(x=>x.Name).ToArray();
            if(fields.Length!=exact.Length||!fields.ToHashSet().SetEquals(exact) ||
              new[]{"mainInId","mainOutId","branchId"}.Select(k=>JsonDefaults.Int64(op,k)).Distinct().Count()!=3 ||
              new[]{"mainInId","mainOutId","branchId"}.Any(k=>JsonDefaults.Int64(op,k) is not (>0 and <=9007199254740991)) ||
              new[]{"mainInPort","mainOutPort","branchPort"}.Any(k=>JsonDefaults.Int64(op,k) is not (>=0 and <=int.MaxValue)) ||
              JsonDefaults.Double(op,"maxSetbackMm") is not (>0 and <=2000) ||
              JsonDefaults.Double(op,"minClearanceMm") is not (>=2200 and <=10000))
                throw new BridgeException("invalid_adaptive_duct_junction","Supply three distinct exact ports, bounded setback and headroom.");
            return;
        }
        var allowed = kind == Offset
            ? new[] { "operationType", "elementId", "startDistMm", "endDistMm", "offsetZMm", "offsetLateralMm", "angleDegrees", "minClearanceMm", "wallRegistration", "wallLinkId", "wallElementId" }
            : kind == Reduce ? new[] { "operationType", "elementId", "startDistMm", "endDistMm", "transitionLengthMm", "widthMm", "heightMm", "minClearanceMm", "wallRegistration", "wallLinkId", "wallElementId" }
            : new[] { "operationType", "hostDuctId", "terminalId", "terminalConnectorId", "branchWidthMm", "branchHeightMm", "transitionLengthMm", "minClearanceMm" };
        BridgeException Invalid(string detail) => new("invalid_coordination_execution", $"{kind}: {detail}");
        if (op.EnumerateObject().Any(p => !allowed.Contains(p.Name)) || op.EnumerateObject().GroupBy(p => p.Name).Any(g => g.Count() != 1)) throw Invalid("Unexpected or duplicate fields.");
        double Number(string key, double min, double max, double? fallback = null)
        {
            if (!op.TryGetProperty(key, out var value) && fallback is double def) return def;
            if (value.ValueKind != JsonValueKind.Number || !value.TryGetDouble(out var n) || !double.IsFinite(n) || n < min || n > max) throw Invalid($"Invalid {key}.");
            return n;
        }
        long Id(string key, long min, long max = 9007199254740991L)
        {
            if (!op.TryGetProperty(key, out var value) || value.ValueKind != JsonValueKind.Number || !value.TryGetInt64(out var n) || n < min || n > max) throw Invalid($"Invalid {key}.");
            return n;
        }
        _ = Number("minClearanceMm", 2200, 10000);
        if (kind == Offset)
        {
            _ = Id("elementId", 1);
            var start = Number("startDistMm", 0.01, 1000000);
            var end = Number("endDistMm", 0.01, 1000000);
            var z = Number("offsetZMm", -300, 300, 0);
            var lateral = Number("offsetLateralMm", -500, 500, 0);
            var angle = Number("angleDegrees", 45, 90, 45);
            if (op.TryGetProperty("wallRegistration", out _) || op.TryGetProperty("wallLinkId", out _) || op.TryGetProperty("wallElementId", out _))
            {
                _ = Id("wallLinkId", 1);
                _ = Id("wallElementId", 1);
                var registration = JsonDefaults.String(op, "wallRegistration");
                if (lateral != 0 || registration is null || registration.Length is < 1 or > 80 ||
                    registration.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-' && c != '_'))
                    throw Invalid("An existing wall registration is transferable only for a vertical shift without lateral displacement.");
            }
            var shift = Math.Sqrt(z*z + lateral*lateral);
            if (shift < 1 || angle is not (45 or 90) || end - start <= (angle == 45 ? 2*shift : 0))
                throw Invalid("Invalid displacement, angle or transition stock.");
        }
        else if (kind == Reduce)
        {
            _ = Id("elementId", 1);
            var start = Number("startDistMm", 0.01, 1000000);
            var end = Number("endDistMm", 0.01, 1000000);
            var length = Number("transitionLengthMm", 100, 5000);
            _ = Number("widthMm", 20, 5000);
            _ = Number("heightMm", 20, 5000);
            if (end - start <= 2 * length + 100) throw Invalid("Transition stock leaves no flat section.");
            if (op.TryGetProperty("wallRegistration", out _) || op.TryGetProperty("wallLinkId", out _) || op.TryGetProperty("wallElementId", out _))
            {
                _ = Id("wallLinkId", 1); _ = Id("wallElementId", 1);
                var tag = JsonDefaults.String(op, "wallRegistration");
                if (tag is null || tag.Length is <1 or >80 || tag.Any(c => !char.IsAsciiLetterOrDigit(c) && c != '-' && c != '_'))
                    throw Invalid("Invalid wall registration.");
            }
        }
        else
        {
            if (Id("hostDuctId", 1) == Id("terminalId", 1)) throw Invalid("Host and terminal must differ.");
            _ = Id("terminalConnectorId", 0, int.MaxValue);
            _ = Number("branchWidthMm", 20, 5000);
            _ = Number("branchHeightMm", 20, 5000);
            _ = Number("transitionLengthMm", 1, 5000);
        }
    }
}
