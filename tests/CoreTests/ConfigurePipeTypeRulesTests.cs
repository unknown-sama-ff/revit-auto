using System.Text.Json;
using RevitAutoV27;

internal static class ConfigurePipeTypeRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        static ConfigurePipeTypeInput Parse(string json)
        {
            using var doc = JsonDocument.Parse(json);
            return ConfigurePipeTypeRules.Parse(doc.RootElement);
        }
        test("configure_pipe_type accepts exact select and complete explicit clone inputs", () =>
        {
            if (Parse("""{"pipeTypeId":10,"segmentId":22}""").SegmentId != 22 ||
                Parse("""{"pipeTypeId":10,"segmentName":"Exact Name"}""").SegmentName != "Exact Name" ||
                Parse("""{"pipeTypeId":"@existingType","sourceSegmentId":30,"materialId":31,"scheduleTypeId":32,"newSegmentName":"Exact Clone"}""").ScheduleTypeId != 32)
                throw new Exception("Selection/clone contract changed.");
        });
        test("configure_pipe_type rejects guesses, unknown fields and mixed selectors", () =>
        {
            foreach (var json in new[]
            {
                """{"pipeTypeId":0,"segmentId":2}""",
                """{"pipeTypeId":"earlier","segmentId":2}""",
                """{"pipeTypeId":1,"segmentId":"@source"}""",
                """{"pipeTypeId":1,"segmentName":" Exact Name"}""",
                """{"pipeTypeId":1,"segmentId":2,"segmentName":"name"}""",
                """{"pipeTypeId":1,"segmentId":2,"segmentId":3}""",
                """{"pipeTypeId":1,"sourceSegmentId":2,"materialId":3,"newSegmentName":"name"}""",
                """{"pipeTypeId":1,"segmentId":2,"material":"placeholder"}"""
            })
            {
                try { Parse(json); }
                catch (BridgeException e) when (e.Code == "invalid_pipe_type_config") { continue; }
                throw new Exception("Unexpectedly accepted " + json);
            }
        });
    }
}
