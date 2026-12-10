using System.Text.Json;
namespace RevitAutoV27;
internal static class AutonomousFamilyPreference
{
    internal const string FileName = "autonomous-family.json";
    internal const string Prefix = "RA_Gen";
    internal static bool Read(string dir)=>ModelingModePreference.ReadJson(dir,FileName) is { } j && j.TryGetProperty("enabled",out var v) && v.ValueKind==JsonValueKind.True;
    internal static bool Write(string dir,bool enabled)=>ModelingModePreference.Store(dir,FileName,new {schemaVersion=1,enabled});
}
