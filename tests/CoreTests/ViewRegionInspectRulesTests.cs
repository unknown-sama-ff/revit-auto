using System.Text.Json;
using RevitAutoV27;
using Rules = RevitAutoV27.ViewRegionInspectRules;

internal static class ViewRegionInspectRulesTests
{
    private const string Sample = """{"documentIdentity":"doc","expectedRevision":0,"viewId":15,"region":{"minU":0.25,"minV":0.5,"maxU":1,"maxV":0.9}}""";

    private static Rules.Request Read(string raw)
    {
        using var document = JsonDocument.Parse(raw);
        return Rules.Parse(document.RootElement);
    }

    private static void Reject(Action action, string code = "invalid_view_region")
    {
        try { action(); }
        catch (BridgeException e) when (e.Code == code) { return; }
        throw new Exception("Expected " + code);
    }

    public static void Run(Action<string, Action> test)
    {
        test("region inspection requires exact safe pins, closed objects and explicit view", () =>
        {
            var request = Read(Sample);
            if (request is not { DocumentIdentity: "doc", ExpectedRevision: 0, ViewId: 15, PixelSize: 2048, ResolutionDpi: 300 })
                throw new Exception("Region defaults or request scope changed.");
            foreach (var invalid in new[]
            {
                Sample.Replace("\"doc\"", "\" \""), Sample.Replace("\"doc\"", "null"),
                Sample.Replace("\"expectedRevision\":0,", ""), Sample.Replace(":0,", ":-1,"),
                Sample.Replace(":15,", ":0,"), Sample.Replace(":15,", ":9007199254740992,"),
                Sample.Replace(":15,", ":\"15\","), Sample.Replace(":15,", ":15,\"viewId\":16,"),
                Sample.Replace(":15,", ":15,\"filepath\":1,"), Sample.Replace("\"minV\":0.5,", ""),
                Sample.Replace("\"minV\":0.5,", "\"minV\":0.5,\"minV\":0.6,"),
                Sample.Replace("\"minV\":0.5,", "\"minV\":0.5,\"x\":0,"),
                Sample.Replace("0.25", "1e999"), Sample.Replace("0.25", "null"), Sample.Replace("0.25", "-0.1"),
                Sample.Replace("0.9", "1.001"), Sample.Replace("0.9", "0.549999"),
                Sample.Replace("0.25", "0.951"), Sample.Replace("0.9", "0.49"), "[]"
            }) Reject(() => Read(invalid));
        });
        test("region inspection enforces native resolution choices and integer pixel range", () =>
        {
            string Options(string fields) => Sample[..^1] + "," + fields + "}";
            foreach (var dpi in new[] { 72, 150, 300, 600 })
                foreach (var pixels in new[] { 600, 4096 })
                {
                    var request = Read(Options($"\"pixelSize\":{pixels},\"resolutionDpi\":{dpi}"));
                    if (request.PixelSize != pixels || request.ResolutionDpi != dpi) throw new Exception();
                }
            foreach (var field in new[] { "\"pixelSize\":599", "\"pixelSize\":4097", "\"pixelSize\":600.5",
                "\"pixelSize\":null", "\"resolutionDpi\":96", "\"resolutionDpi\":\"300\"" })
                Reject(() => Read(Options(field)));
        });
        test("subcrop maps U right V up on signed bounds including exact five percent windows", () =>
        {
            if (Rules.ComputeSubCrop(-50, -80, 150, 20, Read(Sample).Region!) != new Rules.Crop(0, -30, 150, 10) ||
                Rules.ComputeSubCrop(-1, -1, 1, 1, new(0, 0, 1, 1)) != new Rules.Crop(-1, -1, 1, 1))
                throw new Exception("Region axes or origin changed.");
            var crop = Rules.ComputeSubCrop(0, 0, 100, 100, new(.65, .95, .70, 1));
            if (Math.Abs(crop.MinX - 65) > 1e-10 || crop.MinY != 95 || crop.MaxX != 70 || crop.MaxY != 100)
                throw new Exception("Five percent edge crop rounded incorrectly.");
            var region = new Rules.Region(0, 0, 1, 1);
            Reject(() => Rules.ComputeSubCrop(0, 0, 0, 5, region));
            Reject(() => Rules.ComputeSubCrop(0, 2, 7, 1, region));
            Reject(() => Rules.ComputeSubCrop(double.NegativeInfinity, 0, 7, 1, region));
            Reject(() => Rules.ComputeSubCrop(-double.MaxValue, 0, double.MaxValue, 1, region));
            Reject(() => Rules.ComputeSubCrop(0, 0, 1, 1, region with { MaxV = double.NaN }));
            Reject(() => Rules.ComputeSubCrop(0, 0, 1, 1, region with { MaxU = .0499 }));
            Reject(() => Rules.ComputeSubCrop(1, 0, Math.BitIncrement(1), 1, region with { MaxU = .1 }));
        });
        test("millimetre crops reach outside inactive extents and require exactly one coordinate system", () =>
        {
            const string box = "\"cropBoundsMm\":{\"minX\":30480,\"minY\":-3048,\"maxX\":45720,\"maxY\":6096}";
            var prefix = Sample[..Sample.IndexOf("\"region\"", StringComparison.Ordinal)];
            var raw = prefix + box + ",\"temporaryScale\":25}";
            var request = Read(raw);
            var state = new Rules.State("d", 0, "", false, "v", false, false, null, new(-100,-100,0),
                new(100,100,1), default, new(1,0,0), new(0,1,0), new(0,0,1));
            if (request.Region != null || request.TemporaryScale != 25 ||
                Rules.ResolveCrop(request, state) != new Rules.Crop(100,-10,150,20)) throw new Exception();
            foreach (var invalid in new[] { Sample[..^1] + "," + box + "}", raw.Replace("45720", "30480"),
                raw.Replace("6096", "-3050"), raw.Replace("45720", "1e999"), raw.Replace("maxY", "maxZ"),
                raw.Replace(":25}", ":0}"), raw.Replace(":25}", ":24001}"), raw.Replace(":25}", ":1.5}"),
                raw.Replace(":25}", ":null}"), raw.Replace(box, "\"region\":null") })
                Reject(() => Read(invalid));
        });
        test("region PNG evidence rejects corrupt signatures and invalid or truncated IHDR", () =>
        {
            byte[] header = Convert.FromHexString("89504E470D0A1A0A0000000D494844520000080000000400080600000000000000");
            if (Rules.ReadPngSize(header) != (2048, 1024)) throw new Exception();
            Reject(() => Rules.ReadPngSize(header[..32]), "export_failed");
            foreach (var i in new[] { 0, 11, 12, 18, 22 })
            {
                var broken = header.ToArray();
                broken[i] = 0;
                Reject(() => Rules.ReadPngSize(broken), "export_failed");
            }
        });
        test("region restoration requires successful rollback, original document and exact crop pose", () =>
        {
            var state = new Rules.State("d", 0, "project", false, "view", false, false, 0,
                new(0, 0, 0), new(25, 10, 2), new(3, 4, 5), new(1, 0, 0), new(0, 1, 0), new(0, 0, 1), new(.1, .2, .1, .1));
            const double pad = Rules.AnnotationPadding;
            var recentered = state with { Active = true, AnnotationCrop = 1, Origin = new(8, 4, 5),
                AnnotationInsets = new(pad, pad, pad, pad),
                Min = new(-5, 0, 0), Max = new(20, 10, 2) };
            var expected = new Rules.Crop(0, 0, 25, 10);
            if (Rules.ToActiveFrame(state,recentered,expected) != new Rules.Crop(-5,0,20,10))
                throw new Exception("The inactive crop was not reprojected into the newly activated frame.");
            Reject(() => Rules.ToActiveFrame(state,recentered with { BasisX = new(0,1,0) },expected),"invalid_view_region");
            var uncropped = state with { AnnotationCrop = null, AnnotationInsets = null };
            var active = state with { Active = true };
            var missing = recentered with { AnnotationCrop = null, AnnotationInsets = null };
            if (!Rules.NeedsAnnotationCrop(uncropped, active) ||
                !Rules.MatchesCrop(uncropped, active, recentered, expected) ||
                Rules.MatchesCrop(uncropped, active, missing, expected) ||
                Rules.MatchesCrop(uncropped, active, recentered with { AnnotationCrop = 0 }, expected) ||
                !Rules.MatchesCrop(uncropped, missing, missing, expected))
                throw new Exception("Annotation capability must be checked after activating a plan crop.");
            if (!Rules.MatchesCrop(state, active, recentered, expected) ||
                Rules.MatchesCrop(state, active, recentered with { Origin = state.Origin }, expected) ||
                Rules.MatchesCrop(state, active, recentered with { Visible = true }, expected) ||
                Rules.MatchesCrop(state, active, recentered with { AnnotationInsets = new(pad, pad, .1, pad) }, expected) ||
                Rules.MatchesCrop(state, active, recentered with { AnnotationCrop = 0 }, expected) ||
                Rules.MatchesCrop(state, active, recentered with { BasisX = new(0, 1, 0) }, expected))
                throw new Exception("Invalid crop bounds or frame accepted.");
            Rules.VerifyRollback(state, state with { }, true);
            Rules.VerifyRollback(state, state with { Revision = 1 }, true, emptyRollback: true);
            Reject(() => Rules.VerifyRollback(state, state, false), "region_state_not_verified");
            Reject(() => Rules.VerifyRollback(state, state with { Revision = 2 }, true, emptyRollback: true), "region_state_not_verified");
            Reject(() => Rules.VerifyRollback(state, state with { Revision = 1, Modified = true }, true, emptyRollback: true), "region_state_not_verified");
            Reject(() => Rules.VerifyRollback(state, state with { Revision = 1, Active = true }, true, emptyRollback: true), "region_state_not_verified");
            foreach (var drift in new[]
            {
                state with { Identity = "other" }, state with { Revision = 1 }, state with { Path = "other" }, state with { Scale = 25 },
                state with { Modified = true }, state with { ViewUid = "other" }, state with { Active = true },
                state with { AnnotationInsets = null }, state with { Visible = true }, state with { AnnotationCrop = 1 }, state with { Min = new(.0001,0,0) },
                state with { Max = new(25,10,3) }, state with { BasisX = new(0,1,0) }, state with { Origin = default }
            }) Reject(() => Rules.VerifyRollback(state, drift, true), "region_state_not_verified");
        });
    }
}
