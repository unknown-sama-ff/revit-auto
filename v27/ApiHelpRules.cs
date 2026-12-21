using System.Globalization;
using System.Reflection;
using System.Text.Json;

namespace RevitAutoV27;

internal sealed record ApiHelpRequest(string Mode, string Query, string Assembly, string? MemberFilter,
    string MemberKind, int Offset, int Limit);

internal sealed record ApiHelpType(string Assembly, string Name, string FullName, string Kind, string Signature,
    string? EnumUnderlyingType);
internal sealed record ApiHelpMember(string Kind, string Name, string Signature, string? Value = null);
internal sealed record ApiHelpPage(string Status, int TotalCount, bool Truncated, ApiHelpType[]? Types = null,
    ApiHelpType[]? Candidates = null, ApiHelpType? Type = null, ApiHelpMember[]? Members = null);

internal static class ApiHelpRules
{
    internal static ApiHelpRequest Parse(JsonElement input)
    {
        static BridgeException Invalid(string message) => new("invalid_api_help_request", message);
        if (input.ValueKind != JsonValueKind.Object) throw Invalid("Expected an object.");
        var seen = new HashSet<string>(StringComparer.Ordinal);
        foreach (var field in input.EnumerateObject())
        {
            if (field.Name is not ("mode" or "query" or "assembly" or "memberFilter" or "memberKind" or "limit" or "offset")
                || !seen.Add(field.Name)) throw Invalid("Unknown or duplicate API help field.");
        }
        string Choice(string key, string? fallback, params string[] values)
        {
            if (!seen.Contains(key) && fallback is not null) return fallback;
            if (input.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String &&
                v.GetString() is string s && values.Contains(s, StringComparer.Ordinal)) return s;
            throw Invalid($"Invalid or missing {key}.");
        }
        string Text(string key, int max)
        {
            if (input.TryGetProperty(key, out var v) && v.ValueKind == JsonValueKind.String &&
                v.GetString()?.Trim() is { Length: > 0 } s && s.Length <= max) return s;
            throw Invalid($"{key} requires 1..{max} characters.");
        }
        int Number(string key, int fallback, int min, int max)
        {
            if (!input.TryGetProperty(key, out var v)) return fallback;
            if (v.ValueKind == JsonValueKind.Number && v.TryGetInt32(out var n) && n >= min && n <= max) return n;
            throw Invalid($"{key} requires an integer in {min}..{max}.");
        }

        var mode = Choice("mode", null, "search", "type");
        bool search = mode == "search";
        if (search && (seen.Contains("memberFilter") || seen.Contains("memberKind")))
            throw Invalid("Member options require type mode.");
        return new(mode, Text("query", search ? 120 : 200),
            Choice("assembly", "all", "all", "RevitAPI", "RevitAPIUI"),
            seen.Contains("memberFilter") ? Text("memberFilter", 120) : null,
            Choice("memberKind", "all", "all", "methods", "properties", "constructors", "enumValues"),
            Number("offset", 0, 0, int.MaxValue), Number("limit", search ? 20 : 50, 1, search ? 50 : 100));
    }

    // Caller supplies only public exports from the selected allowlisted assemblies.
    // Never resolve a user-provided name with the runtime type loader.
    internal static ApiHelpPage Describe(ApiHelpRequest request, IEnumerable<Type> exports)
    {
        bool search = request.Mode == "search";
        var matches = exports.Where(t => t.IsVisible && t.FullName is string full &&
                (search ? full.Contains(request.Query, StringComparison.OrdinalIgnoreCase)
                        : full.Equals(request.Query, StringComparison.OrdinalIgnoreCase) ||
                          t.Name.Equals(request.Query, StringComparison.OrdinalIgnoreCase)))
            .OrderBy(t => t.FullName, StringComparer.Ordinal)
            .ThenBy(t => t.Assembly.GetName().Name, StringComparer.Ordinal).ToArray();
        bool More(int count) => count - request.Offset > request.Limit;
        if (search || matches.Length != 1)
        {
            var page = matches.Skip(request.Offset).Take(request.Limit).Select(Summary).ToArray();
            if (search) return new("ok", matches.Length, More(matches.Length), Types: page);
            return matches.Length == 0 ? new("not_found", 0, false)
                : new("ambiguous", matches.Length, More(matches.Length), Candidates: page);
        }

        var members = Members(matches[0], request)
            .OrderBy(m => m.Kind, StringComparer.Ordinal).ThenBy(m => m.Name, StringComparer.Ordinal)
            .ThenBy(m => m.Signature, StringComparer.Ordinal).ToArray();
        return new("ok", members.Length, More(members.Length), Type: Summary(matches[0]),
            Members: members.Skip(request.Offset).Take(request.Limit).ToArray());
    }

