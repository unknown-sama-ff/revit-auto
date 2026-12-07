using System;
using RevitAutoV27;

internal static class BimGovernanceRuleTests
{
    public static void Run()
    {
        if (BimGovernanceRules.Penalties(0, 0, 0, 0, 0) != (0, 0, 0, 0, 0))
            throw new Exception("Zero observations must have zero penalties.");
        if (BimGovernanceRules.Penalties(int.MaxValue, 11, int.MaxValue, 7, 7) != (40, 10, 20, 15, 15))
            throw new Exception("Penalties must cap each independent metric without overflow.");
        foreach (var name in new[] { "a/b", @"a\b", "x:stream", "con", "COM1.rfa", "a.", "a ", "", "a?b", "LPT1 .test" })
            if (BimGovernanceRules.IsSafeExportName(name))
                throw new Exception($"Unsafe export name: {name}");
        if (!BimGovernanceRules.IsSafeExportName("Typical-Family 01.1"))
            throw new Exception("Valid portable export name incorrectly blocked.");
        if (!BimGovernanceRules.ExactDeletion(new long[] { 7, 9 }, new long[] { 9, 7 }) ||
            BimGovernanceRules.ExactDeletion(new long[] { 7 }, new long[] { 7, 9 }) ||
            BimGovernanceRules.ExactDeletion(new long[] { 7, 9 }, new long[] { 7 }))
            throw new Exception("Native deletion must exactly match the approved ID set.");
    }
}
