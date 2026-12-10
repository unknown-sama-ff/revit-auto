using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.DB.Electrical;
using Autodesk.Revit.DB.Mechanical;
using Autodesk.Revit.DB.Plumbing;

namespace RevitAutoV27;

internal static class MepGapBridgeService
{
    private const double Mm = 304.8, Tol = 0.1 / Mm;
    private static BridgeException Stop(string detail) => new("mep_crossing_rejected", detail);
    private static Connector[] Ends(MEPCurve c) => c.ConnectorManager.Connectors.Cast<Connector>()
        .Where(p => p.ConnectorType == ConnectorType.End).ToArray();
    private static Connector At(MEPCurve c, XYZ p) => Ends(c).Single(q => q.Origin.DistanceTo(p) <= Tol);
    private static Connector[] Peers(Connector c) => c.AllRefs.Cast<Connector>()
        .Where(q => q.Owner.Id != c.Owner.Id && q.ConnectorType != ConnectorType.Logical && c.IsConnectedTo(q)).ToArray();
    private static Connector Port(MEPCurve c, int id) => Ends(c).Single(p => p.Id == id);
    private static (long, int) Key(Connector c) => (c.Owner.Id.Value, c.Id);

    private sealed record Input(MEPCurve A, MEPCurve B, int PortA, int PortB, XYZ Start, XYZ End,
        (XYZ Start, XYZ End)[] Stock, string Strategy, JsonElement Yield, double Width, double Height);

    private static bool Unsupported(MEPCurve c) =>
        c.Pinned || c.GroupId != ElementId.InvalidElementId || c.Location is not LocationCurve { Curve: Line } ||
        c.ConnectorManager.Connectors.Size != 2 || Ends(c).Length != 2 ||
        c.GetDependentElements(null).Any(i => c.Document.GetElement(i) is InsulationLiningBase or FamilyInstance);

