using System.Text.Json;
using RevitAutoV27;

internal static class NativeDeliveryExportRulesTests
{
    public static void Run(Action<string, Action> test)
    {
        static JsonElement Parse(string json) => JsonDocument.Parse(json).RootElement.Clone();
        var validOutputDir = Path.Combine(Path.GetTempPath(), "revit-auto-exports", "run1");
        var validOutputDirJson = JsonSerializer.Serialize(Path.Combine(Path.GetTempPath(), "revit-auto-exports"));

        test("NativeDeliveryExportRules parses valid PDF, DWG, and NWC export requests", () =>
        {
            var pdf = NativeDeliveryExportRules.ParsePdf(JsonSerializer.SerializeToElement(new
            {
                documentIdentity = "doc-1",
                expectedRevision = 4,
                outputDirectory = validOutputDir,
                viewIds = new long[] { 101, 102, 101 },
                fileName = "sheets_set.pdf",
                combine = true,
                colorDepth = "BlackLine",
                rasterQuality = "Presentation",
                paperFormat = "ISO_A1",
                paperOrientation = "Landscape"
            }));
            if (pdf.ViewIds.Count != 2 || pdf.FileName != "sheets_set.pdf" || pdf.PaperFormat != "ISO_A1")
                throw new Exception("Unexpected PDF parse output.");

            var dwg = NativeDeliveryExportRules.ParseDwg(JsonSerializer.SerializeToElement(new
            {
                documentIdentity = "doc-1",
                expectedRevision = 4,
                outputDirectory = validOutputDir,
                viewIds = new long[] { 201 },
                fileNamePrefix = "arch_plan",
                acadVersion = "R2018",
                mergedViews = true,
                exportOfSolids = "ACIS",
                targetUnit = "Millimeter"
            }));
            if (dwg.ViewIds.Count != 1 || dwg.FileNamePrefix != "arch_plan" || dwg.ExportOfSolids != "ACIS")
                throw new Exception("Unexpected DWG parse output.");

            var nwc = NativeDeliveryExportRules.ParseNwc(JsonSerializer.SerializeToElement(new
            {
                documentIdentity = "doc-1",
                expectedRevision = 4,
                outputDirectory = validOutputDir,
                fileName = "coordination.nwc",
                viewId = 301L,
                coordinates = "Shared",
                convertElementProperties = true,
                exportLinks = false
            }));
            if (nwc.ViewId != 301L || nwc.Coordinates != "Shared" || nwc.FileName != "coordination.nwc")
                throw new Exception("Unexpected NWC parse output.");
        });

        test("NativeDeliveryExportRules rejects traversal, empty viewIds, bad extensions, and unknown fields", () =>
        {
            foreach (var badPdf in new[]
            {
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[]}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[101],"fileName":"../escape.pdf"}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[101],"fileName":"bad.dwg"}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[101],"paperFormat":"A99"}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[101],"unknownField":true}"""
            })
            {
                try { NativeDeliveryExportRules.ParsePdf(Parse(badPdf)); throw new Exception("Expected PDF rejection: " + badPdf); }
                catch (BridgeException ex) when (ex.Code == "invalid_pdf_export_request") { }
            }

            foreach (var badDwg in new[]
            {
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[0]}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[101],"fileNamePrefix":"a/b"}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"viewIds":[101],"acadVersion":"R2000"}"""
            })
            {
                try { NativeDeliveryExportRules.ParseDwg(Parse(badDwg)); throw new Exception("Expected DWG rejection: " + badDwg); }
                catch (BridgeException ex) when (ex.Code == "invalid_dwg_export_request") { }
            }

            foreach (var badNwc in new[]
            {
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"fileName":"bad.ifc"}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"fileName":"..\\evil.nwc"}""",
                $$"""{"documentIdentity":"doc","expectedRevision":0,"outputDirectory":{{validOutputDirJson}},"coordinates":"World"}"""
            })
            {
                try { NativeDeliveryExportRules.ParseNwc(Parse(badNwc)); throw new Exception("Expected NWC rejection: " + badNwc); }
                catch (BridgeException ex) when (ex.Code == "invalid_nwc_export_request") { }
            }
        });
    }
}
