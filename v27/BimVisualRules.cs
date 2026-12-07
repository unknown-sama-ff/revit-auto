namespace RevitAutoV27;
internal static class BimVisualRules
{
    public static bool ValidColor(string value) => value.Length == 7 && value[0] == '#' &&
        value.Skip(1).All(c => c is >= '0' and <= '9' or >= 'a' and <= 'f' or >= 'A' and <= 'F');
    public static bool ValidTransparency(int value) => value is >= 0 and <= 100;
}