    private static Input Layout(Document d, JsonElement op)
    {
        long Id(string k) => op.GetProperty(k).GetInt64();
        int Pid(string k) => op.GetProperty(k).GetInt32();
        double N(string k) => op.GetProperty(k).GetDouble();
        var aid = Id("firstElementId"); var bid = Id("secondElementId");
        int ai = Pid("firstConnectorId"), bi = Pid("secondConnectorId");
        if (d.GetElement(new ElementId(aid)) is not MEPCurve a || d.GetElement(new ElementId(bid)) is not MEPCurve b ||
            a.GetType() != b.GetType() || a.GetTypeId() != b.GetTypeId() || a.LevelId != b.LevelId ||
            a is not (Pipe or Duct or CableTray) || Unsupported(a) || Unsupported(b))
            throw Stop("Requires two editable straight runs of the same native type and level; branches, dependents, and groups must be reviewed separately.");
        var ra = MepGapSurveyService.ReadPort(d, aid, ai);
        var rb = MepGapSurveyService.ReadPort(d, bid, bi);
        var strategy = op.GetProperty("strategy").GetString()!;
        bool corner = strategy == "corner", verticalCorner = strategy == "vertical_corner";
        if (ra is null || rb is null || !corner && !verticalCorner && !MepGapPairRules.Find([ra, rb]).Any(p => p.Reason == "unique_exact"))
            throw Stop("Native open ports do not prove a same-system, facing, same-profile pair.");
        var ap = Port(a, ai); var bp = Port(b, bi);
        if (ap.IsConnected || bp.IsConnected || Peers(ap).Length != 0 || Peers(bp).Length != 0 ||
            a is Pipe && ap.PipeSystemType is PipeSystemType.Sanitary or PipeSystemType.Vent ||
            ap.Shape is not (ConnectorProfileType.Round or ConnectorProfileType.Rectangular))
            throw Stop("Only supported open physical ports are allowed; gravity and vent are protected.");
        var p = ap.Origin; var q = bp.Origin; var x = (q - p).Normalize();
        if (!corner && !verticalCorner && (Math.Abs(q.Z-p.Z)>Tol || Math.Abs(ap.CoordinateSystem.BasisZ.Z)>1e-7 ||
            (q-p).CrossProduct(ap.CoordinateSystem.BasisZ).GetLength()>Tol ||
            (q-p).CrossProduct(bp.CoordinateSystem.BasisZ).GetLength()>Tol ||
            ap.Shape == ConnectorProfileType.Rectangular &&
            (Math.Abs(ap.CoordinateSystem.BasisY.Z) < .999999 || Math.Abs(bp.CoordinateSystem.BasisY.Z) < .999999 ||
             Math.Abs(ap.Width-bp.Width)>Tol || Math.Abs(ap.Height-bp.Height)>Tol) ||
            ap.Shape == ConnectorProfileType.Round && Math.Abs(ap.Radius-bp.Radius)>Tol/2))
            throw Stop("Native execution requires a horizontal aligned splice within 0.1 mm with equal, unrolled sections.");
        var yield = JsonDefaults.Get(op, "yieldRun");
        if (verticalCorner)
        {
            if(a is not Pipe || ra.System.Length==0 || ra.System!=rb.System ||
                ap.Shape!=ConnectorProfileType.Round || bp.Shape!=ConnectorProfileType.Round || Math.Abs(ap.Radius-bp.Radius)>Tol/2 ||
                new XYZ(p.X-q.X,p.Y-q.Y,0).GetLength()>Tol || Math.Abs(q.Z-p.Z)>600/Mm ||
                Math.Abs(ap.CoordinateSystem.BasisZ.Z)>1e-6 || Math.Abs(bp.CoordinateSystem.BasisZ.Z)>1e-6 ||
                Math.Abs(ap.CoordinateSystem.BasisZ.DotProduct(bp.CoordinateSystem.BasisZ))>1e-6)
                throw Stop("Vertical corner requires same-type pressure pipe, equal bore, aligned XY, and orthogonal horizontal anchors.");
            if(d.GetElement(new ElementId(Id("elbowWitnessId"))) is not FamilyInstance witness ||
                witness.MEPModel is not MechanicalFitting {PartType:PartType.Elbow} ||
                witness.Location is not LocationPoint lp)
                throw Stop("Vertical corner requires an inspected native elbow as takeout evidence.");
            var wp=witness.MEPModel.ConnectorManager.Connectors.Cast<Connector>().Where(c=>c.ConnectorType==ConnectorType.End).ToArray();
            if(wp.Length!=2 || wp.Any(c=>c.Domain!=Domain.DomainPiping||c.Shape!=ConnectorProfileType.Round||Math.Abs(c.Radius-ap.Radius)>Tol/2) ||
                Math.Abs(wp[0].CoordinateSystem.BasisZ.DotProduct(wp[1].CoordinateSystem.BasisZ))>1e-6)
                throw Stop("Witness must be a true 90-degree elbow of the same bore.");
            double takeout=wp.Max(c=>c.Origin.DistanceTo(lp.Point));
            if(takeout<=Tol || 2*takeout+d.Application.ShortCurveTolerance+5/Mm>=p.DistanceTo(q) ||
               ((LocationCurve)a.Location).Curve.Length<takeout+150/Mm || ((LocationCurve)b.Location).Curve.Length<takeout+150/Mm)
                throw Stop("Measured takeout leaves insufficient pipe stock.");
            var verticalEnd=new XYZ(p.X,p.Y,q.Z);
            var clearance=MepGapSurveyService.Corridor(d,ap,bp,p,verticalEnd,b.Id);
            if(clearance.unknown.Count!=0 || clearance.blockers.Count!=0)
                throw new BridgeException("mep_crossing_corner_obstructed","Vertical pipe gap is obstructed or not proven clear.",new {clearance.unknown,clearance.blockers});
            return new(a,b,ai,bi,p,q,[(p,verticalEnd)],strategy,yield,0,0);
        }
        if (corner)
        {
            double stockMm = a is CableTray ? 600 : Math.Max(150, Math.Max(ra.W,rb.W));
            if (MepGapPairRules.Corner(ra, rb, stockMm) is not {} j ||
                ap.Shape == ConnectorProfileType.Rectangular &&
                (Math.Abs(ap.CoordinateSystem.BasisY.Z) < .999999 || Math.Abs(bp.CoordinateSystem.BasisY.Z) < .999999))
                throw Stop("Same-service unrolled horizontal corner and conservative stock were not proven.");
            var node = new XYZ(j.X/Mm, j.Y/Mm, j.Z/Mm);
            foreach (var leg in new[]{(a:ap,start:p,end:node),(a:bp,start:q,end:node)})
            {
                var check = MepGapSurveyService.Corridor(d,leg.a,leg.a,leg.start,leg.end,leg.a.Owner.Id==a.Id?b.Id:a.Id);
                if(check.unknown.Count!=0 || check.blockers.Count!=0)
                    throw new BridgeException("mep_crossing_corner_obstructed","Native corner legs do not have a proven clear corridor.",new {check.unknown,check.blockers});
            }
            return new(a,b,ai,bi,p,q,[(p,node),(node,q)],strategy,yield,0,0);
        }
        var corridor = MepGapSurveyService.Corridor(d, ap, bp);
        if (corridor.unknown.Count != 0)
            throw new BridgeException("mep_crossing_corridor_unknown", "Incomplete native obstacle evidence.", corridor.unknown);
        if (strategy == "straight" && corridor.blockers.Count != 0)
            throw new BridgeException("mep_crossing_direct_blocked", "The proposed direct bridge is obstructed.", corridor.blockers);
        var stock = new List<(XYZ, XYZ)> { (p, q) };
        double w = 0, h = 0;
        if (strategy == "yield")
        {
            if (a is not Duct || ap.Shape != ConnectorProfileType.Rectangular ||
                d.GetElement(new ElementId(yield.GetProperty("elementId").GetInt64())) is not MEPCurve obstacle ||
                obstacle is not (Pipe or CableTray) || obstacle.Id == a.Id || obstacle.Id == b.Id)
                throw Stop("Only a smaller pressure pipe or tray can yield to this rectangular duct.");
            var cross = Ends(obstacle).FirstOrDefault() ?? throw Stop("Yield run connectors missing.");
            double area = cross.Shape == ConnectorProfileType.Round ? Math.PI * cross.Radius * cross.Radius :
                cross.Shape == ConnectorProfileType.Rectangular ? cross.Width * cross.Height : double.PositiveInfinity;
            if (area >= ap.Width * ap.Height) throw Stop("The proposed yielding section is not smaller.");
            SplitAndOffsetMepRunService.Validate(d, yield);
            if (corridor.blockers.Count != 1 ||
                corridor.blockers[0] is not { LinkInstanceId: null } hit || hit.ElementId != obstacle.Id.Value)
                throw Stop("The yielding run is not the sole verified obstruction in the direct corridor.");
        }
        else if (strategy == "offset")
        {
            if (a is Duct) throw Stop("Duct mains use straight or bottom-aligned bridge coordination.");
            double dz = N("offsetZMm")/Mm, s = N("startDistMm")/Mm, t = N("endDistMm")/Mm;
            var angle = N("angleDegrees"); var adv = angle == 45 ? Math.Abs(dz) : 0;
            double takeout = a is CableTray ? (angle == 45 ? 800 : 600)/Mm : d.Application.ShortCurveTolerance;
            if (s < takeout || p.DistanceTo(q)-t < takeout || t-s-2*adv < takeout)
                throw Stop("Native elbow stock fails the conservative takeout preflight.");
            XYZ[] v = [p, p+x*s, p+x*(s+adv)+XYZ.BasisZ*dz, p+x*(t-adv)+XYZ.BasisZ*dz, p+x*t, q];
            stock = Enumerable.Range(0,5).Select(i=>(v[i],v[i+1])).ToList();
        }
        else if (strategy == "reduce")
        {
            if (a is not Duct || ap.Shape != ConnectorProfileType.Rectangular) throw Stop("Requires a rectangular duct.");
            w=N("widthMm")/Mm; h=N("heightMm")/Mm; double t=N("transitionLengthMm")/Mm;
            if (h >= ap.Height - Tol || w < ap.Width - Tol) throw Stop("The bridge must be lower without narrowing its width.");
            // Hydraulic/equipment capacity still requires review; keep area to avoid a silent undersize.
            if (w*h+Tol*ap.Width < ap.Width*ap.Height) throw Stop("Reduced section does not preserve gross cross-sectional area.");
            var dz=XYZ.BasisZ*((h-ap.Height)/2); stock=[(p+x*t+dz, q-x*t+dz)];
            if ((stock[0].Item2-stock[0].Item1).DotProduct(x)<=d.Application.ShortCurveTolerance)
                throw Stop("No flat stock remains between native transitions.");
        }
        if (stock.Any(s => s.Item1.DistanceTo(s.Item2) <= d.Application.ShortCurveTolerance))
            throw Stop("One or more bridge segments are shorter than the native curve tolerance.");
        return new(a,b,ai,bi,p,q,[..stock],strategy,yield,w,h);
    }

