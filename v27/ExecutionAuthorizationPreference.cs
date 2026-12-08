using System.Globalization;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;

namespace RevitAutoV27;

internal enum ExecutionAuthorizationStatusKind
{
    ExactPlanChat,
    ProjectAuthorization,
    Revoked,
    Invalid
}

internal readonly record struct ExecutionAuthorizationState(
    ExecutionAuthorizationStatusKind Kind,
    bool Enabled,
    string? DocumentScope,
    int AllowedDocumentCount,
    bool CanToggle,
    string? Reason);

// Atomic local preference bridge for runtime/execution-authorization.json.
// Writes the exact schema validated by mcp/execution-authorization.mjs without
// overriding an explicit .revoked marker or discarding existing listed-documents scopes.
internal static class ExecutionAuthorizationPreference
{
    internal const string FileName = "execution-authorization.json";
    internal const string RevokedSuffix = ".revoked";
    internal const string DefaultPanelStatement =
        "Enabled standing project authorization (all-local-projects) via Revit-Auto status panel.";

    private static readonly JsonWriterOptions IndentedWriterOptions = new() { Indented = true };

    internal static ExecutionAuthorizationState Read(string runtimeDirectory)
    {
        var policyPath = Path.Combine(runtimeDirectory, FileName);
        var revokedPath = policyPath + RevokedSuffix;
        if (File.Exists(revokedPath))
        {
            return new ExecutionAuthorizationState(
                ExecutionAuthorizationStatusKind.Revoked,
                Enabled: false,
                DocumentScope: null,
                AllowedDocumentCount: 0,
                CanToggle: false,
                Reason: "检测到 .revoked 撤销标记；需先手动移除该文件后再重新启用。");
        }

        if (!File.Exists(policyPath))
        {
            return new ExecutionAuthorizationState(
                ExecutionAuthorizationStatusKind.ExactPlanChat,
                Enabled: false,
                DocumentScope: null,
                AllowedDocumentCount: 0,
                CanToggle: true,
                Reason: null);
        }

        try
        {
            var raw = File.ReadAllText(policyPath, Encoding.UTF8).TrimStart('\uFEFF');
            using var doc = JsonDocument.Parse(raw);
            var root = doc.RootElement;
            if (root.ValueKind != JsonValueKind.Object)
                return InvalidState("授权文件格式异常（非 JSON 对象）。");

            if (!root.TryGetProperty("schemaVersion", out var ver) || ver.ValueKind != JsonValueKind.Number || ver.GetInt32() != 1)
                return InvalidState("授权文件 schemaVersion 不受支持。");
            if (!root.TryGetProperty("mode", out var mode) || mode.GetString() != "project-authorization")
                return InvalidState("授权文件 mode 字段异常。");
            if (!root.TryGetProperty("enabled", out var enabledEl) || (enabledEl.ValueKind != JsonValueKind.True && enabledEl.ValueKind != JsonValueKind.False))
                return InvalidState("授权文件缺少布尔型 enabled 字段。");

            var enabled = enabledEl.GetBoolean();
            var scope = root.TryGetProperty("documentScope", out var scopeEl) && scopeEl.ValueKind == JsonValueKind.String
                ? scopeEl.GetString()
                : "listed-documents";
            var allowedCount = root.TryGetProperty("allowedDocuments", out var docsEl) && docsEl.ValueKind == JsonValueKind.Array
                ? docsEl.GetArrayLength()
                : 0;

            return new ExecutionAuthorizationState(
                enabled ? ExecutionAuthorizationStatusKind.ProjectAuthorization : ExecutionAuthorizationStatusKind.ExactPlanChat,
                Enabled: enabled,
                DocumentScope: scope,
                AllowedDocumentCount: allowedCount,
                CanToggle: true,
                Reason: null);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException)
        {
            return InvalidState("无法读取或解析 execution-authorization.json。");
        }
    }

    internal static bool Write(string runtimeDirectory, string projectRoot, bool enabled, out string? error)
    {
        error = null;
        var policyPath = Path.Combine(runtimeDirectory, FileName);
        if (File.Exists(policyPath + RevokedSuffix))
        {
            error = "存在 .revoked 撤销标记，面板不会自动覆盖。";
            return false;
        }

        string json;
        try
        {
            if (File.Exists(policyPath))
            {
                var raw = File.ReadAllText(policyPath, Encoding.UTF8).TrimStart('\uFEFF');
                var node = JsonNode.Parse(raw) as JsonObject;
                if (node is null || node["schemaVersion"]?.GetValue<int>() != 1 || node["mode"]?.GetValue<string>() != "project-authorization")
                {
                    error = "现有授权文件格式异常，未自动覆盖。";
                    return false;
                }

                node["enabled"] = enabled;
                json = SerializeNode(node);
            }
            else
            {
                if (!enabled) return true;
                var fullRoot = Path.GetFullPath(projectRoot);
                var grant = new JsonObject
                {
                    ["schemaVersion"] = 1,
                    ["mode"] = "project-authorization",
                    ["enabled"] = true,
                    ["documentScope"] = "all-local-projects",
                    ["authorizationId"] = Convert.ToHexString(RandomNumberGenerator.GetBytes(16)).ToLowerInvariant(),
                    ["grantedBy"] = "user-panel",
                    ["grantedAtUtc"] = DateTime.UtcNow.ToString("yyyy-MM-ddTHH:mm:ss.fffZ", CultureInfo.InvariantCulture),
                    ["userStatement"] = DefaultPanelStatement,
                    ["projectRoot"] = fullRoot,
                    ["allowedDocuments"] = new JsonArray(),
                    ["allowedActions"] = new JsonArray("revit.plan.confirm", "revit.import.commit"),
                    ["automaticSave"] = false,
                    ["automaticRestart"] = false
                };
                json = SerializeNode(grant);
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException or InvalidOperationException)
        {
            error = "准备授权配置失败：" + ex.Message;
            return false;
        }

        var temporary = Path.Combine(runtimeDirectory, ".exec-auth-" + Guid.NewGuid().ToString("N") + ".tmp");
        try
        {
            Directory.CreateDirectory(runtimeDirectory);
            File.WriteAllText(temporary, json + "\n", new UTF8Encoding(encoderShouldEmitUTF8Identifier: false));
            File.Move(temporary, policyPath, overwrite: true);
            return true;
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            error = "未能保存本地免逐次批准设置。";
            return false;
        }
        finally
        {
            try { File.Delete(temporary); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
        }
    }

    private static ExecutionAuthorizationState InvalidState(string reason) => new(
        ExecutionAuthorizationStatusKind.Invalid,
        Enabled: false,
        DocumentScope: null,
        AllowedDocumentCount: 0,
        CanToggle: false,
        Reason: reason);

    private static string SerializeNode(JsonObject node)
    {
        using var stream = new MemoryStream();
        using (var writer = new Utf8JsonWriter(stream, IndentedWriterOptions))
        {
            node.WriteTo(writer);
        }
        return Encoding.UTF8.GetString(stream.ToArray());
    }
}
