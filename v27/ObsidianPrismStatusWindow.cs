using System.Diagnostics;
using System.IO;
using System.Windows;
using System.Windows.Controls;
using System.Windows.Controls.Primitives;
using System.Windows.Input;
using System.Windows.Interop;
using System.Windows.Media;
using System.Windows.Media.Animation;
using System.Windows.Shell;
using System.Windows.Shapes;
using System.Windows.Threading;
using static RevitAutoV27.ObsidianPrismTheme;

namespace RevitAutoV27;

internal sealed class ObsidianPrismStatusWindow : Window
{
    private readonly PluginStatusSnapshot snapshot;
    private UiLanguage currentLanguage;
    internal UiLanguage CurrentLanguage => currentLanguage;
    internal event Action? LanguageChanged;
    private bool IsEn => currentLanguage == UiLanguage.EnUs;
    private string L(string zh, string en) => IsEn ? en : zh;

    private Button? copyButton;
    private Button? confirmButton;
    private bool preferencesDirty;
    private TextBlock? bridgeHealthValueText;
    private TextBlock? hotReloadReadyValueText;
    private const double FullPanelWidth = 740;
    private const double FullPanelHeight = 588;
    private const double CompactPanelWidth = 352;
    private UIElement? prismBackdropElement;
    private Action? stopBackdropMotion;
    private Action? pauseBackdropMotion;
    private Action? resumeBackdropMotion;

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
            if (!IsVisible) return;
            var elapsed = Stopwatch.GetElapsedTime(openedAt).TotalMilliseconds;
            var tier = RenderCapability.Tier >> 16;
            Dispatcher.BeginInvoke(DispatcherPriority.Background,
                new Action(() => Log.Write(FormattableString.Invariant($"[StatusPanel] firstContentMs={elapsed:F1}, renderTier={tier}"))));
        };
        ContentRendered += rendered;

        Title = "Revit-Auto";
        Width = FullPanelWidth;
        Height = FullPanelHeight;
        SizeToContent = SizeToContent.Manual;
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
            stopBackdropMotion?.Invoke();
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
        stopBackdropMotion?.Invoke();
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
            if (prismBackdropElement is not null) prismBackdropElement.Visibility = Visibility.Collapsed;
            pauseBackdropMotion?.Invoke();
            if (compactBodyContainer is not null) compactBodyContainer.Visibility = Visibility.Visible;
            SizeToContent = SizeToContent.Height;
            Width = CompactPanelWidth;
        }
        else
        {
            SizeToContent = SizeToContent.Manual;
            Width = FullPanelWidth;
            Height = FullPanelHeight;
        }
        modePollTimer?.Start();
    }

    private void MarkPreferencesDirty()
    {
        preferencesDirty = true;
        UpdateConfirmButtonLabel();
    }

    private void UpdateConfirmButtonLabel()
    {
        if (confirmButton is null) return;
        confirmButton.Content = preferencesDirty
            ? L("保存设置", "Save Settings")
            : L("完成", "Done");
        // Primary emphasis only when there is something to commit; otherwise a quiet secondary close.
        confirmButton.Template = preferencesDirty ? PrimaryButtonTemplate.Value : SecondaryButtonTemplate.Value;
        confirmButton.Foreground = preferencesDirty ? Brushes.White : TextSecondary;
        confirmButton.FontWeight = preferencesDirty ? FontWeights.SemiBold : FontWeights.Normal;
    }

    private UIElement BuildAnimatedAuroraBackdrop()
    {
        var root = new Grid { IsHitTestVisible = false, ClipToBounds = true };

        // 1. Static rich twilight ambient depth behind lower cards (ZERO per-frame dirty rect over cards/text!)
        var lowerGlowLeft = new RadialGradientBrush
        {
            Center = new Point(0.16, 0.88),
            GradientOrigin = new Point(0.16, 0.88),
            RadiusX = 0.52,
            RadiusY = 0.36,
            GradientStops = new GradientStopCollection
            {
                new(Color.FromArgb(0x30, 0x25, 0x63, 0xEB), 0.0),
                new(Color.FromArgb(0x14, 0x06, 0xB6, 0xD4), 0.52),
                new(Colors.Transparent, 1.0)
            }
        };
        lowerGlowLeft.Freeze();
        root.Children.Add(new Border { Background = lowerGlowLeft, IsHitTestVisible = false });

        var lowerGlowRight = new RadialGradientBrush
        {
            Center = new Point(0.86, 0.82),
            GradientOrigin = new Point(0.86, 0.82),
            RadiusX = 0.48,
            RadiusY = 0.36,
            GradientStops = new GradientStopCollection
            {
                new(Color.FromArgb(0x28, 0x93, 0x33, 0xEA), 0.0),
                new(Color.FromArgb(0x12, 0xEC, 0x48, 0x99), 0.52),
                new(Colors.Transparent, 1.0)
            }
        };
        lowerGlowRight.Freeze();
        root.Children.Add(new Border { Background = lowerGlowRight, IsHitTestVisible = false });

        // 2. Top-band-only animated aurora canvas (strictly clipped to y=0..150 so lower cards NEVER re-composite!)
        const double bandHeight = 152;
        var auroraBand = new Canvas
        {
            Width = FullPanelWidth,
            Height = bandHeight,
            VerticalAlignment = VerticalAlignment.Top,
            HorizontalAlignment = HorizontalAlignment.Left,
            IsHitTestVisible = false,
            ClipToBounds = true
        };

        var animatedTargets = new List<(IAnimatable Target, DependencyProperty Property)>();
        var activeClocks = new List<AnimationClock>();

        void RunLoop(IAnimatable target, DependencyProperty prop, double from, double to, double seconds)
        {
            var anim = new DoubleAnimation(from, to, TimeSpan.FromSeconds(seconds))
            {
                AutoReverse = true,
                RepeatBehavior = RepeatBehavior.Forever,
                EasingFunction = new SineEase { EasingMode = EasingMode.EaseInOut }
            };
            Timeline.SetDesiredFrameRate(anim, 30);
            var clock = anim.CreateClock();
            target.ApplyAnimationClock(prop, clock);
            animatedTargets.Add((target, prop));
            activeClocks.Add(clock);
        }

        const double waveDrawWidth = 1040;
        const double waveDrawHeight = 160;

        var waveATranslate = new TranslateTransform(-240, 2);
        var waveAImg = new Image
        {
            Source = AuroraWaveASprite.Value,
            Width = waveDrawWidth,
            Height = waveDrawHeight,
            Stretch = Stretch.Fill,
            Opacity = 0.90,
            IsHitTestVisible = false,
            RenderTransform = waveATranslate
        };
        RenderOptions.SetBitmapScalingMode(waveAImg, BitmapScalingMode.Linear);
        auroraBand.Children.Add(waveAImg);
        RunLoop(waveATranslate, TranslateTransform.XProperty, -280, -20, 9.0);
        RunLoop(waveATranslate, TranslateTransform.YProperty, -8, 12, 6.4);

        var waveBTranslate = new TranslateTransform(-30, 8);
        var waveBImg = new Image
        {
            Source = AuroraWaveBSprite.Value,
            Width = waveDrawWidth,
            Height = waveDrawHeight,
            Stretch = Stretch.Fill,
            Opacity = 0.78,
            IsHitTestVisible = false,
            RenderTransform = waveBTranslate
        };
        RenderOptions.SetBitmapScalingMode(waveBImg, BitmapScalingMode.Linear);
        auroraBand.Children.Add(waveBImg);
        RunLoop(waveBTranslate, TranslateTransform.XProperty, -20, -280, 10.8);
        RunLoop(waveBTranslate, TranslateTransform.YProperty, 12, -8, 7.6);

        root.Children.Add(auroraBand);

        pauseBackdropMotion = () =>
        {
            foreach (var clock in activeClocks)
                clock.Controller?.Pause();
        };
        resumeBackdropMotion = () =>
        {
            foreach (var clock in activeClocks)
                clock.Controller?.Resume();
        };
        stopBackdropMotion = () =>
        {
            foreach (var clock in activeClocks)
                clock.Controller?.Stop();
            foreach (var (target, prop) in animatedTargets)
                target.ApplyAnimationClock(prop, null);
            activeClocks.Clear();
            animatedTargets.Clear();
        };

        return root;
    }

    private UIElement BuildLayout()
    {
        preferencesDirty = false;
        var shell = new Border
        {
            BorderBrush = SpecularBorderBrush,
            BorderThickness = new Thickness(1),
            Background = ShellBrush,
            SnapsToDevicePixels = true
        };

        var clipGrid = new Grid { Background = Brushes.Transparent };
        var prismBackdrop = BuildAnimatedAuroraBackdrop();
        prismBackdropElement = prismBackdrop;

        // Fixed-height 4-row grid so switching tabs never resizes the window or triggers DWM reflow
        var bodyGrid = new Grid { Margin = new Thickness(Space6, 18, Space6, 18) };
        bodyGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        bodyGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        bodyGrid.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        bodyGrid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

        var header = BuildHeader();
        Grid.SetRow(header, 0);
        bodyGrid.Children.Add(header);

        // Monochrome Smoked-Glass Capsule Dock with hover-only GPU halftone spotlight
        var overviewPage = BuildOverviewPage();
        var settingsPage = BuildPreferencesCard();
        var batchesPage = BuildActivityCard();
        var pages = new UIElement[] { overviewPage, settingsPage, batchesPage };

        const double dockWidth = 372;
        const double dockHeight = 44;
        const double dockPad = 2;
        var tabLabels = new[] { L("概览", "Overview"), L("设置", "Settings"), L("批次", "Batches") };
        var innerW = dockWidth - dockPad * 2 - 2;
        var innerH = dockHeight - dockPad * 2 - 2;
        var slotWidth = innerW / tabLabels.Length;

        var dockBorder = new Border
        {
            Width = dockWidth,
            Height = dockHeight,
            HorizontalAlignment = HorizontalAlignment.Center,
            Background = SurfaceDock,
            BorderBrush = DockSpecularBorderBrush,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(dockHeight * 0.5),
            Padding = new Thickness(dockPad),
            Margin = new Thickness(0, 0, 0, 14),
            ClipToBounds = true
        };

        var innerRadius = innerH * 0.5;
        var dockClip = new RectangleGeometry(new Rect(0, 0, innerW, innerH), innerRadius, innerRadius);
        dockClip.Freeze();
        var dockInner = new Grid { Clip = dockClip };

        // Apple Liquid Glass stationary halftone dot-matrix spotlight:
        // Dots are anchored to the glass capsule; only the periwinkle-white optical spotlight glides
        // between option centers (making each fixed dot dynamically bloom and shrink as light passes)
        // and returns smoothly home to the active tab when the mouse leaves — zero abrupt disappearance!
        var initialCenterX = (activeTabIndex + 0.5) * slotWidth;
        var dockSpotlight = new HalftoneDockSpotlight(innerW, innerH, initialCenterX, tabLabels.Length, IsEn);
        dockInner.Children.Add(dockSpotlight);

        var prevPauseBackdrop = pauseBackdropMotion;
        pauseBackdropMotion = () =>
        {
            prevPauseBackdrop?.Invoke();
            dockSpotlight.Pause();
        };
        var prevResumeBackdrop = resumeBackdropMotion;
        resumeBackdropMotion = () =>
        {
            prevResumeBackdrop?.Invoke();
            dockSpotlight.Resume();
        };
        var prevStopBackdrop = stopBackdropMotion;
        stopBackdropMotion = () =>
        {
            prevStopBackdrop?.Invoke();
            dockSpotlight.Dispose();
        };

        var dockHovered = false;
        dockBorder.MouseMove += (_, e) =>
        {
            dockHovered = true;
            var pos = e.GetPosition(dockInner);
            var slotIndex = Math.Clamp((int)(pos.X / slotWidth), 0, tabLabels.Length - 1);
            var slotCenter = (slotIndex + 0.5) * slotWidth;
            // Magnetic option detent with gentle 16% organic pull toward cursor
            dockSpotlight.SetTarget(slotCenter + (pos.X - slotCenter) * 0.16, isHovered: true);
        };
        dockBorder.MouseLeave += (_, _) =>
        {
            dockHovered = false;
            // Smoothly glides back home to the active option instead of vanishing abruptly
            dockSpotlight.SetTarget((activeTabIndex + 0.5) * slotWidth, isHovered: false);
        };

        var tabGrid = new Grid();
        var tabButtons = new RadioButton[tabLabels.Length];
        var transparentTabTemplate = BuildGlassDockTabTemplate();

        var pageTransforms = new TranslateTransform[pages.Length];
        for (var i = 0; i < pages.Length; i++)
        {
            pageTransforms[i] = new TranslateTransform(0, 0);
            pages[i].RenderTransform = pageTransforms[i];
        }

        void SwitchTab(int index, bool animate = true)
        {
            var changed = activeTabIndex != index;
            activeTabIndex = index;
            for (var i = 0; i < pages.Length; i++)
            {
                var visible = i == index;
                pages[i].Visibility = visible ? Visibility.Visible : Visibility.Collapsed;
                if (visible && animate && changed)
                {
                    var ease = new CubicEase { EasingMode = EasingMode.EaseOut };
                    pageTransforms[i].BeginAnimation(TranslateTransform.YProperty, new DoubleAnimation(4.0, 0.0, TimeSpan.FromMilliseconds(120)) { EasingFunction = ease });
                }
                else if (visible)
                {
                    pageTransforms[i].BeginAnimation(TranslateTransform.YProperty, null);
                    pageTransforms[i].Y = 0;
                }
                if (tabButtons[i] is not null)
                    tabButtons[i].IsChecked = visible;
            }
            var homeCenterX = (index + 0.5) * slotWidth;
            if (animate)
                dockSpotlight.SetTarget(homeCenterX, isHovered: dockHovered);
            else
                dockSpotlight.SnapTo(homeCenterX);
            UpdateConfirmButtonLabel();
        }
        selectTab = idx => SwitchTab(idx, animate: true);

        for (var i = 0; i < tabLabels.Length; i++)
        {
            tabGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var idx = i;
            var rb = new RadioButton
            {
                Content = tabLabels[i],
                GroupName = "RevitAutoPanelPage",
                FontFamily = SansFont,
                Foreground = TextSecondary,
                FontSize = FontBase,
                Cursor = Cursors.Hand,
                FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
                Template = transparentTabTemplate
            };
            rb.Click += (_, _) => SwitchTab(idx, animate: true);
            Grid.SetColumn(rb, i);
            tabGrid.Children.Add(rb);
            tabButtons[i] = rb;
        }
        dockInner.Children.Add(tabGrid);
        dockBorder.Child = dockInner;
        Grid.SetRow(dockBorder, 1);
        bodyGrid.Children.Add(dockBorder);

        var pageHost = new Grid { VerticalAlignment = VerticalAlignment.Stretch };
        foreach (var page in pages)
            pageHost.Children.Add(page);
        SwitchTab(activeTabIndex, animate: false);

        var pageScroll = new ScrollViewer
        {
            VerticalScrollBarVisibility = ScrollBarVisibility.Auto,
            HorizontalScrollBarVisibility = ScrollBarVisibility.Disabled,
            VerticalAlignment = VerticalAlignment.Stretch,
            Content = pageHost
        };
        Grid.SetRow(pageScroll, 2);
        bodyGrid.Children.Add(pageScroll);

        var footer = BuildFooter();
        Grid.SetRow(footer, 3);
        bodyGrid.Children.Add(footer);

        var compactBody = BuildCompactPanel();
        compactBody.Visibility = Visibility.Collapsed;

        fullBodyContainer = bodyGrid;
        compactBodyContainer = compactBody;

        clipGrid.Children.Add(prismBackdrop);
        clipGrid.Children.Add(bodyGrid);
        clipGrid.Children.Add(compactBody);

        shell.Child = clipGrid;
        return shell;
    }

    private static ControlTemplate BuildGlassDockTabTemplate()
    {
        var template = new ControlTemplate(typeof(RadioButton));
        var borderFactory = new FrameworkElementFactory(typeof(Border), "tabBg");
        borderFactory.SetValue(Border.CornerRadiusProperty, new CornerRadius(17));
        borderFactory.SetValue(Border.BackgroundProperty, Brushes.Transparent);

        var presenterFactory = new FrameworkElementFactory(typeof(ContentPresenter));
        presenterFactory.SetValue(ContentPresenter.HorizontalAlignmentProperty, HorizontalAlignment.Center);
        presenterFactory.SetValue(ContentPresenter.VerticalAlignmentProperty, VerticalAlignment.Center);
        borderFactory.AppendChild(presenterFactory);
        template.VisualTree = borderFactory;

        var hoverTrigger = new Trigger { Property = UIElement.IsMouseOverProperty, Value = true };
        hoverTrigger.Setters.Add(new Setter(Control.ForegroundProperty, Brushes.White));
        template.Triggers.Add(hoverTrigger);

        var checkedTrigger = new Trigger { Property = ToggleButton.IsCheckedProperty, Value = true };
        checkedTrigger.Setters.Add(new Setter(Control.ForegroundProperty, Brushes.White));
        checkedTrigger.Setters.Add(new Setter(Control.FontWeightProperty, FontWeights.SemiBold));
        template.Triggers.Add(checkedTrigger);

        return template;
    }

    private UIElement BuildCompactPanel()
    {
        var stack = new StackPanel { Margin = new Thickness(Space4) };

        // Draggable compact title bar
        var header = new Grid { Margin = new Thickness(0, 0, 0, Space3), Background = Brushes.Transparent, Cursor = Cursors.SizeAll };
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
            Width = 8,
            Height = 8,
            Fill = EmeraldBrush,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        });
        titleRow.Children.Add(new TextBlock
        {
            Text = L("批次定位", "Batch Locator"),
            Foreground = TextPrimary,
            FontSize = FontBase,
            FontWeight = FontWeights.SemiBold,
            VerticalAlignment = VerticalAlignment.Center
        });
        Grid.SetColumn(titleRow, 0);

        var headerActions = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        var expandButton = CreateActionButton(L("展开面板", "Expand"), primary: false, height: ControlHeightSm);
        expandButton.Padding = new Thickness(Space3, 0, Space3, 0);
        expandButton.Margin = new Thickness(0, 0, Space2, 0);
        expandButton.ToolTip = CreatePrismToolTip(null, L("恢复完整的 Revit-Auto 状态面板", "Restore full Revit-Auto status panel"));
        expandButton.Click += (_, _) => ExitCompactMode();
        headerActions.Children.Add(expandButton);

        var miniClose = new Button
        {
            Content = "✕",
            Width = ControlHeightSm,
            Height = ControlHeightSm,
            Foreground = TextMuted,
            FontSize = FontXs,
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
            CornerRadius = new CornerRadius(RadiusCard),
            Padding = new Thickness(Space1),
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
            FontSize = FontSm,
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
            FontSize = FontXs,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center
        };

        listContainer.Children.Add(compactBatchList);
        listContainer.Children.Add(compactBatchEmptyHint);
        listFrame.Child = listContainer;
        stack.Children.Add(listFrame);

        // Compact action row
        var actionRow = new Grid { Margin = new Thickness(0, Space3, 0, 0) };
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        compactLocateButton = CreateActionButton(L("高亮选中", "Highlight"), primary: true, height: ControlHeightMd);
        compactLocateButton.Click += (_, _) => LocateRequested?.Invoke();
        Grid.SetColumn(compactLocateButton, 0);

        compactLocateMessage = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = FontXs,
            TextWrapping = TextWrapping.Wrap,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(Space3, 0, 0, 0)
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
        if (prismBackdropElement is not null) prismBackdropElement.Visibility = Visibility.Collapsed;
        pauseBackdropMotion?.Invoke();
        if (compactBodyContainer is not null) compactBodyContainer.Visibility = Visibility.Visible;

        SizeToContent = SizeToContent.Height;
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
        if (prismBackdropElement is not null) prismBackdropElement.Visibility = Visibility.Visible;
        resumeBackdropMotion?.Invoke();
        if (fullBodyContainer is not null) fullBodyContainer.Visibility = Visibility.Visible;

        SizeToContent = SizeToContent.Manual;
        Width = FullPanelWidth;
        Height = FullPanelHeight;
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
        var pageStack = new StackPanel();

        var error = new TextBlock
        {
            Foreground = CoralBrush,
            FontSize = FontXs,
            TextWrapping = TextWrapping.Wrap,
            Visibility = Visibility.Collapsed,
            Margin = new Thickness(0, 0, 0, Space3)
        };
        pageStack.Children.Add(error);

        // Section 1: Modeling Behavior (preserves clear categorized grouping in compact 2-column layout)
        var behaviorCard = CreateSectionCard(L("建模行为", "Modeling Behavior"), topMargin: 0, padding: new Thickness(Space4, Space3, Space4, Space3), accentDot: PrismSky);
        var behaviorStack = (StackPanel)behaviorCard.Child;

        var modeHeader = new Grid { Margin = new Thickness(0, Space2, 0, 0) };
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
            FontSize = FontBase,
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
            CornerRadius = new CornerRadius(RadiusCard),
            Padding = new Thickness(Space1)
        };
        var segmentGrid = new Grid();
        segmentGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        segmentGrid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        var fast = new RadioButton
        {
            Content = L("快速出模", "Fast"),
            GroupName = "RevitAutoModelingMode",
            Foreground = TextSecondary,
            FontSize = FontSm,
            Padding = new Thickness(Space3, Space1, Space3, Space1),
            Cursor = Cursors.Hand,
            FocusVisualStyle = KeyboardFocusRingStyle.Value,
            Template = SegmentedRadioTemplate.Value
        };
        var precise = new RadioButton
        {
            Content = L("精细建模", "Precision"),
            GroupName = "RevitAutoModelingMode",
            Foreground = TextSecondary,
            FontSize = FontSm,
            Padding = new Thickness(Space3, Space1, Space3, Space1),
            Margin = new Thickness(Space1, 0, 0, 0),
            Cursor = Cursors.Hand,
            FocusVisualStyle = KeyboardFocusRingStyle.Value,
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
        behaviorStack.Children.Add(modeHeader);

        var policy = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = FontXs,
            LineHeight = 16,
            TextTrimming = TextTrimming.CharacterEllipsis,
            Margin = new Thickness(0, Space1, 0, 0)
        };
        behaviorStack.Children.Add(policy);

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
            policy.ToolTip = policy.Text;
        }
        fast.Click += (_, _) => { selectedMode = "fast"; modeDirty = true; MarkPreferencesDirty(); error.Visibility = Visibility.Collapsed; UpdateDisplay(); };
        precise.Click += (_, _) => { selectedMode = "precision"; modeDirty = true; MarkPreferencesDirty(); error.Visibility = Visibility.Collapsed; UpdateDisplay(); };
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

        static Grid BuildTwoColumnRow(UIElement left, UIElement right, double topMargin = 0)
        {
            var g = new Grid { Margin = new Thickness(0, topMargin, 0, 0) };
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
            g.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
            var leftCell = WrapInteractiveCell(left);
            var rightCell = WrapInteractiveCell(right);
            Grid.SetColumn(leftCell, 0);
            var divider = CreateColumnDivider();
            Grid.SetColumn(divider, 1);
            Grid.SetColumn(rightCell, 2);
            g.Children.Add(leftCell);
            g.Children.Add(divider);
            g.Children.Add(rightCell);
            return g;
        }

        var (coordRow, saveCoord) = BuildCoordinationRow(error);
        var (familyRow, saveFamily) = BuildAutonomousFamilyRow(error);
        behaviorStack.Children.Add(CreateRowDivider(Space2));
        behaviorStack.Children.Add(BuildTwoColumnRow(coordRow, familyRow));
        pageStack.Children.Add(behaviorCard);

        // Section 2: Safety & Dialogs
        var safetyCard = CreateSectionCard(L("安全与弹窗", "Safety & Dialogs"), topMargin: 10, padding: new Thickness(Space4, Space3, Space4, Space3), accentDot: PrismEmerald);
        var safetyStack = (StackPanel)safetyCard.Child;
        var (checkpointRow, saveStageCheckpoint) = BuildStageCheckpointSaveRow(error);
        var (approvalRow, saveApproval) = BuildExecutionApprovalRow();
        var (reminderTile, failureTile, invalidModalBanner, saveModalDialogs) = BuildModalDialogPolicyTiles(error);

        safetyStack.Children.Add(BuildTwoColumnRow(checkpointRow, approvalRow, topMargin: Space2));
        safetyStack.Children.Add(CreateRowDivider(Space2));
        safetyStack.Children.Add(BuildTwoColumnRow(reminderTile, failureTile));
        if (invalidModalBanner is not null)
            safetyStack.Children.Add(invalidModalBanner);
        pageStack.Children.Add(safetyCard);

        // Section 3: Developer & Hot Reload
        var devCard = CreateSectionCard(L("开发与热重载", "Developer & Hot Reload"), topMargin: 10, padding: new Thickness(Space4, 10, Space4, 10), accentDot: PrismIris);
        var devStack = (StackPanel)devCard.Child;
        var (hotReloadRow, saveHotReload) = BuildHotReloadRow();
        var hotReloadWrap = new Border { Margin = new Thickness(0, Space2, 0, 0), Child = WrapInteractiveCell(hotReloadRow) };
        devStack.Children.Add(hotReloadWrap);
        pageStack.Children.Add(devCard);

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
            preferencesDirty = false;
            UpdateConfirmButtonLabel();
            return true;
        };

        return pageStack;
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
            FontSize = FontXs,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        };
        var toggle = new CheckBox
        {
            IsChecked = initial.Mode == "coordination",
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
            ToolTip = CreatePrismToolTip(null, L("开启或关闭全专业深化协调模式", "Toggle multi-discipline coordination mode"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            SetStateLabel(stateText, null);
        }
        UpdateStateLabel();
        toggle.Checked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };
        toggle.Unchecked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };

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
            FontSize = FontXs,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        };
        var toggle = new CheckBox
        {
            IsChecked = initial,
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
            ToolTip = CreatePrismToolTip(null, L("开启或关闭缺失设备与族的自主参数化创建", "Toggle autonomous parametric family creation for missing families"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            SetStateLabel(stateText, null);
        }
        UpdateStateLabel();
        toggle.Checked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };
        toggle.Unchecked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };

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
            FontSize = FontXs,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        };
        var toggle = new CheckBox
        {
            IsChecked = initial.Enabled,
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
            ToolTip = CreatePrismToolTip(null, L("开启或关闭阶段门禁通过后的先备份再保存（Backup-Before-Save）", "Toggle Backup-Before-Save automatic stage checkpoints"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        void UpdateStateLabel()
        {
            SetStateLabel(stateText, null);
        }
        UpdateStateLabel();
        toggle.Checked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };
        toggle.Unchecked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };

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
            FontSize = FontXs,
            Margin = new Thickness(0, Space1, 0, 0),
            TextTrimming = TextTrimming.CharacterEllipsis,
            ToolTip = StatusViewModel.FormatStageCheckpointSummary(initial, currentLanguage)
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


    private (UIElement ReminderTile, UIElement FailureTile, UIElement? InvalidBanner, Func<bool> Save) BuildModalDialogPolicyTiles(TextBlock sharedError)
    {
        var runtime = RuntimeFiles.DirectoryPath;
        var initial = ModalDialogPolicyPreference.Read(runtime);
        var (reminderTile, reminder) = BuildSingleModalTile(
            L("取消保存提醒", "Cancel Save Prompts"),
            L("自动取消保存提醒（永不保存）", "Cancel Save Reminders (Never Save)"),
            L("只取消已识别的保存提醒。不会保存模型；测试副本生命周期租约期间不自动关闭任何弹窗。",
              "Cancels only recognized save reminders. Never saves models or dismisses dialogs during a test-copy lifecycle lease."),
            initial.ConfiguredAutoCloseSaveReminder,
            initial.AllDisabledByEnvironment || initial.SaveReminderDisabledByEnvironment,
            L("Revit 的「长时间未保存」提醒会被自动取消，请记得手动 Ctrl+S。",
              "Revit's \"not saved recently\" reminder is auto-dismissed. Remember to save manually (Ctrl+S)."));
        var (failureTile, toolFailure) = BuildSingleModalTile(
            L("关闭失败通知", "Dismiss Tool Failures"),
            L("自动关闭外部工具失败通知", "Dismiss External Tool Failure Notices"),
            L("仅关闭已识别的失败通知。不确认未知错误，也不继续失败的操作。",
              "Dismisses only recognized failure notices. It does not acknowledge unknown errors or continue failed operations."),
            initial.ConfiguredAutoCloseExternalToolFailure,
            initial.AllDisabledByEnvironment || initial.ExternalToolFailureDisabledByEnvironment);

        UIElement? invalidBanner = initial.ConfigStatus == "invalid_fail_closed"
            ? new TextBlock
            {
                Text = L("本地弹窗策略无效，两项自动关闭均已停用。", "Invalid local modal policy. Both automatic dismissals are disabled."),
                Foreground = CoralBrush,
                FontSize = FontXs,
                TextWrapping = TextWrapping.Wrap,
                Margin = new Thickness(0, 0, 0, Space2)
            }
            : null;

        (UIElement Tile, CheckBox Toggle) BuildSingleModalTile(string shortTitle, string fullTitle, string description, bool enabled, bool environmentDisabled, string? warningCaption = null)
        {
            var stack = new StackPanel();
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
                Text = shortTitle,
                Foreground = TextPrimary,
                FontSize = FontBase,
                FontWeight = FontWeights.Medium,
                VerticalAlignment = VerticalAlignment.Center
            });
            leftGroup.Children.Add(CreateInfoBadge(fullTitle, description));
            Grid.SetColumn(leftGroup, 0);

            var rightGroup = new StackPanel
            {
                Orientation = Orientation.Horizontal,
                VerticalAlignment = VerticalAlignment.Center
            };
            var stateText = new TextBlock
            {
                FontSize = FontXs,
                FontWeight = FontWeights.Medium,
                VerticalAlignment = VerticalAlignment.Center,
                Margin = new Thickness(0, 0, Space2, 0)
            };
            var toggle = new CheckBox
            {
                IsChecked = enabled && !environmentDisabled,
                IsEnabled = !environmentDisabled,
                Cursor = environmentDisabled ? Cursors.Arrow : Cursors.Hand,
                Template = warningCaption is null ? ToggleSwitchTemplate.Value : ToggleSwitchWarningTemplate.Value,
                FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
                VerticalAlignment = VerticalAlignment.Center,
                ToolTip = CreatePrismToolTip(null, environmentDisabled
                    ? L("此项被环境变量强制禁用。", "Disabled by the environment.") : description)
            };
            System.Windows.Automation.AutomationProperties.SetName(toggle, fullTitle);
            ToolTipService.SetInitialShowDelay(toggle, 0);
            ToolTipService.SetBetweenShowDelay(toggle, 0);
            ToolTipService.SetShowOnDisabled(toggle, true);

            var warningCaptionBlock = warningCaption is null || environmentDisabled
                ? null
                : new TextBlock
                {
                    Text = warningCaption,
                    Foreground = AmberBrush,
                    FontSize = FontXs,
                    TextWrapping = TextWrapping.Wrap,
                    Margin = new Thickness(0, Space1, 0, 0)
                };

            void UpdateStateLabel()
            {
                if (environmentDisabled)
                {
                    stateText.Text = L("环境禁用", "Env Off");
                    stateText.Foreground = TextMuted;
                    return;
                }
                SetStateLabel(stateText, null);
                if (warningCaptionBlock is not null)
                    warningCaptionBlock.Visibility = toggle.IsChecked == true ? Visibility.Visible : Visibility.Collapsed;
            }
            UpdateStateLabel();
            toggle.Checked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };
            toggle.Unchecked += (_, _) => { UpdateStateLabel(); MarkPreferencesDirty(); sharedError.Visibility = Visibility.Collapsed; };

            rightGroup.Children.Add(stateText);
            rightGroup.Children.Add(toggle);
            Grid.SetColumn(rightGroup, 1);

            row.Children.Add(leftGroup);
            row.Children.Add(rightGroup);
            stack.Children.Add(row);
            if (warningCaptionBlock is not null)
                stack.Children.Add(warningCaptionBlock);
            if (environmentDisabled)
                stack.Children.Add(new TextBlock
                {
                    Text = L("此项被环境变量禁用", "Disabled by environment variable"),
                    Foreground = TextMuted,
                    FontSize = FontXs,
                    Margin = new Thickness(0, Space1, 0, 0)
                });
            return (stack, toggle);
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

        return (reminderTile, failureTile, invalidBanner, Save);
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
            FontSize = FontXs,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        };
        var toggle = new CheckBox
        {
            IsEnabled = initial.CanToggle,
            IsChecked = initial.Enabled,
            Cursor = initial.CanToggle ? Cursors.Hand : Cursors.Arrow,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
            ToolTip = CreatePrismToolTip(null, initial.CanToggle
                ? L("开启或关闭本机 .rvt 长期免逐次批准（切换后需重载 MCP）", "Toggle standing local .rvt auto-approval (requires MCP reload)")
                : initial.Reason ?? L("当前授权配置不可通过面板切换", "Current authorization config cannot be toggled from this panel"))
        };
        ToolTipService.SetInitialShowDelay(toggle, 0);
        ToolTipService.SetBetweenShowDelay(toggle, 0);

        var message = new TextBlock
        {
            Foreground = initial.CanToggle ? TextMuted : CoralBrush,
            FontSize = FontXs,
            LineHeight = 18,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, Space2, 0, 0),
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
            if (on && initial.DocumentScope == "listed-documents" && initial.AllowedDocumentCount > 0)
            {
                // Scope restriction is real information the switch cannot express; plain ON/OFF stays label-free.
                SetStateLabel(stateText, IsEn
                    ? $"Only {initial.AllowedDocumentCount} {(initial.AllowedDocumentCount == 1 ? "file" : "files")}"
                    : $"仅 {initial.AllowedDocumentCount} 个文件", TextMuted);
            }
            else
            {
                SetStateLabel(stateText, null);
            }
        }
        UpdateStateLabel();

        void OnToggleChanged()
        {
            approvalDirty = (toggle.IsChecked == true) != initial.Enabled;
            MarkPreferencesDirty();
            UpdateStateLabel();
            if (approvalDirty)
            {
                message.Text = L(
                    "点击「保存设置」后，请重载一次 AI 客户端 MCP 生效（无需重启 Revit）。",
                    "After clicking Save Settings, reload your AI client MCP to apply (no Revit restart needed).");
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
            FontSize = FontXs,
            FontWeight = FontWeights.Medium,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        };
        var toggle = new CheckBox
        {
            IsEnabled = available,
            IsChecked = initialChecked,
            Cursor = available ? Cursors.Hand : Cursors.Arrow,
            VerticalAlignment = VerticalAlignment.Center,
            Template = ToggleSwitchTemplate.Value,
            FocusVisualStyle = KeyboardFocusRingPillStyle.Value,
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
            SetStateLabel(stateText, null);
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
            FontSize = FontXs,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, Space2, 0, 0),
            Visibility = available ? Visibility.Collapsed : Visibility.Visible,
            Text = available ? "" : L("当前使用标准宿主；热重载需要安装热开发宿主。", "Running under the standard host; hot reload requires the hot-dev host.")
        };
        var hotReloadDirty = false;
        toggle.Checked += (_, _) => { hotReloadDirty = true; MarkPreferencesDirty(); UpdateStateLabel(); };
        toggle.Unchecked += (_, _) => { hotReloadDirty = true; MarkPreferencesDirty(); UpdateStateLabel(); };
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
            Margin = new Thickness(0, 0, 0, 14),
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
            Width = 56,
            Height = 56,
            CornerRadius = new CornerRadius(RadiusCard),
            Background = FreezeBrush(Tonal0),
            BorderBrush = BorderSubtle,
            BorderThickness = new Thickness(1),
            Margin = new Thickness(0, 0, Space4, 0),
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
                FontSize = 24,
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
            FontSize = FontXl,
            FontWeight = FontWeights.SemiBold,
            Foreground = TextPrimary,
            VerticalAlignment = VerticalAlignment.Center
        });
        titleRow.Children.Add(CreatePill($"v{snapshot.Version}", SurfacePill, TextMuted, isMono: true, leftMargin: Space2));
        titleRow.Children.Add(CreateUpdateButton());
        titleStack.Children.Add(titleRow);

        var statusRow = new StackPanel
        {
            Orientation = Orientation.Horizontal,
            Margin = new Thickness(0, Space2, 0, 0),
            VerticalAlignment = VerticalAlignment.Center
        };
        statusRow.Children.Add(CreateStatusBadge(snapshot.State, snapshot.GetStateLabel(currentLanguage)));
        statusRow.Children.Add(new TextBlock
        {
            Text = $"Revit {snapshot.RevitVersion} · {L("本地桥接", "Local Bridge")}",
            FontSize = FontSm,
            Foreground = TextMuted,
            Margin = new Thickness(Space2, 0, 0, 0),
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
            CornerRadius = new CornerRadius(RadiusCard),
            Padding = new Thickness(Space1),
            Margin = new Thickness(0, 0, Space2, 0),
            VerticalAlignment = VerticalAlignment.Center,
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
            FontSize = FontXs,
            Padding = new Thickness(Space2, Space1, Space2, Space1),
            Cursor = Cursors.Hand,
            FocusVisualStyle = KeyboardFocusRingStyle.Value,
            Template = SegmentedRadioTemplate.Value
        };
        var enBtn = new RadioButton
        {
            Content = "EN",
            GroupName = "RevitAutoUiLanguage",
            IsChecked = IsEn,
            Foreground = TextSecondary,
            FontSize = FontXs,
            Padding = new Thickness(Space2, Space1, Space2, Space1),
            Margin = new Thickness(2, 0, 0, 0),
            Cursor = Cursors.Hand,
            FocusVisualStyle = KeyboardFocusRingStyle.Value,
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
            Margin = new Thickness(Space2, 0, 0, 0),
            Padding = new Thickness(Space2, 2, Space2, 2),
            MinHeight = 24,
            FontFamily = SansFont,
            FontSize = FontXs,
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
                updateButton.Template = UpdatePillDefaultTemplate.Value;
                updateButton.Foreground = TextSecondary;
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
                updateButton.Template = UpdatePillDefaultTemplate.Value;
                updateButton.Foreground = TextMuted;
                updateButton.FontWeight = FontWeights.Normal;
                updateButton.IsEnabled = false;
                updateButton.Opacity = 0.72;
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
                updateButton.Template = UpdatePillDefaultTemplate.Value;
                updateButton.Foreground = TextMuted;
                updateButton.FontWeight = FontWeights.Normal;
                updateButton.IsEnabled = false;
                updateButton.Opacity = 0.72;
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
        var card = CreateSectionCard(L("桥接服务", "Bridge Service"), accentDot: PrismSky);
        var grid = new Grid { Margin = new Thickness(0, Space3, 0, 0) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        grid.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

        AddMetricCell(grid, 0, 0, L("监听地址", "Endpoint"), snapshot.GetEndpointDisplay(currentLanguage), AccentBrush, isMono: true);
        AddMetricCell(grid, 0, 1, L("构建版本", "Build"), snapshot.VersionDisplay, TextSecondary, isMono: true);
        AddMetricCell(grid, 0, 2, L("通信协议", "Protocol"), snapshot.Protocol, TextSecondary, isMono: true);
        AddMetricCell(grid, 1, 0, L("宿主进程", "Host Process"), $"PID {snapshot.ProcessId}", TextMuted, isMono: true, topMargin: Space3);
        bridgeHealthValueText = AddMetricCell(grid, 1, 1, L("运行统计", "Runtime Stats"), L("暂无请求", "No requests yet"), TextMuted, isMono: true, topMargin: Space3, wrap: true);
        hotReloadReadyValueText = AddMetricCell(grid, 1, 2, L("热重载", "Hot Reload"), L("未由热重载宿主启动", "Not launched by hot-reload host"), TextMuted, isMono: false, topMargin: Space3);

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
        var card = CreateSectionCard(L("当前工作区", "Workspace"), topMargin: 12, accentDot: PrismCyan);
        var stack = (StackPanel)card.Child;

        var docRow = new Grid { Margin = new Thickness(0, 10, 0, 0) };
        docRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        docRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var docDisplay = snapshot.GetDocumentDisplay(currentLanguage);
        var docInfo = new StackPanel();
        docInfo.Children.Add(new TextBlock
        {
            Text = L("活动文档", "Active Document"),
            FontSize = FontXs,
            Foreground = TextMuted
        });
        docInfo.Children.Add(new TextBlock
        {
            Text = docDisplay,
            FontSize = FontLg,
            FontWeight = FontWeights.Medium,
            Foreground = snapshot.DocumentTitle is null ? TextMuted : TextPrimary,
            TextTrimming = TextTrimming.CharacterEllipsis,
            ToolTip = docDisplay,
            Margin = new Thickness(0, Space1, Space3, 0)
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
                badgeStack.Children.Add(CreatePill(saved ? L("已保存", "Saved") : L("未保存", "Unsaved"), bg, FreezeBrush(color), isMono: false, leftMargin: Space2));
            }
            Grid.SetColumn(badgeStack, 1);
            docRow.Children.Add(badgeStack);
        }
        stack.Children.Add(docRow);

        stack.Children.Add(CreateRowDivider());

        stack.Children.Add(new TextBlock
        {
            Text = L("运行目录", "Runtime Directory"),
            FontSize = FontXs,
            Foreground = TextMuted
        });
        var pathRow = new Grid { Margin = new Thickness(0, Space1, 0, 0) };
        pathRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        pathRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        var pathText = new TextBlock
        {
            Text = CompactPath(snapshot.RuntimeDirectory),
            FontFamily = MonoFont,
            FontSize = FontSm,
            Foreground = TextSecondary,
            TextTrimming = TextTrimming.CharacterEllipsis,
            VerticalAlignment = VerticalAlignment.Center,
            ToolTip = CreatePrismToolTip(null, snapshot.RuntimeDirectory)
        };
        ToolTipService.SetInitialShowDelay(pathText, 200);
        Grid.SetColumn(pathText, 0);
        pathRow.Children.Add(pathText);

        const string CopyGlyph = "\uE8C8";
        const string CheckGlyph = "\uE73E";
        var copyPathBtn = new Button
        {
            Content = CopyGlyph,
            FontFamily = IconFont,
            Width = ControlHeightSm,
            Height = ControlHeightSm,
            FontSize = FontSm,
            Foreground = TextMuted,
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Cursor = Cursors.Hand,
            Margin = new Thickness(Space2, 0, 0, 0),
            VerticalAlignment = VerticalAlignment.Center,
            FocusVisualStyle = KeyboardFocusRingStyle.Value,
            Template = CloseButtonTemplate.Value,
            ToolTip = CreatePrismToolTip(null, L("复制完整路径", "Copy full path"))
        };
        System.Windows.Automation.AutomationProperties.SetName(copyPathBtn, L("复制完整路径", "Copy full path"));
        ToolTipService.SetInitialShowDelay(copyPathBtn, 0);
        copyPathBtn.Click += (_, _) =>
        {
            try
            {
                Clipboard.SetText(snapshot.RuntimeDirectory);
                FlashButtonLabel(copyPathBtn, CheckGlyph, CopyGlyph);
            }
            catch (Exception ex)
            {
                Log.Write("Failed to copy runtime directory: " + ex.Message);
            }
        };
        Grid.SetColumn(copyPathBtn, 1);
        pathRow.Children.Add(copyPathBtn);
        stack.Children.Add(pathRow);

        return card;
    }

    private UIElement BuildErrorCard(string errorMessage)
    {
        var border = new Border
        {
            Margin = new Thickness(0, Space3, 0, 0),
            Padding = new Thickness(Space4, Space3, Space4, Space3),
            CornerRadius = new CornerRadius(RadiusCard),
            Background = FreezeBrush(Color.FromArgb(0x1E, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
            BorderBrush = FreezeBrush(Color.FromArgb(0x55, PrismCoral.R, PrismCoral.G, PrismCoral.B)),
            BorderThickness = new Thickness(1)
        };
        border.Child = new TextBlock
        {
            Text = errorMessage,
            FontSize = FontBase,
            Foreground = FreezeBrush(Color.FromRgb(0xFF, 0xB4, 0xAD)),
            TextWrapping = TextWrapping.Wrap
        };
        return border;
    }

    private UIElement BuildActivityCard()
    {
        var layout = new Grid { VerticalAlignment = VerticalAlignment.Stretch };
        layout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });
        layout.RowDefinitions.Add(new RowDefinition { Height = new GridLength(1, GridUnitType.Star) });
        layout.RowDefinitions.Add(new RowDefinition { Height = GridLength.Auto });

        var topStack = new StackPanel();
        var actTitleRow = new StackPanel { Orientation = Orientation.Horizontal, VerticalAlignment = VerticalAlignment.Center };
        actTitleRow.Children.Add(new Ellipse
        {
            Width = 6,
            Height = 6,
            Fill = FreezeBrush(PrismIris),
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(0, 0, Space2, 0)
        });
        actTitleRow.Children.Add(new TextBlock
        {
            Text = L("近期执行记录", "Recent Activity"),
            FontSize = FontSm,
            FontWeight = FontWeights.SemiBold,
            Foreground = TextSecondary,
            VerticalAlignment = VerticalAlignment.Center
        });
        topStack.Children.Add(actTitleRow);

        activityText = new TextBlock
        {
            Foreground = TextPrimary,
            FontSize = FontBase,
            FontWeight = FontWeights.Medium,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, Space3, 0, 0)
        };
        undoText = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = FontXs,
            TextWrapping = TextWrapping.Wrap,
            Margin = new Thickness(0, Space1, 0, 0)
        };
        topStack.Children.Add(activityText);
        topStack.Children.Add(undoText);
        topStack.Children.Add(CreateRowDivider(Space3));
        topStack.Children.Add(new TextBlock
        {
            Text = L("近期 AI 执行批次", "Recent AI Batches"),
            Foreground = TextMuted,
            FontSize = FontXs,
            Margin = new Thickness(0, 0, 0, Space2)
        });
        Grid.SetRow(topStack, 0);
        layout.Children.Add(topStack);

        // Dark rounded container filling the remaining viewport height cleanly
        var listFrame = new Border
        {
            Background = SurfaceDeep,
            BorderBrush = BorderCard,
            BorderThickness = new Thickness(1),
            CornerRadius = new CornerRadius(RadiusCard),
            Padding = new Thickness(Space1),
            MinHeight = 148
        };
        var listContainer = new Grid();

        batchList = new ListBox
        {
            DisplayMemberPath = "Label",
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Foreground = TextPrimary,
            FontSize = FontSm,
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
            FontSize = FontSm,
            HorizontalAlignment = HorizontalAlignment.Center,
            VerticalAlignment = VerticalAlignment.Center
        };

        listContainer.Children.Add(batchList);
        listContainer.Children.Add(batchEmptyHint);
        listFrame.Child = listContainer;
        Grid.SetRow(listFrame, 1);
        layout.Children.Add(listFrame);

        var actionRow = new Grid { Margin = new Thickness(0, Space3, 0, 0) };
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });
        actionRow.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });

        locateButton = CreateActionButton(L("在模型中高亮选中", "Highlight in Model"), primary: false, height: ControlHeightMd);
        locateButton.Click += (_, _) => LocateRequested?.Invoke();
        Grid.SetColumn(locateButton, 0);

        locateMessage = new TextBlock
        {
            Foreground = TextMuted,
            FontSize = FontXs,
            TextWrapping = TextWrapping.Wrap,
            VerticalAlignment = VerticalAlignment.Center,
            Margin = new Thickness(Space3, 0, 0, 0)
        };
        Grid.SetColumn(locateMessage, 1);

        actionRow.Children.Add(locateButton);
        actionRow.Children.Add(locateMessage);
        Grid.SetRow(actionRow, 2);
        layout.Children.Add(actionRow);

        var card = CreateCard(layout, new Thickness(0), new Thickness(Space4));
        card.VerticalAlignment = VerticalAlignment.Stretch;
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
        var grid = new Grid { Margin = new Thickness(0, 14, 0, 0) };
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = new GridLength(1, GridUnitType.Star) });
        grid.ColumnDefinitions.Add(new ColumnDefinition { Width = GridLength.Auto });

        var leftActions = new StackPanel { Orientation = Orientation.Horizontal };

        var openDirBtn = CreateActionButton(L("打开日志目录", "Open Logs"), primary: false);
        openDirBtn.Click += (_, _) =>
        {
            var opened = OpenRuntimeDirectory();
            FlashButtonLabel(openDirBtn, opened ? L("已打开 ✓", "Opened ✓") : L("打开失败", "Failed"), L("打开日志目录", "Open Logs"));
        };
        leftActions.Children.Add(openDirBtn);

        copyButton = CreateActionButton(L("复制状态", "Copy Status"), primary: false);
        copyButton.Margin = new Thickness(Space2, 0, 0, 0);
        copyButton.Click += (_, _) => CopyStatusToClipboard();
        leftActions.Children.Add(copyButton);


        Grid.SetColumn(leftActions, 0);

        // Starts as a quiet secondary button; UpdateConfirmButtonLabel promotes it to primary only when settings are dirty.
        confirmButton = CreateActionButton(L("完成", "Done"), primary: false, minWidth: 96);
        confirmButton.IsDefault = true;
        confirmButton.Click += (_, _) =>
        {
            if (savePreferences is null || savePreferences())
                Close();
        };
        Grid.SetColumn(confirmButton, 1);

        grid.Children.Add(leftActions);
        grid.Children.Add(confirmButton);
        UpdateConfirmButtonLabel();
        return grid;
    }

    private bool OpenRuntimeDirectory()
    {
        try
        {
            Directory.CreateDirectory(snapshot.RuntimeDirectory);
            Process.Start(new ProcessStartInfo
            {
                FileName = snapshot.RuntimeDirectory,
                UseShellExecute = true
            });
            return true;
        }
        catch (Exception ex)
        {
            Log.Write("Failed to open runtime directory: " + ex.Message);
            return false;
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
            copyResetTimer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(1200) };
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

    /// <summary>Shows a state label only when it carries information the toggle itself cannot express.</summary>
    private static void SetStateLabel(TextBlock label, string? text, Brush? brush = null)
    {
        label.Text = text ?? "";
        label.Visibility = string.IsNullOrEmpty(text) ? Visibility.Collapsed : Visibility.Visible;
        if (brush is not null) label.Foreground = brush;
    }

    /// <summary>Temporarily swaps a button's content to confirm an action, then restores it.</summary>
    private static void FlashButtonLabel(Button button, object flashContent, object restoreContent, int milliseconds = 1200)
    {
        if (button.Tag is DispatcherTimer previous) previous.Stop();
        button.Content = flashContent;
        var timer = new DispatcherTimer { Interval = TimeSpan.FromMilliseconds(milliseconds) };
        timer.Tick += (_, _) =>
        {
            timer.Stop();
            button.Content = restoreContent;
            if (ReferenceEquals(button.Tag, timer)) button.Tag = null;
        };
        button.Tag = timer;
        timer.Start();
    }

    /// <summary>Middle-ellipsis path: keeps the drive root and the last two segments (D:\…\revit-auto\runtime).</summary>
    internal static string CompactPath(string path)
    {
        if (string.IsNullOrEmpty(path)) return path;
        var root = System.IO.Path.GetPathRoot(path) ?? "";
        var parts = path.Substring(root.Length).Split(new[] { '\\', '/' }, StringSplitOptions.RemoveEmptyEntries);
        if (parts.Length <= 3) return path;
        var sep = System.IO.Path.DirectorySeparatorChar;
        return root + "…" + sep + parts[^2] + sep + parts[^1];
    }

    private static TextBlock AddMetricCell(Grid grid, int row, int col, string label, string value, Brush valueBrush, bool isMono, double topMargin = 0, bool wrap = false)
    {
        var panel = new StackPanel { Margin = new Thickness(col > 0 ? Space4 : 0, topMargin, 0, 0) };
        panel.Children.Add(new TextBlock
        {
            Text = label,
            FontSize = FontXs,
            Foreground = TextMuted
        });
        var valueBlock = new TextBlock
        {
            Text = value,
            FontFamily = isMono ? MonoFont : SansFont,
            FontSize = wrap ? FontSm : FontBase,
            FontWeight = FontWeights.Medium,
            Foreground = valueBrush,
            TextTrimming = wrap ? TextTrimming.None : TextTrimming.CharacterEllipsis,
            TextWrapping = wrap ? TextWrapping.Wrap : TextWrapping.NoWrap,
            Margin = new Thickness(0, Space1, 0, 0)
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
            Width = 8,
            Height = 8,
            Fill = FreezeBrush(color),
            Margin = new Thickness(0, 0, Space2, 0),
            VerticalAlignment = VerticalAlignment.Center
        });
        panel.Children.Add(new TextBlock
        {
            Text = label,
            FontSize = FontXs,
            FontWeight = FontWeights.Medium,
            Foreground = FreezeBrush(color),
            VerticalAlignment = VerticalAlignment.Center
        });

        return new Border
        {
            Padding = new Thickness(Space2, 2, Space2, 2),
            CornerRadius = new CornerRadius(RadiusSm),
            Background = FreezeBrush(Color.FromArgb(0x22, color.R, color.G, color.B)),
            BorderBrush = FreezeBrush(Color.FromArgb(0x40, color.R, color.G, color.B)),
            BorderThickness = new Thickness(1),
            Child = panel
        };
    }

    private Button CreateIconCloseButton()
    {
        var btn = new Button
        {
            Content = "✕",
            Width = ControlHeightMd,
            Height = ControlHeightMd,
            FontSize = FontBase,
            Foreground = TextMuted,
            Background = Brushes.Transparent,
            BorderThickness = new Thickness(0),
            Cursor = Cursors.Hand,
            VerticalAlignment = VerticalAlignment.Center,
            ToolTip = CreatePrismToolTip(null, L("关闭且不保存 (Esc)", "Close without saving (Esc)"))
        };
        ToolTipService.SetInitialShowDelay(btn, 0);
        btn.Template = CloseButtonTemplate.Value;
        btn.Click += (_, _) => Close();
        return btn;
    }

    /// <summary>
    /// Zero-allocation custom DrawingContext visual replicating the Apple Liquid Glass halftone dock:
    /// dots remain physically fixed to the capsule's micro-grid while a spring-eased periwinkle-white
    /// optical spotlight glides between options, making each stationary dot smoothly grow and shrink
    /// as the light sweeps across it, with a subtle continuous optical breathing ripple.
    /// </summary>
    private sealed class HalftoneDockSpotlight : FrameworkElement, IDisposable
    {
        private const double DotPitch = 5.5;
        private const double LightRadiusX = 76.0;
        private const double LightRadiusY = 30.0;
        private const double GlowWidth = 176.0;
        private const double TextClearInner = 0.85;
        private const double TextClearOuter = 1.60;
        private const double TextClearInnerSq = TextClearInner * TextClearInner;
        private const double TextClearOuterSq = TextClearOuter * TextClearOuter;

        private static readonly SolidColorBrush[] DotAlphaPalette = BuildDotAlphaPalette();
        private static readonly RadialGradientBrush BottomBloomBrush = BuildBottomBloomBrush();
        private static readonly RadialGradientBrush CoreAuraBrush = BuildCoreAuraBrush();

        private readonly double panelWidth;
        private readonly double panelHeight;
        private readonly int slotCount;
        private readonly double slotWidth;
        private readonly double textRx;
        private readonly double textRy;
        private readonly Stopwatch clock = Stopwatch.StartNew();

        private double currentX;
        private double targetX;
        private double velocityX;
        private double hoverBoost;
        private double targetHoverBoost;
        private double lastTickSeconds;
        private double lastRenderSeconds;
        private bool subscribed;
        private bool paused;
        private bool disposed;

        public HalftoneDockSpotlight(double width, double height, double initialX, int slotCount, bool isEnglish)
        {
            panelWidth = width;
            panelHeight = height;
            this.slotCount = Math.Max(1, slotCount);
            slotWidth = width / this.slotCount;
            textRx = isEnglish ? 34.0 : 21.0;
            textRy = 9.5;
            Width = width;
            Height = height;
            IsHitTestVisible = false;
            currentX = initialX;
            targetX = initialX;
            Subscribe();
        }

        public void SetTarget(double x, bool isHovered)
        {
            targetX = Math.Clamp(x, 20.0, panelWidth - 20.0);
            targetHoverBoost = isHovered ? 1.0 : 0.0;
        }

        public void SnapTo(double x)
        {
            currentX = targetX = Math.Clamp(x, 20.0, panelWidth - 20.0);
            velocityX = 0;
            InvalidateVisual();
        }

        public void Pause()
        {
            paused = true;
            Unsubscribe();
        }

        public void Resume()
        {
            if (disposed) return;
            paused = false;
            lastTickSeconds = clock.Elapsed.TotalSeconds;
            Subscribe();
        }

        public void Dispose()
        {
            disposed = true;
            Unsubscribe();
        }

        private void Subscribe()
        {
            if (subscribed || disposed || paused) return;
            subscribed = true;
            lastTickSeconds = clock.Elapsed.TotalSeconds;
            CompositionTarget.Rendering += OnRendering;
        }

        private void Unsubscribe()
        {
            if (!subscribed) return;
            subscribed = false;
            CompositionTarget.Rendering -= OnRendering;
        }

        private void OnRendering(object? sender, EventArgs e)
        {
            if (disposed || paused) return;

            var now = clock.Elapsed.TotalSeconds;
            var dt = Math.Clamp(now - lastTickSeconds, 0.001, 0.05);
            lastTickSeconds = now;

            // Critically-damped spring physics for silky Apple-style magnetic glide & settle
            const double stiffness = 135.0;
            const double damping = 22.5;
            var displacement = targetX - currentX;
            var accel = stiffness * displacement - damping * velocityX;
            velocityX += accel * dt;
            currentX += velocityX * dt;

            var isMoving = Math.Abs(displacement) > 0.25 || Math.Abs(velocityX) > 0.6;
            if (!isMoving)
            {
                currentX = targetX;
                velocityX = 0;
            }

            var boostDelta = targetHoverBoost - hoverBoost;
            if (Math.Abs(boostDelta) > 0.005)
                hoverBoost += boostDelta * Math.Min(1.0, dt * 8.5);
            else
                hoverBoost = targetHoverBoost;

            // Full 60 FPS while gliding between options; smooth 24 FPS while peacefully breathing at rest
            var minInterval = (isMoving || Math.Abs(boostDelta) > 0.01) ? 0.014 : 0.042;
            if (now - lastRenderSeconds < minInterval) return;
            lastRenderSeconds = now;

            InvalidateVisual();
        }

        protected override void OnRender(DrawingContext dc)
        {
            var t = clock.Elapsed.TotalSeconds;
            var breath = 0.5 + 0.5 * Math.Sin(t * 2.1); // gentle continuous breathing [0..1]
            var boost = 0.86 + 0.14 * hoverBoost + 0.06 * breath;

            // 1. Periwinkle-white optical refraction bloom anchored near the bottom glass bevel (1:1 video match)
            var glowLeft = currentX - GlowWidth * 0.5;
            dc.DrawRectangle(CoreAuraBrush, null, new Rect(glowLeft, -4, GlowWidth, panelHeight + 8));
            dc.DrawRectangle(BottomBloomBrush, null, new Rect(glowLeft + 10, panelHeight * 0.22, GlowWidth - 20, panelHeight * 0.92));

            // 2. Physically stationary halftone dot matrix with smooth elliptical text-safe avoidance around tab labels
            var minCol = Math.Max(0, (int)Math.Floor((currentX - LightRadiusX) / DotPitch));
            var maxCol = Math.Min((int)Math.Floor(panelWidth / DotPitch), (int)Math.Ceiling((currentX + LightRadiusX) / DotPitch));
            var centerY = panelHeight * 0.56;
            var textCenterY = panelHeight * 0.5;
            var startY = (panelHeight % DotPitch) * 0.5;
            var maxPaletteIdx = DotAlphaPalette.Length - 1;

            for (var col = minCol; col <= maxCol; col++)
            {
                var gx = col * DotPitch + 2.75;
                var dx = gx - currentX;
                var nx = dx / LightRadiusX;
                var nx2 = nx * nx;
                if (nx2 >= 1.0) continue;

                var slotIdx = Math.Clamp((int)(gx / slotWidth), 0, slotCount - 1);
                var tx = (gx - (slotIdx + 0.5) * slotWidth) / textRx;
                var tx2 = tx * tx;

                for (var gy = startY + 2.0; gy < panelHeight - 1.0; gy += DotPitch)
                {
                    var dy = gy - centerY;
                    var ny = dy / LightRadiusY;
                    var distSq = nx2 + ny * ny;
                    if (distSq >= 1.0) continue;

                    // Optical text-safe cushion: clear behind character strokes, smoothly feathering into surrounding dots
                    var ty = (gy - textCenterY) / textRy;
                    var tdSq = tx2 + ty * ty;
                    if (tdSq <= TextClearInnerSq) continue;

                    double textMask;
                    if (tdSq < TextClearOuterSq)
                    {
                        var s = (Math.Sqrt(tdSq) - TextClearInner) / (TextClearOuter - TextClearInner);
                        textMask = s * s * (3.0 - 2.0 * s);
                    }
                    else
                    {
                        textMask = 1.0;
                    }

                    var dist = Math.Sqrt(distSq);
                    // Subtle radial optical ripple so stationary dots gently breathe & shimmer alive
                    var ripple = 0.88 + 0.12 * Math.Sin(t * 2.6 - dist * 4.4 + col * 0.22);
                    var falloff = Math.Pow(1.0 - dist, 1.38) * boost * ripple * textMask;
                    if (falloff <= 0.05) continue;

                    var radius = 0.36 + 1.34 * Math.Min(1.0, falloff);
                    var paletteIdx = Math.Clamp((int)(falloff * maxPaletteIdx), 0, maxPaletteIdx);
                    dc.DrawEllipse(DotAlphaPalette[paletteIdx], null, new Point(gx, gy), radius, radius);
                }
            }
        }

        private static SolidColorBrush[] BuildDotAlphaPalette()
        {
            const int steps = 20;
            var palette = new SolidColorBrush[steps];
            for (var i = 0; i < steps; i++)
            {
                var frac = (i + 1.0) / steps;
                var alpha = (byte)Math.Clamp((int)(frac * 245), 10, 245);
                var r = (byte)(0xB2 + (int)((0xF5 - 0xB2) * frac));
                var g = (byte)(0xC8 + (int)((0xF8 - 0xC8) * frac));
                var b = (byte)0xFF;
                palette[i] = FreezeBrush(Color.FromArgb(alpha, r, g, b));
            }
            return palette;
        }

        private static RadialGradientBrush BuildCoreAuraBrush()
        {
            var brush = new RadialGradientBrush
            {
                Center = new Point(0.5, 0.62),
                GradientOrigin = new Point(0.5, 0.62),
                RadiusX = 0.50,
                RadiusY = 0.56,
                GradientStops = new GradientStopCollection
                {
                    new(Color.FromArgb(0x6E, 0x6B, 0x8A, 0xF5), 0.0),
                    new(Color.FromArgb(0x36, 0x4E, 0x72, 0xDC), 0.48),
                    new(Color.FromArgb(0x12, 0x38, 0xBD, 0xF8), 0.78),
                    new(Colors.Transparent, 1.0)
                }
            };
            brush.Freeze();
            return brush;
        }

        private static RadialGradientBrush BuildBottomBloomBrush()
        {
            var brush = new RadialGradientBrush
            {
                Center = new Point(0.5, 0.88),
                GradientOrigin = new Point(0.5, 0.88),
                RadiusX = 0.48,
                RadiusY = 0.55,
                GradientStops = new GradientStopCollection
                {
                    new(Color.FromArgb(0xA8, 0xC8, 0xDA, 0xFF), 0.0),
                    new(Color.FromArgb(0x5A, 0x7A, 0x98, 0xFF), 0.42),
                    new(Colors.Transparent, 1.0)
                }
            };
            brush.Freeze();
            return brush;
        }
    }
}
