using System.Text.Json;
namespace RevitAutoV27;
internal sealed record CoordinationSettings(string Mode = "as_drawn", double MinClearanceMm = 2200);
internal static class ModelingModePreference
{
    internal const string FileName = "modeling-mode.json";
    internal static bool Valid(string? mode,double mm) => mode is ("as_drawn" or "coordination") && double.IsFinite(mm) && mm>=2200;
    internal static CoordinationSettings Read(string dir){
        if(ReadJson(dir,FileName) is { } j && j.TryGetProperty("mode",out var m) && m.ValueKind==JsonValueKind.String &&
            j.TryGetProperty("minClearanceMm",out var c) && c.ValueKind==JsonValueKind.Number && c.TryGetDouble(out var mm) && Valid(m.GetString(),mm))return new(m.GetString()!,mm);
        return new();
    }
    internal static bool Write(string dir,string mode,double minClearanceMm)=>Valid(mode,minClearanceMm) && Store(dir,FileName,new {schemaVersion=1,mode,minClearanceMm});
    internal static JsonElement? ReadJson(string dir,string file){
        try{using var f=File.OpenRead(Path.Combine(dir,file));if(f.Length>8192)return null;
            using var d=JsonDocument.Parse(f);var j=d.RootElement;return j.ValueKind==JsonValueKind.Object && j.TryGetProperty("schemaVersion",out var v) && v.ValueKind==JsonValueKind.Number && v.TryGetInt32(out var n) && n==1 ? j.Clone():null;}
        catch(Exception e) when(e is IOException or UnauthorizedAccessException or JsonException or ArgumentException){return null;}
    }
    internal static bool Store(string dir,string file,object value){
        var tmp=Path.Combine(dir,"."+Guid.NewGuid().ToString("N")+".tmp");
        try{Directory.CreateDirectory(dir);File.WriteAllText(tmp,JsonSerializer.Serialize(value));File.Move(tmp,Path.Combine(dir,file),true);return true;}
        catch(Exception e) when(e is IOException or UnauthorizedAccessException){return false;}
        finally{try{File.Delete(tmp);}catch(Exception e) when(e is IOException or UnauthorizedAccessException){}}
    }
}
