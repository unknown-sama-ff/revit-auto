using System.Reflection.Metadata;
using System.Reflection.PortableExecutable;
using System.Text.Json;

// Cross-version Revit API binary contract verifier (System.Reflection.Metadata).
// Zero external dependencies; inspects actual compiled PE metadata against real Autodesk RevitAPI.dll / RevitAPIUI.dll.
// Usage:
//   ApiCompatTool --plugin <RevitAutoV27.dll> --revit-dir <RevitInstallDir> [--compare-revit-dir <OtherRevitInstallDir>]
//   ApiCompatTool --diff <Revit2025Dir> <Revit2027Dir>

string? pluginPath = null;
string? revitDir = null;
string? compareRevitDir = null;
string? diffDirA = null;
string? diffDirB = null;

for (int i = 0; i < args.Length; i++)
{
    switch (args[i])
    {
        case "--plugin" when i + 1 < args.Length: pluginPath = args[++i]; break;
        case "--revit-dir" when i + 1 < args.Length: revitDir = args[++i]; break;
        case "--compare-revit-dir" when i + 1 < args.Length: compareRevitDir = args[++i]; break;
        case "--diff" when i + 2 < args.Length: diffDirA = args[++i]; diffDirB = args[++i]; break;
    }
}

if (diffDirA is not null && diffDirB is not null)
{
    var sdkA = LoadSdkSurface(diffDirA);
    var sdkB = LoadSdkSurface(diffDirB);
    var publicA = sdkA.Types.Keys.Where(k => k.StartsWith("Autodesk.Revit.", StringComparison.Ordinal)).ToHashSet(StringComparer.Ordinal);
    var publicB = sdkB.Types.Keys.Where(k => k.StartsWith("Autodesk.Revit.", StringComparison.Ordinal)).ToHashSet(StringComparer.Ordinal);
    var removedTypes = publicA.Except(publicB).OrderBy(x => x).ToArray();
    var addedTypes = publicB.Except(publicA).OrderBy(x => x).ToArray();
    var sharedTypes = publicA.Intersect(publicB).OrderBy(x => x).ToArray();
    var removedMembers = new List<string>();
    var removedBip = new List<string>();
    var removedBic = new List<string>();

    foreach (var t in sharedTypes)
    {
        foreach (var m in sdkA.Types[t].Members.Except(sdkB.Types[t].Members))
        {
            if (t == "Autodesk.Revit.DB.BuiltInParameter") removedBip.Add(m);
            else if (t == "Autodesk.Revit.DB.BuiltInCategory") removedBic.Add(m);
            else removedMembers.Add($"{t}.{m}");
        }
    }

    Console.WriteLine(JsonSerializer.Serialize(new
    {
        mode = "sdk_diff",
        sdkA = new { dir = diffDirA, versions = sdkA.AssemblyVersions, typeCount = sdkA.Types.Count },
        sdkB = new { dir = diffDirB, versions = sdkB.AssemblyVersions, typeCount = sdkB.Types.Count },
        removedTypeCount = removedTypes.Length,
        addedTypeCount = addedTypes.Length,
        removedMemberCount = removedMembers.Count,
        removedBuiltInCategoryCount = removedBic.Count,
        removedBuiltInParameterCount = removedBip.Count,
        removedBuiltInCategories = removedBic.OrderBy(x => x).ToArray(),
        removedTypesSample = removedTypes.Take(25).ToArray(),
        removedMembersSample = removedMembers.OrderBy(x => x).Take(25).ToArray()
    }, new JsonSerializerOptions { WriteIndented = true }));
    return 0;
}

if (string.IsNullOrWhiteSpace(pluginPath) || string.IsNullOrWhiteSpace(revitDir))
{
    Console.Error.WriteLine("Usage: ApiCompatTool --plugin <dll> --revit-dir <dir> [--compare-revit-dir <dir>] | --diff <dirA> <dirB>");
    return 2;
}

var targetSdk = LoadSdkSurface(revitDir);
var compareSdk = string.IsNullOrWhiteSpace(compareRevitDir) ? null : LoadSdkSurface(compareRevitDir);
var refs = ReadPluginRevitRefs(pluginPath);

var missingTypes = new List<string>();
var missingMembers = new List<string>();
var targetOnlyTypes = new List<string>();
var targetOnlyMembers = new List<string>();

foreach (var typeName in refs.TypeRefs.OrderBy(x => x))
{
    if (!targetSdk.Types.ContainsKey(typeName))
        missingTypes.Add(typeName);
    else if (compareSdk is not null && !compareSdk.Types.ContainsKey(typeName))
        targetOnlyTypes.Add(typeName);
}

