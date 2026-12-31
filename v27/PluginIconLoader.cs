using System.IO;
using System.Windows.Media;
using System.Windows.Media.Imaging;

namespace RevitAutoV27;

internal static class PluginIconLoader
{
    private const double EnlargedRibbonLargeDip = 58.0;
    private const double StandardRibbonSmallDip = 16.0;

    private static readonly Lazy<BitmapImage?> Icon128 = new(() => Decode("revit-auto-icon-128.png", PluginIconAssets.Icon128Base64));
    private static readonly Lazy<BitmapImage?> Icon32 = new(() => Decode("revit-auto-icon-32.png", PluginIconAssets.Icon32Base64));
    private static readonly Lazy<BitmapImage?> Icon16 = new(() => Decode("revit-auto-icon-16.png", PluginIconAssets.Icon16Base64));
    private static readonly Lazy<BitmapSource?> RibbonLargeIcon = new(() =>
        DecodeAtLogicalDip("revit-auto-icon-128.png", PluginIconAssets.Icon128Base64, EnlargedRibbonLargeDip) ?? Icon128.Value);
    private static readonly Lazy<BitmapSource?> RibbonSmallIcon = new(() =>
        DecodeAtLogicalDip("revit-auto-icon-32.png", PluginIconAssets.Icon32Base64, StandardRibbonSmallDip) ?? Icon16.Value);

    public static BitmapSource? LoadRibbonLargeIcon() => RibbonLargeIcon.Value;

    public static BitmapSource? LoadRibbonSmallIcon() => RibbonSmallIcon.Value;

    public static BitmapSource? LoadEmbeddedIcon(string fileName) => fileName switch
    {
        "revit-auto-ribbon-32.png" => RibbonLargeIcon.Value,
        "revit-auto-ribbon-16.png" => RibbonSmallIcon.Value,
        "revit-auto-icon-128.png" => Icon128.Value,
        "revit-auto-icon-32.png" => Icon32.Value,
        "revit-auto-icon-16.png" => Icon16.Value,
        _ => null
    };

    private static BitmapSource? DecodeAtLogicalDip(string fileName, string base64, double targetDip)
    {
        var raw = Decode(fileName, base64);
        if (raw is null || raw.PixelWidth <= 0 || raw.PixelHeight <= 0 || targetDip <= 0)
            return raw;

        try
        {
            BitmapSource formatted = raw.Format == PixelFormats.Pbgra32
                ? raw
                : new FormatConvertedBitmap(raw, PixelFormats.Pbgra32, null, 0);
            var stride = formatted.PixelWidth * 4;
            var pixels = new byte[stride * formatted.PixelHeight];
            formatted.CopyPixels(pixels, stride, 0);

            var dpiX = formatted.PixelWidth * 96.0 / targetDip;
            var dpiY = formatted.PixelHeight * 96.0 / targetDip;
            var bitmap = BitmapSource.Create(
                formatted.PixelWidth,
                formatted.PixelHeight,
                dpiX,
                dpiY,
                PixelFormats.Pbgra32,
                null,
                pixels,
                stride);
            bitmap.Freeze();
            return bitmap;
        }
        catch (Exception ex)
        {
            Log.Write($"Failed to rescale DPI for icon '{fileName}': {ex.Message}");
            return raw;
        }
    }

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
