using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Media;

namespace RevitAutoV27;

/// <summary>
/// Shared Obsidian Prism design tokens and WPF control templates (Track C: Fluent 2 + Atlassian).
/// Single source of truth for desktop windows so colors, spacing, radii, typography, and native controls never drift.
/// </summary>
internal static class ObsidianPrismTheme
{
    // Surface tonal ramp (rich twilight obsidian-slate, never dead flat black)
    internal static readonly Color Tonal0 = Color.FromRgb(0x0A, 0x0E, 0x18);
    internal static readonly Color Tonal1 = Color.FromRgb(0x0E, 0x13, 0x22);
    internal static readonly Color Tonal2 = Color.FromRgb(0x15, 0x1C, 0x2E);
    internal static readonly Color Tonal3 = Color.FromRgb(0x1C, 0x25, 0x3B);
    internal static readonly Color Tonal4 = Color.FromRgb(0x25, 0x31, 0x4D);

    // Foreground ramp
    internal static readonly Color ForegroundPrimary = Color.FromRgb(0xF5, 0xF7, 0xFC);
    internal static readonly Color ForegroundSecondary = Color.FromRgb(0xCC, 0xD3, 0xE4);
    internal static readonly Color ForegroundMuted = Color.FromRgb(0x90, 0x9A, 0xB2);
    internal static readonly Color ForegroundDisabled = Color.FromRgb(0x61, 0x6A, 0x80);

    // Brand & semantic colors
    internal static readonly Color PrismCobalt = Color.FromRgb(0x3B, 0x82, 0xF6);
    internal static readonly Color PrismSky = Color.FromRgb(0x60, 0xA5, 0xFA);
    internal static readonly Color PrismIris = Color.FromRgb(0xA8, 0x55, 0xF7);
    internal static readonly Color PrismMagenta = Color.FromRgb(0xEC, 0x48, 0x99);
    internal static readonly Color PrismCyan = Color.FromRgb(0x2D, 0xD4, 0xBF);
    internal static readonly Color PrismCoral = Color.FromRgb(0xF2, 0x5A, 0x52);
    internal static readonly Color PrismAmber = Color.FromRgb(0xFB, 0xBF, 0x24);
    internal static readonly Color PrismEmerald = Color.FromRgb(0x34, 0xD3, 0x99);

    // Frozen brushes (frosted translucent obsidian-slate glass)
    internal static readonly SolidColorBrush BorderSubtle = FreezeBrush(Color.FromArgb(0x36, 0xC8, 0xDC, 0xFF));
    internal static readonly SolidColorBrush BorderCard = FreezeBrush(Color.FromArgb(0x22, 0xC8, 0xDC, 0xFF));
    internal static readonly SolidColorBrush BorderDisabled = FreezeBrush(Color.FromArgb(0x14, 0xC8, 0xDC, 0xFF));
    internal static readonly SolidColorBrush BorderAccent = FreezeBrush(Color.FromArgb(0x8A, PrismSky.R, PrismSky.G, PrismSky.B));

    internal static readonly SolidColorBrush SurfaceDeep = FreezeBrush(Color.FromArgb(0xC8, 0x0B, 0x10, 0x1D));
    internal static readonly SolidColorBrush SurfaceCard = FreezeBrush(Color.FromArgb(0xBC, 0x14, 0x1B, 0x2D));
    internal static readonly SolidColorBrush SurfaceDock = FreezeBrush(Color.FromArgb(0x6E, 0x0C, 0x10, 0x1C));
    internal static readonly SolidColorBrush SurfacePill = FreezeBrush(Color.FromArgb(0xD8, 0x1A, 0x23, 0x38));
    internal static readonly SolidColorBrush SurfacePillHover = FreezeBrush(Color.FromArgb(0xEC, 0x24, 0x31, 0x4E));
    internal static readonly SolidColorBrush SurfaceCellHover = FreezeBrush(Color.FromArgb(0x1C, 0x7A, 0xB4, 0xFF));
    internal static readonly SolidColorBrush SurfaceDisabled = FreezeBrush(Color.FromRgb(0x12, 0x17, 0x24));
    internal static readonly SolidColorBrush SurfaceTooltip = FreezeBrush(Color.FromRgb(0x16, 0x1E, 0x31));
    internal static readonly SolidColorBrush SurfaceAccentSoft = FreezeBrush(Color.FromArgb(0x38, PrismCobalt.R, PrismCobalt.G, PrismCobalt.B));
    internal static readonly SolidColorBrush SurfaceInfoBadge = FreezeBrush(Color.FromArgb(0x22, 0xB8, 0xD4, 0xFF));
    internal static readonly SolidColorBrush SurfaceInfoBadgeHover = FreezeBrush(Color.FromArgb(0x42, PrismSky.R, PrismSky.G, PrismSky.B));

