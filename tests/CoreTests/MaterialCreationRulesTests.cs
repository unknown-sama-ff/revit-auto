using System.Text.Json;
using RevitAutoV27;

internal static class MaterialCreationRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("resolve-or-clone is explicit, category-bound and does not edit assets", () =>
        {
            var input = MaterialCreationRules.Validate(Json("""{"operationType":"duplicate_material","name":"M","sourceMaterialId":5,"resolveExisting":true,"requiredSourceCategory":"Category"}"""));
            if (!input.ResolveExisting || input.RequiredSourceCategory != "Category" || input.SourceMaterialId != 5)
                throw new Exception("The resolve-or-clone contract was not retained.");
            Reject("""[{"operationType":"duplicate_material","name":"M","sourceMaterialId":5,"resolveExisting":true}]""");
            Reject("""[{"operationType":"duplicate_material","name":"M","sourceMaterialId":5,"resolveExisting":false,"requiredSourceCategory":"Category"}]""");
            Reject("""[{"operationType":"duplicate_material","name":"M","sourceMaterialId":5,"resolveExisting":true,"requiredSourceCategory":"Category","transparency":42}]""");
        });
        test("appearance edits require a native asset owned exclusively by the target material", () =>
        {
            if (!MaterialCreationRules.IsExclusiveAppearanceOwner(15, [15]) ||
                MaterialCreationRules.IsExclusiveAppearanceOwner(15, []) ||
                MaterialCreationRules.IsExclusiveAppearanceOwner(15, [22]) ||
                MaterialCreationRules.IsExclusiveAppearanceOwner(15, [15, 22]))
                throw new Exception("Unexpected shared appearance asset ownership decision.");
        });
        test("material plan rejects partial graphics and collisions with another operation", () =>
        {
            Reject("""[{"operationType":"create_material","name":"M","color":{"red":0,"green":0}}]""");
            Reject("""[{"operationType":"create_material","name":"M"},{"operationType":"duplicate_material","name":"m","sourceMaterialId":5}]""");
            Reject("""[{"operationType":"duplicate_material","name":"M","sourceMaterialId":5},{"operationType":"delete_element","elementId":5}]""");
        });
        test("material readback matches explicit graphics and source rather than names alone", () =>
        {
            var input = MaterialCreationRules.Validate(Json("""{"operationType":"create_material","name":"M","color":{"red":4,"green":5,"blue":6},"transparency":40}"""));
            var graphics = new MaterialGraphics("Concrete", "", new(4, 5, 6), 40, 0, 0, false);
            MaterialCreationRules.Require(input, "M", graphics, null);
            try { MaterialCreationRules.Require(input, "M", graphics with { Transparency = 41 }, null); }
            catch (BridgeException) { return; }
            throw new Exception("Native graphics mismatch was accepted.");
        });
        test("assignment resolves a material reference and rejects a reference to another native class", () =>
        {
            const string assignment = """{"operationType":"assign_material","elementId":42,"parameter":"BIP:STRUCTURAL_MATERIAL_PARAM","materialId":"@reviewed"}""";
            var creation = """{"operationType":"create_material","id":"reviewed","name":"Example material"}""";
            PlanRules.Validate(Json("[" + creation + "," + assignment + "]"));
            Reject("""[{"operationType":"create_level","id":"reviewed","name":"Level","elevationMm":10},""" + assignment + "]");
            Reject("[" + creation + "," + assignment + "," + assignment + "]");
        });
        test("compound layer material assignment supports duplicate_type and material refs, multiple layers per type, and rejects duplicates or invalid refs", () =>
        {
            const string dupType = """{"operationType":"duplicate_type","id":"wallCopy","sourceTypeId":398,"name":"Exterior Terracotta 200mm"}""";
            const string matCreate = """{"operationType":"create_material","id":"tcMat","name":"Terracotta Orange"}""";
            const string layer0 = """{"operationType":"set_compound_layer_material","typeId":"@wallCopy","layerIndex":0,"materialId":"@tcMat"}""";
            const string layer1 = """{"operationType":"set_compound_layer_material","typeId":"@wallCopy","layerIndex":1,"materialId":24}""";
            PlanRules.Validate(Json("[" + dupType + "," + matCreate + "," + layer0 + "," + layer1 + "]"));
            PlanRules.Validate(Json("""[{"operationType":"set_compound_layer_material","typeId":398,"layerIndex":0,"materialId":24}]"""));
            // Duplicate (typeId, layerIndex) rejected
            Reject("[" + dupType + "," + matCreate + "," + layer0 + "," + layer0 + "]");
            // Invalid layerIndex rejected
            Reject("""[{"operationType":"set_compound_layer_material","typeId":398,"layerIndex":-1,"materialId":24}]""");
            Reject("""[{"operationType":"set_compound_layer_material","typeId":398,"layerIndex":65,"materialId":24}]""");
            // typeId @ref pointing to non-duplicate_type rejected
            Reject("""[{"operationType":"create_level","id":"wallCopy","name":"L1","elevationMm":0},{"operationType":"set_compound_layer_material","typeId":"@wallCopy","layerIndex":0,"materialId":24}]""");
            // materialId @ref pointing to non-material rejected
            Reject("""[{"operationType":"create_level","id":"tcMat","name":"L1","elevationMm":0},{"operationType":"set_compound_layer_material","typeId":398,"layerIndex":0,"materialId":"@tcMat"}]""");
            // Same-plan delete of target type or reviewed material rejected
            Reject("""[{"operationType":"set_compound_layer_material","typeId":398,"layerIndex":0,"materialId":24},{"operationType":"delete_element","elementId":398}]""");
            Reject("""[{"operationType":"set_compound_layer_material","typeId":398,"layerIndex":0,"materialId":24},{"operationType":"delete_element","elementId":24}]""");
        });
    }

    private static JsonElement Json(string text) => JsonDocument.Parse(text).RootElement.Clone();
    private static void Reject(string text)
    {
        try { PlanRules.Validate(Json(text)); }
        catch (BridgeException error) when (error.Code == "invalid_material_creation") { return; }
        throw new Exception("Invalid material plan was accepted.");
    }
}
