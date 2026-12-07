using RevitAutoV27;

internal static class BimParameterRulesTests
{
    internal static void Run(Action<string, Action> test)
    {
        test("parameter transfer requires matching storage and native spec", () =>
        {
            if (!BimParameterRules.Compatible("Double", "Double", "Length", "Length")
                || BimParameterRules.Compatible("Double", "Double", "Length", "Area")
                || BimParameterRules.Compatible("Integer", "String", "Number", "Number"))
                throw new Exception("Incompatible parameter storage or spec was accepted.");
        });
        test("parameter transfer rejects empty and excessive Cartesian batches", () =>
        {
            if (!BimParameterRules.BatchAllowed(20, 50) || BimParameterRules.BatchAllowed(20, 51)
                || BimParameterRules.BatchAllowed(0, 1) || BimParameterRules.BatchAllowed(int.MaxValue, int.MaxValue))
                throw new Exception("Incorrect transfer batch bound.");
        });
    }
}