    internal static readonly LinearGradientBrush SpecularBorderBrush = CreateSpecularBorderBrush(0x40, 0x1B, 0x10);
    internal static readonly LinearGradientBrush DockSpecularBorderBrush = CreateSpecularBorderBrush(0x62, 0x28, 0x18);
    internal static readonly LinearGradientBrush ActiveGlassPillBrush = CreateActiveGlassPillBrush();
    internal static readonly LinearGradientBrush PrimaryButtonGlassBrush = CreatePrimaryGlassBrush(
        Color.FromRgb(0x3B, 0x82, 0xF6), Color.FromRgb(0x25, 0x63, 0xEB));
    internal static readonly LinearGradientBrush PrimaryButtonGlassHoverBrush = CreatePrimaryGlassBrush(
        Color.FromRgb(0x52, 0x94, 0xFF), Color.FromRgb(0x2E, 0x6F, 0xF2));
    internal static readonly LinearGradientBrush PrimaryButtonGlassPressedBrush = CreatePrimaryGlassBrush(
        Color.FromRgb(0x23, 0x5A, 0xD1), Color.FromRgb(0x1D, 0x4E, 0xD8));
    internal static readonly Lazy<System.Windows.Media.Imaging.BitmapSource> AuroraWaveASprite = new(() => CreateAuroraWaveSprite(isPrimary: true));
    internal static readonly Lazy<System.Windows.Media.Imaging.BitmapSource> AuroraWaveBSprite = new(() => CreateAuroraWaveSprite(isPrimary: false));

    internal static readonly SolidColorBrush AccentPrimary = FreezeBrush(Color.FromRgb(0x2B, 0x6C, 0xE6));
    internal static readonly SolidColorBrush AccentPrimaryHover = FreezeBrush(Color.FromRgb(0x3B, 0x7E, 0xF6));
    internal static readonly SolidColorBrush AccentPrimaryPressed = FreezeBrush(Color.FromRgb(0x22, 0x58, 0xBF));
    internal static readonly SolidColorBrush AccentPrimaryBorder = FreezeBrush(Color.FromArgb(0x60, PrismSky.R, PrismSky.G, PrismSky.B));

    internal static readonly SolidColorBrush EmeraldBrush = FreezeBrush(PrismEmerald);
    internal static readonly SolidColorBrush AmberBrush = FreezeBrush(PrismAmber);
    internal static readonly SolidColorBrush CoralBrush = FreezeBrush(PrismCoral);
    internal static readonly SolidColorBrush TextPrimary = FreezeBrush(ForegroundPrimary);
    internal static readonly SolidColorBrush TextSecondary = FreezeBrush(ForegroundSecondary);
    internal static readonly SolidColorBrush TextMuted = FreezeBrush(ForegroundMuted);
    internal static readonly SolidColorBrush TextDisabled = FreezeBrush(ForegroundDisabled);
    internal static readonly SolidColorBrush AccentBrush = FreezeBrush(PrismSky);
    internal static readonly SolidColorBrush FocusRingBrush = FreezeBrush(Color.FromArgb(0xE6, PrismCyan.R, PrismCyan.G, PrismCyan.B));

    // Typography tokens (5 clean integer steps, >= 12px)
    internal static FontFamily SansFont { get; private set; } = new("Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI");
    // The Cascadia font bundled with Terminal can disappear from a versioned
    // WindowsApps folder while Revit still holds the old DirectWrite face.
    internal static FontFamily MonoFont { get; private set; } = new("Consolas, Microsoft YaHei UI");
    internal static FontFamily IconFont { get; private set; } = new("Segoe Fluent Icons, Segoe MDL2 Assets");

    private static bool fallbackFonts;
    internal static bool TryUseFallbackFonts()
    {
        if (fallbackFonts) return false;
        // Fall back directly to WPF built-in composite / system message fonts that never
        // resolve through versioned WindowsApps DirectWrite font faces.
        SansFont = SystemFonts.MessageFontFamily;
        MonoFont = new("Global Monospace");
        IconFont = new("Global User Interface");
        fallbackFonts = true;
        return true;
    }
    internal const double FontXs = 12;
    internal const double FontSm = 13;
    internal const double FontBase = 14;
    internal const double FontLg = 16;
    internal const double FontXl = 20;

    // 4px/8px spacing & radius tokens (inner radius = outer radius - padding)
    internal const double Space1 = 4;
    internal const double Space2 = 8;
    internal const double Space3 = 12;
    internal const double Space4 = 16;
    internal const double Space5 = 20;
    internal const double Space6 = 24;

    internal const double RadiusSm = 4;
    internal const double RadiusControl = 6;
    internal const double RadiusCard = 10;

    internal const double ControlHeightSm = 28;
    internal const double ControlHeightMd = 32;
    internal const double ControlHeightLg = 36;

    internal static readonly LinearGradientBrush ShellBrush = CreateShellBrush();

