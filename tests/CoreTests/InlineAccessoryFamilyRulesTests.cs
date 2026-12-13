using System.Text.Json;
using RevitAutoV27;

internal static class InlineAccessoryFamilyRulesTests
{
    private const string Pipe = """{"operationType":"generate_parametric_family","familyName":"PipeCoord","geometryKind":"mep_inline_pipe_accessory","lengthMm":240,"diameterMm":100,"systemType":"FireProtectWet","pressureClass":"PN16","templatePath":"template.rft","saveRfaPath":"family.rfa","loadIntoProject":false}""";
    private const string Duct = """{"operationType":"generate_parametric_family","familyName":"DuctCoord","geometryKind":"mep_inline_duct_accessory","lengthMm":250,"widthMm":600,"heightMm":300,"systemType":"ExhaustAir","templatePath":"template.rft","saveRfaPath":"family.rfa","loadIntoProject":false}""";

    private static void Validate(string input)
    {
        using var doc = JsonDocument.Parse(input);
        ParametricFamilyGeneratorRules.Validate(doc.RootElement);
    }

    internal static void Run(Action<string, Action> test)
    {
        test("electrical setting voltage uses directly stored volts, not connector internal units", () =>
        {
            if (!ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(380,380) ||
                !ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(219.99999999999997,220) ||
                ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(35.3031552,380) ||
                ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(4090.285958,380) ||
                ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(double.NaN,220) ||
                ParametricFamilyGeneratorRules.MatchesElectricalSettingVoltage(null,220))
                throw new Exception("VoltageType matching altered the units or accepted an invalid value.");
        });
        test("autonomous device requires explicit opt-in, semantic connector kind, and namespaced matching artifact", () =>
        {
            const string box = """{"operationType":"generate_parametric_family","familyName":"RA_Gen_Envelope","geometryKind":"autonomous_coordination_device","connectorKind":"none","autonomous":true,"widthMm":300,"depthMm":200,"heightMm":100,"saveRfaPath":"RA_Gen_Envelope.rfa","loadIntoProject":false}""";
            Validate(box);
            Validate(box.Replace("RA_Gen_Envelope","RA_自建_明装配电箱_320x240x120"));
            Validate(box.Replace("\"depthMm\"", "\"mountDatum\":\"wall_back_bottom\",\"depthMm\""));
            Validate(Pipe.Replace("PipeCoord","RA_Gen_Pipe").Replace("family.rfa","RA_Gen_Pipe.rfa")
                .Replace("mep_inline_pipe_accessory","autonomous_coordination_device")
                .Replace("\"lengthMm\"","\"connectorKind\":\"round_pipe\",\"autonomous\":true,\"lengthMm\""));
            foreach (var invalid in new[] {
                box.Replace("\"depthMm\"", "\"mountDatum\":\"sideways\",\"depthMm\""), box.Replace("true","false"), box.Replace("RA_Gen_Envelope","Envelope"),
                box.Replace("RA_Gen_Envelope.rfa","Other.rfa"), box.Replace("none","fake_native"),
                box.Replace("false","true"), box.Replace("depthMm","systemType")
            })
            {
                try { Validate(invalid); }
                catch (BridgeException e) when (e.Code == "invalid_operation") {continue;}
                throw new Exception("Unexpectedly accepted " + invalid);
            }
        });
        test("flush DN65 hydrant only accepts exact coordination inlet contract", () =>
        {
            const string op = """{"operationType":"generate_parametric_family","familyName":"RA_Gen_Hydrant","geometryKind":"autonomous_coordination_device","connectorKind":"wall_hydrant_dn65","autonomous":true,"widthMm":300,"depthMm":200,"heightMm":100,"mountDatum":"wall_back_bottom","saveRfaPath":"RA_Gen_Hydrant.rfa","loadIntoProject":false}""";
            Validate(op);
            foreach(var face in new[]{"top","bottom","left","right"})
                Validate(op.Replace("200,", "200," + JsonSerializer.Serialize("inletFace") + ":" + JsonSerializer.Serialize(face) + ","));
            var back=op.Replace("200,", "200," + JsonSerializer.Serialize("inletFace") + ":" + JsonSerializer.Serialize("back") + ",");
            foreach(var malformed in new[]{back,op.Replace("200","69"),op.Replace("wall_back_bottom","center"),
                op.Replace("200,", "200," + JsonSerializer.Serialize("diameterMm") + ":80,")})
            {
                try { Validate(malformed); } catch (BridgeException e) when(e.Code=="invalid_operation") { continue; }
                throw new Exception("Unexpected wall hydrant acceptance.");
            }
        });
        test("electrical coordination requires valid explicit load and panel datum", () =>
        {
            const string fixture = """{"operationType":"generate_parametric_family","familyName":"RA_Gen_Light","geometryKind":"autonomous_coordination_device","connectorKind":"lighting_power","autonomous":true,"widthMm":300,"depthMm":200,"heightMm":100,"voltageV":220,"poles":1,"apparentLoadVa":28,"saveRfaPath":"RA_Gen_Light.rfa","loadIntoProject":false}""";
            var panel = fixture.Replace("lighting_power","panel_power").Replace("\"heightMm\"","\"mountDatum\":\"wall_back_bottom\",\"heightMm\"").Replace("\"apparentLoadVa\":28","\"apparentLoadVa\":0");
            Validate(fixture);
            Validate(panel);
            foreach(var invalid in new[]{fixture.Replace("220","0"),fixture.Replace("\"poles\":1","\"poles\":1.5"),panel.Replace("wall_back_bottom","center"),panel.Replace("\"apparentLoadVa\":0","\"apparentLoadVa\":28")})
            {
                try { Validate(invalid); } catch(BridgeException) { continue; }
                throw new Exception("Unexpected electrical connector acceptance.");
            }
        });
        test("low wall devices use only three exact floor-relative mounting datums", () =>
        {
            const string p = "RevitAuto_Coord_QuickDefault: ";
            if(MepCoordinationExecutionRules.WallDeviceDatumMm(p+"wall_hydrant")!=1100 ||
               MepCoordinationExecutionRules.WallDeviceDatumMm(p+"wall_panel")!=1500 ||
               MepCoordinationExecutionRules.WallDeviceDatumMm(p+"wall_evacuation_sign")!=500 ||
               MepCoordinationExecutionRules.WallDeviceDatumMm(p+"wall_evacuation_sign_extra")!=null)
                throw new Exception("Unexpected wall mount floor datum.");
        });
        test("inline coordination accessories accept exact pipe and duct profiles", () =>
        {
            Validate(Pipe);
            Validate(Duct);
            Validate(Pipe.Replace("FireProtectWet", "Sanitary"));
            Validate(Duct.Replace("ExhaustAir", "SupplyAir"));
        });
        test("inline coordination accessories reject wrong category fields, systems, implicit paths and loading", () =>
        {
            foreach (var json in new[]
            {
                Pipe.Replace("FireProtectWet","ExhaustAir"),
                Duct.Replace("ExhaustAir","Sanitary"),
                Duct.Replace("widthMm","diameterMm"),
                Pipe.Replace("diameterMm","widthMm"),
                Pipe.Replace("PN16","1.6 MPa certified"),
                Pipe.Replace("lengthMm","depthMm"),
                Duct.Replace("false","true"),
                Duct.Replace("templatePath","defaultTemplate"),
                Pipe.Replace("family.rfa","family.rvt")
            })
            {
                try { Validate(json); }
                catch (BridgeException e) when (e.Code == "invalid_operation") { continue; }
                throw new Exception("Unexpectedly accepted " + json);
            }
        });
    }
}
