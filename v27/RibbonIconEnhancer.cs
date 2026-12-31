using System.Collections;
using System.Reflection;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Media;
using System.Windows.Threading;

namespace RevitAutoV27;

internal static class RibbonIconEnhancer
{
    private const double EnlargedIconDip = 58.0;
    private static readonly object Gate = new();
    private static readonly List<(string ButtonName, WeakReference<FrameworkElement> Ribbon, EventHandler Handler)> ActiveHandlers = [];

    public static void Apply(string buttonName)
    {
        try
        {
            var ribbon = GetRibbonControl();
            if (ribbon is null) return;

            var targetButton = FindRibbonButton(ribbon, buttonName);
            if (targetButton is null) return;

            void ApplyModelAndVisual(FrameworkElement? ribbonElement)
            {
                try
                {
                    // Hide the text label below the icon so the enlarged mascot fills the tile cleanly.
                    SetProperty(targetButton, "ShowText", false);
                    SetProperty(targetButton, "ShowImage", true);

                    var largeIcon = PluginIconLoader.LoadRibbonLargeIcon();
                    if (largeIcon is not null)
                        SetProperty(targetButton, "LargeImage", largeIcon);

                    var smallIcon = PluginIconLoader.LoadRibbonSmallIcon();
                    if (smallIcon is not null)
                        SetProperty(targetButton, "Image", smallIcon);

                    if (ribbonElement is null) return;

                    void TryEnlarge()
                    {
                        try { EnlargeButtonImageInVisualTree(ribbonElement, targetButton); }
                        catch { /* Never interrupt Revit Ribbon layout. */ }
                    }

                    // Run immediately if already realized, plus whenever the Add-Ins tab is switched
                    // into view or rebuilt. Store an explicit delegate reference so HotStop/OnShutdown
                    // detaches it cleanly and never pins a collectible AssemblyLoadContext in memory.
                    TryEnlarge();
                    ribbonElement.Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(TryEnlarge));

                    EventHandler handler = (_, _) => TryEnlarge();
                    lock (Gate)
                    {
                        DetachHandlerUnlocked(buttonName);
                        ribbonElement.LayoutUpdated += handler;
                        ActiveHandlers.Add((buttonName, new WeakReference<FrameworkElement>(ribbonElement), handler));
                    }
                }
                catch { /* Never interrupt Revit Ribbon layout. */ }
            }

            if (ribbon is FrameworkElement fe)
            {
                if (fe.Dispatcher.CheckAccess())
                    ApplyModelAndVisual(fe);
                else
                    fe.Dispatcher.BeginInvoke(DispatcherPriority.Loaded, new Action(() => ApplyModelAndVisual(fe)));
            }
            else
            {
                ApplyModelAndVisual(null);
            }
        }
        catch (Exception ex)
        {
            Log.Write("RibbonIconEnhancer skipped: " + ex.Message);
        }
    }

    public static void Shutdown()
    {
        List<(string ButtonName, WeakReference<FrameworkElement> Ribbon, EventHandler Handler)> snapshot;
        lock (Gate)
        {
            if (ActiveHandlers.Count == 0) return;
            snapshot = [.. ActiveHandlers];
            ActiveHandlers.Clear();
        }
        foreach (var (_, ribbonRef, handler) in snapshot)
        {
            try
            {
                if (ribbonRef.TryGetTarget(out var ribbonElement))
                    ribbonElement.LayoutUpdated -= handler;
            }
            catch { /* Best-effort detachment during hot-reload or shutdown. */ }
        }
    }

    private static void DetachHandlerUnlocked(string buttonName)
    {
        for (var i = ActiveHandlers.Count - 1; i >= 0; i--)
        {
            var existing = ActiveHandlers[i];
            if (!string.Equals(existing.ButtonName, buttonName, StringComparison.OrdinalIgnoreCase)) continue;
            try
            {
                if (existing.Ribbon.TryGetTarget(out var prevRibbon))
                    prevRibbon.LayoutUpdated -= existing.Handler;
            }
            catch { }
            ActiveHandlers.RemoveAt(i);
        }
    }

    private static object? GetRibbonControl()
    {
        var type = Type.GetType("Autodesk.Windows.ComponentManager, AdWindows");
        return type?.GetProperty("Ribbon", BindingFlags.Public | BindingFlags.Static)?.GetValue(null);
    }

    private static object? FindRibbonButton(object ribbon, string buttonName)
    {
        var tabs = ribbon.GetType().GetProperty("Tabs")?.GetValue(ribbon) as IEnumerable;
        if (tabs is null) return null;

        foreach (var tab in tabs)
        {
            var panels = tab?.GetType().GetProperty("Panels")?.GetValue(tab) as IEnumerable;
            if (panels is null) continue;

            foreach (var panel in panels)
            {
                var source = panel?.GetType().GetProperty("Source")?.GetValue(panel);
                var items = source?.GetType().GetProperty("Items")?.GetValue(source) as IEnumerable;
                if (items is null) continue;

                foreach (var item in items)
                {
                    if (item is null) continue;
                    var id = item.GetType().GetProperty("Id")?.GetValue(item) as string;
                    var automationName = item.GetType().GetProperty("AutomationName")?.GetValue(item) as string;
                    if ((!string.IsNullOrEmpty(id) && id.EndsWith(buttonName, StringComparison.OrdinalIgnoreCase)) ||
                        string.Equals(automationName, buttonName, StringComparison.OrdinalIgnoreCase))
                    {
                        return item;
                    }
                }
            }
        }
        return null;
    }

    private static void SetProperty(object target, string propertyName, object value)
    {
        var prop = target.GetType().GetProperty(propertyName, BindingFlags.Public | BindingFlags.Instance);
        if (prop is not null && prop.CanWrite)
            prop.SetValue(target, value);
    }

    private static void EnlargeButtonImageInVisualTree(DependencyObject root, object ribbonButtonDataContext)
    {
        var container = FindVisualByDataContext(root, ribbonButtonDataContext);
        if (container is null) return;

        var image = FindFirstDescendant<Image>(container);
        if (image is null) return;

        if (Math.Abs(image.Width - EnlargedIconDip) < 0.5 &&
            Math.Abs(image.Height - EnlargedIconDip) < 0.5 &&
            image.Stretch == Stretch.Uniform)
            return;

        // Lift any 32px default size caps between the button container and the Image.
        DependencyObject? current = image;
        while (current is not null && !ReferenceEquals(current, container))
        {
            if (current is FrameworkElement fe)
            {
                if (fe.MaxWidth <= 40) fe.MaxWidth = EnlargedIconDip + 8;
                if (fe.MaxHeight <= 40) fe.MaxHeight = EnlargedIconDip + 8;
                if (!double.IsNaN(fe.Width) && fe.Width <= 40) fe.Width = EnlargedIconDip;
                if (!double.IsNaN(fe.Height) && fe.Height <= 40) fe.Height = EnlargedIconDip;
            }
            current = VisualTreeHelper.GetParent(current);
        }

        image.Width = EnlargedIconDip;
        image.Height = EnlargedIconDip;
        image.MaxWidth = EnlargedIconDip;
        image.MaxHeight = EnlargedIconDip;
        image.Stretch = Stretch.Uniform;
        image.Margin = new Thickness(2, 2, 2, 2);
        image.VerticalAlignment = VerticalAlignment.Center;
        image.HorizontalAlignment = HorizontalAlignment.Center;
        RenderOptions.SetBitmapScalingMode(image, BitmapScalingMode.HighQuality);
        container.InvalidateMeasure();
        container.InvalidateVisual();
    }

    private static FrameworkElement? FindVisualByDataContext(DependencyObject root, object targetDataContext)
    {
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is FrameworkElement fe && ReferenceEquals(fe.DataContext, targetDataContext))
            {
                // Prefer the button/control wrapper that actually contains an Image
                if (FindFirstDescendant<Image>(fe) is not null)
                    return fe;
            }

            var nested = FindVisualByDataContext(child, targetDataContext);
            if (nested is not null) return nested;
        }
        return null;
    }

    private static T? FindFirstDescendant<T>(DependencyObject root) where T : DependencyObject
    {
        var count = VisualTreeHelper.GetChildrenCount(root);
        for (var i = 0; i < count; i++)
        {
            var child = VisualTreeHelper.GetChild(root, i);
            if (child is T match) return match;
            var nested = FindFirstDescendant<T>(child);
            if (nested is not null) return nested;
        }
        return null;
    }
}
