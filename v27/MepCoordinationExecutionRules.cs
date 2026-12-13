using System.Text.Json;
namespace RevitAutoV27;

internal static class MepCoordinationExecutionRules
{
    // Lower bound for physical separation, not a spray-pattern or coverage approval.
    internal static double ConservativeAxisSeparationMm(double[] a,double[] b)
    {
        static bool Valid(double[] v)=>v is {Length:6}&&v.All(double.IsFinite)&&Enumerable.Range(0,3).All(i=>v[i+3]>v[i]);
        if(!Valid(a)||!Valid(b))throw new ArgumentException("Missing or degenerate solid envelope.");
        return Enumerable.Range(0,3).Max(i=>Math.Max(0,Math.Max(a[i]-b[i+3],b[i]-a[i+3])));
    }
    public const string Offset = "split_and_offset_mep_run";
    public const string Reduce = "split_and_reduce_duct_run";
    public const string ReduceFeature = "mep-bottom-aligned-duct-reduction-v1";
    public const string DeviceFeature = "coordination-device-guard-v1";
    public const string Bridge = "bridge_mep_crossing_gap";
    public const string BridgeFeature = "mep-crossing-gap-v1";
    public const string HydrantBranch = "connect_wall_hydrant_branch";
    public const string HydrantBranchFeature = "wall-hydrant-branch-v1";
    public const string ReviewedHydrantRouteFeature = "reviewed-wall-hydrant-route-v1";
    public const string Branch = "connect_duct_terminal_branch";
    public const string Feature = "mep-coordination-executors-v1";
    public static bool IsOperation(string? name) => name is Offset or Branch or Reduce or Bridge or HydrantBranch or RefinedCoordinationRfi.AdaptiveJunction or ColdWaterRiserTerminalRules.Operation;
    internal static bool PermitsShallowOffset(bool duct,bool tray,double verticalMm,double lateralMm) =>
        duct && !tray && verticalMm!=0 && lateralMm==0 || tray && !duct && verticalMm==0 && lateralMm!=0;
    internal static double OffsetAdvanceMm(double shiftMm,double angleDegrees) => angleDegrees switch {
        90=>0,45=>shiftMm,22.5=>shiftMm/Math.Tan(Math.PI/8),_=>double.PositiveInfinity
    };
    internal static bool IsProvenUnusedTraySymbolPurge(bool safeSnapshot,bool hasInstance,bool hasRoutingReference,
        bool permitsDirectDelete,bool disappearedAtNativeCommit,bool observedDeleted,bool conflictingLifecycleEvent) =>
        safeSnapshot && !hasInstance && !hasRoutingReference && !permitsDirectDelete &&
        disappearedAtNativeCommit && observedDeleted && !conflictingLifecycleEvent;
    internal static bool IsSafeWatchedTrayFittingTypeSet(IReadOnlyCollection<long> ids) =>
        ids.Count is >=1 and <=8 && ids.All(id=>id>0 && id<=9007199254740991L) && ids.Distinct().Count()==ids.Count;
    internal static bool IsSafeOpenTrayBorrow(double inwardMm,double lateralMm,double farDriftMm,double retainedMm, bool explicitBorrow = false,bool horizontalTurn90 = false) =>
        double.IsFinite(inwardMm) && double.IsFinite(lateralMm) && double.IsFinite(farDriftMm) && double.IsFinite(retainedMm) &&
        inwardMm >= 0.1 && inwardMm <= (explicitBorrow ? 1800.0000001 : 500.0000001) && lateralMm >= 0 && lateralMm <= .1 &&
        farDriftMm >= 0 && farDriftMm <= .1 && retainedMm >= (horizontalTurn90 ? 600 : 800);

