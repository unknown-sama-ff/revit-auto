using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Shell;
using System.Windows.Shapes;
using System.Windows.Threading;

namespace RevitAutoV27;

internal sealed class ObsidianPrismStatusWindow : Window
{
    // Obsidian Prism design tokens
    private static readonly Color Tonal0 = Color.FromRgb(0x08, 0x09, 0x0C);
    private static readonly Color Tonal1 = Color.FromRgb(0x0D, 0x0F, 0x14);
    private static readonly Color Tonal2 = Color.FromRgb(0x13, 0x16, 0x1E);
    private static readonly Color Tonal3 = Color.FromRgb(0x1A, 0x1E, 0x29);
    private static readonly Color Tonal4 = Color.FromRgb(0x22, 0x28, 0x38);

    private static readonly Color ForegroundPrimary = Color.FromRgb(0xF2, 0xF2, 0xF5);
    private static readonly Color ForegroundSecondary = Color.FromRgb(0xC4, 0xC4, 0xCE);
    private static readonly Color ForegroundMuted = Color.FromRgb(0x8A, 0x8A, 0x98);

    private static readonly Color PrismCobalt = Color.FromRgb(0x42, 0x85, 0xF4);
    private static readonly Color PrismSky = Color.FromRgb(0x66, 0x9D, 0xF6);
    private static readonly Color PrismIris = Color.FromRgb(0x9B, 0x72, 0xCB);
    private static readonly Color PrismCoral = Color.FromRgb(0xEA, 0x43, 0x35);
    private static readonly Color PrismAmber = Color.FromRgb(0xFB, 0xBC, 0x04);
    private static readonly Color PrismEmerald = Color.FromRgb(0x50, 0xA3, 0x7B);

    private static readonly SolidColorBrush BorderSubtle = FreezeBrush(Color.FromArgb(0x24, 0xDA, 0xE4, 0xFF));
    private static readonly SolidColorBrush BorderCard = FreezeBrush(Color.FromArgb(0x18, 0xDA, 0xE4, 0xFF));
    private static readonly SolidColorBrush BorderAccent = FreezeBrush(Color.FromArgb(0x68, PrismSky.R, PrismSky.G, PrismSky.B));
    private static readonly SolidColorBrush SurfaceDeep = FreezeBrush(Tonal1);
    private static readonly SolidColorBrush SurfaceCard = FreezeBrush(Tonal2);
    private static readonly SolidColorBrush SurfacePill = FreezeBrush(Tonal3);
    private static readonly SolidColorBrush SurfacePillHover = FreezeBrush(Tonal4);
    private static readonly SolidColorBrush SurfaceTooltip = FreezeBrush(Color.FromRgb(0x17, 0x1B, 0x26));
    private static readonly SolidColorBrush SurfaceAccentSoft = FreezeBrush(Color.FromArgb(0x2B, PrismCobalt.R, PrismCobalt.G, PrismCobalt.B));
    private static readonly SolidColorBrush SurfaceInfoBadge = FreezeBrush(Color.FromArgb(0x1E, PrismSky.R, PrismSky.G, PrismSky.B));
    private static readonly SolidColorBrush SurfaceInfoBadgeHover = FreezeBrush(Color.FromArgb(0x38, PrismSky.R, PrismSky.G, PrismSky.B));
    private static readonly SolidColorBrush EmeraldBrush = FreezeBrush(PrismEmerald);
    private static readonly SolidColorBrush AmberBrush = FreezeBrush(PrismAmber);
    private static readonly SolidColorBrush CoralBrush = FreezeBrush(PrismCoral);
    private static readonly SolidColorBrush TextPrimary = FreezeBrush(ForegroundPrimary);
    private static readonly SolidColorBrush TextSecondary = FreezeBrush(ForegroundSecondary);
    private static readonly SolidColorBrush TextMuted = FreezeBrush(ForegroundMuted);
    private static readonly SolidColorBrush AccentBrush = FreezeBrush(PrismSky);

    private static readonly FontFamily SansFont = new("Segoe UI Variable Text, Segoe UI, Microsoft YaHei UI");
    private static readonly FontFamily MonoFont = new("Cascadia Code, Consolas, Microsoft YaHei UI");

    private static readonly LinearGradientBrush ShellBrush = CreateShellBrush();
    private static readonly LinearGradientBrush PrismSpectrumBrush = CreatePrismSpectrumBrush();
    private static readonly RadialGradientBrush AmbientBrush = CreateAmbientBrush();