    internal sealed record ReviewedPressureMerge(long A,long B,long SystemA,long SystemB,long TypeId,string UniqueA,string UniqueB);
    internal static ReviewedPressureMerge? ReadIsolatedPressureMerge(Document d,IReadOnlyList<JsonElement> operations)
    {
        if(operations.Count!=1 || JsonDefaults.String(operations[0],"operationType")!=MepCoordinationExecutionRules.Bridge ||
           JsonDefaults.String(operations[0],"strategy")!="vertical_corner")return null;
        var input=Layout(d,operations[0]);
        if(input.A.MEPSystem is not PipingSystem a || input.B.MEPSystem is not PipingSystem b || a.Id==b.Id) return null;
        if(a.GetType()!=typeof(PipingSystem)||b.GetType()!=typeof(PipingSystem)||a.GetTypeId()!=b.GetTypeId() ||
           d.GetElement(a.GetTypeId()) is not PipingSystemType type || type.CalculationLevel!=SystemCalculationLevel.None ||
           a.BaseEquipment is not null || b.BaseEquipment is not null ||
           !a.PipingNetwork.Cast<Element>().Select(e=>e.Id.Value).ToHashSet().SetEquals([input.A.Id.Value]) ||
           !b.PipingNetwork.Cast<Element>().Select(e=>e.Id.Value).ToHashSet().SetEquals([input.B.Id.Value]))
            throw Stop("Only two isolated, same-type, calculation-disabled coordination pipe segments may merge native systems.");
        return new(input.A.Id.Value,input.B.Id.Value,a.Id.Value,b.Id.Value,type.Id.Value,a.UniqueId,b.UniqueId);
    }

