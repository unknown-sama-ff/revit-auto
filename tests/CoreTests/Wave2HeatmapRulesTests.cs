namespace RevitAutoV27;
internal static class Wave2HeatmapRulesTests
{
    internal static void Run(Action<string,Action> test)
    {
        test("wave 2 heatmap thresholds include both yellow endpoints", () => {
            if (Wave2HeatmapRules.Band(2199.99,true,false)!="red" ||
                Wave2HeatmapRules.Band(2200,true,false)!="yellow" ||
                Wave2HeatmapRules.Band(2400,true,false)!="yellow" ||
                Wave2HeatmapRules.Band(2400.01,true,false)!="green") throw new Exception("Threshold mismatch");
        });
        test("wave 2 does not certify structural reference, incomplete or nonfinite rays", () => {
            if (Wave2HeatmapRules.Band(2450,false,false)!="structural_reference" ||
                Wave2HeatmapRules.Band(2100,true,true)!="unknown" ||
                Wave2HeatmapRules.Band(null,true,false)!="unknown" ||
                Wave2HeatmapRules.Band(double.NaN,true,false)!="unknown") throw new Exception("Unexpected certification");
        });
        test("wave 2 native heatmap rejects overlapping drawing cells", () => {
            using var a=System.Text.Json.JsonDocument.Parse("""{"operationType":"create_coordination_heatmap_view","name":"example","sourceRevision":0,"rows":[{"xMm":500,"yMm":500,"cells":2,"band":"yellow"}]}""");
            if(Wave2HeatmapViewRules.Parse(a.RootElement).Single().Cells!=2) throw new Exception("drawing row");
            using var b=System.Text.Json.JsonDocument.Parse("""{"operationType":"create_coordination_heatmap_view","name":"example","sourceRevision":0,"rows":[{"xMm":500,"yMm":500,"cells":2,"band":"yellow"},{"xMm":1500,"yMm":500,"cells":1,"band":"green"}]}""");
            try { Wave2HeatmapViewRules.Parse(b.RootElement); } catch(BridgeException ex) when(ex.Code=="invalid_wave2_heatmap_view") { return; }
            throw new Exception("Overlap accepted");
        });
        test("wave 2 no-MEP shading cannot mask obstruction or uncertainty", () => {
            if(Wave2HeatmapRules.ClassifyGrid(null,3100,true,false,false)!="no_mep" ||
               Wave2HeatmapRules.ClassifyGrid(2180,3000,true,false,false)!="red" ||
               Wave2HeatmapRules.ClassifyGrid(null,3100,true,false,true)!="geometry_review" ||
               Wave2HeatmapRules.ClassifyGrid(null,3100,false,false,false)!="structural_reference")
               throw new Exception("Heatmap scope drift.");
        });
        test("wave 2 lattice handles negative coordinates and rejects non-centers", () => {
            if (!Wave2HeatmapRules.MatchesGrid(-1500) || !Wave2HeatmapRules.MatchesGrid(500) ||
                Wave2HeatmapRules.MatchesGrid(1000) || Wave2HeatmapRules.MatchesGrid(double.NaN)) throw new Exception("Lattice mismatch");
        });
    }
}