    internal static readonly Lazy<ControlTemplate> CloseButtonTemplate = new(() => BuildRoundedButtonTemplate(
        Brushes.Transparent, SurfacePillHover, SurfacePill, Brushes.Transparent, RadiusControl));
    internal static readonly Lazy<ControlTemplate> SecondaryButtonTemplate = new(() => BuildRoundedButtonTemplate(
        SurfacePill, SurfacePillHover, SurfaceCard, SpecularBorderBrush, RadiusControl, BorderAccent));
    internal static readonly Lazy<ControlTemplate> PrimaryButtonTemplate = new(() => BuildRoundedButtonTemplate(
        PrimaryButtonGlassBrush, PrimaryButtonGlassHoverBrush, PrimaryButtonGlassPressedBrush, AccentPrimaryBorder, RadiusControl, DockSpecularBorderBrush));
    internal static readonly Lazy<ControlTemplate> UpdatePillDefaultTemplate = new(() => BuildRoundedButtonTemplate(
        SurfacePill, SurfacePillHover, SurfaceCard, SpecularBorderBrush, RadiusControl, BorderAccent));
    internal static readonly Lazy<ControlTemplate> UpdatePillPrimaryTemplate = new(() => BuildRoundedButtonTemplate(
        PrimaryButtonGlassBrush, PrimaryButtonGlassHoverBrush, PrimaryButtonGlassPressedBrush, AccentPrimaryBorder, RadiusControl, DockSpecularBorderBrush));
    internal static readonly Lazy<ControlTemplate> UpdatePillSuccessTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromArgb(0x22, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)),
        FreezeBrush(Color.FromArgb(0x34, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)),
        FreezeBrush(Color.FromArgb(0x22, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)),
        FreezeBrush(Color.FromArgb(0x55, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)), RadiusControl));
    internal static readonly Lazy<ControlTemplate> UpdatePillWarningTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromArgb(0x22, PrismAmber.R, PrismAmber.G, PrismAmber.B)),
        FreezeBrush(Color.FromArgb(0x36, PrismAmber.R, PrismAmber.G, PrismAmber.B)),
        FreezeBrush(Color.FromArgb(0x22, PrismAmber.R, PrismAmber.G, PrismAmber.B)),
        FreezeBrush(Color.FromArgb(0x58, PrismAmber.R, PrismAmber.G, PrismAmber.B)), RadiusControl));
    internal static readonly Lazy<ControlTemplate> UpdatePillErrorTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromArgb(0x20, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
        FreezeBrush(Color.FromArgb(0x34, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
        FreezeBrush(Color.FromArgb(0x20, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
        FreezeBrush(Color.FromArgb(0x58, PrismCoral.R, PrismCoral.G, PrismCoral.B)), RadiusControl));

    internal static readonly Lazy<ControlTemplate> SegmentedRadioTemplate = new(BuildSegmentedRadioTemplate);
    internal static readonly Lazy<ControlTemplate> ToggleSwitchTemplate = new(() => BuildToggleSwitchTemplate(EmeraldBrush));
    // Amber track for toggles whose ON state carries user-visible risk (e.g. auto-dismissing save reminders).
    internal static readonly Lazy<ControlTemplate> ToggleSwitchWarningTemplate = new(() => BuildToggleSwitchTemplate(AmberBrush));
    // Keyboard-only focus rings: WPF shows FocusVisualStyle only when focus arrives via keyboard, never on mouse click.
    internal static readonly Lazy<Style> KeyboardFocusRingStyle = new(() => BuildFocusRingStyle(RadiusControl + 2));
    internal static readonly Lazy<Style> KeyboardFocusRingPillStyle = new(() => BuildFocusRingStyle(999));
    internal static readonly Lazy<Style> DarkListBoxItemStyle = new(BuildDarkListBoxItemStyle);
    internal static readonly Lazy<Style> DarkRadioButtonStyle = new(BuildDarkRadioButtonStyle);
    internal static readonly Lazy<Style> DarkCheckBoxStyle = new(BuildDarkCheckBoxStyle);
    internal static readonly Lazy<Style> MinimalDarkScrollBarStyle = new(BuildMinimalDarkScrollBarStyle);

    private const int DwmWindowCornerPreference = 33;
    private const int DwmRound = 2;

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, in int value, int size);

    internal static void ApplyNativeCorners(IntPtr hwnd)
    {
        if (hwnd == IntPtr.Zero || !OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        _ = DwmSetWindowAttribute(hwnd, DwmWindowCornerPreference, DwmRound, sizeof(int));
    }

    internal static SolidColorBrush FreezeBrush(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
    }

    internal static Border CreateSectionCard(string heading, double topMargin = 0, Thickness? padding = null, Color? accentDot = null)
    {
        var stack = new StackPanel();
        if (accentDot is Color dotColor)
        {
            var titleRow = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
            titleRow.Children.Add(new System.Windows.Shapes.Ellipse
            {
                Width = 6,
                Height = 6,
                Fill = FreezeBrush(dotColor),
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, Space2, 0)
            });
            titleRow.Children.Add(new TextBlock
            {
                Text = heading,
                FontSize = FontSm,
                FontWeight = FontWeights.SemiBold,
                Foreground = TextSecondary,
                VerticalAlignment = VerticalAlignment.Center
            });
            stack.Children.Add(titleRow);
        }
        else
        {
            stack.Children.Add(new TextBlock
            {
                Text = heading,
                FontSize = FontSm,
                FontWeight = FontWeights.SemiBold,
                Foreground = TextSecondary
            });
        }

        return new Border
        {
            Margin = new Thickness(0, topMargin, 0, 0),
            Padding = padding ?? new Thickness(Space4),
            CornerRadius = new CornerRadius(RadiusCard),
            Background = SurfaceCard,
            BorderBrush = SpecularBorderBrush,
            BorderThickness = new Thickness(1),
            SnapsToDevicePixels = true,
            Child = stack
        };
    }

    internal static Border WrapInteractiveCell(UIElement content)
    {
        var cell = new Border
        {
            CornerRadius = new CornerRadius(RadiusControl),
            Padding = new Thickness(6, 4, 6, 4),
            Margin = new Thickness(-6, -2, -6, -2),
            Background = Brushes.Transparent,
            BorderBrush = Brushes.Transparent,
            BorderThickness = new Thickness(1),
            SnapsToDevicePixels = true,
            Child = content
        };
        cell.MouseEnter += (_, _) =>
        {
            cell.Background = SurfaceCellHover;
            cell.BorderBrush = BorderCard;
        };
        cell.MouseLeave += (_, _) =>
        {
            cell.Background = Brushes.Transparent;
            cell.BorderBrush = Brushes.Transparent;
        };
        return cell;
    }

    internal static Border CreateCard(UIElement child, Thickness margin, Thickness? padding = null) => new()
    {
        Margin = margin,
        Padding = padding ?? new Thickness(Space4),
        CornerRadius = new CornerRadius(RadiusCard),
        Background = SurfaceCard,
        BorderBrush = SpecularBorderBrush,
        BorderThickness = new Thickness(1),
        SnapsToDevicePixels = true,
        Child = child
    };

    internal static Border CreateRowDivider(double verticalMargin = Space3) => new()
    {
        Height = 1,
        Background = BorderCard,
        Margin = new Thickness(0, verticalMargin, 0, verticalMargin)
    };

    internal static Border CreateColumnDivider() => new()
    {
        Width = 1,
        Background = BorderCard,
        Margin = new Thickness(Space3, 2, Space3, 2),
        VerticalAlignment = VerticalAlignment.Stretch
    };

    internal static Border CreatePill(string text, Brush background, Brush foreground, bool isMono, double leftMargin = 0) => new()
    {
        Margin = new Thickness(leftMargin, 0, 0, 0),
        Padding = new Thickness(Space2, 2, Space2, 2),
        CornerRadius = new CornerRadius(RadiusSm),
        Background = background,
        VerticalAlignment = VerticalAlignment.Center,
        Child = new TextBlock
        {
            Text = text,
            FontFamily = isMono ? MonoFont : SansFont,
            FontSize = FontXs,
            Foreground = foreground
        }
    };

    internal static Button CreateActionButton(string text, bool primary, double height = ControlHeightLg, double minWidth = 0)
    {
        var btn = new Button
        {
            Content = text,
            Height = height,
            MinWidth = minWidth,
            Padding = new Thickness(Space4, 0, Space4, 0),
            FontSize = height <= ControlHeightSm ? FontXs : FontSm,
            FontWeight = primary ? FontWeights.SemiBold : FontWeights.Normal,
            Foreground = primary ? Brushes.White : TextSecondary,
            Cursor = Cursors.Hand,
            FocusVisualStyle = KeyboardFocusRingStyle.Value,
            Template = primary ? PrimaryButtonTemplate.Value : SecondaryButtonTemplate.Value
        };
        return btn;
    }

    internal static ToolTip CreatePrismToolTip(string? title, string body)
    {
        var stack = new StackPanel();
        if (!string.IsNullOrWhiteSpace(title))
        {
            stack.Children.Add(new TextBlock
            {
                Text = title,
                Foreground = TextPrimary,
                FontFamily = SansFont,
                FontSize = FontSm,
                FontWeight = FontWeights.SemiBold,
                Margin = new Thickness(0, 0, 0, Space1)
            });
        }
        stack.Children.Add(new TextBlock
        {
            Text = body,
            Foreground = TextSecondary,
            FontFamily = SansFont,
            FontSize = FontXs,
            LineHeight = 18,
            TextWrapping = TextWrapping.Wrap,
            MaxWidth = 340
        });

        var bubble = new Border
        {
            Background = SurfaceTooltip,
            BorderBrush = BorderAccent,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(RadiusControl),
            Padding = new Thickness(Space3, Space2, Space3, Space2),
            Child = stack
        };

        return new ToolTip
        {
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Padding = new Thickness(0),
            HasDropShadow = true,
            Content = bubble
        };
    }

    internal static Border CreateInfoBadge(string title, string body)
    {
        var infoIcon = new TextBlock
        {
            Text = "ⓘ",
            FontSize = FontXs,
            Foreground = TextMuted,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center
        };
        var infoBadge = new Border
        {
            Width = 18,
            Height = 18,
            CornerRadius = new CornerRadius(999),
            Background = SurfaceInfoBadge,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            Margin = new Thickness(6, 0, 0, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Cursor = Cursors.Help,
            Focusable = true,
            FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
            Child = infoIcon,
            ToolTip = CreatePrismToolTip(title, body)
        };
        ToolTipService.SetInitialShowDelay(infoBadge, 0);
        ToolTipService.SetBetweenShowDelay(infoBadge, 0);
        ToolTipService.SetShowDuration(infoBadge, 20000);
        ToolTipService.SetPlacement(infoBadge, PlacementMode.Top);
        ToolTipService.SetVerticalOffset(infoBadge, -6);
        ToolTipService.SetShowsToolTipOnKeyboardFocus(infoBadge, true);
        infoBadge.MouseEnter += (_, _) =>
        {
            infoBadge.Background = SurfaceInfoBadgeHover;
            infoBadge.BorderBrush = BorderAccent;
            infoIcon.Foreground = AccentBrush;
        };
        infoBadge.MouseLeave += (_, _) =>
        {
            infoBadge.Background = SurfaceInfoBadge;
            infoBadge.BorderBrush = BorderCard;
            infoIcon.Foreground = TextMuted;
        };
        return infoBadge;
    }

    internal static ControlTemplate BuildRoundedButtonTemplate(
        Brush normalBg, Brush hoverBg, Brush pressedBg, Brush borderBrush, double cornerRadius, Brush? hoverBorderBrush = null)
    {
        var template = new ControlTemplate(typeof(Button));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "chrome");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(cornerRadius));
        borderFactory.SetValue(Border.BackgroundProperty, normalBg);
        borderFactory.SetValue(Border.BorderBrushProperty, borderBrush);
        borderFactory.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        borderFactory.SetValue(Border.SnapsToDevicePixelsProperty, true);

        var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter), "content");
        presenterFactory.SetValue(ContentPresenter.HorizontalAlignmentProperty, HorizontalAlignment.Center);
        presenterFactory.SetValue(ContentPresenter.VerticalAlignmentProperty, VerticalAlignment.Center);
        presenterFactory.SetValue(FrameworkElement.MarginProperty, new TemplateBindingExtension(Control.PaddingProperty));
        borderFactory.AppendChild(presenterFactory);

        template.VisualTree = borderFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, hoverBg, "chrome"));
        if (hoverBorderBrush is not null)
            hoverTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, hoverBorderBrush, "chrome"));
        template.Triggers.Add(hoverTrigger);

        var pressedTrigger = new Trigger { Property = ButtonBase.IsPressedProperty, Value = true };
        pressedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, pressedBg, "chrome"));
        template.Triggers.Add(pressedTrigger);

        var disabledTrigger = new Trigger { Property = UIElement.IsEnabledProperty, Value = false };
        disabledTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfaceDisabled, "chrome"));
        disabledTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, BorderDisabled, "chrome"));
        disabledTrigger.Setters.Add(new Setter(UIElement.OpacityProperty, 0.42, "content"));
        template.Triggers.Add(disabledTrigger);

        return template;
    }

    private static ControlTemplate BuildSegmentedRadioTemplate()
    {
        var template = new ControlTemplate(typeof(RadioButton));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "seg");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(RadiusControl));
        borderFactory.SetValue(Border.BackgroundProperty, Brushes.Transparent);
        borderFactory.SetValue(Border.BorderBrushProperty, Brushes.Transparent);
        borderFactory.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        borderFactory.SetValue(Border.SnapsToDevicePixelsProperty, true);

        var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter));
        presenterFactory.SetValue(ContentPresenter.HorizontalAlignmentProperty, HorizontalAlignment.Center);
        presenterFactory.SetValue(ContentPresenter.VerticalAlignmentProperty, VerticalAlignment.Center);
        presenterFactory.SetValue(FrameworkElement.MarginProperty, new TemplateBindingExtension(Control.PaddingProperty));
        borderFactory.AppendChild(presenterFactory);

        template.VisualTree = borderFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfacePill, "seg"));
        hoverTrigger.Setters.Add(new Setter(Control.ForegroundProperty, TextPrimary));
        template.Triggers.Add(hoverTrigger);

        var checkedTrigger = new Trigger { Property = ToggleButton.IsCheckedProperty, Value = true };
        checkedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, ActiveGlassPillBrush, "seg"));
        checkedTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, DockSpecularBorderBrush, "seg"));
        checkedTrigger.Setters.Add(new Setter(Control.ForegroundProperty, TextPrimary));
        checkedTrigger.Setters.Add(new Setter(Control.FontWeightProperty, FontWeights.SemiBold));
        template.Triggers.Add(checkedTrigger);

        var disabledTrigger = new Trigger { Property = UIElement.IsEnabledProperty, Value = false };
        disabledTrigger.Setters.Add(new Setter(UIElement.OpacityProperty, 0.45, "seg"));
        template.Triggers.Add(disabledTrigger);

        return template;
    }

    private static Style BuildFocusRingStyle(double radius)
    {
        var template = new ControlTemplate(typeof(Control));
        var ring = new FrameworkElementFactory(typeof(Border));
        ring.SetValue(Border.CornerRadiusProperty, new CornerRadius(radius));
        ring.SetValue(Border.BorderBrushProperty, FocusRingBrush);
        ring.SetValue(Border.BorderThicknessProperty, new Thickness(1.5));
        ring.SetValue(FrameworkElement.MarginProperty, new Thickness(-3));
        ring.SetValue(UIElement.SnapsToDevicePixelsProperty, true);
        template.VisualTree = ring;
        template.Seal();

        var style = new Style(typeof(Control));
        style.Setters.Add(new Setter(Control.TemplateProperty, template));
        style.Seal();
        return style;
    }

    private static ControlTemplate BuildToggleSwitchTemplate(Brush onBrush)
    {
        var template = new ControlTemplate(typeof(CheckBox));
        var trackFactory = new FrameworkElementFactory(typeof(Border), "track");
        trackFactory.SetValue(FrameworkElement.WidthProperty, 40.0);
        trackFactory.SetValue(FrameworkElement.HeightProperty, 22.0);
        trackFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(11));
        trackFactory.SetValue(Border.BackgroundProperty, SurfacePill);
        trackFactory.SetValue(Border.BorderBrushProperty, BorderSubtle);
        trackFactory.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        trackFactory.SetValue(Border.PaddingProperty, new Thickness(2));
        trackFactory.SetValue(Border.SnapsToDevicePixelsProperty, true);

        var thumbFactory = new FrameworkElementFactory(typeof(Border), "thumb");
        thumbFactory.SetValue(FrameworkElement.WidthProperty, 16.0);
        thumbFactory.SetValue(FrameworkElement.HeightProperty, 16.0);
        thumbFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(8));
        thumbFactory.SetValue(Border.BackgroundProperty, TextSecondary);
        thumbFactory.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Left);
        thumbFactory.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
        trackFactory.AppendChild(thumbFactory);

        template.VisualTree = trackFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfacePillHover, "track"));
        template.Triggers.Add(hoverTrigger);

        var checkedTrigger = new Trigger { Property = ToggleButton.IsCheckedProperty, Value = true };
        checkedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, onBrush, "track"));
        checkedTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, onBrush, "track"));
        checkedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, Brushes.White, "thumb"));
        checkedTrigger.Setters.Add(new Setter(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Right, "thumb"));
        template.Triggers.Add(checkedTrigger);

        var disabledTrigger = new Trigger { Property = UIElement.IsEnabledProperty, Value = false };
        disabledTrigger.Setters.Add(new Setter(UIElement.OpacityProperty, 0.42, "track"));
        template.Triggers.Add(disabledTrigger);

        return template;
    }

    private static Style BuildDarkListBoxItemStyle()
    {
        var style = new Style(typeof(ListBoxItem));
        style.Setters.Add(new Setter(Control.ForegroundProperty, TextSecondary));
        style.Setters.Add(new Setter(Control.PaddingProperty, new Thickness(Space3, Space2, Space3, Space2)));
        style.Setters.Add(new Setter(FrameworkElement.MarginProperty, new Thickness(0, 2, 0, 2)));
        style.Setters.Add(new Setter(FrameworkElement.CursorProperty, Cursors.Hand));

        var template = new ControlTemplate(typeof(ListBoxItem));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "itemBg");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(RadiusControl));
        borderFactory.SetValue(Border.BackgroundProperty, Brushes.Transparent);
        borderFactory.SetValue(Border.BorderBrushProperty, Brushes.Transparent);
        borderFactory.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        borderFactory.SetValue(Border.SnapsToDevicePixelsProperty, true);

        var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter));
        presenterFactory.SetValue(FrameworkElement.MarginProperty, new TemplateBindingExtension(Control.PaddingProperty));
        presenterFactory.SetValue(ContentPresenter.VerticalAlignmentProperty, VerticalAlignment.Center);
        borderFactory.AppendChild(presenterFactory);

        template.VisualTree = borderFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfacePill, "itemBg"));
        template.Triggers.Add(hoverTrigger);

        var selectedTrigger = new Trigger { Property = ListBoxItem.IsSelectedProperty, Value = true };
        selectedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfaceAccentSoft, "itemBg"));
        selectedTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, BorderAccent, "itemBg"));
        selectedTrigger.Setters.Add(new Setter(Control.ForegroundProperty, TextPrimary));
        template.Triggers.Add(selectedTrigger);

        style.Setters.Add(new Setter(Control.TemplateProperty, template));
        return style;
    }

    private static Style BuildDarkRadioButtonStyle()
    {
        const string xaml = """
            <Style xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                   xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
                   TargetType="{x:Type RadioButton}">
                <Setter Property="Foreground" Value="#C4C4CE"/>
                <Setter Property="FontSize" Value="13"/>
                <Setter Property="Cursor" Value="Hand"/>
                <Setter Property="VerticalContentAlignment" Value="Center"/>
                <Setter Property="Template">
                    <Setter.Value>
                        <ControlTemplate TargetType="{x:Type RadioButton}">
                            <StackPanel Orientation="Horizontal" VerticalAlignment="Center" Background="Transparent">
                                <Border x:Name="outer" Width="16" Height="16" CornerRadius="8"
                                        Background="#1A1E29" BorderBrush="#38DAE4FF" BorderThickness="1.5"
                                        VerticalAlignment="Center" Margin="0,0,8,0" SnapsToDevicePixels="True">
                                    <Border x:Name="dot" Width="7" Height="7" CornerRadius="4"
                                            Background="#669DF6" HorizontalAlignment="Center" VerticalAlignment="Center"
                                            Visibility="Collapsed"/>
                                </Border>
                                <ContentPresenter VerticalAlignment="Center" RecognizesAccessKey="True"/>
                            </StackPanel>
                            <ControlTemplate.Triggers>
                                <Trigger Property="IsMouseOver" Value="True">
                                    <Setter TargetName="outer" Property="BorderBrush" Value="#669DF6"/>
                                </Trigger>
                                <Trigger Property="IsChecked" Value="True">
                                    <Setter TargetName="outer" Property="BorderBrush" Value="#669DF6"/>
                                    <Setter TargetName="outer" Property="Background" Value="#242B6CE6"/>
                                    <Setter TargetName="dot" Property="Visibility" Value="Visible"/>
                                    <Setter Property="Foreground" Value="#F2F2F5"/>
                                </Trigger>
                                <Trigger Property="IsEnabled" Value="False">
                                    <Setter Property="Opacity" Value="0.45"/>
                                    <Setter Property="Cursor" Value="Arrow"/>
                                </Trigger>
                            </ControlTemplate.Triggers>
                        </ControlTemplate>
                    </Setter.Value>
                </Setter>
            </Style>
            """;
        var style = (Style)System.Windows.Markup.XamlReader.Parse(xaml);
        style.Seal();
        return style;
    }

    private static Style BuildDarkCheckBoxStyle()
    {
        const string xaml = """
            <Style xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                   xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
                   TargetType="{x:Type CheckBox}">
                <Setter Property="Foreground" Value="#C4C4CE"/>
                <Setter Property="FontSize" Value="13"/>
                <Setter Property="Cursor" Value="Hand"/>
                <Setter Property="VerticalContentAlignment" Value="Center"/>
                <Setter Property="Template">
                    <Setter.Value>
                        <ControlTemplate TargetType="{x:Type CheckBox}">
                            <StackPanel Orientation="Horizontal" VerticalAlignment="Center" Background="Transparent">
                                <Border x:Name="box" Width="16" Height="16" CornerRadius="4"
                                        Background="#1A1E29" BorderBrush="#38DAE4FF" BorderThickness="1.5"
                                        VerticalAlignment="Center" Margin="0,0,8,0" SnapsToDevicePixels="True">
                                    <TextBlock x:Name="mark" Text="✓" FontSize="11" FontWeight="Bold"
                                               Foreground="#FFFFFF" HorizontalAlignment="Center" VerticalAlignment="Center"
                                               Margin="0,-1,0,0" Visibility="Collapsed"/>
                                </Border>
                                <ContentPresenter VerticalAlignment="Center" RecognizesAccessKey="True"/>
                            </StackPanel>
                            <ControlTemplate.Triggers>
                                <Trigger Property="IsMouseOver" Value="True">
                                    <Setter TargetName="box" Property="BorderBrush" Value="#669DF6"/>
                                </Trigger>
                                <Trigger Property="IsChecked" Value="True">
                                    <Setter TargetName="box" Property="Background" Value="#2B6CE6"/>
                                    <Setter TargetName="box" Property="BorderBrush" Value="#669DF6"/>
                                    <Setter TargetName="mark" Property="Visibility" Value="Visible"/>
                                    <Setter Property="Foreground" Value="#F2F2F5"/>
                                </Trigger>
                                <Trigger Property="IsEnabled" Value="False">
                                    <Setter Property="Opacity" Value="0.45"/>
                                    <Setter Property="Cursor" Value="Arrow"/>
                                </Trigger>
                            </ControlTemplate.Triggers>
                        </ControlTemplate>
                    </Setter.Value>
                </Setter>
            </Style>
            """;
        var style = (Style)System.Windows.Markup.XamlReader.Parse(xaml);
        style.Seal();
        return style;
    }

    private static LinearGradientBrush CreateShellBrush()
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(1, 1),
            GradientStops = new GradientStopCollection
            {
                new(Color.FromRgb(0x0E, 0x14, 0x24), 0.0),
                new(Color.FromRgb(0x0C, 0x10, 0x1D), 0.52),
                new(Color.FromRgb(0x0A, 0x0E, 0x19), 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    private static LinearGradientBrush CreatePrimaryGlassBrush(Color top, Color bottom)
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(0, 1),
            GradientStops = new GradientStopCollection
            {
                new(top, 0.0),
                new(bottom, 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    private static LinearGradientBrush CreateSpecularBorderBrush(byte topAlpha, byte midAlpha, byte botAlpha)
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(0, 1),
            GradientStops = new GradientStopCollection
            {
                new(Color.FromArgb(topAlpha, 0xEA, 0xF2, 0xFF), 0.0),
                new(Color.FromArgb(midAlpha, 0xA8, 0xC6, 0xFF), 0.45),
                new(Color.FromArgb(botAlpha, 0x8A, 0xA4, 0xE6), 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    private static LinearGradientBrush CreateActiveGlassPillBrush()
    {
        // Pure frosted silver-white liquid glass (no permanent rainbow on buttons, crisp depth)
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(0, 1),
            GradientStops = new GradientStopCollection
            {
                new(Color.FromArgb(0x36, 0xE8, 0xF1, 0xFF), 0.0),
                new(Color.FromArgb(0x1C, 0xB8, 0xCE, 0xF8), 0.55),
                new(Color.FromArgb(0x14, 0x94, 0xB0, 0xE8), 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    /// <summary>
    /// Pre-bakes a compact 1/4-resolution (280x64) dual-pass Gaussian-blurred aurora silk wave ONCE.
    /// Hardware bilinear upscaling makes blurred light mathematically smooth while cutting bake time and GPU fill by ~16x.
    /// </summary>
    private static System.Windows.Media.Imaging.BitmapSource CreateAuroraWaveSprite(bool isPrimary)
    {
        const int width = 280;
        const int height = 64;

        var root = new Grid
        {
            Width = width,
            Height = height,
            Background = Brushes.Transparent,
            ClipToBounds = false
        };

        var waveBrush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0.5),
            EndPoint = new Point(1, 0.5),
            GradientStops = isPrimary
                ? new GradientStopCollection
                {
                    new(Color.FromArgb(0x00, 0x22, 0xD3, 0xEE), 0.0),
                    new(Color.FromRgb(0x22, 0xD3, 0xEE), 0.14),
                    new(Color.FromRgb(0x3B, 0x82, 0xF6), 0.34),
                    new(Color.FromRgb(0xA8, 0x55, 0xF7), 0.56),
                    new(Color.FromRgb(0xF4, 0x72, 0xB6), 0.74),
                    new(Color.FromRgb(0x2D, 0xD4, 0xBF), 0.90),
                    new(Color.FromArgb(0x00, 0x2D, 0xD4, 0xBF), 1.0)
                }
                : new GradientStopCollection
                {
                    new(Color.FromArgb(0x00, 0x38, 0xBD, 0xF8), 0.0),
                    new(Color.FromRgb(0x38, 0xBD, 0xF8), 0.18),
                    new(Color.FromRgb(0x81, 0x8C, 0xF8), 0.44),
                    new(Color.FromRgb(0xEC, 0x48, 0x99), 0.68),
                    new(Color.FromRgb(0x34, 0xD3, 0x99), 0.88),
                    new(Color.FromArgb(0x00, 0x34, 0xD3, 0x99), 1.0)
                }
        };
        waveBrush.Freeze();

        var geom = isPrimary
            ? "M 6,38 C 54,52 94,14 148,32 C 194,48 228,16 274,35"
            : "M 6,29 C 60,15 106,48 164,25 C 210,10 240,42 274,27";

        static System.Windows.Shapes.Path MakeRibbon(string data, Brush stroke, double thickness, double opacity) => new()
        {
            Data = Geometry.Parse(data),
            Stroke = stroke,
            StrokeThickness = thickness,
            StrokeStartLineCap = PenLineCap.Round,
            StrokeEndLineCap = PenLineCap.Round,
            Opacity = opacity
        };

        var outerGlow = new Canvas
        {
            Width = width,
            Height = height,
            Effect = new System.Windows.Media.Effects.BlurEffect { Radius = 10, RenderingBias = System.Windows.Media.Effects.RenderingBias.Performance }
        };
        outerGlow.Children.Add(MakeRibbon(geom, waveBrush, isPrimary ? 10 : 8, isPrimary ? 0.72 : 0.60));
        root.Children.Add(outerGlow);

        var silkyCore = new Canvas
        {
            Width = width,
            Height = height,
            Effect = new System.Windows.Media.Effects.BlurEffect { Radius = 2.6, RenderingBias = System.Windows.Media.Effects.RenderingBias.Performance }
        };
        silkyCore.Children.Add(MakeRibbon(geom, waveBrush, isPrimary ? 2.6 : 2.0, isPrimary ? 0.64 : 0.52));
        root.Children.Add(silkyCore);

        root.Measure(new Size(width, height));
        root.Arrange(new Rect(0, 0, width, height));
        root.UpdateLayout();

        var rtb = new System.Windows.Media.Imaging.RenderTargetBitmap(width, height, 96, 96, PixelFormats.Pbgra32);
        rtb.Render(root);
        rtb.Freeze();
        return rtb;
    }

    private static Style BuildMinimalDarkScrollBarStyle()
    {
        const string xaml = """
            <Style xmlns="http://schemas.microsoft.com/winfx/2006/xaml/presentation"
                   xmlns:x="http://schemas.microsoft.com/winfx/2006/xaml"
                   TargetType="{x:Type ScrollBar}">
                <Setter Property="Background" Value="Transparent"/>
                <Setter Property="BorderThickness" Value="0"/>
                <Setter Property="Width" Value="8"/>
                <Setter Property="MinWidth" Value="8"/>
                <Setter Property="Template">
                    <Setter.Value>
                        <ControlTemplate TargetType="{x:Type ScrollBar}">
                            <Grid Background="Transparent" SnapsToDevicePixels="True">
                                <Track x:Name="PART_Track" IsDirectionReversed="True" Focusable="False">
                                    <Track.DecreaseRepeatButton>
                                        <RepeatButton Command="ScrollBar.PageUpCommand" Focusable="False" IsTabStop="False">
                                            <RepeatButton.Template>
                                                <ControlTemplate TargetType="{x:Type RepeatButton}">
                                                    <Border Background="Transparent"/>
                                                </ControlTemplate>
                                            </RepeatButton.Template>
                                        </RepeatButton>
                                    </Track.DecreaseRepeatButton>
                                    <Track.Thumb>
                                        <Thumb MinHeight="24">
                                            <Thumb.Template>
                                                <ControlTemplate TargetType="{x:Type Thumb}">
                                                    <Border x:Name="pill" CornerRadius="4" Margin="1,2,1,2" Background="#5894A3B8" SnapsToDevicePixels="True"/>
                                                    <ControlTemplate.Triggers>
                                                        <Trigger Property="IsMouseOver" Value="True">
                                                            <Setter TargetName="pill" Property="Background" Value="#8CCBD5E1"/>
                                                        </Trigger>
                                                        <Trigger Property="IsDragging" Value="True">
                                                            <Setter TargetName="pill" Property="Background" Value="#B8E2E8F0"/>
                                                        </Trigger>
                                                    </ControlTemplate.Triggers>
                                                </ControlTemplate>
                                            </Thumb.Template>
                                        </Thumb>
                                    </Track.Thumb>
                                    <Track.IncreaseRepeatButton>
                                        <RepeatButton Command="ScrollBar.PageDownCommand" Focusable="False" IsTabStop="False">
                                            <RepeatButton.Template>
                                                <ControlTemplate TargetType="{x:Type RepeatButton}">
                                                    <Border Background="Transparent"/>
                                                </ControlTemplate>
                                            </RepeatButton.Template>
                                        </RepeatButton>
                                    </Track.IncreaseRepeatButton>
                                </Track>
                            </Grid>
                        </ControlTemplate>
                    </Setter.Value>
                </Setter>
            </Style>
            """;
        var style = (Style)System.Windows.Markup.XamlReader.Parse(xaml);
        style.Seal();
        return style;
    }
}
