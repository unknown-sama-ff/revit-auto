using RevitAutoV27;
using static RevitAutoV27.CompletenessAuditRules;

internal static class CompletenessAuditRulesTests
{
    private static Polygon Rect(double x1, double y1, double x2, double y2) =>
        new([new(x1, y1), new(x2, y1), new(x2, y2), new(x1, y2)]);
    private static void Check(bool ok)
    {
        if (!ok) throw new InvalidOperationException("Completeness gate invariant failed.");
    }
    private static void Invalid(Action action)
    {
        try { action(); } catch (ArgumentException) { return; }
        throw new Exception("Invalid coverage accepted.");
    }
    private static PlanarFaceEvidence[] SteppedColumn()
    {
        Point3[] Side(double x) => [new(x,1200,0),new(x,1600,0),new(x,1600,3000),
            new(x,1300,3000),new(x,1300,1000),new(x,1200,1000)];
        PlanarFaceEvidence Cap(int y1,int y2,int z,int sign) => new(
            [[new(-200,y1,z),new(200,y1,z),new(200,y2,z),new(-200,y2,z)]],new(0,0,sign),400*(y2-y1));
        PlanarFaceEvidence Back(int y,int z1,int z2,int sign) => new(
            [[new(-200,y,z1),new(200,y,z1),new(200,y,z2),new(-200,y,z2)]],new(0,sign,0),400*(z2-z1));
        return [
            new([Side(-200)],new(-1,0,0),1000000),new([Side(200)],new(1,0,0),1000000),
            Cap(1200,1600,0,-1),Cap(1200,1300,1000,1),Cap(1300,1600,3000,1),
            Back(1200,0,1000,-1),Back(1300,1000,3000,-1),Back(1600,0,3000,1)
        ];
    }
    public static void Run(Action<string, Action> test)
    {
        var full = Rect(0, 0, 20000, 12000);
        var half = Rect(0, 0, 10000, 12000);
        test("completeness: duplicated half floor is 50%, not 100%; locatable P0", () =>
        {
            var c = Coverage([full], [half, half], []);
            Check(c.Ratio == .5 && c.CoveredM2 == 120 && c.ExpectedM2 == 240);
            Check(CoverageIssue(c, 2) is { Code: "FLOOR_COVERAGE_LOW", Severity: "P0", ElementId: 2,
                Bounds.MinXMm: 10000, Bounds.MaxXMm: 20000, Coordinates.XMm: 15000 });
        });
        test("completeness: pilotis, courtyard and shaft exclusions applied to denominator once", () =>
        {
            var pilotis = Rect(10000, 0, 20000, 12000);
            var voids = Rect(1000, 1000, 3000, 3000);
            var result = Coverage([full], [new(half.Outer, [voids.Outer])], [pilotis, pilotis, voids]);
            Check(result.ExpectedM2 == 116 && result.CoveredM2 == 116 && CoverageIssue(result, 2) == null);
            Check(Coverage([full], [new(full.Outer, [Rect(1000, 1000, 10000, 11000).Outer])], []).Ratio < .9);
        });
        test("completeness: exact diagonal union, outside floor ignored, strict configurable threshold", () =>
        {
            var a = new Polygon([new(0, 0), new(20000, 0), new(0, 12000)]);
            var b = new Polygon([new(0, 0), new(20000, 0), new(20000, 12000)]);
            var c = Coverage([full], [a, b, Rect(-10000, 0, -5000, 12000)], [], .75);
            Check(c.Ratio == .75 && c.MeetsThreshold && c.UncoveredBounds.Count == 2);
            Check(Coverage([full], [Rect(0, 0, 18000, 12000)], []).MeetsThreshold);
            Check(!Coverage([full], [Rect(0, 0, 18000, 12000)], [], .91).MeetsThreshold);
        });
        test("completeness: invalid, self-crossed or entirely exempt footprint cannot certify", () =>
        {
            Invalid(() => Coverage([], [full], []));
            Invalid(() => Coverage([full], [full], [full]));
            Invalid(() => Coverage([new(full.Outer, [Rect(-25, 50, -10, 90).Outer])], [full], []));
            Invalid(() => Coverage([full], [new([new(0,0),new(50,100),new(100,0),new(0,50)])], []));
            Invalid(() => Coverage([full], [full], [], double.NaN));
        });
        test("completeness: offsets are signed and independent in plan and 3D", () =>
        {
            var f = CheckFrame(1, 2, new(7, 8), -75, 75).ToArray();
            Check(f is [{ Code: "OPENING_OFFSET_3D", Severity:"P0", MeasuredMm: -75 }, { Code: "OPENING_OFFSET_2D", MeasuredMm: 75 }]);
            Check(!CheckFrame(1, 2, new(7,8), -2, 2).Any());
            Check(CheckFrame(1, 2, new(7,8), 0, null).Single() is { Code: "OPENING_SYMBOL_UNVERIFIED", Severity: "unknown" });
            Check(CheckFrame(1, null, null, 0, 0).All(i => i.Severity == "unknown"));
        });
        test("completeness: four hip facets retain true footprint, eave and peak", () =>
        {
            var sw = new Point3(0, 0, 5000); var se = new Point3(10000, 0, 5000);
            var nw = new Point3(0, 8000, 5000); var ne = new Point3(10000, 8000, 5000);
            var peak = new Point3(5000, 4000, 6500);
            var nY = Math.Sqrt(1 + Math.Pow(1500d / 4000, 2));
            var nX = Math.Sqrt(1 + Math.Pow(1500d / 5000, 2));
            var roof = ProjectRoofTop([
                new([[sw,se,peak]],new(0,-1500d/4000/nY,1/nY),20e6*nY),
                new([[se,ne,peak]],new(1500d/5000/nX,0,1/nX),20e6*nX),
                new([[ne,nw,peak]],new(0,1500d/4000/nY,1/nY),20e6*nY),
                new([[nw,sw,peak]],new(-1500d/5000/nX,0,1/nX),20e6*nX)
            ]);
            Check(roof is { Sloped: true, MinimumTopZMm: 5000, MaximumTopZMm: 6500 });
            Check(roof.Facets.Length == 4 && roof.Facets.All(f => Math.Abs(f.ProjectedAreaM2 - 20) < 1e-8 &&
                f.Outer3dMm.Contains(peak) && f.UnitNormal[2] > 0));
            var projection = Coverage([Rect(0,0,10000,8000)], roof.Facets.Select(f => f.Polygon).ToArray(), []);
            Check(projection.CoveredM2 == 80);
        });
        test("completeness: sloped native cutout remains a hole, with unordered loops and no inferred fill", () =>
        {
            Point3 Pt(double x,double y) => new(x,y,9000+y/2);
            var n = Math.Sqrt(1.25);
            Point3[] outer = [Pt(0,0),Pt(10000,0),Pt(10000,5000),Pt(0,5000)];
            Point3[] hole = [Pt(1000,1000),Pt(4000,1000),Pt(4000,3000),Pt(1000,3000)];
            var face = new PlanarFaceEvidence([hole,outer], new(0,-.5/n,1/n),44e6*n);
            var result = ProjectRoofTop([face]);
            Check(result.Facets.Single().Polygon.Holes?.Length == 1);
            Check(result.MinimumTopZMm == 9000 && result.MaximumTopZMm == 11500 &&
                Coverage([Rect(0,0,10000,5000)], [result.Facets[0].Polygon], []).CoveredM2 == 44);
            Invalid(() => ProjectRoofTop([face with { NativeAreaMm2=50e6*n }]));
            Invalid(() => ProjectRoofTop([face, face]));
            Invalid(() => ProjectRoofTop([face with { Normal = new(0,0,1) }]));
            Invalid(() => ProjectRoofTop([face with { Rings=[outer[..2]] }]));
        });
        var wall = new WallRow(1, 2, 0, 0, 0, 1200, 200, 0, 3000);
        var col = new ColumnRow(3, 2, -200, 1530, 200, 1930, 0, 3000);
        test("completeness: tagged jambs follow the wall tangent and retain signed offsets even if mirrored", () =>
        {
            foreach (double offset in new[] { 0d, -120, 35 })
            {
                var left = new PlanMark(new(-750,offset,300),new(-705,offset,300),true);
                var right = new PlanMark(new(750,offset,300),new(705,offset,300),true);
                var other = new PlanMark(new(747,100,0),new(747,200,0),false);
                Check(PlanJambOffset([other,right,left],1500,240)==offset);
                Check(PlanJambOffset([left with {Start=left.End,End=left.Start},right],1500,240)==offset);
                Check(PlanJambOffset([left,right with {End=new(705,offset+4,300)}],1500,240) is null);
                Check(PlanJambOffset([left,right,other with {Tagged=true}],1500,240) is null);
                Check(PlanJambOffset([left,other],1500,240) is null);
                Check(PlanJambOffset([left,left],1500,240) is null);
                Check(PlanJambOffset([left,right],1800,240) is null);
                Check(PlanJambOffset([left,right],double.NaN,240) is null);
            }
        });
        test("completeness: opened double leaves are not jambs; two short transverse jambs still detect drift", () =>
        {
            PlanMark Stroke(double x,double length) => new(new(x,100,0),new(x,100+length,0),false);
            var a=Stroke(-870,893); var b=Stroke(870,893);
            Check(PlanJambOffset([a,b],1800,240) is null);
            Check(PlanJambOffset([a,b,Stroke(-890,40),Stroke(890,40)],1800,240)==120);
            Check(PlanJambOffset([Stroke(-890,40),Stroke(890,45)],1800,240) is null);
            Check(PlanJambOffset([a,b],1800,0) is null);
        });
        test("completeness: verified column partitions preserve join notches at the actual wall elevation", () =>
        {
            var pieces=ColumnCells(SteppedColumn(),400000000);
            Check(pieces is [{MinYMm:1200,MaxYMm:1300,TopZMm:1000},{MinYMm:1300,MaxYMm:1600,TopZMm:3000}]);
            var joined=col with {MinYMm=1200,MaxYMm=1600,Cells=pieces};
            Check(!CheckWalls([wall with {TopZMm=950}], [joined], []).Any());
            Check(CheckWalls([wall with {BaseZMm=1100}], [joined], []).First() is
                {Code:"WALL_END_GAP",RelatedId:3,MeasuredMm:100});
            var suspect=joined with {GeometryVerified=false,Cells=null};
            Check(CheckWalls([wall], [suspect], []).Single() is {Code:"WALL_SUPPORT_UNVERIFIED",Severity:"unknown"});
            var farther = suspect with {Id=91,MinYMm=1650,MaxYMm=1900};
            Check(CheckWalls([wall], [col,farther], []).First() is {Code:"WALL_END_GAP",RelatedId:3,MeasuredMm:330});
        });
        test("completeness: area, solid volume, axis, normal, missing top and malformed edge contradictions fail closed", () =>
        {
            var f=SteppedColumn();
            Invalid(()=>ColumnCells(f,480000000));
            Invalid(()=>ColumnCells(f,double.NaN));
            Invalid(()=>ColumnCells(f.Where((_,i)=>i!=4).ToArray(),400000000));
            Invalid(()=>ColumnCells([..f, f[3]],400000000));
            var top=f[3];
            foreach(var bad in new[] {top with {NativeAreaMm2=9999}, top with {Normal=new(0,0,-1)},
                top with {Normal=new(.6,0,.8)}, top with {Rings=[[new(1,2,3),new(4,5,6),new(7,8,9),new(10,11,12)]]} })
            {
                f[3]=bad;
                Invalid(()=>ColumnCells(f,400000000));
            }
        });
        test("completeness: isolated wall and 330 mm column-end gap both reported", () =>
        {
            var f = CheckWalls([wall], [col], []).ToArray();
            Check(f is [{ Code: "WALL_END_GAP", MeasuredMm: 330, Coordinates.YMm: 1200, RelatedId: 3, Endpoint: "end" },
                { Code: "WALL_ISOLATED", ElementId: 1 }]);
            Check(CheckWalls([wall], [col with { BaseZMm = 3000, TopZMm = 6000 }], []).Single().Code == "WALL_ISOLATED");
        });
        test("completeness: transverse wall, upper/lower limits, proper returns and anchors", () =>
        {
            var cross = new WallRow(5, 2, -1000, 1630, 1000, 1630, 200, 0, 3000);
            var anchor = new ColumnRow(6, 2, -200, -400, 200, 0, 0, 3000);
            var f = CheckWalls([wall, cross], [anchor], []).Where(i => i.ElementId == 1).Single();
            Check(f is { Code: "WALL_END_GAP", MeasuredMm:330, RelatedId:5 });
            foreach (var gap in new int[] { 0, 19, 20, 500, 501 })
                Check(CheckWalls([wall], [anchor, col with { MinYMm = 1200 + gap }], []).Any() == (gap is 20 or 500));
            Check(!CheckWalls([wall, cross with {StartYMm=1300,EndYMm=1300}], [anchor, col], []).Any(i => i.ElementId == 1));
        });
        test("completeness: exact vertically coaxial face contact clears only the lower curb false orphan", () =>
        {
            var lower = wall with { TopZMm = 300 };
            var upper = wall with { Id = 9, StartYMm = 1600, EndYMm = -100, BaseZMm = 300 };
            var proof = ProveVerticalWallContact(lower, upper, [WallFootprint(lower)], [WallFootprint(upper)]);
            Check(proof is { LowerWallId: 1, UpperWallId: 9, ContactZMm:300, ContactAreaM2:.24 });
            Check(CheckWalls([lower, upper], [], []).Any(i => i.ElementId == lower.Id && i.Code == "WALL_ISOLATED"));
            Check(CheckWalls([lower, upper], [], [], [proof!]).Select(i=>i.ElementId).SequenceEqual([9L]));
            var lowColumn=col with { TopZMm=300 };
            Check(CheckWalls([lower, upper], [lowColumn], [], [proof!]).Any(i => i.ElementId == lower.Id &&
                i.Code=="WALL_END_GAP" && i.MeasuredMm == 330));
            Check(CheckWalls([lower, upper], [], [], [proof! with { ContactAreaM2=.1 }]).Any(i=>i.ElementId==lower.Id));
        });
        test("completeness: nearby, partial, stepped, disconnected and notched stack candidates remain orphan candidates", () =>
        {
            var lower=wall with { TopZMm=300 };
            var upper=wall with { Id=9, BaseZMm=300 };
            foreach(var wrong in new[]{upper with{ BaseZMm=300.11 },upper with{ LevelId=8 },upper with{ EndYMm=1100 },
                upper with{ StartXMm=1,EndXMm=1 },upper with{ ThicknessMm=220 },upper with{ EndXMm=800 }})
                Check(!VerticallyCoaxial(lower, wrong));
            var notch = Rect(-100,100,100,1200);
            Check(ProveVerticalWallContact(lower,upper,[WallFootprint(lower)],[notch]) is null);
            Check(CheckWalls([lower,upper],[],[]).Count(i => i.Code=="WALL_ISOLATED")==2);
        });
        test("completeness: only host-matched, gap-spanning apertures explain the endpoint", () =>
        {
            var door = new WallOpening(7, 1, new(0,1200), new(0,1530));
            Check(!CheckWalls([wall], [col], [door]).Any());
            Check(CheckWalls([wall], [col], [door with { HostId = 2 }]).Count() == 2);
            Check(CheckWalls([wall], [col], [door with { End = new(0, 1450) }]).Count() == 2);
        });
        test("completeness: indexed endpoint diagnostics equal exhaustive checks across levels, strip edges and openings", () =>
        {
            var tangent = col with { LevelId=8, MinXMm=100, MinYMm=1700, BaseZMm=2997.99 };
            var tie = tangent with { Id=4, MinXMm=-200, MaxXMm=-100 };
            var door = new WallOpening(7, wall.Id, new(0,1200), new(0,1700));
            var far = Enumerable.Range(0,20).Select(i => wall with
                { Id=i+100, StartXMm=(i-10.5)*3000, EndXMm=(i-10.5)*3000 }).ToArray();
            WallRow[] scene = [wall, ..far];
            foreach (var pair in new[] { new[]{tangent,tie}, new[]{tie,tangent} })
            foreach (var holes in new WallOpening[][] { [], [door], [door with { HostId=2 }], [door with { End=new(0,1697) }] })
            {
                var exact = CheckWallEndpoints(scene, pair, holes, exhaustiveForTests:true);
                Check(CheckWalls(scene, pair, holes).SequenceEqual(exact));
                var first = exact.Where(i => i.ElementId == wall.Id).ToArray();
                if (holes.Contains(door)) Check(first.Length == 0);
                else Check(first.Length == 2 && first[0].MeasuredMm == 500 && first[0].RelatedId == pair[0].Id);
            }
            var across = wall with { Id=27, LevelId=40, StartXMm=-5000, EndXMm=5000, StartYMm=1300, EndYMm=1300 };
            WallRow[] joined = [..scene, across];
            Check(CheckWalls(joined, [], []).SequenceEqual(CheckWallEndpoints(joined, [], [], exhaustiveForTests:true)));
            Check(!CheckWalls(joined, [], []).Any(i => i.ElementId == wall.Id));
            Invalid(() => CheckWallEndpoints(scene, [col with { Cells=[] }], []));
        });
        test("completeness: oblique walls and stepped column targets agree with exhaustive pairs", () =>
        {
            var rng = new Random(7921);
            for (var sample=0; sample<12; sample++)
            {
                var scene = Enumerable.Range(1,40).Select(id => {
                    double x=rng.Next(-2500,2500), y=rng.Next(-2500,2500), angle=rng.NextDouble()*Math.PI*2;
                    return new WallRow(id, id%3, x, y, x+1800*Math.Cos(angle), y+1800*Math.Sin(angle),
                        rng.Next(50,350), id%4*900, id%4*900+2500);
                }).ToArray();
                var targets = Enumerable.Range(1,20).Select(id => {
                    double x=rng.Next(-2500,2500), y=rng.Next(-2500,2500);
                    return new ColumnRow(id+100, 5, x, y, x+300, y+300, 0, 3500, id%4!=0,
                        [new(x,y,x+300,y+300,0,1500), new(x+120,y+120,x+300,y+300,1500,3500)]);
                }).ToArray();
                Check(CheckWalls(scene, targets, []).SequenceEqual(
                    CheckWallEndpoints(scene, targets, [], exhaustiveForTests:true)));
            }
        });
        test("completeness: continuation manifest matches all directed pairs at stack and bucket boundaries", () =>
        {
            var lower = wall with { TopZMm=300, StartXMm=899.95, EndXMm=899.95 };
            var upper = lower with { Id=2, StartXMm=900.05, EndXMm=900.05, StartYMm=9000, EndYMm=-9000,
                BaseZMm=300.1, TopZMm=3000 };
            var branch = new WallRow(3, lower.LevelId, 1000, 600, 2200, 600, 200, 0, 300);
            WallRow[] scene = [branch, upper, lower, upper with { Id=4, BaseZMm=300.11 },
                upper with { Id=5, LevelId=77 }, upper with { Id=6, StartXMm=900.06, EndXMm=900.06 },
                ..Enumerable.Range(10,20).Select(id => wall with { Id=id, StartXMm=-id*1800, EndXMm=-id*1800 })];
            var ids = scene.Select(w => w.Id).ToHashSet();
            var ordered = scene.OrderBy(w => w.Id).ToArray();
            var vertical = from a in ordered from b in ordered where VerticallyCoaxial(a,b)
                           select new VerticalContactBatch.Pair(a.Id,b.Id);
            var side = from a in ordered from b in ordered where WallSideContactRules.Get(a,b) != null
                       select new VerticalContactBatch.Pair(a.Id,b.Id,"side");
            var manifest = VerticalContactBatch.Build("doc", 1, null, scene, ids);
            Check(manifest.Candidates.SequenceEqual(vertical.Concat(side)));
            Check(manifest.Candidates.Contains(new(1,2)) && manifest.Candidates.Contains(new(1,3,"side")));
        });
        test("completeness: all 7000 sparse targets survive a 3500 by 3500 same-elevation bucket", () =>
        {
            var scene = Enumerable.Range(0,3500).SelectMany(i => new[] {
                new WallRow(i*2+1,1,i*3000,0,i*3000+1000,0,200,0,300),
                new WallRow(i*2+2,1,i*3000,0,i*3000+1000,0,200,300,2900)
            }).ToArray();
            var endpoints = CheckWallEndpoints(scene, [], []);
            Check(endpoints.All(i => i.Code == "WALL_ISOLATED") &&
                endpoints.Select(i => i.ElementId).SequenceEqual(scene.Select(w => (long?)w.Id)));
            var ids = endpoints.Select(i => i.ElementId!.Value).ToHashSet();
            var manifest = VerticalContactBatch.Build("doc", 1, null, scene, ids);
            Check(manifest.Candidates.SequenceEqual(Enumerable.Range(0,3500)
                .Select(i => new VerticalContactBatch.Pair(i*2+1, i*2+2))));
        });
    }
}