foreach (var (typeName, memberName) in refs.MemberRefs.OrderBy(x => x.Type).ThenBy(x => x.Member))
{
    if (!HasMemberInHierarchy(targetSdk, typeName, memberName))
        missingMembers.Add($"{typeName}.{memberName}");
    else if (compareSdk is not null && compareSdk.Types.ContainsKey(typeName) && !HasMemberInHierarchy(compareSdk, typeName, memberName))
        targetOnlyMembers.Add($"{typeName}.{memberName}");
}

var ok = missingTypes.Count == 0 && missingMembers.Count == 0;
var report = new
{
    ok,
    pluginPath,
    revitDir,
    compareRevitDir,
    pluginAssemblyRefs = refs.RevitAssemblyRefs,
    targetSdkVersions = targetSdk.AssemblyVersions,
    pointReleaseMinorWarning = refs.RevitAssemblyRefs.Any(kv => kv.Value.Minor > 0)
        ? $"Compiled assembly strong-binds point release ({string.Join(", ", refs.RevitAssemblyRefs.Select(kv => $"{kv.Key}={kv.Value}"))}). Verify target-only APIs against .0 baseline."
        : null,
    referencedTypeCount = refs.TypeRefs.Count,
    referencedMemberCount = refs.MemberRefs.Count,
    missingTypeCount = missingTypes.Count,
    missingMemberCount = missingMembers.Count,
    missingTypes,
    missingMembers,
    targetOnlyTypeCount = targetOnlyTypes.Count,
    targetOnlyMemberCount = targetOnlyMembers.Count,
    targetOnlyTypes,
    targetOnlyMembers
};

Console.WriteLine(JsonSerializer.Serialize(report, new JsonSerializerOptions { WriteIndented = true }));
return ok ? 0 : 1;

static bool HasMemberInHierarchy(SdkSurface sdk, string typeName, string memberName)
{
    var visited = new HashSet<string>(StringComparer.Ordinal);
    var current = typeName;
    while (!string.IsNullOrEmpty(current) && visited.Add(current))
    {
        if (!sdk.Types.TryGetValue(current, out var info)) return false;
        if (info.Members.Contains(memberName)) return true;
        // Also check interfaces implemented by this type
        foreach (var iface in info.Interfaces)
        {
            if (sdk.Types.TryGetValue(iface, out var ifaceInfo) && ifaceInfo.Members.Contains(memberName))
                return true;
        }
        current = info.BaseType;
    }
    // System.Object / System.ValueType / System.Enum / System.IDisposable inherited members
    if (memberName is ".ctor" or "ToString" or "Equals" or "GetHashCode" or "GetType" or "Dispose" or "CompareTo")
        return true;
    return false;
}

static SdkSurface LoadSdkSurface(string dir)
{
    var types = new Dictionary<string, TypeSurface>(StringComparer.Ordinal);
    var versions = new Dictionary<string, string>(StringComparer.Ordinal);
    foreach (var dllName in new[] { "RevitAPI.dll", "RevitAPIUI.dll" })
    {
        var full = Path.Combine(dir, dllName);
        if (!File.Exists(full)) throw new FileNotFoundException($"Missing {dllName} in {dir}", full);
        using var fs = File.OpenRead(full);
        using var pe = new PEReader(fs);
        var mr = pe.GetMetadataReader();
        var asmDef = mr.GetAssemblyDefinition();
        versions[Path.GetFileNameWithoutExtension(dllName)] = asmDef.Version.ToString();

        var fullNameCache = new Dictionary<TypeDefinitionHandle, string>();
        string GetTypeDefFullName(TypeDefinitionHandle h)
        {
            if (fullNameCache.TryGetValue(h, out var cached)) return cached;
            var td = mr.GetTypeDefinition(h);
            var name = mr.GetString(td.Name);
            var ns = mr.GetString(td.Namespace);
            string fullName;
            if (td.IsNested)
            {
                var declaring = td.GetDeclaringType();
                fullName = $"{GetTypeDefFullName(declaring)}+{name}";
            }
            else
            {
                fullName = string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
            }
            fullNameCache[h] = fullName;
            return fullName;
        }

        string? ResolveHandleFullName(EntityHandle h)
        {
            if (h.IsNil) return null;
            if (h.Kind == HandleKind.TypeDefinition) return GetTypeDefFullName((TypeDefinitionHandle)h);
            if (h.Kind == HandleKind.TypeReference)
            {
                var tr = mr.GetTypeReference((TypeReferenceHandle)h);
                var name = mr.GetString(tr.Name);
                var ns = mr.GetString(tr.Namespace);
                if (tr.ResolutionScope.Kind == HandleKind.TypeReference)
                    return $"{ResolveHandleFullName(tr.ResolutionScope)}+{name}";
                return string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
            }
            return null;
        }

        foreach (var tdh in mr.TypeDefinitions)
        {
            var td = mr.GetTypeDefinition(tdh);
            var fullName = GetTypeDefFullName(tdh);
            if (fullName == "<Module>") continue;

            var members = new HashSet<string>(StringComparer.Ordinal);
            foreach (var mh in td.GetMethods()) members.Add(mr.GetString(mr.GetMethodDefinition(mh).Name));
            foreach (var fh in td.GetFields()) members.Add(mr.GetString(mr.GetFieldDefinition(fh).Name));
            foreach (var ph in td.GetProperties()) members.Add(mr.GetString(mr.GetPropertyDefinition(ph).Name));
            foreach (var eh in td.GetEvents()) members.Add(mr.GetString(mr.GetEventDefinition(eh).Name));

            var interfaces = new List<string>();
            foreach (var ih in td.GetInterfaceImplementations())
            {
                var ifaceName = ResolveHandleFullName(mr.GetInterfaceImplementation(ih).Interface);
                if (ifaceName is not null) interfaces.Add(ifaceName);
            }

            var baseName = ResolveHandleFullName(td.BaseType);
            types[fullName] = new TypeSurface(baseName, members, interfaces);
        }
    }
    return new SdkSurface(versions, types);
}

