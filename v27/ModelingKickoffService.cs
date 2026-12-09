using System.Text.Json;
using Autodesk.Revit.DB;
using Autodesk.Revit.UI;

namespace RevitAutoV27;

internal static class ModelingKickoffService
{
    internal static object Request(UIApplication app, JsonElement p)
    {
        var doc = app.ActiveUIDocument?.Document;
        if (doc is null || doc.IsFamilyDocument || doc.IsReadOnly)
            throw new BridgeException("project_required", "Open an editable project before requesting kickoff.");
        var identity = RevitCommandRouter.Identity(doc);
        var revision = RevitCommandRouter.Revision(doc);
        if (JsonDefaults.String(p, "documentIdentity") != identity || JsonDefaults.Int64(p, "expectedRevision") != revision)
            throw new BridgeException("modeling_context_changed", "Read revit_context_get again before opening a kickoff.");
        // This is an attestation by the chat Agent, not proof that Revit read the conversation.
        if (JsonDefaults.String(p, "confirmationSource") != "user_chat")
            throw new BridgeException("modeling_chat_confirmation_required", "First obtain explicit mode confirmation from the user in chat.");
        var scope = JsonDefaults.String(p, "scope");
        var requested = JsonDefaults.String(p, "requestedMode");
        var expected = JsonDefaults.String(p, "expectedMode");
        if (!ModelingKickoff.IsMode(requested) || !ModelingKickoff.IsMode(expected) || string.IsNullOrWhiteSpace(scope))
            throw new BridgeException("invalid_modeling_kickoff", "Supply expectedMode, requestedMode and a short task scope.");
        string? strategyPreset = null;
        if (p.TryGetProperty("strategyPreset", out var preset))
        {
            if (preset.ValueKind != JsonValueKind.String)
                throw new BridgeException("invalid_modeling_kickoff", "A supplied strategyPreset must be a supported string.");
            strategyPreset = preset.GetString();
        }
        try
        {
            return ModelingModeLocal.Session.ConfirmFromChat(identity, revision, expected!, requested!, scope, DateTime.UtcNow, strategyPreset);
        }
        catch (ArgumentException ex) { throw new BridgeException("invalid_modeling_kickoff", ex.Message); }
        catch (InvalidOperationException ex) { throw new BridgeException("modeling_kickoff_unavailable", ex.Message); }
    }
    internal static object Status(UIApplication app, JsonElement p)
    {
        var doc = app.ActiveUIDocument?.Document;
        var id = JsonDefaults.String(p, "kickoffId");
        if (doc is null || id is null) throw new BridgeException("modeling_kickoff_not_found", "No kickoff is available for this document.");
        var session = ModelingModeLocal.Session.Get(id, RevitCommandRouter.Identity(doc), DateTime.UtcNow);
        if (session is null) throw new BridgeException("modeling_kickoff_not_found", "No kickoff is available for this document.");
        return session;
    }
}