    internal static object? VerifyIsolatedPressureMerge(Document d,ReviewedPressureMerge? prior,IReadOnlyList<long> added,NativeChangeEvidence changes)
    {
        if(prior is null) return null;
        var a=d.GetElement(new ElementId(prior.A)) as Pipe;
        var b=d.GetElement(new ElementId(prior.B)) as Pipe;
        if(a?.MEPSystem is not PipingSystem root || b?.MEPSystem?.Id!=root.Id ||
           root.Category?.BuiltInCategory!=BuiltInCategory.OST_PipingSystem ||
           (root.Id.Value==prior.SystemA?root.UniqueId!=prior.UniqueA:root.Id.Value!=prior.SystemB||root.UniqueId!=prior.UniqueB) ||
           root.GetTypeId().Value!=prior.TypeId || root.BaseEquipment is not null ||
           d.GetElement(root.GetTypeId()) is not PipingSystemType { CalculationLevel:SystemCalculationLevel.None })
            throw Stop("Pressure merge did not preserve one exact baseline coordination system.");
        var retired=root.Id.Value==prior.SystemA?prior.SystemB:prior.SystemA;
        var members=root.PipingNetwork.Cast<Element>().Select(e=>e.Id.Value).ToArray();
        if(d.GetElement(new ElementId(retired)) is not null || !changes.CaptureComplete || changes.ObservedEventCount!=1 ||
           !MepCoordinationExecutionRules.ExactIsolatedMerge([prior.A,prior.B],added.Distinct().ToArray(),members,changes.ObservedDeletedElementIds,retired))
            throw Stop("Unrelated native deletion or system membership drift; pressure splice rolled back.");
        if(added.Any(id=>!changes.ObservedAddedElementIds.Contains(id)))throw Stop("Native pressure route additions are incomplete.");
        return new { verified=true,systemTypeId=prior.TypeId,retainedSystemId=root.Id.Value,engineRetiredSystemId=retired,memberIds=members };
    }
    internal static void Validate(Document d, JsonElement op) => _=Layout(d,op);