static PluginRefs ReadPluginRevitRefs(string dllPath)
{
    using var fs = File.OpenRead(dllPath);
    using var pe = new PEReader(fs);
    var mr = pe.GetMetadataReader();

    var revitAsmHandles = new HashSet<AssemblyReferenceHandle>();
    var revitAsmVersions = new Dictionary<string, Version>(StringComparer.Ordinal);
    foreach (var arh in mr.AssemblyReferences)
    {
        var ar = mr.GetAssemblyReference(arh);
        var name = mr.GetString(ar.Name);
        if (name is "RevitAPI" or "RevitAPIUI")
        {
            revitAsmHandles.Add(arh);
            revitAsmVersions[name] = ar.Version;
        }
    }

    var typeRefNames = new Dictionary<TypeReferenceHandle, string>();
    var revitTypeRefHandles = new HashSet<TypeReferenceHandle>();

    bool IsRevitTypeRef(TypeReferenceHandle trh, out string fullName)
    {
        if (typeRefNames.TryGetValue(trh, out var cached))
        {
            fullName = cached;
            return revitTypeRefHandles.Contains(trh);
        }
        var tr = mr.GetTypeReference(trh);
        var name = mr.GetString(tr.Name);
        var ns = mr.GetString(tr.Namespace);
        if (tr.ResolutionScope.Kind == HandleKind.TypeReference)
        {
            var isRevit = IsRevitTypeRef((TypeReferenceHandle)tr.ResolutionScope, out var parentName);
            fullName = $"{parentName}+{name}";
            typeRefNames[trh] = fullName;
            if (isRevit) revitTypeRefHandles.Add(trh);
            return isRevit;
        }
        fullName = string.IsNullOrEmpty(ns) ? name : $"{ns}.{name}";
        typeRefNames[trh] = fullName;
        var matches = tr.ResolutionScope.Kind == HandleKind.AssemblyReference &&
                      revitAsmHandles.Contains((AssemblyReferenceHandle)tr.ResolutionScope);
        if (matches) revitTypeRefHandles.Add(trh);
        return matches;
    }

    var typeRefs = new HashSet<string>(StringComparer.Ordinal);
    foreach (var trh in mr.TypeReferences)
    {
        if (IsRevitTypeRef(trh, out var fullName))
            typeRefs.Add(fullName);
    }

    var memberRefs = new HashSet<(string Type, string Member)>();
    foreach (var mrh in mr.MemberReferences)
    {
        var mref = mr.GetMemberReference(mrh);
        if (mref.Parent.Kind == HandleKind.TypeReference &&
            IsRevitTypeRef((TypeReferenceHandle)mref.Parent, out var parentFullName))
        {
            memberRefs.Add((parentFullName, mr.GetString(mref.Name)));
        }
    }

    return new PluginRefs(revitAsmVersions, typeRefs, memberRefs);
}

sealed record TypeSurface(string? BaseType, HashSet<string> Members, List<string> Interfaces);
sealed record SdkSurface(Dictionary<string, string> AssemblyVersions, Dictionary<string, TypeSurface> Types);
sealed record PluginRefs(Dictionary<string, Version> RevitAssemblyRefs, HashSet<string> TypeRefs, HashSet<(string Type, string Member)> MemberRefs);
