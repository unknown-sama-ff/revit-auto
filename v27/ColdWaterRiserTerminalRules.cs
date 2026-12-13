using System.Text.RegularExpressions;

namespace RevitAutoV27;

internal static class ColdWaterRiserTerminalRules
{
    internal const string Operation="place_cold_water_riser_terminal";
    internal const string Feature="cold-water-verified-terminal-v1";
    internal static void ValidateOperation(System.Text.Json.JsonElement op)
    {
        var fields=new HashSet<string>(StringComparer.Ordinal){"operationType","sourceElementId","sourceEnd","xMm","yMm","slabLinkId","slabId","cadHandle","riserLabel","interfaceEvidence","minClearanceMm"};
        if(op.ValueKind!=System.Text.Json.JsonValueKind.Object||op.EnumerateObject().Any(p=>!fields.Remove(p.Name))||fields.Count!=0||
            new[]{"sourceElementId","slabLinkId","slabId"}.Any(k=>JsonDefaults.Int64(op,k) is not (>0 and <=9007199254740991))||
            JsonDefaults.Int64(op,"sourceEnd") is not (0 or 1)||
            JsonDefaults.String(op,"interfaceEvidence") is not {Length:>=8 and <=500} ev || ev.Any(char.IsControl) ||
            JsonDefaults.Double(op,"minClearanceMm") is not (>=2200 and <=10000))
            throw new BridgeException("invalid_cold_water_riser_terminal","Exact proved CAD/interface/linked-slab evidence is required for one terminal.");
        Validate(PlanRules.Number(op,"xMm"),PlanRules.Number(op,"yMm"),JsonDefaults.String(op,"cadHandle")??"",JsonDefaults.String(op,"riserLabel")??"");
    }
    internal static void Validate(double xMm,double yMm,string cadHandle,string riserLabel)
    {
        if(!double.IsFinite(xMm)||!double.IsFinite(yMm)||Math.Abs(xMm)>1e7||Math.Abs(yMm)>1e7||
            string.IsNullOrEmpty(cadHandle)||!Regex.IsMatch(cadHandle,@"\A[0-9A-Fa-f]{1,16}\z")||
            string.IsNullOrEmpty(riserLabel)||!Regex.IsMatch(riserLabel,@"\A(?:JL|ZL)[-－]?[\p{L}0-9]{1,16}\z",RegexOptions.IgnoreCase))
            throw new BridgeException("invalid_cold_water_riser_terminal","Verified CAD handle, JL/ZL riser label and finite native target coordinates required.");
    }
}