    internal static (IReadOnlyList<ElementId> affected, Action verify) Execute(Document d, JsonElement op)
    {
        var l = Layout(d,op);
        var ap=Port(l.A,l.PortA); var bp=Port(l.B,l.PortB);
        var oldPorts = new[]{l.A,l.B}.SelectMany(Ends).Where(e => Key(e)!=Key(ap)&&Key(e)!=Key(bp))
            .Select(e => (OwnerId:e.Owner.Id, PortId:e.Id, e.Origin, Peers:Peers(e).Select(Key).ToHashSet())).ToArray();
        var origShape=ap.Shape;
        double ow=origShape==ConnectorProfileType.Rectangular?ap.Width:0, oh=origShape==ConnectorProfileType.Rectangular?ap.Height:0,
            radius=origShape==ConnectorProfileType.Round?ap.Radius:0;
        var aSystem=l.A.MEPSystem?.GetTypeId();
        var bType=l.B.MEPSystem?.GetTypeId();
        var all = new HashSet<ElementId>{l.A.Id,l.B.Id};
        Action? verifyYield = null;
        if (l.Strategy == "yield")
        {
            var y=SplitAndOffsetMepRunService.Execute(d,l.Yield);
            all.UnionWith(y.affected); verifyYield=y.verify;
        }

        var made = new List<MEPCurve>();
        foreach(var s in l.Stock)
        {
            var copy=ElementTransformUtils.CopyElement(d,l.A.Id,XYZ.Zero);
            if(copy.Count!=1 || d.GetElement(copy.Single()) is not MEPCurve m) throw Stop("Copy had unexpected dependents.");
            ((LocationCurve)m.Location).Curve=Line.CreateBound(s.Start,s.End);
            if(l.Strategy=="reduce" &&
              (!m.get_Parameter(BuiltInParameter.RBS_CURVE_WIDTH_PARAM).Set(l.Width) ||
               !m.get_Parameter(BuiltInParameter.RBS_CURVE_HEIGHT_PARAM).Set(l.Height))) throw Stop("Native section change rejected.");
            made.Add(m); all.Add(m.Id);
        }
        d.Regenerate();

        var fittings=new FittingConnectionReadbackService();
        void Fitting(string kind,Connector a,Connector b)
        {
            var input=FittingConnectionReadbackService.CaptureInput(d,kind,a,b);
            var f=(kind=="elbow"?d.Create.NewElbowFitting(a,b):d.Create.NewTransitionFitting(a,b)) ?? throw Stop("Native fitting creation returned null.");
            d.Regenerate(); fittings.Remember(d,FittingConnectionReadbackService.Bind(d,f,input)); all.Add(f.Id);
        }
        var expect=new List<((long,int) A,(long,int) B)>();
        void Join(Connector a,Connector b)
        {
            var ka=Key(a); var kb=Key(b);
            if(a.IsConnected||b.IsConnected)throw Stop("Splice connector unexpectedly occupied.");
            a.ConnectTo(b); d.Regenerate(); expect.Add((ka,kb));
        }
        if(l.Strategy=="reduce")
        {
            Fitting("transition",Port(l.A,l.PortA),At(made[0],l.Stock[0].Start));
            Fitting("transition",Port(l.B,l.PortB),At(made[0],l.Stock[0].End));
        }
        else if(l.Strategy=="vertical_corner")
        {
            Fitting("elbow",Port(l.A,l.PortA),At(made[0],l.Stock[0].Start));
            Fitting("elbow",Port(l.B,l.PortB),At(made[0],l.Stock[0].End));
        }
        else
        {
            for(int i=1;i<made.Count;i++) Fitting("elbow",At(made[i-1],l.Stock[i-1].End),At(made[i],l.Stock[i].Start));
            Join(Port(l.A,l.PortA),At(made[0],l.Start));
            Join(Port(l.B,l.PortB),At(made[^1],l.End));
        }

        Connector Read((long Owner,int Id) k) => Port((MEPCurve)d.GetElement(new ElementId(k.Owner)),k.Id);
        void Verify()
        {
            verifyYield?.Invoke();
            fittings.VerifyCompleted(d,"crossing-bridge");
            foreach(var e in oldPorts)
            {
                var p=Read((e.OwnerId.Value,e.PortId));
                if(p.Origin.DistanceTo(e.Origin)>Tol || !e.Peers.SetEquals(Peers(p).Select(Key)) ||
                    Peers(p).Any(q=>!q.IsConnectedTo(p))) throw Stop("An existing remote connection or endpoint moved.");
            }
            if(l.Strategy!="vertical_corner" && (Port(l.A,l.PortA).Origin.DistanceTo(l.Start)>Tol||Port(l.B,l.PortB).Origin.DistanceTo(l.End)>Tol))
                throw Stop("An existing splice endpoint moved.");
            foreach(var pair in expect)
            {
                var a=Read(pair.A); var b=Read(pair.B);
                if(a.Origin.DistanceTo(b.Origin)>Tol||!a.IsConnectedTo(b)||!b.IsConnectedTo(a)||
                    Peers(a).Length!=1||Peers(b).Length!=1)throw Stop("Splice connection failed reciprocal readback.");
            }
            if(aSystem is not null && l.A.MEPSystem?.GetTypeId()!=aSystem ||
               bType is not null && l.B.MEPSystem?.GetTypeId()!=bType) throw Stop("An existing system type changed.");
            foreach(var run in made)
            {
                if(run.GetTypeId()!=l.A.GetTypeId() || aSystem is not null && run.MEPSystem?.GetTypeId()!=aSystem)
                    throw Stop("Bridge did not inherit the original native type/system.");
                foreach(var p in Ends(run)){
                    var peer=Peers(p);
                    if(peer.Length!=1||!peer[0].IsConnectedTo(p)||p.Shape!=origShape||
                        p.Shape==ConnectorProfileType.Round && Math.Abs(p.Radius-radius)>Tol/2 ||
                        p.Shape==ConnectorProfileType.Rectangular && (Math.Abs(p.Width-(l.Strategy=="reduce"?l.Width:ow))>Tol ||
                        Math.Abs(p.Height-(l.Strategy=="reduce"?l.Height:oh))>Tol) ||
                        l.Strategy=="reduce" && Math.Abs(p.Origin.Z-p.Height/2-(l.Start.Z-oh/2))>Tol)
                        throw Stop("Bridge profile, bottom alignment or reciprocal connection changed.");
                }
            }
        }
        Verify();
        return (all.ToArray(),Verify);
    }
}

