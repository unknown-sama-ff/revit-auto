using System.IO;
using System.Windows.Media.Imaging;

namespace RevitAutoV27;

internal static class PluginIconLoader
{
    private static readonly Lazy<BitmapImage?> Icon128 = new(() => Decode("revit-auto-icon-128.png", PluginIconAssets.Icon128Base64));
    private static readonly Lazy<BitmapImage?> Icon32 = new(() => Decode("revit-auto-icon-32.png", PluginIconAssets.Icon32Base64));
    private static readonly Lazy<BitmapImage?> Icon16 = new(() => Decode("revit-auto-icon-16.png", PluginIconAssets.Icon16Base64));

    public static BitmapImage? LoadEmbeddedIcon(string fileName) => fileName switch
    {
        "revit-auto-icon-128.png" => Icon128.Value,
        "revit-auto-icon-32.png" => Icon32.Value,
        "revit-auto-icon-16.png" => Icon16.Value,
        _ => null
    };

    private static BitmapImage? Decode(string fileName, string base64)
    {
        try
        {
            if (string.IsNullOrEmpty(base64)) return null;

            var bytes = Convert.FromBase64String(base64);
            using var memory = new MemoryStream(bytes);
            var image = new BitmapImage();
            image.BeginInit();
            image.CacheOption = BitmapCacheOption.OnLoad;
            image.StreamSource = memory;
            image.EndInit();
            image.Freeze();
            return image;
        }
        catch (Exception ex)
        {
            Log.Write($"Failed to load icon '{fileName}': {ex.Message}");
            return null;
        }
    }
}
