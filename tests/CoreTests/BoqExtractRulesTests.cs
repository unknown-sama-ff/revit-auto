using System.Text.Json;
using RevitAutoV27;

internal static class BoqExtractRulesTests
{
    private static JsonElement Json(string s) => JsonDocument.Parse(s).RootElement.Clone();

    private static void Throws(string code, Action action)
    {
        try { action(); }
        catch (BridgeException e) when (e.Code == code) { return; }
        throw new Exception("Expected BridgeException code: " + code);
    }

    public static void Run(Action<string, Action> test)
    {
        test("All-discipline inventory retains legacy MEP bytes and rejects malformed UniqueIds", () =>
        {
            const string id = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee-12345678";
            if (IfcExportRules.InventoryCode(id) != "RA-AAAAAAAA-BBBB-CCCC-DDDD-EEEEEEEEEEEE-12345678") throw new Exception();
            foreach (var invalid in new string?[] { null, "", id+"\n", id.Replace('a','!'), "42" })
                Throws("invalid_ifc_export_request", () => IfcExportRules.InventoryCode(invalid));
        });
        test("All-discipline scope is opt-in and requires a scoped IFC4 mapping", () =>
        {
            if (IfcExportRules.AllDisciplines(Json("{}")) || !IfcExportRules.AllDisciplines(Json("""{"inventoryScope":"allDisciplines"}"""))) throw new Exception();
            Throws("invalid_ifc_export_request", () => IfcExportRules.AllDisciplines(Json("""{"inventoryScope":null}""")));
            var request = JsonSerializer.Serialize(new { documentIdentity="doc", expectedRevision=1,
                outputDirectory=Path.Combine(Path.GetTempPath(), "revit-auto-exports"), fileName="test.ifc",
                inventoryScope="allDisciplines", filterViewId=42, inventoryPset=true, ifcVersion="IFC4" });
            if (!IfcExportRules.Parse(Json(request)).AllDisciplines) throw new Exception();
            Throws("invalid_ifc_export_request", () => IfcExportRules.Parse(Json(request.Replace("IFC4","IFC2x3CV2"))));
            Throws("invalid_ifc_export_request", () => IfcExportRules.Parse(Json(request.Replace("true","false"))));
            foreach(var entity in new[]{"IfcWall","IfcDoor","IfcWindow","IfcSlab","IfcCurtainWall","IfcStair","IfcColumn","IfcBeam","IfcFooting","IfcElementAssembly","IfcPipeSegment"})
                if(!IfcExportRules.InventoryEntities.Contains(entity)) throw new Exception(entity);
            if(!IfcExportRules.InventoryMapping.Contains("InventoryCode\tText\tRevitAuto_InventoryCode")) throw new Exception();
        });
        test("BOQ all-discipline categories and missing hosts never guess source ownership", () =>
        {
            foreach(var c in new[]{"Walls","Doors","Windows","Floors","CurtainWallPanels","CurtainWallMullions","Stairs"})
                if(BoqExtractRules.ClassifyDiscipline("OST_"+c)!="Architecture") throw new Exception(c);
            foreach(var c in new[]{"StructuralColumns","StructuralFraming","StructuralFoundation","Truss","StructuralTruss"})
                if(BoqExtractRules.ClassifyDiscipline("OST_"+c)!="Structure") throw new Exception(c);
            foreach(var c in new[]{"DuctInsulations","PipeInsulations","FireAlarmDevices","CableTrayFitting"})
                if(BoqExtractRules.ClassifyDiscipline("OST_"+c)!="MEP") throw new Exception(c);
            if(!BoqExtractRules.MissingHost("OST_Doors",null) || !BoqExtractRules.MissingHost("OST_Windows",-1) ||
                BoqExtractRules.MissingHost("OST_Doors",4) || BoqExtractRules.MissingHost("OST_Walls",null)) throw new Exception();
        });
        test("BOQ railing attribution uses native hosts and refuses ambiguous or absent evidence", () =>
        {
            if (BoqExtractRules.ResolveRailingLevel(100, 200, [300]) != (100L, "native-railing-level") ||
                BoqExtractRules.ResolveRailingLevel(null, 200, [300]) != (200L, "native-host-level") ||
                BoqExtractRules.ResolveRailingLevel(null, null, [300, 300]) != (300L, "native-stair-association") ||
                BoqExtractRules.ResolveRailingLevel(null, null, [300, 400]).LevelId != null ||
                BoqExtractRules.ResolveRailingLevel(null, null, [300, -1]).LevelId != null ||
                BoqExtractRules.ResolveRailingLevel(null, null, []).LevelId != null)
                throw new Exception("Unexpected railing level or evidence.");
        });

        test("BoqExtractRules parses default and filtered requests", () =>
        {
            var def = BoqExtractRules.Parse(Json("{}"));
            if (!def.IncludeDetails || def.MaxDetailRows != BoqExtractRules.DefaultMaxDetailRows)
                throw new Exception("Default BOQ request mismatch.");

            var filtered = BoqExtractRules.Parse(Json("""
            {
              "disciplines": ["Architecture", "Structure"],
              "categories": ["OST_Walls", "OST_StructuralColumns"],
              "levels": ["1F", "2F"],
              "includeDetails": false,
              "maxDetailRows": 500
            }
            """));
            if (filtered.IncludeDetails || filtered.MaxDetailRows != 500 || filtered.Disciplines?.Count != 2 || filtered.Categories?.Count != 2 || filtered.Levels?.Count != 2)
                throw new Exception("Filtered BOQ request mismatch.");
        });

        test("BoqExtractRules rejects unknown fields, invalid disciplines, and out-of-range maxDetailRows", () =>
        {
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"unknownField": 1}""")));
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"disciplines": ["InvalidDisc"]}""")));
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"maxDetailRows": 99999}""")));
            Throws("invalid_boq_extract_request", () => BoqExtractRules.Parse(Json("""{"includeDetails": "yes"}""")));
        });

        test("BoqExtractRules classifies Architecture, Structure, MEP, Site, and Other categories", () =>
        {
            if (BoqExtractRules.ClassifyDiscipline("OST_Walls") != "Architecture") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_StructuralFraming") != "Structure") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_PipeCurves") != "MEP") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_Toposolid") != "Site") throw new Exception();
            if (BoqExtractRules.ClassifyDiscipline("OST_GenericModel") != "Other") throw new Exception();
        });
    }
}