    private static ApiHelpType Summary(Type t)
    {
        string kind = t.IsEnum ? "enum" : t.IsInterface ? "interface" : t.IsValueType ? "struct" : "class";
        var underlying = t.IsEnum ? Format(t.GetEnumUnderlyingType()) : null;
        var signature = $"public {kind} {Format(t)}" + (underlying is null ? "" : " : " + underlying);
        return new(t.Assembly.GetName().Name!, t.Name, t.FullName!, kind, signature, underlying);
    }

    private static string Simple(Type t) => t.Name.Split((char)96)[0];

    private static string Format(Type t)
    {
        if (t.IsByRef) return "ref " + Format(t.GetElementType()!);
        if (t.IsPointer) return Format(t.GetElementType()!) + "*";
        if (t.IsArray) return Format(t.GetElementType()!) + "[" + new string(',', t.GetArrayRank() - 1) + "]";
        if (t.IsGenericParameter) return t.Name;
        if (Nullable.GetUnderlyingType(t) is Type inner) return Format(inner) + "?";
        if (t.IsGenericType)
        {
            var args = t.GetGenericArguments();
            string Name(Type part)
            {
                var parent = part.DeclaringType;
                int inherited = parent?.GetGenericArguments().Length ?? 0;
                int own = part.GetGenericArguments().Length - inherited;
                return (parent is null ? "" : Name(parent) + ".") + Simple(part)
                    + (own == 0 ? "" : "<" + string.Join(", ", args.Skip(inherited).Take(own).Select(Format)) + ">");
            }
            return Name(t);
        }
        return t.FullName switch
        {
            "System.Void" => "void", "System.Boolean" => "bool", "System.Byte" => "byte",
            "System.SByte" => "sbyte", "System.Int16" => "short", "System.UInt16" => "ushort",
            "System.Int32" => "int", "System.UInt32" => "uint", "System.Int64" => "long",
            "System.UInt64" => "ulong", "System.String" => "string", "System.Char" => "char",
            "System.Single" => "float", "System.Double" => "double", "System.Decimal" => "decimal",
            "System.Object" => "object", _ => t.IsNested ? Format(t.DeclaringType!) + "." + t.Name : t.Name
        };
    }

    private static string Parameters(ParameterInfo[] args) => string.Join(", ", args.Select(p =>
    {
        Type t = p.ParameterType;
        var prefix = t.IsByRef ? p.IsOut ? "out " : p.IsIn ? "in " : "ref " : "";
        return prefix + Format(t.IsByRef ? t.GetElementType()! : t) + " " + p.Name;
    }));

    private static IEnumerable<ApiHelpMember> Members(Type t, ApiHelpRequest request)
    {
        const BindingFlags flags = BindingFlags.Public | BindingFlags.DeclaredOnly | BindingFlags.Instance | BindingFlags.Static;
        bool Wants(string name) => request.MemberFilter is null ||
            name.Contains(request.MemberFilter, StringComparison.OrdinalIgnoreCase);
        static string Prefix(MethodBase m) => m.IsStatic ? "public static " : "public ";

        if (request.MemberKind is "all" or "constructors")
            foreach (var c in t.GetConstructors(flags))
                if (Wants(Simple(t)) || Wants(c.Name))
                    yield return new("constructor", c.Name, $"public {Simple(t)}({Parameters(c.GetParameters())})");
        if (request.MemberKind is "all" or "methods")
            foreach (var m in t.GetMethods(flags))
            {
                if (m.IsSpecialName || !Wants(m.Name)) continue;
                string generic = m.IsGenericMethod ? "<" + string.Join(", ", m.GetGenericArguments().Select(Format)) + ">" : "";
                yield return new("method", m.Name,
                    $"{Prefix(m)}{Format(m.ReturnType)} {m.Name}{generic}({Parameters(m.GetParameters())})");
            }
        if (request.MemberKind is "all" or "properties")
            foreach (var p in t.GetProperties(flags))
            {
                if (!Wants(p.Name)) continue;
                var indices = p.GetIndexParameters();
                string name = indices.Length > 0 ? "this[" + Parameters(indices) + "]" : p.Name;
                string access = (p.GetMethod?.IsPublic == true ? "get; " : "") + (p.SetMethod?.IsPublic == true ? "set; " : "");
                yield return new("property", p.Name, $"{Prefix(p.GetAccessors()[0])}{Format(p.PropertyType)} {name} {{ {access}}}");
            }
        if (t.IsEnum && request.MemberKind is ("all" or "enumValues"))
            foreach (var f in t.GetFields(flags))
            {
                if (!f.IsLiteral || !Wants(f.Name)) continue;
                string value = Convert.ToString(f.GetRawConstantValue(), CultureInfo.InvariantCulture)!;
                yield return new("enumValue", f.Name, f.Name + " = " + value, value);
            }
    }
}