    internal static bool IsSafeOpenTrayLift(double riseA,double riseB,double planarDriftA,double planarDriftB,double lengthMm) =>
        double.IsFinite(riseA) && double.IsFinite(riseB) && double.IsFinite(planarDriftA) &&
        double.IsFinite(planarDriftB) && double.IsFinite(lengthMm) &&
        riseA >= .1 && riseA <= 750 && riseB >= .1 && riseB <= 750 && Math.Abs(riseA-riseB)<=.1 &&
        planarDriftA is >=0 and <=.1 && planarDriftB is >=0 and <=.1 && lengthMm>=800;
    internal static bool IsSafeLiftedElbowStockTrim(double inwardMm,double residualMm,bool explicitFitting) =>
        explicitFitting && double.IsFinite(inwardMm) && inwardMm>=.1 && inwardMm<=100.0000001 &&
        double.IsFinite(residualMm) && residualMm>=0 && residualMm<=.1;
    internal static bool Device(JsonElement op) => JsonDefaults.String(op,"operationType")=="create_family_instance" && JsonDefaults.Has(op,"coordinationDeviceKind");
    internal static IEnumerable<int> WallSearchOffsetsMm() => new[]{0}.Concat(Enumerable.Range(1,8).SelectMany(i=>new[]{100*i,-100*i}));
    internal static bool IsHydrantRouteInputValid(JsonElement branch)
    {
        bool Has(JsonElement o,string k)=>o.TryGetProperty(k,out _);
        bool Integral(JsonElement o,string k,long lo,long hi)=>o.TryGetProperty(k,out var v)&&v.ValueKind==JsonValueKind.Number&&v.TryGetInt64(out var n)&&n>=lo&&n<=hi;
        bool Point(JsonElement v)=>v.ValueKind==JsonValueKind.Object&&v.EnumerateObject().Count()==3&&
            new[]{"xMm","yMm","zMm"}.All(k=>v.TryGetProperty(k,out var p)&&p.ValueKind==JsonValueKind.Number&&p.TryGetDouble(out var n)&&double.IsFinite(n)&&Math.Abs(n)<=1e8);
        if(!branch.TryGetProperty("waypoints",out var points))return !new[]{"wallSleeves","tapPoint","replaceUnionId","serviceValve"}.Any(k=>Has(branch,k));
        if(Has(branch,"trimMm") || points.ValueKind!=JsonValueKind.Array||points.GetArrayLength() is <1 or >12||points.EnumerateArray().Any(v=>!Point(v)))return false;
        if(branch.TryGetProperty("tapPoint",out var tap)&&!Point(tap))return false;
        if(Has(branch,"replaceUnionId")&&(!Integral(branch,"replaceUnionId",1,9007199254740991)||Has(branch,"tapPoint")||
            JsonDefaults.Int64(branch,"replaceUnionId")==JsonDefaults.Int64(branch,"pipeId"))) return false;
        if(branch.TryGetProperty("serviceValve",out var valve) &&
            (valve.ValueKind!=JsonValueKind.Object || valve.EnumerateObject().Count()!=4 ||
             !Integral(valve,"legIndex",0,points.GetArrayLength()) || !Integral(valve,"symbolId",1,9007199254740991) ||
             !valve.TryGetProperty("center",out var valveCenter) || !Point(valveCenter) ||
             JsonDefaults.Double(valve,"faceToFaceMm") is not (>0 and <=1000) ||
             (branch.TryGetProperty("wallSleeves",out var crossingRows)&&crossingRows.ValueKind==JsonValueKind.Array &&
              crossingRows.EnumerateArray().Any(r=>JsonDefaults.Int64(r,"legIndex")==JsonDefaults.Int64(valve,"legIndex"))))) return false;
        if(!branch.TryGetProperty("wallSleeves",out var sleeves))return true;
        if(sleeves.ValueKind!=JsonValueKind.Array||sleeves.GetArrayLength() is <1 or >4)return false;
        var ids=new HashSet<string>(StringComparer.Ordinal);
        var walls=new HashSet<(long,long,long)>();
        foreach(var s in sleeves.EnumerateArray()){
            if(s.ValueKind!=JsonValueKind.Object||s.EnumerateObject().Count()!=7||
               !Integral(s,"legIndex",0,points.GetArrayLength())||
               !new[]{"symbolId","linkInstanceId","linkedHostId"}.All(k=>Integral(s,k,1,9007199254740991))||
               !s.TryGetProperty("center",out var c)||!Point(c)||
               !s.TryGetProperty("thicknessMm",out var t)||t.ValueKind!=JsonValueKind.Number||!t.TryGetDouble(out var h)||!(h>0&&h<=1000)||
               !s.TryGetProperty("registrationId",out var key)||key.ValueKind!=JsonValueKind.String||
               key.GetString() is not {Length:>0 and <=100} id||id!=id.Trim()||id.Any(char.IsControl)||!ids.Add(id)||
               !walls.Add((s.GetProperty("legIndex").GetInt64(),s.GetProperty("linkInstanceId").GetInt64(),s.GetProperty("linkedHostId").GetInt64())))return false;
        }
        return true;
    }
    internal static void ValidateDevice(JsonElement op)
    {
        if (op.TryGetProperty("createCoordinationPanelDistribution", out var createDistribution) &&
            (createDistribution.ValueKind != JsonValueKind.True || JsonDefaults.String(op,"coordinationDeviceKind") != "wall" ||
             JsonDefaults.Int64(op,"replaceElementId") is not >0 || JsonDefaults.Int64(op,"symbolId") is not >0 ||
             JsonDefaults.Get(op,"coordinationHost").ValueKind != JsonValueKind.Object ||
             JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS") != "RevitAuto_Coord_QuickDefault: wall_panel" ||
             new[] {"rotationDegrees","placementMode","supportAnchor","hydrantBranch"}.Any(x=>JsonDefaults.Has(op,x))))
            throw new BridgeException("invalid_coordination_panel_distribution", "Distribution creation requires explicit true and the exact reviewed wall-panel replacement." );
        if (!Device(op)) {
            if(JsonDefaults.Has(op,"replaceElementId")||JsonDefaults.Has(op,"hydrantBranch"))throw new BridgeException("invalid_coordination_device","replaceElementId requires wall hydrant coordination placement.");
            return;
        }
        if(JsonDefaults.Has(op,"hydrantBranch")){
            if(WallDeviceDatumMm(JsonDefaults.String(JsonDefaults.Get(op,"parameters"),"BIP:ALL_MODEL_INSTANCE_COMMENTS"))!=1100) throw new BridgeException("invalid_wall_hydrant_branch","Hydrant branches require an exact hydrant placement.");
            var branch=JsonDefaults.Get(op,"hydrantBranch");
            if(JsonDefaults.Int64(op,"replaceElementId") is not >0 || branch.ValueKind!=JsonValueKind.Object ||
               branch.EnumerateObject().Any(x=>x.Name is not ("pipeId" or "pipeConnectorId" or "minClearanceMm" or "trimMm" or "waypoints" or "wallSleeves" or "tapPoint" or "replaceUnionId" or "serviceValve")) || !IsHydrantRouteInputValid(branch) ||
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
                !(role=="wall" && WallDeviceDatumMm(marker) is 1100 or 1500 || role=="overhead" && marker=="RevitAuto_Coord_QuickDefault: parking_light_power") || JsonDefaults.Has(host,"searchAlongFace"))))
            throw new BridgeException("invalid_coordination_device","Device placement requires one exact native type, point, level, coordination label and a linked wall for wall-mounted units.");
    }
    internal static double? WallDeviceDatumMm(string? marker) => marker switch
    {
        "RevitAuto_Coord_QuickDefault: wall_hydrant" => 1100,
        "RevitAuto_Coord_QuickDefault: wall_panel" => 1500,
        "RevitAuto_Coord_QuickDefault: wall_evacuation_sign" => 500,
        _ => null
    };

    internal static bool ExactIsolatedMerge(IReadOnlyCollection<long> original, IReadOnlyCollection<long> created,
        IEnumerable<long> final, IEnumerable<long> deleted, long retired)
        => original.Count==2 && created.Count==3 && original.Concat(created).Distinct().Count()==5 &&
           deleted.SequenceEqual(new[]{retired}) && !original.Contains(retired) && !created.Contains(retired) &&
           final.ToHashSet().SetEquals(original.Concat(created));

    internal static void ValidateBridge(JsonElement op)
    {
        BridgeException Invalid() => new("invalid_mep_gap_bridge","One exact pair, a reviewed route reference, and a bounded bridge strategy are required.");
        var strategy=JsonDefaults.String(op,"strategy");
        string[] extra=strategy switch {
            "straight" or "corner"=>[], "vertical_corner"=>["elbowWitnessId"], "offset"=>["startDistMm","endDistMm","offsetZMm","angleDegrees"],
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
        if(strategy=="vertical_corner" && I("elbowWitnessId",1,9007199254740991) is var w && (w==a||w==b))throw Invalid();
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
        var isFlush=kind==Branch && JsonDefaults.String(op,"connectionMode")=="flush_native";
        var allowed = kind == Offset
            ? new[] { "operationType", "elementId", "startDistMm", "endDistMm", "offsetZMm", "offsetLateralMm", "angleDegrees", "minClearanceMm", "protectHydrantId", "wallRegistration", "wallLinkId", "wallElementId" }
            : kind == Reduce ? new[] { "operationType", "elementId", "startDistMm", "endDistMm", "transitionLengthMm", "widthMm", "heightMm", "minClearanceMm", "wallRegistration", "wallLinkId", "wallElementId" }
            : isFlush ? new[]{"operationType","hostDuctId","terminalId","terminalConnectorId","connectionMode","minClearanceMm"}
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
            var angle = Number("angleDegrees", 22.5, 90, 45);
            if(op.TryGetProperty("protectHydrantId",out _) &&
               (Id("protectHydrantId",1)==Id("elementId",1) || angle!=22.5 || z!=0 || lateral==0))
                throw Invalid("Hydrant sweep requires a separate cabinet and a shallow horizontal tray offset.");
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
            if (shift < 1 || (angle==22.5 && ((lateral!=0 && z!=0) || JsonDefaults.Has(op,"wallRegistration"))) || end - start <= 2*OffsetAdvanceMm(shift,angle))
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
            if(isFlush)return;
            _ = Number("branchWidthMm", 20, 5000);
            _ = Number("branchHeightMm", 20, 5000);
            _ = Number("transitionLengthMm", 1, 5000);
        }
    }
}
