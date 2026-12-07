using RevitAutoV27;

internal static class BimVisualTests
{
    public static void Run(Action<string, Action> test)
    {
        test("BIM visual colors are exactly six ASCII hexadecimal channels", () =>
        {
            foreach (var valid in new[] { "#000000", "#FfFfFf", "#12abcd" })
                if (!BimVisualRules.ValidColor(valid)) throw new Exception("Valid RGB rejected.");
            foreach (var invalid in new[] { "", "#123", "AABBCC", "#aabbcdff", "#FFFFFG", " #AABBCC", "#FF00１２" })
                if (BimVisualRules.ValidColor(invalid)) throw new Exception("Invalid RGB accepted.");
        });
        test("BIM visual transparency is bounded", () =>
        {
            if (BimVisualRules.ValidTransparency(-1) || !BimVisualRules.ValidTransparency(0) ||
                !BimVisualRules.ValidTransparency(50) || !BimVisualRules.ValidTransparency(100) ||
                BimVisualRules.ValidTransparency(101)) throw new Exception("Transparency range mismatch.");
        });
    }
}