    private static readonly Lazy<ControlTemplate> CloseButtonTemplate = new(() => BuildRoundedButtonTemplate(
        Brushes.Transparent, SurfacePillHover, SurfacePill, Brushes.Transparent, 10));
    private static readonly Lazy<ControlTemplate> SecondaryButtonTemplate = new(() => BuildRoundedButtonTemplate(
        SurfacePill, SurfacePillHover, SurfaceCard, BorderCard, 10));
    private static readonly Lazy<ControlTemplate> PrimaryButtonTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromRgb(0x2B, 0x6C, 0xE6)), FreezeBrush(PrismCobalt), FreezeBrush(Color.FromRgb(0x1D, 0x4E, 0xD8)),
        FreezeBrush(Color.FromArgb(0x55, PrismSky.R, PrismSky.G, PrismSky.B)), 10));
    private static readonly Lazy<ControlTemplate> UpdatePillDefaultTemplate = new(() => BuildRoundedButtonTemplate(
        SurfacePill, SurfacePillHover, SurfaceCard, BorderCard, 8));
    private static readonly SolidColorBrush UpdatePillLightText = FreezeBrush(Color.FromRgb(0x1F, 0x29, 0x37));
    private static readonly Lazy<ControlTemplate> UpdatePillLightTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromRgb(0xD1, 0xD5, 0xDB)), FreezeBrush(Color.FromRgb(0xE5, 0xE7, 0xEB)),
        FreezeBrush(Color.FromRgb(0xB8, 0xBE, 0xC7)), FreezeBrush(Color.FromRgb(0xE5, 0xE7, 0xEB)), 8));
    private static readonly Lazy<ControlTemplate> UpdatePillPrimaryTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromRgb(0x2B, 0x6C, 0xE6)), FreezeBrush(PrismCobalt), FreezeBrush(Color.FromRgb(0x1D, 0x4E, 0xD8)),
        FreezeBrush(Color.FromArgb(0x55, PrismSky.R, PrismSky.G, PrismSky.B)), 8));
    private static readonly Lazy<ControlTemplate> UpdatePillSuccessTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromArgb(0x22, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)),
        FreezeBrush(Color.FromArgb(0x34, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)),
        FreezeBrush(Color.FromArgb(0x22, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)),
        FreezeBrush(Color.FromArgb(0x55, PrismEmerald.R, PrismEmerald.G, PrismEmerald.B)), 8));
    private static readonly Lazy<ControlTemplate> UpdatePillWarningTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromArgb(0x22, PrismAmber.R, PrismAmber.G, PrismAmber.B)),
        FreezeBrush(Color.FromArgb(0x36, PrismAmber.R, PrismAmber.G, PrismAmber.B)),
        FreezeBrush(Color.FromArgb(0x22, PrismAmber.R, PrismAmber.G, PrismAmber.B)),
        FreezeBrush(Color.FromArgb(0x58, PrismAmber.R, PrismAmber.G, PrismAmber.B)), 8));
    private static readonly Lazy<ControlTemplate> UpdatePillErrorTemplate = new(() => BuildRoundedButtonTemplate(
        FreezeBrush(Color.FromArgb(0x20, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
        FreezeBrush(Color.FromArgb(0x34, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
        FreezeBrush(Color.FromArgb(0x20, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
        FreezeBrush(Color.FromArgb(0x58, PrismCoral.R, PrismCoral.G, PrismCoral.B)), 8));
    private static readonly Lazy<ControlTemplate> SegmentedRadioTemplate = new(BuildSegmentedRadioTemplate);
    private static readonly Lazy<ControlTemplate> ToggleSwitchTemplate = new(BuildToggleSwitchTemplate);
    private static readonly Lazy<Style> DarkListBoxItemStyle = new(BuildDarkListBoxItemStyle);
    private static readonly Lazy<Style> MinimalDarkScrollBarStyle = new(BuildMinimalDarkScrollBarStyle);

    private readonly PluginStatusSnapshot snapshot;
    private UiLanguage currentLanguage;
    internal UiLanguage CurrentLanguage => currentLanguage;
    internal event Action? LanguageChanged;
    private bool IsEn => currentLanguage == UiLanguage.EnUs;
    private string L(string zh, string en) => IsEn ? en : zh;

    private Button? copyButton;
    private TextBlock? bridgeHealthValueText;
    private TextBlock? hotReloadReadyValueText;
    private const double FullPanelWidth = 608;
    private const double CompactPanelWidth = 348;

    internal sealed record BatchChoice(Guid Key, string Label);
    private ListBox? batchList;
    private ListBox? compactBatchList;
    private TextBlock? batchEmptyHint;
    private TextBlock? compactBatchEmptyHint;
    private BatchChoice[] currentBatchChoices = [];
    private bool syncingBatchSelection;
    internal Guid? SelectedBatchKey => ((isCompactMode ? compactBatchList : batchList)?.SelectedItem as BatchChoice)?.Key
        ?? (batchList?.SelectedItem as BatchChoice)?.Key;

    internal void SetBatchChoices(BatchChoice[] choices)
    {
        if (batchList is null || currentBatchChoices.SequenceEqual(choices)) return;
        currentBatchChoices = choices;
        var key = SelectedBatchKey;
        var selected = choices.FirstOrDefault(c => c.Key == key) ?? choices.FirstOrDefault();
        var hasItems = choices.Length > 0;

        syncingBatchSelection = true;
        try
        {
            batchList.ItemsSource = choices;
            batchList.SelectedItem = selected;
            batchList.Visibility = hasItems ? Visibility.Visible : Visibility.Collapsed;
            if (batchEmptyHint is not null)
                batchEmptyHint.Visibility = hasItems ? Visibility.Collapsed : Visibility.Visible;

            if (compactBatchList is not null)
            {
                compactBatchList.ItemsSource = choices;
                compactBatchList.SelectedItem = selected;
                compactBatchList.Visibility = hasItems ? Visibility.Visible : Visibility.Collapsed;
            }
            if (compactBatchEmptyHint is not null)
                compactBatchEmptyHint.Visibility = hasItems ? Visibility.Collapsed : Visibility.Visible;
        }
        finally
        {
            syncingBatchSelection = false;
        }
    }

    private Button? locateButton;
    private Button? compactLocateButton;
    private TextBlock? activityText;
    private TextBlock? undoText;
    private TextBlock? locateMessage;
    private TextBlock? compactLocateMessage;
    private UIElement? fullBodyContainer;
    private UIElement? compactBodyContainer;
    private UIElement? ambientAuraElement;
    private bool isCompactMode;
    private double? savedFullLeft;
    private double? savedFullTop;
    private double? savedCompactLeft;
    private double? savedCompactTop;
    private Func<bool>? savePreferences;
    private Action<int>? selectTab;
    private int activeTabIndex;
    private DispatcherTimer? modePollTimer;
    internal event Action? LocateRequested;
    private DispatcherTimer? copyResetTimer;
    private DispatcherTimer? updateResetTimer;
    private CancellationTokenSource? updateCts;
    private Button? updateButton;
    private UpdateButtonState updateState = UpdateButtonState.Idle;
    private string? lastUpdateDetail;
    private ReleaseCheckResult? latestRelease;

    private enum UpdateButtonState
    {
        Idle,
        Checking,
        UpToDate,
        HotUpdateReady,
        ExternalReleaseReady,
        Updating,
        Triggered,
        Error
    }

    public ObsidianPrismStatusWindow(PluginStatusSnapshot snapshot, IntPtr ownerHandle)
    {
        var openedAt = Stopwatch.GetTimestamp();
        this.snapshot = snapshot;
        currentLanguage = UiLanguagePreference.Read(snapshot.RuntimeDirectory);
        EventHandler? rendered = null;
        rendered = (_, _) =>
        {
            ContentRendered -= rendered;
            var elapsed = Stopwatch.GetElapsedTime(openedAt).TotalMilliseconds;
            var tier = RenderCapability.Tier >> 16;
            Dispatcher.BeginInvoke(DispatcherPriority.Background,
                new Action(() => Log.Write(FormattableString.Invariant($"[StatusPanel] firstContentMs={elapsed:F1}, renderTier={tier}"))));
        };
        ContentRendered += rendered;

        Title = "Revit-Auto";
        Width = 608;
        SizeToContent = SizeToContent.Height;
        WindowStyle = WindowStyle.None;
        Background = ShellBrush;
        ResizeMode = ResizeMode.NoResize;
        ShowInTaskbar = false;
        FontFamily = SansFont;
        UseLayoutRounding = true;
        Resources[typeof(ScrollBar)] = MinimalDarkScrollBarStyle.Value;
        var chrome = new WindowChrome
        {
            CaptionHeight = 0,
            ResizeBorderThickness = new Thickness(0),
            GlassFrameThickness = new Thickness(1),
            CornerRadius = new CornerRadius(0),
            UseAeroCaptionButtons = false
        };
        chrome.Freeze();
        WindowChrome.SetWindowChrome(this, chrome);
        SourceInitialized += (_, _) => ApplyNativeCorners(new WindowInteropHelper(this).Handle);

        if (ownerHandle != IntPtr.Zero)
        {
            new WindowInteropHelper(this).Owner = ownerHandle;
            WindowStartupLocation = WindowStartupLocation.CenterOwner;
        }
        else
        {
            WindowStartupLocation = WindowStartupLocation.CenterScreen;
        }

        Content = BuildLayout();
        Activated += (_, _) => RefreshBridgeHealth();

        PreviewKeyDown += (_, e) =>
        {
            if (e.Key == Key.Escape)
            {
                e.Handled = true;
                Close();
            }
        };

        Closed += (_, _) =>
        {
            modePollTimer?.Stop();
            copyResetTimer?.Stop();
            updateResetTimer?.Stop();
            try { updateCts?.Cancel(); } catch { }
            updateCts?.Dispose();
            updateCts = null;
        };
    }

    private void SwitchLanguage(UiLanguage nextLanguage)
    {
        if (nextLanguage == currentLanguage) return;
        currentLanguage = nextLanguage;
        UiLanguagePreference.Write(snapshot.RuntimeDirectory, currentLanguage);
        RebuildLayoutForLanguage();
        LanguageChanged?.Invoke();
    }

    private void RebuildLayoutForLanguage()
    {
        modePollTimer?.Stop();
        modePollTimer = null;
        copyResetTimer?.Stop();

        var savedChoices = currentBatchChoices;
        var savedSelectedKey = SelectedBatchKey;
        var savedActivity = activityText?.Text ?? "";
        var savedUndo = undoText?.Text ?? "";
        var savedLocate = locateMessage?.Text ?? "";
        var savedUpdateState = updateState;
        var savedUpdateDetail = lastUpdateDetail;
        var wasCompact = isCompactMode;

        currentBatchChoices = [];
        Content = BuildLayout();
        selectTab?.Invoke(activeTabIndex);

        if (savedChoices.Length > 0)
        {
            SetBatchChoices(savedChoices);
            if (savedSelectedKey is Guid key)
            {
                var matched = savedChoices.FirstOrDefault(c => c.Key == key);
                if (matched is not null)
                {
                    syncingBatchSelection = true;
                    try
                    {
                        if (batchList is not null) batchList.SelectedItem = matched;
                        if (compactBatchList is not null) compactBatchList.SelectedItem = matched;
                    }
                    finally { syncingBatchSelection = false; }
                }
            }
        }

        if (activityText is not null) activityText.Text = savedActivity;
        if (undoText is not null) undoText.Text = savedUndo;
        if (locateMessage is not null) locateMessage.Text = savedLocate;
        if (compactLocateMessage is not null) compactLocateMessage.Text = savedLocate;

        ApplyUpdateButtonState(savedUpdateState, savedUpdateDetail);
        RefreshBridgeHealth();

        if (wasCompact)
        {
            if (fullBodyContainer is not null) fullBodyContainer.Visibility = Visibility.Collapsed;
            if (ambientAuraElement is not null) ambientAuraElement.Visibility = Visibility.Collapsed;
            if (compactBodyContainer is not null) compactBodyContainer.Visibility = Visibility.Visible;
            Width = CompactPanelWidth;
        }
        modePollTimer?.Start();
    }

    private const int DwmWindowCornerPreference = 33;
    private const int DwmRound = 2;

    [DllImport("dwmapi.dll", ExactSpelling = true)]
    private static extern int DwmSetWindowAttribute(IntPtr hwnd, int attribute, in int value, int size);

    private static void ApplyNativeCorners(IntPtr hwnd)
    {
        // Win10 and DWM policies that reject rounding retain the normal square system frame.
        if (hwnd == IntPtr.Zero || !OperatingSystem.IsWindowsVersionAtLeast(10, 0, 22000)) return;
        _ = DwmSetWindowAttribute(hwnd, DwmWindowCornerPreference, DwmRound, sizeof(int));
    }

    private UIElement BuildLayout()
    {
        var shell = new Border
        {
            BorderBrush = BorderSubtle,
            BorderThickness = new Thickness(1),
            Background = ShellBrush,
            SnapsToDevicePixels = true
        };

        var clipGrid = new Grid();
        var bodyStack = new StackPanel { Margin = new Thickness(26, 22, 26, 22) };

        // 1. Prismatic top light bar (signature Obsidian Prism accent)
        var prismBar = new Border
        {
            Height = 2.5,
            Margin = new Thickness(32, 0, 32, 0),
            VerticalAlignment = VerticalAlignment.Top,
            CornerRadius = new CornerRadius(0, 0, 2, 2),
            Background = PrismSpectrumBrush
        };

        // Subtle ambient horizon aura behind header
        var ambientAura = new Border
        {
            Height = 144,
            VerticalAlignment = VerticalAlignment.Top,
            CornerRadius = new CornerRadius(20, 20, 0, 0),
            IsHitTestVisible = false,
            Background = AmbientBrush
        };

        bodyStack.Children.Add(BuildHeader());

        // 2. Paginated 3-tab navigation bar (Overview / Settings / Batches)
        var overviewPage = BuildOverviewPage();
        var settingsPage = BuildPreferencesCard();
        var batchesPage = BuildActivityCard();
        var pages = new UIElement[] { overviewPage, settingsPage, batchesPage };

        var tabTrack = new Border
        {
            Background = SurfaceDeep,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(11),
            Padding = new Thickness(3.5),
            Margin = new Thickness(0, 0, 0, 14)
        };
        var tabGrid = new Grid();
        var tabLabels = new[] { L("概览", "Overview"), L("设置", "Settings"), L("批次", "Batches") };
        var tabButtons = new RadioButton[tabLabels.Length];

        void SwitchTab(int index)
        {
            activeTabIndex = index;
            for (var i = 0; i < pages.Length; i++)
            {
                pages[i].Visibility = i == index ? Visibility.Visible : Visibility.Collapsed;
                if (tabButtons[i] is not null)
                    tabButtons[i].IsChecked = i == index;
            }
        }
        selectTab = SwitchTab;

        for (var i = 0; i < tabLabels.Length; i++)
        {
            tabGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var idx = i;
            var rb = new RadioButton
            {
                Content = tabLabels[i],
                GroupName = "RevitAutoPanelPage",
                Foreground = TextSecondary,
                FontSize = 14,
                Padding = new Thickness(14, 7, 14, 7),
                Margin = new Thickness(i == 0 ? 0 : 3.5, 0, 0, 0),
                Cursor = Cursors.Hand,
                Template = SegmentedRadioTemplate.Value
            };
            rb.Click += (_, _) => SwitchTab(idx);
            Grid.SetColumn(rb, i);
            tabGrid.Children.Add(rb);
            tabButtons[i] = rb;
        }
        tabTrack.Child = tabGrid;
        bodyStack.Children.Add(tabTrack);

        var pageHost = new Grid { MinHeight = 336 };
        foreach (var page in pages)
            pageHost.Children.Add(page);
        SwitchTab(activeTabIndex);
        bodyStack.Children.Add(pageHost);

        bodyStack.Children.Add(BuildFooter());

        var compactBody = BuildCompactPanel();
        compactBody.Visibility = Visibility.Collapsed;

        fullBodyContainer = bodyStack;
        compactBodyContainer = compactBody;
        ambientAuraElement = ambientAura;

        clipGrid.Children.Add(ambientAura);
        clipGrid.Children.Add(prismBar);
        clipGrid.Children.Add(bodyStack);
        clipGrid.Children.Add(compactBody);

        shell.Child = clipGrid;
        return shell;
    }

    private UIElement BuildCompactPanel()
    {
        var stack = new StackPanel { Margin = new Thickness(16, 14, 16, 14) };

        // Draggable compact title bar
        var header = new Grid { Margin = new Thickness(0, 0, 0, 10), Background = Brushes.Transparent, Cursor = Cursors.SizeAll };
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        header.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        header.MouseLeftButtonDown += (_, e) =>
        {
            if (e.ButtonState != MouseButtonState.Pressed) return;
            try
            {
                DragMove();
                savedCompactLeft = Left;
                savedCompactTop = Top;
            }
            catch (InvalidOperationException)
            {
            }
        };

        var titleRow = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        titleRow.Children.Add(new Ellipse
        {
            Width = 7,
            Height = 7,
            Fill = EmeraldBrush,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 8, 0)
        });
        titleRow.Children.Add(new TextBlock
        {
            Text = L("批次定位", "Batch Locator"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center
        });
        Grid.SetColumn(titleRow, 0);

        var headerActions = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        var expandButton = CreateActionButton(L("展开面板", "Expand"), primary: false);
        expandButton.Height = 28;
        expandButton.FontSize = 12;
        expandButton.Padding = new Thickness(10, 0, 10, 0);
        expandButton.Margin = new Thickness(0, 0, 6, 0);
        expandButton.ToolTip = CreatePrismToolTip(null, L("恢复完整的 Revit-Auto 状态面板", "Restore full Revit-Auto status panel"));
        expandButton.Click += (_, _) => ExitCompactMode();
        headerActions.Children.Add(expandButton);

        var miniClose = new Button
        {
            Content = "✕",
            Width = 28,
            Height = 28,
            Foreground = TextMuted,
            FontSize = 12,
            Cursor = Cursors.Hand,
            Template = CloseButtonTemplate.Value,
            ToolTip = CreatePrismToolTip(null, L("关闭", "Close"))
        };
        miniClose.Click += (_, _) => Close();
        headerActions.Children.Add(miniClose);
        Grid.SetColumn(headerActions, 1);

        header.Children.Add(titleRow);
        header.Children.Add(headerActions);
        stack.Children.Add(header);

        // Compact dark batch list
        var listFrame = new Border
        {
            Background = SurfaceDeep,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(6),
            MinHeight = 72
        };
        var listContainer = new Grid();

        compactBatchList = new ListBox
        {
            DisplayMemberPath = "Label",
            MaxHeight = 132,
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Foreground = TextPrimary,
            FontSize = 12.5,
            ItemContainerStyle = DarkListBoxItemStyle.Value,
            Visibility = Visibility.Collapsed
        };
        ScrollViewer.SetHorizontalScrollBarVisibility(compactBatchList, ScrollBarVisibility.Disabled);
        compactBatchList.SelectionChanged += (_, _) =>
        {
            if (syncingBatchSelection || batchList is null) return;
            syncingBatchSelection = true;
            try { batchList.SelectedItem = compactBatchList.SelectedItem; }
            finally { syncingBatchSelection = false; }
        };

        compactBatchEmptyHint = new TextBlock
        {
            Text = L("当前还没有 AI 执行记录", "No AI execution records yet"),
            Foreground = TextMuted,
            FontSize = 12.5,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center
        };

        listContainer.Children.Add(compactBatchList);
        listContainer.Children.Add(compactBatchEmptyHint);
        listFrame.Child = listContainer;
        stack.Children.Add(listFrame);

        // Compact action row
        var actionRow = new Grid { Margin = new Thickness(0, 10, 0, 0) };
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        compactLocateButton = CreateActionButton(L("高亮选中", "Highlight"), primary: true);
        compactLocateButton.Height = 32;
        compactLocateButton.FontSize = 12.5;
        compactLocateButton.Padding = new Thickness(14, 0, 14, 0);
        compactLocateButton.Click += (_, _) => LocateRequested?.Invoke();
        Grid.SetColumn(compactLocateButton, 0);

        compactLocateMessage = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = 12,
            TextWrapping = TextWrapping.Wrap,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(10, 0, 0, 0)
        };
        Grid.SetColumn(compactLocateMessage, 1);

        actionRow.Children.Add(compactLocateButton);
        actionRow.Children.Add(compactLocateMessage);
        stack.Children.Add(actionRow);

        return stack;
    }

    internal void EnterCompactMode()
    {
        if (isCompactMode) return;
        savedFullLeft = Left;
        savedFullTop = Top;
        isCompactMode = true;

        if (fullBodyContainer is not null) fullBodyContainer.Visibility = Visibility.Collapsed;
        if (ambientAuraElement is not null) ambientAuraElement.Visibility = Visibility.Collapsed;
        if (compactBodyContainer is not null) compactBodyContainer.Visibility = Visibility.Visible;

        Width = CompactPanelWidth;
        UpdateLayout();

        if (savedCompactLeft.HasValue && savedCompactTop.HasValue)
        {
            Left = savedCompactLeft.Value;
            Top = savedCompactTop.Value;
        }
        else
        {
            var workArea = SystemParameters.WorkArea;
            Left = Math.Max(workArea.Left + 16, workArea.Right - CompactPanelWidth - 28);
            Top = workArea.Top + 76;
        }
    }

    internal void ExitCompactMode()
    {
        if (!isCompactMode) return;
        savedCompactLeft = Left;
        savedCompactTop = Top;
        isCompactMode = false;

        if (compactBodyContainer is not null) compactBodyContainer.Visibility = Visibility.Collapsed;
        if (ambientAuraElement is not null) ambientAuraElement.Visibility = Visibility.Visible;
        if (fullBodyContainer is not null) fullBodyContainer.Visibility = Visibility.Visible;

        Width = FullPanelWidth;
        UpdateLayout();

        if (savedFullLeft.HasValue && savedFullTop.HasValue)
        {
            Left = savedFullLeft.Value;
            Top = savedFullTop.Value;
        }
    }

    private UIElement BuildOverviewPage()
    {
        var stack = new StackPanel();
        stack.Children.Add(BuildBridgeCard());
        stack.Children.Add(BuildDocumentCard());

        if (snapshot.State == EngineState.Error && !string.IsNullOrWhiteSpace(snapshot.ErrorMessage))
            stack.Children.Add(BuildErrorCard(snapshot.ErrorMessage));

        return stack;
    }

    private UIElement BuildPreferencesCard()
    {
        var card = CreateSectionCard(L("建模与协作设置", "Modeling & Collaboration"));
        var stack = (StackPanel)card.Child;

        // 1. Modeling mode segmented control
        var modeHeader = new Grid { Margin = new Thickness(0, 12, 0, 0) };
        modeHeader.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        modeHeader.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var modeLeft = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        modeLeft.Children.Add(new TextBlock
        {
            Text = L("建模模式", "Modeling Mode"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center
        });
        modeLeft.Children.Add(CreateInfoBadge(
            L("建模模式（节奏与拍板权）", "Modeling Mode (Pace & Sign-off)"),
            L(
                "控制 AI 推进节奏与是否交给你逐项拍板：\n" +
                "· 快速出模：大批量自动推进，最后统一交台账验收。\n" +
                "· 精细建模：遇冲突/错漏先停下交给你核对拍板再落模。\n\n" +
                "与「深化协调」的 4 种组合：\n" +
                "1. 快速出模 + 开启深化协调：全自动商业交付（自主避让/翻弯/套管 + 变更台账）。\n" +
                "2. 精细建模 + 开启深化协调：AI 算好深化避让方案，逐项等你批准后落模。\n" +
                "3. 精细建模 + 关闭深化协调：严格按图审错，不改位，逐项登记图纸问题单。\n" +
                "4. 快速出模 + 关闭深化协调：快速按原图翻模，冲突处留空登记不擅改。",
                "Controls AI pacing and item-by-item sign-off:\n" +
                "· Fast: Batch-executes automatically and delivers a consolidated review log.\n" +
                "· Precision: Pauses on conflicts or gaps for your review before committing.\n\n" +
                "4 combinations with Coordination:\n" +
                "1. Fast + Coordination ON: Full autonomous coordination (offsets/sleeves + change log).\n" +
                "2. Precision + Coordination ON: AI proposes coordination routes and waits for your approval.\n" +
                "3. Precision + Coordination OFF: Strict drawing audit without rerouting; logs RFIs item by item.\n" +
                "4. Fast + Coordination OFF: Rapid as-drawn modeling; skips and logs conflicting segments.")));
        Grid.SetColumn(modeLeft, 0);

        var segmentTrack = new Border
        {
            Background = SurfaceDeep,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(3)
        };
        var segmentGrid = new Grid();
        segmentGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        segmentGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var fast = new RadioButton
        {
            Content = L("快速出模", "Fast"),
            GroupName = "RevitAutoModelingMode",
            Foreground = TextSecondary,
            FontSize = 13.5,
            Padding = new Thickness(14, 6, 14, 6),
            Cursor = Cursors.Hand,
            Template = SegmentedRadioTemplate.Value
        };
        var precise = new RadioButton
        {
            Content = L("精细建模", "Precision"),
            GroupName = "RevitAutoModelingMode",
            Foreground = TextSecondary,
            FontSize = 13.5,
            Padding = new Thickness(14, 6, 14, 6),
            Margin = new Thickness(3, 0, 0, 0),
            Cursor = Cursors.Hand,
            Template = SegmentedRadioTemplate.Value
        };
        Grid.SetColumn(fast, 0);
        Grid.SetColumn(precise, 1);
        segmentGrid.Children.Add(fast);
        segmentGrid.Children.Add(precise);
        segmentTrack.Child = segmentGrid;
        Grid.SetColumn(segmentTrack, 1);

        modeHeader.Children.Add(modeLeft);
        modeHeader.Children.Add(segmentTrack);
        stack.Children.Add(modeHeader);

        var policy = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = 12.5,
            LineHeight = 18,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 8, 0, 0)
        };
        stack.Children.Add(policy);

        var error = new TextBlock
        {
            Foreground = CoralBrush,
            FontSize = 12.5,
            TextWrapping = TextWrapping.Wrap,
            Visibility = Visibility.Collapsed,
            Margin = new Thickness(0, 6, 0, 0)
        };
        stack.Children.Add(error);

        var selectedMode = ModelingModeLocal.Session.Mode;
        var modeDirty = false;
        void UpdateDisplay()
        {
            fast.IsChecked = selectedMode == "fast";
            precise.IsChecked = selectedMode == "precision";
            var modeLabel = StatusViewModel.FormatModelingModeLabel(selectedMode, currentLanguage);
            var modeSummary = StatusViewModel.FormatModelingModeSummary(selectedMode, currentLanguage);
            policy.Text = IsEn
                ? $"Current: {modeLabel} · {modeSummary}"
                : $"当前：{modeLabel} · {modeSummary}";
        }
        fast.Click += (_, _) => { selectedMode = "fast"; modeDirty = true; error.Visibility = Visibility.Collapsed; UpdateDisplay(); };
        precise.Click += (_, _) => { selectedMode = "precision"; modeDirty = true; error.Visibility = Visibility.Collapsed; UpdateDisplay(); };
        modePollTimer?.Stop();
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(300) };
        timer.Tick += (_, _) =>
        {
            if (modeDirty) return;
            var latest = ModelingModeLocal.Session.Mode;
            if (latest == selectedMode) return;
            selectedMode = latest;
            UpdateDisplay();
        };
        modePollTimer = timer;
        Loaded += (_, _) => { if (ReferenceEquals(modePollTimer, timer)) { if (!modeDirty) selectedMode = ModelingModeLocal.Session.Mode; UpdateDisplay(); timer.Start(); } };
        UpdateDisplay();

        // 2. Coordination mode independent toggle row
        stack.Children.Add(CreateRowDivider());
        var (coordRow, saveCoord) = BuildCoordinationRow(error);
        stack.Children.Add(coordRow);

        // 3. Autonomous family creation independent toggle row
        stack.Children.Add(CreateRowDivider());
        var (familyRow, saveFamily) = BuildAutonomousFamilyRow(error);
        stack.Children.Add(familyRow);

        // 4. Stage checkpoint auto-save independent toggle row
        stack.Children.Add(CreateRowDivider());
        var (checkpointRow, saveStageCheckpoint) = BuildStageCheckpointSaveRow(error);
        stack.Children.Add(checkpointRow);

        stack.Children.Add(CreateRowDivider());
        var (modalDialogRows, saveModalDialogs) = BuildModalDialogPolicyRows(error);
        stack.Children.Add(modalDialogRows);

        // 5. Standing execution authorization toggle row
        stack.Children.Add(CreateRowDivider());
        var (approvalRow, saveApproval) = BuildExecutionApprovalRow();
        stack.Children.Add(approvalRow);

        // 6. Hot-reload toggle row
        stack.Children.Add(CreateRowDivider());
        var (hotReloadRow, saveHotReload) = BuildHotReloadRow();
        stack.Children.Add(hotReloadRow);

        savePreferences = () =>
        {
            error.Text = "";
            error.Visibility = Visibility.Collapsed;

            var coordOk = saveCoord();
            if (!coordOk)
            {
                selectTab?.Invoke(1);
                return false;
            }

            var familyOk = saveFamily();
            if (!familyOk)
            {
                selectTab?.Invoke(1);
                return false;
            }

            var checkpointOk = saveStageCheckpoint();
            if (!checkpointOk)
            {
                selectTab?.Invoke(1);
                return false;
            }

            if (!saveModalDialogs())
            {
                selectTab?.Invoke(1);
                return false;
            }

            var modeOk = !modeDirty || ModelingModeLocal.Session.Choose(selectedMode);
            if (!modeOk)
            {
                error.Text = L("未能保存本地建模模式。", "Failed to save local modeling mode.");
                error.Visibility = Visibility.Visible;
                selectTab?.Invoke(1);
                return false;
            }
            modeDirty = false;

            var approvalOk = saveApproval();
            var hotReloadOk = saveHotReload();
            if (!approvalOk || !hotReloadOk)
            {
                selectTab?.Invoke(1);
                return false;
            }
            return true;
        };

        return card;
    }

    private (UIElement Row, Func<bool> Save) BuildCoordinationRow(TextBlock sharedError)
    {
        var runtime = RuntimeFiles.DirectoryPath;
        var initial = ModelingModePreference.Read(runtime);

        var row = new Grid();
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var leftGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        leftGroup.Children.Add(new TextBlock
        {
            Text = L("深化协调", "Coordination"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center
        });
        leftGroup.Children.Add(CreateInfoBadge(
            L("深化协调（改图权限边界）", "Coordination (Rerouting Boundary)"),
            L(
                "控制遇撞梁、撞管、断口错位或错漏时，是否允许 AI 修改原图：\n" +
                "· 关闭（按图建模）：严禁擅自改位/改标高，忠实 CAD 原图，冲突仅登记。\n" +
                "· 开启（深化协调）：授权按工业标准翻弯避让、变扁过梁、水平绕行、加套管与微调标高（严守 0 碰撞、净高 ≥ 2.20 m、不改链接）。\n\n" +
                "与「建模模式」的 4 种组合：\n" +
                "1. 快速出模 + 开启：全自动商业交付并附变更台账。\n" +
                "2. 精细建模 + 开启：AI 先出深化方案，等你拍板后再落模。\n" +
                "3. 精细建模 + 关闭：纯审图挑错，逐项出 RFI 问题单。\n" +
                "4. 快速出模 + 关闭：无争议段快速翻模，冲突段留空登记。",
                "Controls whether AI may adjust original drawing routes when encountering clashes, offsets, or gaps:\n" +
                "· OFF (As Drawn): Strictly follows CAD positions/elevations; conflicts are only logged.\n" +
                "· ON (Coordination): Allows standard vertical offsets, lateral bypasses, sleeves, and elevation tweaks (0 clashes, headroom >= 2.20 m, linked models untouched).\n\n" +
                "4 combinations with Modeling Mode:\n" +
                "1. Fast + ON: Full autonomous coordination with change log.\n" +
                "2. Precision + ON: AI proposes coordination routes for your approval.\n" +
                "3. Precision + OFF: Pure drawing audit with itemized RFIs.\n" +
                "4. Fast + OFF: Rapid as-drawn modeling; conflicting segments logged.")));
        Grid.SetColumn(leftGroup, 0);

        var rightGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        var stateText = new TextBlock
        {
            FontSize = 12.5,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 10, 0)
        };
        var toggle = new CheckBox
        {
            IsChecked = initial.Mode == "coordination",
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            ToolTip = CreatePrismToolTip(null, L("开启或关闭全专业深化协调模式", "Toggle multi-discipline coordination mode"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            var on = toggle.IsChecked == true;
            stateText.Text = on ? L("已开启", "Enabled") : L("按图建模", "As Drawn");
            stateText.Foreground = on ? EmeraldBrush : TextMuted;
        }
        UpdateStateLabel();
        toggle.Checked += (_, _) => { UpdateStateLabel(); sharedError.Visibility = Visibility.Collapsed; };
        toggle.Unchecked += (_, _) => { UpdateStateLabel(); sharedError.Visibility = Visibility.Collapsed; };

        rightGroup.Children.Add(stateText);
        rightGroup.Children.Add(toggle);
        Grid.SetColumn(rightGroup, 1);

        row.Children.Add(leftGroup);
        row.Children.Add(rightGroup);

        bool SaveCoord()
        {
            var mode = toggle.IsChecked == true ? "coordination" : "as_drawn";
            var next = new CoordinationSettings(mode, initial.MinClearanceMm);
            if (next != initial && !ModelingModePreference.Write(runtime, mode, initial.MinClearanceMm))
            {
                sharedError.Text = L("未能保存深化协调设置。", "Failed to save coordination settings.");
                sharedError.Visibility = Visibility.Visible;
                return false;
            }
            initial = next;
            return true;
        }

        return (row, SaveCoord);
    }

    private (UIElement Row, Func<bool> Save) BuildAutonomousFamilyRow(TextBlock sharedError)
    {
        var runtime = RuntimeFiles.DirectoryPath;
        var initial = AutonomousFamilyPreference.Read(runtime);

        var row = new Grid();
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var leftGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        leftGroup.Children.Add(new TextBlock
        {
            Text = L("允许自创缺失族", "Auto-Create Families"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center
        });
        leftGroup.Children.Add(CreateInfoBadge(
            L("允许自创缺失族", "Auto-Create Missing Families"),
            L(
                "项目和本地族库里找不到某个设备或构件族时怎么办：\n· 关闭（默认）：只用现成族库，缺族就跳过登记。\n· 开启：优先用现成族；实在找不到时，允许 AI 按图纸实测尺寸生成带 RA_Gen_ 标记的替代族，方便后期一键替换。",
                "Behavior when a required equipment or component family is missing from the project and local library:\n· OFF (default): Use existing families only; skip and log missing ones.\n· ON: Prefer existing families; when unavailable, allow AI to generate parametric RA_Gen_ placeholder families from drawing dimensions for easy replacement later.")));
        Grid.SetColumn(leftGroup, 0);

        var rightGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        var stateText = new TextBlock
        {
            FontSize = 12.5,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 10, 0)
        };
        var toggle = new CheckBox
        {
            IsChecked = initial,
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            ToolTip = CreatePrismToolTip(null, L("开启或关闭缺失设备与族的自主参数化创建", "Toggle autonomous parametric family creation for missing families"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            var on = toggle.IsChecked == true;
            stateText.Text = on ? L("已开启", "Enabled") : L("已关闭", "Disabled");
            stateText.Foreground = on ? EmeraldBrush : TextMuted;
        }
        UpdateStateLabel();
        toggle.Checked += (_, _) => { UpdateStateLabel(); sharedError.Visibility = Visibility.Collapsed; };
        toggle.Unchecked += (_, _) => { UpdateStateLabel(); sharedError.Visibility = Visibility.Collapsed; };

        rightGroup.Children.Add(stateText);
        rightGroup.Children.Add(toggle);
        Grid.SetColumn(rightGroup, 1);

        row.Children.Add(leftGroup);
        row.Children.Add(rightGroup);

        bool SaveFamily()
        {
            var enable = toggle.IsChecked == true;
            if (enable != initial && !AutonomousFamilyPreference.Write(runtime, enable))
            {
                sharedError.Text = L("未能保存自主造族设置。", "Failed to save autonomous family setting.");
                sharedError.Visibility = Visibility.Visible;
                return false;
            }
            initial = enable;
            return true;
        }

        return (row, SaveFamily);
    }

    private (UIElement Row, Func<bool> Save) BuildStageCheckpointSaveRow(TextBlock sharedError)
    {
        var runtime = RuntimeFiles.DirectoryPath;
        var initial = StageCheckpointSavePreference.Read(runtime, snapshot.DocumentPath);

        var wrapper = new StackPanel();
        var row = new Grid();
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var leftGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        leftGroup.Children.Add(new TextBlock
        {
            Text = L("阶段自动检查点保存", "Stage Checkpoint Save"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center
        });
        leftGroup.Children.Add(CreateInfoBadge(
            L("阶段自动检查点保存", "Stage Checkpoint Auto-Save"),
            L(
                "每阶段通过原生健康门禁后，自动执行「先备份再保存（Backup-Before-Save）」：\n· 关闭（默认）：仅在人工按 Ctrl+S 或明确授权时保存。\n· 开启：快速出模阶段通过门禁（0 原生警告、0 未登记硬碰、无异常删除）后，先拷贝旧 .rvt 到同目录 _checkpoints/ 并校验 SHA-256，再原位执行 Document.Save()，滚动保留最近备份；精细建模仍需本次明确授权。",
                "Automatically runs Backup-Before-Save after a stage passes native health gates:\n· OFF (default): Only save via manual Ctrl+S or explicit per-run authorization.\n· ON: In Fast mode, once a stage passes health gates (0 warnings, 0 unregistered hard clashes, no unexplained deletions), copies the existing .rvt to _checkpoints/ with SHA-256 verification before in-place Document.Save() and prunes old plugin backups; Precision mode still requires explicit authorization.")));
        Grid.SetColumn(leftGroup, 0);

        var rightGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        var stateText = new TextBlock
        {
            FontSize = 12.5,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 10, 0)
        };
        var toggle = new CheckBox
        {
            IsChecked = initial.Enabled,
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            ToolTip = CreatePrismToolTip(null, L("开启或关闭阶段门禁通过后的先备份再保存（Backup-Before-Save）", "Toggle Backup-Before-Save automatic stage checkpoints"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            var on = toggle.IsChecked == true;
            stateText.Text = on ? L("已开启", "Enabled") : L("已关闭", "Disabled");
            stateText.Foreground = on ? EmeraldBrush : TextMuted;
        }
        UpdateStateLabel();
        toggle.Checked += (_, _) => { UpdateStateLabel(); sharedError.Visibility = Visibility.Collapsed; };
        toggle.Unchecked += (_, _) => { UpdateStateLabel(); sharedError.Visibility = Visibility.Collapsed; };

        rightGroup.Children.Add(stateText);
        rightGroup.Children.Add(toggle);
        Grid.SetColumn(rightGroup, 1);

        row.Children.Add(leftGroup);
        row.Children.Add(rightGroup);
        wrapper.Children.Add(row);

        wrapper.Children.Add(new TextBlock
        {
            Text = StatusViewModel.FormatStageCheckpointSummary(initial, currentLanguage),
            Foreground = TextMuted,
            FontSize = 11.5,
            Margin = new Thickness(0, 6, 0, 0),
            TextWrapping = TextWrapping.Wrap
        });

        bool SaveStageCheckpoint()
        {
            var enable = toggle.IsChecked == true;
            if (enable != initial.Enabled && !StageCheckpointSavePreference.Write(runtime, enable, initial.MaxBackups))
            {
                sharedError.Text = L("未能保存阶段检查点保存设置。", "Failed to save stage checkpoint setting.");
                sharedError.Visibility = Visibility.Visible;
                return false;
            }
            initial = initial with { Enabled = enable };
            return true;
        }

        return (wrapper, SaveStageCheckpoint);
    }


    private (UIElement Row, Func<bool> Save) BuildModalDialogPolicyRows(TextBlock sharedError)
    {
        var runtime = RuntimeFiles.DirectoryPath;
        var initial = ModalDialogPolicyPreference.Read(runtime);
        var wrapper = new StackPanel();
        var reminder = AddToggle(L("自动取消保存提醒（永不保存）", "Cancel Save Reminders (Never Save)"),
            L("只取消已识别的保存提醒。不会保存模型；测试副本生命周期租约期间不自动关闭任何弹窗。",
              "Cancels only recognized save reminders. Never saves models or dismisses dialogs during a test-copy lifecycle lease."),
            initial.ConfiguredAutoCloseSaveReminder, initial.AllDisabledByEnvironment || initial.SaveReminderDisabledByEnvironment);
        wrapper.Children.Add(CreateRowDivider());
        var toolFailure = AddToggle(L("自动关闭外部工具失败通知", "Dismiss External Tool Failure Notices"),
            L("仅关闭已识别的失败通知。不确认未知错误，也不继续失败的操作。",
              "Dismisses only recognized failure notices. It does not acknowledge unknown errors or continue failed operations."),
            initial.ConfiguredAutoCloseExternalToolFailure, initial.AllDisabledByEnvironment || initial.ExternalToolFailureDisabledByEnvironment);

        if (initial.ConfigStatus == "invalid_fail_closed")
            wrapper.Children.Add(new TextBlock
            {
                Text = L("本地策略无效，两项自动关闭均已停用。", "Invalid local policy. Both automatic dismissals are disabled."),
                Foreground = TextMuted, FontSize = 11.5, TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 6, 0, 0)
            });

        CheckBox AddToggle(string title, string description, bool enabled, bool environmentDisabled)
        {
            var row = new Grid();
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            var label = new TextBlock { Text = title, Foreground = TextPrimary, FontSize = 14,
                FontWeight = FontWeights.Medium, TextWrapping = TextWrapping.Wrap, VerticalAlignment = VerticalAlignment.Center };
            ToolTipService.SetToolTip(label, description);
            var toggle = new CheckBox
            {
                IsChecked = enabled && !environmentDisabled, IsEnabled = !environmentDisabled, Cursor = Cursors.Hand,
                Template = ToggleSwitchTemplate.Value, VerticalAlignment = VerticalAlignment.Center,
                ToolTip = CreatePrismToolTip(null, environmentDisabled
                    ? L("此项被环境变量强制禁用。", "Disabled by the environment.") : description)
            };
            System.Windows.Automation.AutomationProperties.SetName(toggle, title);
            ToolTipService.SetShowOnDisabled(toggle, true);
            Grid.SetColumn(toggle, 1);
            row.Children.Add(label);
            row.Children.Add(toggle);
            wrapper.Children.Add(row);
            if (environmentDisabled)
                wrapper.Children.Add(new TextBlock { Text = L("被环境变量禁用", "Disabled by environment"),
                    Foreground = TextMuted, FontSize = 11.5 });
            return toggle;
        }

        bool Save()
        {
            var a = reminder.IsEnabled ? reminder.IsChecked == true : initial.ConfiguredAutoCloseSaveReminder;
            var b = toolFailure.IsEnabled ? toolFailure.IsChecked == true : initial.ConfiguredAutoCloseExternalToolFailure;
            var aChanged = a != initial.ConfiguredAutoCloseSaveReminder;
            var bChanged = b != initial.ConfiguredAutoCloseExternalToolFailure;
            if (!aChanged && !bChanged) return true;
            var latest = ModalDialogPolicyPreference.Read(runtime);
            if (!ModalDialogPolicyPreference.Write(runtime, aChanged ? a : latest.ConfiguredAutoCloseSaveReminder,
                    bChanged ? b : latest.ConfiguredAutoCloseExternalToolFailure))
            {
                sharedError.Text = L("未能保存弹窗策略。", "Failed to save the modal dialog policy.");
                sharedError.Visibility = Visibility.Visible;
                return false;
            }
            initial = ModalDialogPolicyPreference.Read(runtime);
            reminder.IsChecked = reminder.IsEnabled && initial.ConfiguredAutoCloseSaveReminder;
            toolFailure.IsChecked = toolFailure.IsEnabled && initial.ConfiguredAutoCloseExternalToolFailure;
            return true;
        }

        return (wrapper, Save);
    }


    private static Border CreateRowDivider() => new()
    {
        Height = 1,
        Background = BorderCard,
        Margin = new Thickness(0, 12, 0, 12)
    };

    private static Border CreateInfoBadge(string title, string body)
    {
        var infoIcon = new TextBlock
        {
            Text = "ⓘ",
            FontSize = 13.5,
            Foreground = AccentBrush,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, -0.5, 0, 0)
        };
        var infoBadge = new Border
        {
            Width = 22,
            Height = 22,
            CornerRadius = new CornerRadius(999),
            Background = SurfaceInfoBadge,
            BorderBrush = BorderAccent,
            BorderThickness = new Thickness(1),
            Margin = new Thickness(8, 0, 0, 0),
            VerticalAlignment = VerticalAlignment.Center,
            Cursor = Cursors.Help,
            Focusable = true,
            Child = infoIcon,
            ToolTip = CreatePrismToolTip(title, body)
        };
        ToolTipService.SetInitialShowDelay(infoBadge, 0);
        ToolTipService.SetBetweenShowDelay(infoBadge, 0);
        ToolTipService.SetShowDuration(infoBadge, 20000);
        ToolTipService.SetPlacement(infoBadge, PlacementMode.Top);
        ToolTipService.SetVerticalOffset(infoBadge, -6);
        ToolTipService.SetShowsToolTipOnKeyboardFocus(infoBadge, true);
        infoBadge.MouseEnter += (_, _) => infoBadge.Background = SurfaceInfoBadgeHover;
        infoBadge.MouseLeave += (_, _) => infoBadge.Background = SurfaceInfoBadge;
        return infoBadge;
    }

    private (UIElement Row, Func<bool> Save) BuildExecutionApprovalRow()
    {
        var stack = new StackPanel();
        var row = new Grid();
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var initial = ExecutionAuthorizationPreference.Read(RuntimeFiles.DirectoryPath);

        var leftGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        leftGroup.Children.Add(new TextBlock
        {
            Text = L("免逐次批准", "Auto-Approve Plans"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center
        });
        leftGroup.Children.Add(CreateInfoBadge(
            L("免逐次批准", "Standing Execution Authorization"),
            L(
                "AI 准备往模型里写构件时，要不要每一步都等你回复「批准」：\n· 关闭（默认）：每次修改前先发计划，等你确认再执行。\n· 开启：本机项目由 AI 自检通过后直接执行（依然不自动保存或重启 Revit；高危删改仍会询问）。切换后需重启一次 AI 客户端生效。",
                "Controls whether AI waits for your manual approval before each model write:\n· OFF (default): Sends a plan first and waits for confirmation before executing.\n· ON: Executes local project plans automatically after self-checks pass (never auto-saves or restarts Revit; high-risk deletions still require confirmation). Reload your AI client MCP to take effect.")));
        Grid.SetColumn(leftGroup, 0);

        var rightGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        var stateText = new TextBlock
        {
            FontSize = 12.5,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 10, 0)
        };
        var toggle = new CheckBox
        {
            IsEnabled = initial.CanToggle,
            IsChecked = initial.Enabled,
            Cursor = initial.CanToggle ? Cursors.Hand : Cursors.Arrow,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            ToolTip = CreatePrismToolTip(null, initial.CanToggle
                ? L("开启或关闭本机 .rvt 长期免逐次批准（切换后需重载 MCP）", "Toggle standing local .rvt auto-approval (requires MCP reload)")
                : initial.Reason ?? L("当前授权配置不可通过面板切换", "Current authorization config cannot be toggled from this panel"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        var message = new TextBlock
        {
            Foreground = initial.CanToggle ? TextMuted : CoralBrush,
            FontSize = 12.5,
            LineHeight = 18,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 6, 0, 0),
            Visibility = initial.CanToggle ? Visibility.Collapsed : Visibility.Visible,
            Text = initial.CanToggle ? "" : (initial.Reason ?? "")
        };

        var approvalDirty = false;
        void UpdateStateLabel()
        {
            if (initial.Kind == ExecutionAuthorizationStatusKind.Revoked)
            {
                stateText.Text = L("已被撤销", "Revoked");
                stateText.Foreground = CoralBrush;
                return;
            }
            if (initial.Kind == ExecutionAuthorizationStatusKind.Invalid)
            {
                stateText.Text = L("配置异常", "Invalid Config");
                stateText.Foreground = CoralBrush;
                return;
            }
            var on = toggle.IsChecked == true;
            if (!on)
            {
                stateText.Text = L("每次询问", "Ask Each Time");
                stateText.Foreground = TextMuted;
            }
            else if (initial.DocumentScope == "listed-documents" && initial.AllowedDocumentCount > 0)
            {
                stateText.Text = IsEn
                    ? $"Enabled ({initial.AllowedDocumentCount} {(initial.AllowedDocumentCount == 1 ? "file" : "files")})"
                    : $"已开启（{initial.AllowedDocumentCount} 个文件）";
                stateText.Foreground = EmeraldBrush;
            }
            else
            {
                stateText.Text = L("已开启", "Enabled");
                stateText.Foreground = EmeraldBrush;
            }
        }
        UpdateStateLabel();

        void OnToggleChanged()
        {
            approvalDirty = (toggle.IsChecked == true) != initial.Enabled;
            UpdateStateLabel();
            if (approvalDirty)
            {
                message.Text = L(
                    "点击「确认」保存后，请重载一次 AI 客户端 MCP 生效（无需重启 Revit）。",
                    "After clicking Confirm to save, reload your AI client MCP to apply (no Revit restart needed).");
                message.Foreground = AmberBrush;
                message.Visibility = Visibility.Visible;
            }
            else if (initial.CanToggle)
            {
                message.Text = "";
                message.Visibility = Visibility.Collapsed;
            }
        }
        toggle.Checked += (_, _) => OnToggleChanged();
        toggle.Unchecked += (_, _) => OnToggleChanged();

        rightGroup.Children.Add(stateText);
        rightGroup.Children.Add(toggle);
        Grid.SetColumn(rightGroup, 1);

        row.Children.Add(leftGroup);
        row.Children.Add(rightGroup);
        stack.Children.Add(row);
        stack.Children.Add(message);

        bool SaveApproval()
        {
            if (!initial.CanToggle || !approvalDirty) return true;
            var saved = ExecutionAuthorizationPreference.Write(
                RuntimeFiles.DirectoryPath,
                RuntimeFiles.Root,
                toggle.IsChecked == true,
                out var writeError);
            if (!saved)
            {
                message.Text = writeError ?? L("未能保存本地免逐次批准设置。", "Failed to save local auto-approval setting.");
                message.Foreground = CoralBrush;
                message.Visibility = Visibility.Visible;
                return false;
            }
            approvalDirty = false;
            return true;
        }

        return (stack, SaveApproval);
    }

    private (UIElement Row, Func<bool> Save) BuildHotReloadRow()
    {
        var stack = new StackPanel();
        var row = new Grid();
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        row.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var available = HotReloadPreference.HostAvailable;
        var initialChecked = available && HotReloadPreference.Read(RuntimeFiles.DirectoryPath);

        var leftGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        leftGroup.Children.Add(new TextBlock
        {
            Text = L("热重载", "Hot Reload"),
            Foreground = TextPrimary,
            FontSize = 14,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center
        });

        leftGroup.Children.Add(CreateInfoBadge(
            L("热重载", "Hot Reload"),
            L(
                "允许 AI 在建模过程中自动修复并刷新插件，无需重启 Revit。如果觉得好用，欢迎去 GitHub 支持或提交改进！",
                "Allows AI to patch and refresh the add-in without restarting Revit. If you find it helpful, feel free to star or contribute on GitHub!")));
        Grid.SetColumn(leftGroup, 0);

        var rightGroup = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Center
        };
        var stateText = new TextBlock
        {
            FontSize = 12.5,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, 10, 0)
        };
        var toggle = new CheckBox
        {
            IsEnabled = available,
            IsChecked = initialChecked,
            Cursor = available ? Cursors.Hand : Cursors.Arrow,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            ToolTip = CreatePrismToolTip(null, available
                ? L("开启或关闭 Agent 热重载", "Toggle Agent hot reload")
                : L("当前为标准宿主，未启用热重载", "Standard host active; hot reload unavailable"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            if (!available)
            {
                stateText.Text = L("未启用宿主", "Host Inactive");
                stateText.Foreground = TextMuted;
                return;
            }
            var on = toggle.IsChecked == true;
            stateText.Text = on ? L("已开启", "Enabled") : L("已关闭", "Disabled");
            stateText.Foreground = on ? EmeraldBrush : TextMuted;
        }
        UpdateStateLabel();

        rightGroup.Children.Add(stateText);
        rightGroup.Children.Add(toggle);
        Grid.SetColumn(rightGroup, 1);

        row.Children.Add(leftGroup);
        row.Children.Add(rightGroup);
        stack.Children.Add(row);

        var message = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = 12.5,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 6, 0, 0),
            Visibility = available ? Visibility.Collapsed : Visibility.Visible,
            Text = available ? "" : L("当前使用标准宿主；热重载需要安装热开发宿主。", "Running under the standard host; hot reload requires the hot-dev host.")
        };
        var hotReloadDirty = false;
        toggle.Checked += (_, _) => { hotReloadDirty = true; UpdateStateLabel(); };
        toggle.Unchecked += (_, _) => { hotReloadDirty = true; UpdateStateLabel(); };
        stack.Children.Add(message);

        bool SaveHotReload()
        {
            if (!available || !hotReloadDirty) return true;
            var saved = HotReloadPreference.Write(RuntimeFiles.DirectoryPath, toggle.IsChecked == true);
            message.Text = saved ? "" : L("未能保存本地热重载设置。", "Failed to save local hot-reload setting.");
            message.Foreground = saved ? TextMuted : CoralBrush;
            message.Visibility = saved ? Visibility.Collapsed : Visibility.Visible;
            if (saved) hotReloadDirty = false;
            return saved;
        }

        return (stack, SaveHotReload);
    }

    private UIElement BuildHeader()
    {
        var headerGrid = new Grid
        {
            Margin = new Thickness(0, 2, 0, 18),
            Background = Brushes.Transparent,
            Cursor = Cursors.SizeAll
        };
        headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        headerGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        headerGrid.MouseLeftButtonDown += (_, e) =>
        {
            if (e.ButtonState == MouseButtonState.Pressed)
                DragMove();
        };

        var avatarFrame = new Border
        {
            Width = 64,
            Height = 64,
            CornerRadius = new CornerRadius(15),
            Background = FreezeBrush(Tonal0),
            BorderBrush = FreezeBrush(Color.FromArgb(0x55, PrismSky.R, PrismSky.G, PrismSky.B)),
            BorderThickness = new Thickness(1),
            Margin = new Thickness(0, 0, 16, 0),
            VerticalAlignment = VerticalAlignment.Center
        };

        var iconSource = PluginIconLoader.LoadEmbeddedIcon("revit-auto-icon-128.png");
        if (iconSource is not null)
        {
            var img = new Image
            {
                Source = iconSource,
                Stretch = Stretch.UniformToFill,
                Margin = new Thickness(1)
            };
            RenderOptions.SetBitmapScalingMode(img, BitmapScalingMode.HighQuality);
            avatarFrame.Child = img;
        }
        else
        {
            avatarFrame.Child = new TextBlock
            {
                Text = "R",
                FontSize = 26,
                FontWeight = FontWeights.Bold,
                Foreground = AccentBrush,
                HorizontalAlignment = HorizontalAlignment.Center,
                VerticalAlignment = VerticalAlignment.Center
            };
        }
        Grid.SetColumn(avatarFrame, 0);

        var titleStack = new StackPanel { VerticalAlignment = VerticalAlignment.Center };

        var titleRow = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        titleRow.Children.Add(new TextBlock
        {
            Text = "Revit-Auto",
            FontSize = 22,
            FontWeight = FontWeights.SemiBold,
            Foreground = TextPrimary,
            VerticalAlignment = VerticalAlignment.Center
        });
        titleRow.Children.Add(CreatePill($"v{snapshot.Version}", SurfacePill, TextMuted, isMono: true, leftMargin: 10));
        titleRow.Children.Add(CreateUpdateButton());
        titleStack.Children.Add(titleRow);

        var statusRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Margin = new Thickness(0, 7, 0, 0),
            VerticalAlignment = VerticalAlignment.Center
        };
        statusRow.Children.Add(CreateStatusBadge(snapshot.State, snapshot.GetStateLabel(currentLanguage)));
        statusRow.Children.Add(new TextBlock
        {
            Text = $"Revit {snapshot.RevitVersion} · {L("本地桥接", "Local Bridge")}",
            FontSize = 14,
            Foreground = TextMuted,
            Margin = new Thickness(10, 0, 0, 0),
            VerticalAlignment = VerticalAlignment.Center
        });
        titleStack.Children.Add(statusRow);
        Grid.SetColumn(titleStack, 1);

        var rightControls = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            VerticalAlignment = VerticalAlignment.Top
        };
        rightControls.Children.Add(CreateLanguageToggle());
        rightControls.Children.Add(CreateIconCloseButton());
        Grid.SetColumn(rightControls, 2);

        headerGrid.Children.Add(avatarFrame);
        headerGrid.Children.Add(titleStack);
        headerGrid.Children.Add(rightControls);
        return headerGrid;
    }

    private UIElement CreateLanguageToggle()
    {
        var track = new Border
        {
            Background = SurfaceDeep,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(9),
            Padding = new Thickness(2.5),
            Margin = new Thickness(0, 3, 8, 0),
            VerticalAlignment = VerticalAlignment.Top,
            ToolTip = CreatePrismToolTip(
                L("界面语言", "Interface Language"),
                L("切换中英文界面（立即生效并自动记住）", "Switch between Chinese and English (applies immediately and is saved)"))
        };
        ToolTipService.SetInitialShowDelay(track, 0);

        var grid = new Grid();
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var zhBtn = new RadioButton
        {
            Content = "中",
            GroupName = "RevitAutoUiLanguage",
            IsChecked = !IsEn,
            Foreground = TextSecondary,
            FontSize = 12,
            Padding = new Thickness(8, 3, 8, 3),
            Cursor = Cursors.Hand,
            Template = SegmentedRadioTemplate.Value
        };
        var enBtn = new RadioButton
        {
            Content = "EN",
            GroupName = "RevitAutoUiLanguage",
            IsChecked = IsEn,
            Foreground = TextSecondary,
            FontSize = 12,
            Padding = new Thickness(8, 3, 8, 3),
            Margin = new Thickness(2, 0, 0, 0),
            Cursor = Cursors.Hand,
            Template = SegmentedRadioTemplate.Value
        };

        zhBtn.Click += (_, _) => SwitchLanguage(UiLanguage.ZhCn);
        enBtn.Click += (_, _) => SwitchLanguage(UiLanguage.EnUs);

        Grid.SetColumn(zhBtn, 0);
        Grid.SetColumn(enBtn, 1);
        grid.Children.Add(zhBtn);
        grid.Children.Add(enBtn);
        track.Child = grid;
        return track;
    }

    private Button CreateUpdateButton()
    {
        var btn = new Button
        {
            Margin = new Thickness(8, 0, 0, 0),
            Padding = new Thickness(10, 3, 10, 3),
            FontFamily = SansFont,
            FontSize = 12.5,
            VerticalAlignment = VerticalAlignment.Center,
            Cursor = Cursors.Hand
        };
        ToolTipService.SetInitialShowDelay(btn, 0);
        ToolTipService.SetShowDuration(btn, 25000);
        btn.Click += OnUpdateButtonClick;
        updateButton = btn;
        ApplyUpdateButtonState(UpdateButtonState.Idle);
        return btn;
    }

    private void ApplyUpdateButtonState(UpdateButtonState state, string? detail = null)
    {
        updateState = state;
        lastUpdateDetail = detail;
        if (updateButton is null) return;

        updateResetTimer?.Stop();

        switch (state)
        {
            case UpdateButtonState.Idle:
                updateButton.Content = L("检查更新", "Check Updates");
                updateButton.Template = UpdatePillLightTemplate.Value;
                updateButton.Foreground = UpdatePillLightText;
                updateButton.FontWeight = FontWeights.Medium;
                updateButton.IsEnabled = true;
                updateButton.Opacity = 1.0;
                updateButton.Cursor = Cursors.Hand;
                updateButton.ToolTip = CreatePrismToolTip(
                    L("检查 GitHub 最新版本", "Check Latest GitHub Release"),
                    L(
                        $"查询 {GitHubUpdateRules.Repository} 最新发布版；如可用支持一键热重载更新。",
                        $"Checks the latest release in {GitHubUpdateRules.Repository}; supports one-click hot reload when available."));
                break;

            case UpdateButtonState.Checking:
                updateButton.Content = L("正在检查…", "Checking…");
                updateButton.Template = UpdatePillLightTemplate.Value;
                updateButton.Foreground = UpdatePillLightText;
                updateButton.FontWeight = FontWeights.Normal;
                updateButton.IsEnabled = false;
                updateButton.Opacity = 0.55;
                updateButton.Cursor = Cursors.Arrow;
                updateButton.ToolTip = CreatePrismToolTip(
                    L("正在检查更新", "Checking for Updates"),
                    L("正在连接 GitHub Releases API…", "Contacting GitHub Releases API…"));
                break;

            case UpdateButtonState.UpToDate:
                updateButton.Content = L("✓ 已是最新版", "✓ Up to date");
                updateButton.Template = UpdatePillSuccessTemplate.Value;
                updateButton.Foreground = EmeraldBrush;
                updateButton.FontWeight = FontWeights.Medium;
                updateButton.IsEnabled = true;
                updateButton.Opacity = 1.0;
                updateButton.Cursor = Cursors.Hand;
                updateButton.ToolTip = CreatePrismToolTip(
                    L("已是最新版", "Up to Date"),
                    L(
                        $"当前版本 v{snapshot.Version} 已与 GitHub 最新正式版一致（点击可再次检查）。",
                        $"Current version v{snapshot.Version} matches the latest GitHub release (click to re-check)."));
                ScheduleUpdateButtonReset(TimeSpan.FromSeconds(5));
                break;

            case UpdateButtonState.HotUpdateReady:
                var ver = latestRelease?.LatestVersion ?? L("新版", "new");
                updateButton.Content = IsEn ? $"Hot Update v{ver}" : $"热重载更新 v{ver}";
                updateButton.Template = UpdatePillPrimaryTemplate.Value;
                updateButton.Foreground = Brushes.White;
                updateButton.FontWeight = FontWeights.SemiBold;
                updateButton.IsEnabled = true;
                updateButton.Opacity = 1.0;
                updateButton.Cursor = Cursors.Hand;
                var hotTip = IsEn
                    ? $"New release v{ver} detected (current v{snapshot.Version}).\n" +
                      "Click to download the matching Revit build from GitHub, verify SHA-256, and hot reload without restarting Revit.\n" +
                      "Note: If MCP tool schemas changed, restart your AI client separately."
                    : $"检测到新版本 v{ver}（当前 v{snapshot.Version}）。\n" +
                      "点击后自动从 GitHub 下载对应 Revit 版本的组件、校验 SHA-256 并热重载，无需重启 Revit。\n" +
                      "注：若新版本含 MCP 工具定义变更，请另行重启 AI 客户端。";
                if (!string.IsNullOrWhiteSpace(latestRelease?.Summary))
                    hotTip = $"{latestRelease.Summary}\n{hotTip}";
                updateButton.ToolTip = CreatePrismToolTip(
                    IsEn ? $"New Release v{ver}" : $"发现新版本 v{ver}",
                    hotTip);
                break;

            case UpdateButtonState.ExternalReleaseReady:
                var extVer = latestRelease?.LatestVersion ?? L("新版", "new");
                updateButton.Content = IsEn ? $"New v{extVer} ↗" : $"新版 v{extVer} ↗";
                updateButton.Template = UpdatePillWarningTemplate.Value;
                updateButton.Foreground = AmberBrush;
                updateButton.FontWeight = FontWeights.Medium;
                updateButton.IsEnabled = true;
                updateButton.Opacity = 1.0;
                updateButton.Cursor = Cursors.Hand;
                var reason = detail ?? L(
                    "当前环境未启用热重载，或该版本未附带预编译热更包。",
                    "Hot reload is not enabled in this environment, or this release has no prebuilt hot-update package.");
                updateButton.ToolTip = CreatePrismToolTip(
                    IsEn ? $"New Release v{extVer}" : $"发现新版本 v{extVer}",
                    $"{reason}\n{L("点击在浏览器中打开 GitHub Release 页面。", "Click to open the GitHub Release page in your browser.")}");
                break;

            case UpdateButtonState.Updating:
                var stageDisplay = detail is null
                    ? L("正在热更…", "Updating…")
                    : StatusViewModel.TranslateUpdateStage(detail, currentLanguage);
                updateButton.Content = stageDisplay;
                updateButton.Template = UpdatePillLightTemplate.Value;
                updateButton.Foreground = UpdatePillLightText;
                updateButton.FontWeight = FontWeights.Normal;
                updateButton.IsEnabled = false;
                updateButton.Opacity = 0.55;
                updateButton.Cursor = Cursors.Arrow;
                updateButton.ToolTip = CreatePrismToolTip(
                    L("正在热重载更新", "Applying Hot Update"),
                    detail is null ? L("正在下载并校验更新组件…", "Downloading and verifying update package…") : stageDisplay);
                break;

            case UpdateButtonState.Triggered:
                updateButton.Content = L("✓ 已触发热更", "✓ Reload Triggered");
                updateButton.Template = UpdatePillSuccessTemplate.Value;
                updateButton.Foreground = EmeraldBrush;
                updateButton.FontWeight = FontWeights.Medium;
                updateButton.IsEnabled = false;
                updateButton.Opacity = 0.92;
                updateButton.Cursor = Cursors.Arrow;
                updateButton.ToolTip = CreatePrismToolTip(
                    L("热重载已触发", "Hot Reload Triggered"),
                    L(
                        $"v{latestRelease?.LatestVersion} 已下载校验并写入热更目录，将在下一次 Revit 空闲周期（1~2 秒）自动生效。\n" +
                        "关闭并重新打开此面板即可看到新版本号；若含 MCP 变更请重启 AI 客户端。",
                        $"v{latestRelease?.LatestVersion} has been verified and staged. It will load on the next Revit idle cycle (1–2 s).\n" +
                        "Reopen this panel to see the updated version; restart your AI client if MCP tools changed."));
                break;

            case UpdateButtonState.Error:
                updateButton.Content = L("检查失败 · 重试", "Failed · Retry");
                updateButton.Template = UpdatePillErrorTemplate.Value;
                updateButton.Foreground = CoralBrush;
                updateButton.FontWeight = FontWeights.Normal;
                updateButton.IsEnabled = true;
                updateButton.Opacity = 1.0;
                updateButton.Cursor = Cursors.Hand;
                updateButton.ToolTip = CreatePrismToolTip(
                    L("更新操作未完成", "Update Incomplete"),
                    $"{detail ?? L("请检查网络连接后重试。", "Please check your network connection and retry.")}\n{L("点击重新检查更新。", "Click to check again.")}");
                break;
        }
    }

    private void ScheduleUpdateButtonReset(TimeSpan delay)
    {
        updateResetTimer ??= new DispatcherTimer();
        updateResetTimer.Stop();
        updateResetTimer.Interval = delay;
        updateResetTimer.Tick -= OnUpdateResetTimerTick;
        updateResetTimer.Tick += OnUpdateResetTimerTick;
        updateResetTimer.Start();
    }

    private void OnUpdateResetTimerTick(object? sender, EventArgs e)
    {
        updateResetTimer?.Stop();
        if (updateState == UpdateButtonState.UpToDate)
            ApplyUpdateButtonState(UpdateButtonState.Idle);
    }

    private async void OnUpdateButtonClick(object sender, RoutedEventArgs e)
    {
        if (updateState is UpdateButtonState.Checking or UpdateButtonState.Updating or UpdateButtonState.Triggered)
            return;

        if (updateState == UpdateButtonState.ExternalReleaseReady && latestRelease is not null)
        {
            OpenExternalUrl(latestRelease.ReleaseUrl);
            return;
        }

        if (updateState == UpdateButtonState.HotUpdateReady && latestRelease is not null)
        {
            await RunHotUpdateAsync(latestRelease);
            return;
        }

        await RunUpdateCheckAsync();
    }

    private async Task RunUpdateCheckAsync()
    {
        ResetUpdateCts();
        var ct = updateCts!.Token;
        ApplyUpdateButtonState(UpdateButtonState.Checking);

        try
        {
            var result = await GitHubUpdateService.CheckLatestAsync(snapshot.Version, snapshot.RevitVersion, ct);
            if (ct.IsCancellationRequested || !IsLoaded) return;

            latestRelease = result;
            if (!result.UpdateAvailable)
            {
                ApplyUpdateButtonState(UpdateButtonState.UpToDate);
                return;
            }

            var hostReady = HotReloadPreference.HostAvailable && HotReloadPreference.Read(RuntimeFiles.DirectoryPath);
            if (hostReady && result.CoreDllAsset is not null)
            {
                ApplyUpdateButtonState(UpdateButtonState.HotUpdateReady);
            }
            else
            {
                var reason = !HotReloadPreference.HostAvailable
                    ? L("当前未通过热重载宿主启动，无法直接热更。", "Not launched via the hot-reload host; direct hot update is unavailable.")
                    : !HotReloadPreference.Read(RuntimeFiles.DirectoryPath)
                        ? L("「设置」中的热重载开关已关闭，开启后可一键热更。", "Hot Reload is turned off in Settings; enable it for one-click hot updates.")
                        : L(
                            $"v{result.LatestVersion} 尚未附带 Revit {GitHubUpdateRules.NormalizeRevitYear(snapshot.RevitVersion)} 预编译热更包。",
                            $"v{result.LatestVersion} does not include a prebuilt hot-update package for Revit {GitHubUpdateRules.NormalizeRevitYear(snapshot.RevitVersion)}.");
                ApplyUpdateButtonState(UpdateButtonState.ExternalReleaseReady, reason);
            }
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            if (!IsLoaded) return;
            Log.Write($"[HotUpdate] check failed: {ex.Message}");
            ApplyUpdateButtonState(UpdateButtonState.Error, ex.Message);
        }
    }

    private async Task RunHotUpdateAsync(ReleaseCheckResult release)
    {
        ResetUpdateCts();
        var ct = updateCts!.Token;
        ApplyUpdateButtonState(UpdateButtonState.Updating, L("正在热更…", "Updating…"));

        try
        {
            await GitHubUpdateService.DownloadAndTriggerHotReloadAsync(
                release,
                RuntimeFiles.Root,
                RuntimeFiles.DirectoryPath,
                snapshot.RevitVersion,
                stage => Dispatcher.BeginInvoke(new Action(() =>
                {
                    if (IsLoaded && updateState == UpdateButtonState.Updating)
                        ApplyUpdateButtonState(UpdateButtonState.Updating, stage);
                })),
                ct);

            if (ct.IsCancellationRequested || !IsLoaded) return;
            ApplyUpdateButtonState(UpdateButtonState.Triggered);
        }
        catch (OperationCanceledException) { }
        catch (Exception ex)
        {
            if (!IsLoaded) return;
            Log.Write($"[HotUpdate] apply failed: {ex.Message}");
            ApplyUpdateButtonState(UpdateButtonState.Error, ex.Message);
        }
    }

    private void ResetUpdateCts()
    {
        try { updateCts?.Cancel(); } catch { }
        updateCts?.Dispose();
        updateCts = new CancellationTokenSource();
    }

    private static void OpenExternalUrl(string url)
    {
        if (!GitHubUpdateRules.IsAllowedGitHubUrl(url)) return;
        try
        {
            Process.Start(new ProcessStartInfo(url) { UseShellExecute = true });
        }
        catch (Exception ex)
        {
            Log.Write($"[HotUpdate] open url failed: {ex.Message}");
        }
    }

    private UIElement BuildBridgeCard()
    {
        var card = CreateSectionCard(L("桥接服务", "Bridge Service"));
        var grid = new Grid { Margin = new Thickness(0, 12, 0, 0) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

        AddMetricCell(grid, 0, 0, L("监听地址", "Endpoint"), snapshot.GetEndpointDisplay(currentLanguage), AccentBrush, isMono: true);
        AddMetricCell(grid, 0, 1, L("构建版本", "Build"), snapshot.VersionDisplay, TextSecondary, isMono: true);
        AddMetricCell(grid, 1, 0, L("通信协议", "Protocol"), snapshot.Protocol, TextSecondary, isMono: true, topMargin: 12);
        AddMetricCell(grid, 1, 1, L("宿主进程", "Host Process"), $"PID {snapshot.ProcessId}", TextMuted, isMono: true, topMargin: 12);
        bridgeHealthValueText = AddMetricCell(grid, 2, 0, L("运行统计", "Runtime Stats"), L("暂无请求", "No requests yet"), TextMuted, isMono: true, topMargin: 12, wrap: true);
        hotReloadReadyValueText = AddMetricCell(grid, 2, 1, L("热重载", "Hot Reload"), L("未由热重载宿主启动", "Not launched by hot-reload host"), TextMuted, isMono: false, topMargin: 12);

        RefreshBridgeHealth();
        ((StackPanel)card.Child).Children.Add(grid);
        return card;
    }

    private void RefreshBridgeHealth()
    {
        var health = TcpCommandServer.Health.Snapshot();
        if (bridgeHealthValueText is not null)
        {
            bridgeHealthValueText.Text = StatusViewModel.FormatBridgeHealthMetrics(health, currentLanguage);
            bridgeHealthValueText.Foreground = health.Completed <= 0
                ? TextMuted
                : health.RecentFailures > 0 ? AmberBrush : TextSecondary;
            bridgeHealthValueText.ToolTip = CreatePrismToolTip(
                L("桥接运行统计", "Bridge Runtime Stats"),
                StatusViewModel.FormatBridgeHealthTooltip(health, currentLanguage));
        }

        if (hotReloadReadyValueText is not null)
        {
            var hostAvailable = HotReloadPreference.HostAvailable;
            var enabled = HotReloadPreference.Read(snapshot.RuntimeDirectory);
            var ready = hostAvailable && enabled;
            hotReloadReadyValueText.Text = StatusViewModel.FormatHotReloadReadiness(hostAvailable, enabled, currentLanguage);
            hotReloadReadyValueText.Foreground = ready ? EmeraldBrush : TextMuted;
        }
    }

    private UIElement BuildDocumentCard()
    {
        var card = CreateSectionCard(L("当前工作区", "Workspace"), topMargin: 12);
        var stack = (StackPanel)card.Child;

        var docRow = new Grid { Margin = new Thickness(0, 10, 0, 0) };
        docRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        docRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var docDisplay = snapshot.GetDocumentDisplay(currentLanguage);
        var docInfo = new StackPanel();
        docInfo.Children.Add(new TextBlock
        {
            Text = L("活动文档", "Active Document"),
            FontSize = 13.5,
            Foreground = TextMuted
        });
        docInfo.Children.Add(new TextBlock
        {
            Text = docDisplay,
            FontSize = 17,
            FontWeight = FontWeights.Medium,
            Foreground = snapshot.DocumentTitle is null ? TextMuted : TextPrimary,
            TextTrimming = TextTrimming.CharacterEllipsis,
            ToolTip = docDisplay,
            Margin = new Thickness(0, 3, 10, 0)
        });
        Grid.SetColumn(docInfo, 0);
        docRow.Children.Add(docInfo);

        if (snapshot.DocumentTitle is not null)
        {
            var badgeStack = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Bottom
            };
            if (snapshot.DocumentRevision is long rev)
                badgeStack.Children.Add(CreatePill($"Rev #{rev}", SurfacePill, TextMuted, isMono: true));

            if (snapshot.DocumentSaved is bool saved)
            {
                var color = saved ? PrismEmerald : PrismAmber;
                var bg = FreezeBrush(Color.FromArgb(0x22, color.R, color.G, color.B));
                badgeStack.Children.Add(CreatePill(saved ? L("已保存", "Saved") : L("未保存", "Unsaved"), bg, FreezeBrush(color), isMono: false, leftMargin: 8));
            }
            Grid.SetColumn(badgeStack, 1);
            docRow.Children.Add(badgeStack);
        }
        stack.Children.Add(docRow);

        stack.Children.Add(new Border
        {
            Height = 1,
            Background = BorderCard,
            Margin = new Thickness(0, 12, 0, 11)
        });

        stack.Children.Add(new TextBlock
        {
            Text = L("运行目录", "Runtime Directory"),
            FontSize = 13.5,
            Foreground = TextMuted
        });
        stack.Children.Add(new TextBlock
        {
            Text = snapshot.RuntimeDirectory,
            FontFamily = MonoFont,
            FontSize = 14,
            Foreground = TextSecondary,
            TextTrimming = TextTrimming.CharacterEllipsis,
            ToolTip = snapshot.RuntimeDirectory,
            Margin = new Thickness(0, 3, 0, 0)
        });

        return card;
    }

    private UIElement BuildErrorCard(string errorMessage)
    {
        var border = new Border
        {
            Margin = new Thickness(0, 12, 0, 0),
            Padding = new Thickness(16, 12, 16, 12),
            CornerRadius = new CornerRadius(12),
            Background = FreezeBrush(Color.FromArgb(0x1E, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
            BorderBrush = FreezeBrush(Color.FromArgb(0x55, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
            BorderThickness = new Thickness(1)
        };
        border.Child = new TextBlock
        {
            Text = errorMessage,
            FontSize = 14.5,
            Foreground = FreezeBrush(Color.FromRgb(0xFF, 0xB4, 0xAD)),
            TextWrapping = TextWrapping.Wrap
        };
        return border;
    }

    private UIElement BuildActivityCard()
    {
        var card = CreateSectionCard(L("近期执行记录", "Recent Activity"));
        var stack = (StackPanel)card.Child;

        activityText = new TextBlock
        {
            Foreground = TextPrimary,
            FontSize = 14.5,
            FontWeight = FontWeights.Medium,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 12, 0, 0)
        };
        undoText = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = 13,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, 5, 0, 0)
        };
        stack.Children.Add(activityText);
        stack.Children.Add(undoText);

        stack.Children.Add(CreateRowDivider());

        var batchHeader = new TextBlock
        {
            Text = L("近期 AI 执行批次", "Recent AI Batches"),
            Foreground = TextMuted,
            FontSize = 13,
            Margin = new Thickness(0, 0, 0, 8)
        };
        stack.Children.Add(batchHeader);

        // Dark rounded container replacing native white ComboBox
        var listFrame = new Border
        {
            Background = SurfaceDeep,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(10),
            Padding = new Thickness(8),
            MinHeight = 128
        };
        var listContainer = new Grid();

        batchList = new ListBox
        {
            DisplayMemberPath = "Label",
            MaxHeight = 156,
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Foreground = TextPrimary,
            FontSize = 13.5,
            ItemContainerStyle = DarkListBoxItemStyle.Value,
            Visibility = Visibility.Collapsed
        };
        ScrollViewer.SetHorizontalScrollBarVisibility(batchList, ScrollBarVisibility.Disabled);
        batchList.SelectionChanged += (_, _) =>
        {
            if (syncingBatchSelection || compactBatchList is null) return;
            syncingBatchSelection = true;
            try { compactBatchList.SelectedItem = batchList.SelectedItem; }
            finally { syncingBatchSelection = false; }
        };

        batchEmptyHint = new TextBlock
        {
            Text = L("当前还没有 AI 执行记录", "No AI execution records yet"),
            Foreground = TextMuted,
            FontSize = 13,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center
        };

        listContainer.Children.Add(batchList);
        listContainer.Children.Add(batchEmptyHint);
        listFrame.Child = listContainer;
        stack.Children.Add(listFrame);

        var actionRow = new Grid { Margin = new Thickness(0, 12, 0, 0) };
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        locateButton = CreateActionButton(L("在模型中高亮选中", "Highlight in Model"), primary: false);
        locateButton.Height = 36;
        locateButton.FontSize = 13.5;
        locateButton.Padding = new Thickness(16, 0, 16, 0);
        locateButton.Click += (_, _) => LocateRequested?.Invoke();
        Grid.SetColumn(locateButton, 0);

        locateMessage = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = 12.5,
            TextWrapping = TextWrapping.Wrap,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(12, 0, 0, 0)
        };
        Grid.SetColumn(locateMessage, 1);

        actionRow.Children.Add(locateButton);
        actionRow.Children.Add(locateMessage);
        stack.Children.Add(actionRow);

        return card;
    }

    internal void UpdateActivity(string activity, string undo, bool idle, bool sameDocument, bool render)
    {
        RefreshBridgeHealth();
        if (activityText is not null) activityText.Text = activity;
        if (undoText is not null) undoText.Text = undo;
        if (locateButton is not null)
        {
            locateButton.IsEnabled = idle;
            locateButton.Opacity = idle ? 1.0 : 0.45;
        }
        if (compactLocateButton is not null)
        {
            compactLocateButton.IsEnabled = idle;
            compactLocateButton.Opacity = idle ? 1.0 : 0.45;
        }
        var runningNotice = L("AI 执行中，完成后可定位", "AI running — locate available when done");
        var noRecordNotice = L("当前文档没有最近构件记录", "No recent element records in this document");
        if (!idle)
        {
            if (locateMessage is not null) locateMessage.Text = runningNotice;
            if (compactLocateMessage is not null) compactLocateMessage.Text = runningNotice;
        }
        else if (!sameDocument)
        {
            if (locateMessage is not null) locateMessage.Text = noRecordNotice;
            if (compactLocateMessage is not null) compactLocateMessage.Text = noRecordNotice;
        }
        else
        {
            if (locateMessage?.Text is "AI 执行中，完成后可定位" or "AI running — locate available when done") locateMessage.Text = string.Empty;
            if (compactLocateMessage?.Text is "AI 执行中，完成后可定位" or "AI running — locate available when done") compactLocateMessage.Text = string.Empty;
        }
        // Render priority stays above Input; do not allow arbitrary input events while a
        // native API operation/transaction is on the stack.
        if (render && IsVisible)
            Dispatcher.Invoke(() => { }, DispatcherPriority.Render);
    }

    internal void ShowLocateMessage(string message)
    {
        if (locateMessage is not null) locateMessage.Text = message;
        if (compactLocateMessage is not null) compactLocateMessage.Text = message;
    }

    private UIElement BuildFooter()
    {
        var grid = new Grid { Margin = new Thickness(0, 18, 0, 0) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var leftActions = new StackPanel { Orientation = Orientation.Horizontal };

        var openDirBtn = CreateActionButton(L("打开日志目录", "Open Logs"), primary: false);
        openDirBtn.Click += (_, _) => OpenRuntimeDirectory();
        leftActions.Children.Add(openDirBtn);

        copyButton = CreateActionButton(L("复制状态", "Copy Status"), primary: false);
        copyButton.Margin = new Thickness(10, 0, 0, 0);
        copyButton.Click += (_, _) => CopyStatusToClipboard();
        leftActions.Children.Add(copyButton);


        Grid.SetColumn(leftActions, 0);

        var confirmBtn = CreateActionButton(L("确认", "Confirm"), primary: true);
        confirmBtn.IsDefault = true;
        confirmBtn.MinWidth = 96;
        confirmBtn.Click += (_, _) =>
        {
            if (savePreferences is null || savePreferences())
                Close();
        };
        Grid.SetColumn(confirmBtn, 1);

        grid.Children.Add(leftActions);
        grid.Children.Add(confirmBtn);
        return grid;
    }

    private void OpenRuntimeDirectory()
    {
        try
        {
            Directory.CreateDirectory(snapshot.RuntimeDirectory);
            Process.Start(new ProcessStartInfo
            {
                FileName = snapshot.RuntimeDirectory,
                UseShellExecute = true
            });
        }
        catch (Exception ex)
        {
            Log.Write("Failed to open runtime directory: " + ex.Message);
        }
    }

    private void CopyStatusToClipboard()
    {
        try
        {
            var health = TcpCommandServer.Health.Snapshot();
            var hotReloadReady = HotReloadPreference.HostAvailable && HotReloadPreference.Read(snapshot.RuntimeDirectory);
            Clipboard.SetText(StatusViewModel.FormatClipboardSummary(snapshot, health, hotReloadReady, currentLanguage));
            if (copyButton is null) return;
            copyButton.Content = L("已复制 ✓", "Copied ✓");
            copyResetTimer?.Stop();
            copyResetTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1600) };
            copyResetTimer.Tick += (_, _) =>
            {
                copyResetTimer.Stop();
                if (copyButton is not null) copyButton.Content = L("复制状态", "Copy Status");
            };
            copyResetTimer.Start();
        }
        catch (Exception ex)
        {
            Log.Write("Failed to copy status: " + ex.Message);
        }
    }

    private static Border CreateSectionCard(string heading, double topMargin = 0)
    {
        var stack = new StackPanel();
        stack.Children.Add(new TextBlock
        {
            Text = heading,
            FontSize = 14,
            FontWeight = FontWeights.SemiBold,
            Foreground = TextMuted
        });

        return new Border
        {
            Margin = new Thickness(0, topMargin, 0, 0),
            Padding = new Thickness(18, 15, 18, 15),
            CornerRadius = new CornerRadius(14),
            Background = SurfaceCard,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            Child = stack
        };
    }

    private static TextBlock AddMetricCell(Grid grid, int row, int col, string label, string value, Brush valueBrush, bool isMono, double topMargin = 0, bool wrap = false)
    {
        var panel = new StackPanel { Margin = new Thickness(col == 1 ? 14 : 0, topMargin, 0, 0) };
        panel.Children.Add(new TextBlock
        {
            Text = label,
            FontSize = 13.5,
            Foreground = TextMuted
        });
        var valueBlock = new TextBlock
        {
            Text = value,
            FontFamily = isMono ? MonoFont : SansFont,
            FontSize = wrap ? 13.5 : 15.5,
            FontWeight = FontWeights.Medium,
            Foreground = valueBrush,
            TextTrimming = wrap ? TextTrimming.None : TextTrimming.CharacterEllipsis,
            TextWrapping = wrap ? TextWrapping.Wrap : TextWrapping.NoWrap,
            Margin = new Thickness(0, 3, 0, 0)
        };
        panel.Children.Add(valueBlock);
        Grid.SetRow(panel, row);
        Grid.SetColumn(panel, col);
        grid.Children.Add(panel);
        return valueBlock;
    }

    private static Border CreateStatusBadge(EngineState state, string label)
    {
        var color = state switch
        {
            EngineState.Running => PrismEmerald,
            EngineState.Error => PrismCoral,
            _ => PrismAmber
        };

        var panel = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        panel.Children.Add(new Ellipse
        {
            Width = 8.5,
            Height = 8.5,
            Fill = FreezeBrush(color),
            Margin = new Thickness(0, 0, 7, 0),
            VerticalAlignment = VerticalAlignment.Center
        });
        panel.Children.Add(new TextBlock
        {
            Text = label,
            FontSize = 13.5,
            FontWeight = FontWeights.Medium,
            Foreground = FreezeBrush(color),
            VerticalAlignment = VerticalAlignment.Center
        });

        return new Border
        {
            Padding = new Thickness(10, 3, 10, 3),
            CornerRadius = new CornerRadius(8),
            Background = FreezeBrush(Color.FromArgb(0x22, color.R, color.G, color.B)),
            BorderBrush = FreezeBrush(Color.FromArgb(0x40, color.R, color.G, color.B)),
            BorderThickness = new Thickness(1),
            Child = panel
        };
    }

    private static Border CreatePill(string text, Brush background, Brush foreground, bool isMono, double leftMargin = 0) => new()
    {
        Margin = new Thickness(leftMargin, 0, 0, 0),
        Padding = new Thickness(10, 3, 10, 3),
        CornerRadius = new CornerRadius(8),
        Background = background,
        VerticalAlignment = VerticalAlignment.Center,
        Child = new TextBlock
        {
            Text = text,
            FontFamily = isMono ? MonoFont : SansFont,
            FontSize = 13,
            Foreground = foreground
        }
    };

    private Button CreateIconCloseButton()
    {
        var btn = new Button
        {
            Content = "✕",
            Width = 36,
            Height = 36,
            FontSize = 15,
            Foreground = TextMuted,
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Top,
            ToolTip = CreatePrismToolTip(null, L("关闭且不保存 (Esc)", "Close without saving (Esc)"))
        };
        ToolTipService.SetInitialShowDelay(btn, 0);
        btn.Template = CloseButtonTemplate.Value;
        btn.Click += (_, _) => Close();
        return btn;
    }

    private static Button CreateActionButton(string text, bool primary)
    {
        var btn = new Button
        {
            Content = text,
            Height = 40,
            Padding = new Thickness(18, 0, 18, 0),
            FontSize = 14.5,
            FontWeight = primary ? FontWeights.SemiBold : FontWeights.Normal,
            Foreground = primary ? Brushes.White : TextSecondary,
            Cursor = Cursors.Hand
        };
        btn.Template = primary ? PrimaryButtonTemplate.Value : SecondaryButtonTemplate.Value;
        return btn;
    }

    private static ControlTemplate BuildRoundedButtonTemplate(
        Brush normalBg, Brush hoverBg, Brush pressedBg, Brush borderBrush, double cornerRadius)
    {
        var template = new ControlTemplate(typeof(Button));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "chrome");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(cornerRadius));
        borderFactory.SetValue(Border.BackgroundProperty, normalBg);
        borderFactory.SetValue(Border.BorderBrushProperty, borderBrush);
        borderFactory.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        borderFactory.SetValue(Border.SnapsToDevicePixelsProperty, true);

        var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter));
        presenterFactory.SetValue(ContentPresenter.HorizontalAlignmentProperty, HorizontalAlignment.Center);
        presenterFactory.SetValue(ContentPresenter.VerticalAlignmentProperty, VerticalAlignment.Center);
        presenterFactory.SetValue(FrameworkElement.MarginProperty, new TemplateBindingExtension(Control.PaddingProperty));
        borderFactory.AppendChild(presenterFactory);

        template.VisualTree = borderFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, hoverBg, "chrome"));
        template.Triggers.Add(hoverTrigger);

        var pressedTrigger = new Trigger { Property = Button.IsPressedProperty, Value = true };
        pressedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, pressedBg, "chrome"));
        template.Triggers.Add(pressedTrigger);

        return template;
    }

    private static Style BuildDarkListBoxItemStyle()
    {
        var style = new Style(typeof(ListBoxItem));
        style.Setters.Add(new Setter(Control.ForegroundProperty, TextSecondary));
        style.Setters.Add(new Setter(Control.PaddingProperty, new Thickness(10, 7, 10, 7)));
        style.Setters.Add(new Setter(FrameworkElement.MarginProperty, new Thickness(0, 1.5, 0, 1.5)));
        style.Setters.Add(new Setter(FrameworkElement.CursorProperty, Cursors.Hand));

        var template = new ControlTemplate(typeof(ListBoxItem));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "itemBg");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(8));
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

    private static ToolTip CreatePrismToolTip(string? title, string body)
    {
        var contentStack = new StackPanel();
        if (!string.IsNullOrWhiteSpace(title))
        {
            var titleRow = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                Margin = new Thickness(0, 0, 0, 4)
            };
            titleRow.Children.Add(new Ellipse
            {
                Width = 6,
                Height = 6,
                Fill = AccentBrush,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, 6, 0)
            });
            titleRow.Children.Add(new TextBlock
            {
                Text = title,
                FontFamily = SansFont,
                FontSize = 12,
                FontWeight = FontWeights.SemiBold,
                Foreground = AccentBrush,
                VerticalAlignment = VerticalAlignment.Center
            });
            contentStack.Children.Add(titleRow);
        }

        contentStack.Children.Add(new TextBlock
        {
            Text = body,
            FontFamily = SansFont,
            FontSize = 12.5,
            LineHeight = 18.5,
            Foreground = TextPrimary,
            TextWrapping = TextWrapping.Wrap
        });

        var bubble = new Border
        {
            MaxWidth = 300,
            Padding = new Thickness(12, 9, 12, 9),
            CornerRadius = new CornerRadius(10),
            Background = SurfaceTooltip,
            BorderBrush = BorderAccent,
            BorderThickness = new Thickness(1),
            SnapsToDevicePixels = true,
            Child = contentStack
        };

        return new ToolTip
        {
            Background = Brushes.Transparent,
            BorderBrush = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Padding = new Thickness(0),
            HasDropShadow = false,
            Content = bubble
        };
    }

    private static ControlTemplate BuildSegmentedRadioTemplate()
    {
        var template = new ControlTemplate(typeof(RadioButton));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "seg");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(7));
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
        template.Triggers.Add(hoverTrigger);

        var checkedTrigger = new Trigger { Property = ToggleButton.IsCheckedProperty, Value = true };
        checkedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfaceAccentSoft, "seg"));
        checkedTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, BorderAccent, "seg"));
        checkedTrigger.Setters.Add(new Setter(Control.ForegroundProperty, TextPrimary));
        checkedTrigger.Setters.Add(new Setter(Control.FontWeightProperty, FontWeights.SemiBold));
        template.Triggers.Add(checkedTrigger);

        return template;
    }

    private static ControlTemplate BuildToggleSwitchTemplate()
    {
        var template = new ControlTemplate(typeof(CheckBox));
        var trackFactory = new FrameworkElementFactory(typeof(Border), "track");
        trackFactory.SetValue(FrameworkElement.WidthProperty, 42.0);
        trackFactory.SetValue(FrameworkElement.HeightProperty, 24.0);
        trackFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(12));
        trackFactory.SetValue(Border.BackgroundProperty, SurfacePill);
        trackFactory.SetValue(Border.BorderBrushProperty, BorderSubtle);
        trackFactory.SetValue(Border.BorderThicknessProperty, new Thickness(1));
        trackFactory.SetValue(Border.PaddingProperty, new Thickness(2));
        trackFactory.SetValue(Border.SnapsToDevicePixelsProperty, true);

        var thumbFactory = new FrameworkElementFactory(typeof(Border), "thumb");
        thumbFactory.SetValue(FrameworkElement.WidthProperty, 18.0);
        thumbFactory.SetValue(FrameworkElement.HeightProperty, 18.0);
        thumbFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(9));
        thumbFactory.SetValue(Border.BackgroundProperty, TextSecondary);
        thumbFactory.SetValue(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Left);
        thumbFactory.SetValue(FrameworkElement.VerticalAlignmentProperty, VerticalAlignment.Center);
        trackFactory.AppendChild(thumbFactory);

        template.VisualTree = trackFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Border.BackgroundProperty, SurfacePillHover, "track"));
        template.Triggers.Add(hoverTrigger);

        var checkedTrigger = new Trigger { Property = ToggleButton.IsCheckedProperty, Value = true };
        checkedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, EmeraldBrush, "track"));
        checkedTrigger.Setters.Add(new Setter(Border.BorderBrushProperty, EmeraldBrush, "track"));
        checkedTrigger.Setters.Add(new Setter(Border.BackgroundProperty, Brushes.White, "thumb"));
        checkedTrigger.Setters.Add(new Setter(FrameworkElement.HorizontalAlignmentProperty, HorizontalAlignment.Right, "thumb"));
        template.Triggers.Add(checkedTrigger);

        var disabledTrigger = new Trigger { Property = UIElement.IsEnabledProperty, Value = false };
        disabledTrigger.Setters.Add(new Setter(UIElement.OpacityProperty, 0.45, "track"));
        template.Triggers.Add(disabledTrigger);

        return template;
    }

    private static LinearGradientBrush CreateShellBrush()
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0),
            EndPoint = new Point(0, 1),
            GradientStops = new GradientStopCollection
            {
                new(Color.FromRgb(0x14, 0x17, 0x20), 0.0),
                new(Tonal1, 0.28),
                new(Color.FromRgb(0x0A, 0x0C, 0x10), 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    private static LinearGradientBrush CreatePrismSpectrumBrush()
    {
        var brush = new LinearGradientBrush
        {
            StartPoint = new Point(0, 0.5),
            EndPoint = new Point(1, 0.5),
            GradientStops = new GradientStopCollection
            {
                new(Colors.Transparent, 0.0),
                new(PrismCobalt, 0.20),
                new(PrismIris, 0.48),
                new(PrismCoral, 0.72),
                new(PrismAmber, 0.88),
                new(Colors.Transparent, 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    private static RadialGradientBrush CreateAmbientBrush()
    {
        var brush = new RadialGradientBrush
        {
            Center = new Point(0.18, 0.0),
            GradientOrigin = new Point(0.18, 0.0),
            RadiusX = 0.72,
            RadiusY = 0.95,
            GradientStops = new GradientStopCollection
            {
                new(Color.FromArgb(0x22, PrismCobalt.R, PrismCobalt.G, PrismCobalt.B), 0.0),
                new(Color.FromArgb(0x10, PrismIris.R, PrismIris.G, PrismIris.B), 0.48),
                new(Color.FromArgb(0x00, Tonal1.R, Tonal1.G, Tonal1.B), 1.0)
            }
        };
        brush.Freeze();
        return brush;
    }

    private static SolidColorBrush FreezeBrush(Color color)
    {
        var brush = new SolidColorBrush(color);
        brush.Freeze();
        return brush;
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
                                                    <Border x:Name="pill" CornerRadius="3" Margin="1,2,1,2" Background="#5894A3B8" SnapsToDevicePixels="True"/>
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
