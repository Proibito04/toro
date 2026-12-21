package it.toro.app.core.ui

import androidx.compose.animation.Crossfade
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.BasicTextField
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material3.*
import androidx.compose.material3.pulltorefresh.PullToRefreshBox
import androidx.compose.material3.pulltorefresh.PullToRefreshDefaults
import androidx.compose.material3.pulltorefresh.rememberPullToRefreshState
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.SolidColor
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.unit.sp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import it.toro.app.R
import it.toro.app.core.theme.Bosco
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.theme.rememberReducedMotion
import kotlin.math.PI
import kotlin.math.sin
import kotlinx.coroutines.delay

/**
 * The eb monogram from the brand kit. It is always one piece, in its own proportions (1.51 x H),
 * and it never moves: progress is shown next to it, not on it.
 */
@Composable
fun EbMark(
    modifier: Modifier = Modifier,
    height: Dp = 22.dp,
    tint: Color = ToroThemeTokens.colors.mark,
) {
    Icon(
        painter = painterResource(R.drawable.ic_eb_mark),
        contentDescription = null,
        tint = tint,
        modifier = modifier.size(width = height * MARK_RATIO, height = height),
    )
}

private const val MARK_RATIO = 1.507f

/** The short Ottone rule the brand kit places under a title */
@Composable
fun Filetto(modifier: Modifier = Modifier) {
    Box(modifier.size(width = 28.dp, height = 1.5.dp).background(ToroThemeTokens.colors.filetto))
}

/** Three dots that fade in turn while Toro or Codex works. They stay in place. */
@Composable
fun CuteThinkingDots(
    modifier: Modifier = Modifier,
    color: Color = MaterialTheme.colorScheme.primary,
    dotSize: Dp = 6.dp,
) {
    val reduced = rememberReducedMotion()
    val phaseState: State<Float>? = if (reduced) null else {
        val transition = rememberInfiniteTransition(label = "thinkingDots")
        transition.animateFloat(
            initialValue = 0f,
            targetValue = (2f * PI).toFloat(),
            animationSpec = infiniteRepeatable(
                animation = tween(1050),
                repeatMode = RepeatMode.Restart,
            ),
            label = "wave",
        )
    }

    Row(
        modifier = modifier,
        horizontalArrangement = Arrangement.spacedBy(4.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        repeat(3) { idx ->
            Box(
                Modifier
                    .size(dotSize)
                    .graphicsLayer {
                        val offset = if (phaseState == null) 0f else sin(phaseState.value - idx * 0.9f).coerceAtLeast(-0.3f)
                        alpha = 0.45f + 0.55f * ((offset + 0.3f) / 1.3f).coerceIn(0f, 1f)
                    }
                    .clip(CircleShape)
                    .background(color)
            )
        }
    }
}

/**
 * Live status dot for SSE status, running Codex sessions, or active jobs.
 * Pulses only when actively animating so LTPO displays can idle cleanly when static.
 */
@Composable
fun LivePulseDot(
    color: Color,
    modifier: Modifier = Modifier,
    size: Dp = 8.dp,
    pulsing: Boolean = true,
) {
    val reduced = rememberReducedMotion()
    val haloScaleState: State<Float>? = if (pulsing && !reduced) {
        val transition = rememberInfiniteTransition(label = "liveDot")
        transition.animateFloat(
            initialValue = 1f,
            targetValue = 2.1f,
            animationSpec = infiniteRepeatable(
                animation = tween(1500, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Restart,
            ),
            label = "haloScale",
        )
    } else null

    Box(modifier.size(size * 2), contentAlignment = Alignment.Center) {
        Box(
            Modifier
                .size(size)
                .graphicsLayer {
                    if (haloScaleState != null) {
                        val s = haloScaleState.value
                        scaleX = s
                        scaleY = s
                        alpha = (1f - (s - 1f) / 1.1f).coerceIn(0f, 0.45f)
                    } else {
                        scaleX = 1.65f
                        scaleY = 1.65f
                        alpha = 0.22f
                    }
                }
                .clip(CircleShape)
                .background(color)
        )
        Box(
            Modifier
                .size(size)
                .clip(CircleShape)
                .background(color)
        )
    }
}

@Composable
fun AnimatedCheckCircle(
    checked: Boolean,
    onToggle: () -> Unit,
    contentDesc: String,
    enabled: Boolean = true,
    accentColor: Color = MaterialTheme.colorScheme.primary,
    modifier: Modifier = Modifier,
) {
    val haptics = rememberToroHaptics()
    val fillColor by animateColorAsState(
        targetValue = if (checked) accentColor else Color.Transparent,
        animationSpec = ToroMotion.fastTween(80),
        label = "checkFill",
    )
    val checkAlpha = animateFloatAsState(
        targetValue = if (checked) 1f else 0f,
        animationSpec = ToroMotion.fastTween(80),
        label = "checkMark",
    )

    Box(
        modifier = modifier
            .size(48.dp)
            .clip(CircleShape)
            .clickable(
                enabled = enabled,
                role = Role.Checkbox,
                onClickLabel = contentDesc,
                onClick = {
                    if (checked) haptics.tick() else haptics.confirm()
                    onToggle()
                },
            )
            .semantics { contentDescription = contentDesc },
        contentAlignment = Alignment.Center,
    ) {
        Surface(
            modifier = Modifier.size(24.dp),
            shape = CircleShape,
            color = fillColor,
            border = BorderStroke(1.6.dp, if (checked) accentColor else MaterialTheme.colorScheme.outline),
        ) {
            Box(contentAlignment = Alignment.Center) {
                Icon(
                    imageVector = Icons.Rounded.Check,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.onPrimary,
                    modifier = Modifier.size(15.dp).graphicsLayer { alpha = checkAlpha.value },
                )
            }
        }
    }
}

/** Flat card on Bosco or Carta with a hairline border. Pressing it ripples; it never changes size. */
@Composable
fun ToroCard(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    containerColor: Color = ToroThemeTokens.colors.cardSurface,
    borderColor: Color = ToroThemeTokens.colors.subtleBorder,
    shape: RoundedCornerShape = RoundedCornerShape(16.dp),
    contentPadding: PaddingValues = PaddingValues(16.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    Surface(
        modifier = modifier.then(
            if (onClick != null) Modifier.clip(shape).clickable(onClick = onClick) else Modifier
        ),
        shape = shape,
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
    ) {
        Column(Modifier.padding(contentPadding), content = content)
    }
}

@Composable
fun ChannelBadge(
    channel: String,
    modifier: Modifier = Modifier,
) {
    val norm = channel.lowercase()
    val label = when {
        "whatsapp" in norm -> "WhatsApp"
        "telegram" in norm -> "Telegram"
        "email" in norm || "mail" in norm -> "Email"
        "codex" in norm -> "Codex"
        else -> channel.replaceFirstChar { it.uppercase() }
    }
    ToroTag(label, modifier)
}

/** Small label on a quiet fill. Pass [mono] for slugs and ids. */
@Composable
fun ToroTag(
    label: String,
    modifier: Modifier = Modifier,
    mono: Boolean = false,
    containerColor: Color = MaterialTheme.colorScheme.surfaceContainerHigh,
    contentColor: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    Surface(modifier = modifier, shape = RoundedCornerShape(6.dp), color = containerColor) {
        Text(
            text = label,
            style = if (mono) ToroMonoLabel else MaterialTheme.typography.labelMedium,
            color = contentColor,
            maxLines = 1,
            overflow = TextOverflow.Ellipsis,
            modifier = Modifier.padding(horizontal = 8.dp, vertical = 3.dp),
        )
    }
}

@Composable
fun PriorityPill(
    label: String,
    urgent: Boolean = true,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    ToroTag(
        label = label,
        modifier = modifier,
        containerColor = if (urgent) scheme.primary else scheme.surfaceContainerHigh,
        contentColor = if (urgent) scheme.onPrimary else scheme.onSurfaceVariant,
    )
}

@Composable
fun ToroSectionHeader(
    title: String,
    count: Int? = null,
    trailing: (@Composable () -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Row(
        modifier = modifier.fillMaxWidth().padding(horizontal = 20.dp, vertical = 6.dp),
        verticalAlignment = Alignment.CenterVertically,
    ) {
        Text(
            text = title,
            style = MaterialTheme.typography.titleMedium,
            color = MaterialTheme.colorScheme.onBackground,
            modifier = Modifier.semantics { heading() },
        )
        if (count != null && count > 0) {
            Spacer(Modifier.width(8.dp))
            Text(count.toString(), style = ToroMonoLabel, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Spacer(Modifier.weight(1f))
        trailing?.invoke()
    }
}

/**
 * Header shared by the main screens. Every line has a fixed height, so the title sits at the same
 * point in each tab, and the offline notice replaces the caption instead of pushing the page down.
 */
@Composable
fun ToroScreenHeader(
    title: String,
    caption: String,
    offline: Boolean,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
    titleTrailing: (@Composable RowScope.() -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Column(
        modifier
            .fillMaxWidth()
            .statusBarsPadding()
            .padding(start = 20.dp, end = 8.dp, top = 6.dp, bottom = 10.dp)
    ) {
        Row(Modifier.fillMaxWidth().height(48.dp), verticalAlignment = Alignment.CenterVertically) {
            EbMark()
            SyncCaption(caption, offline, onRetry, Modifier.weight(1f).padding(start = 12.dp, end = 8.dp))
            actions()
        }
        Row(
            Modifier.padding(top = 4.dp).heightIn(min = 44.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(12.dp),
        ) {
            Text(
                title,
                style = MaterialTheme.typography.displaySmall,
                color = MaterialTheme.colorScheme.onBackground,
                modifier = Modifier.semantics { heading() },
            )
            titleTrailing?.invoke(this)
        }
    }
}

/** One line that reads [caption], or "Offline" with a retry while the last sync failed */
@Composable
fun SyncCaption(
    caption: String,
    offline: Boolean,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Crossfade(offline, modifier, animationSpec = ToroMotion.fastTween(200), label = "syncCaption") { isOffline ->
        if (isOffline) {
            Row(
                Modifier
                    .clip(RoundedCornerShape(8.dp))
                    .clickable(onClickLabel = "Riprova", role = Role.Button, onClick = onRetry)
                    .heightIn(min = 40.dp)
                    .semantics { liveRegion = LiveRegionMode.Polite },
                verticalAlignment = Alignment.CenterVertically,
                horizontalArrangement = Arrangement.spacedBy(6.dp),
            ) {
                Icon(Icons.Rounded.CloudOff, null, Modifier.size(16.dp), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                Text(
                    "Offline",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                )
                Text(
                    "Riprova",
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.primary,
                    textDecoration = TextDecoration.Underline,
                    maxLines = 1,
                )
            }
        } else {
            Box(Modifier.heightIn(min = 40.dp), contentAlignment = Alignment.CenterStart) {
                Text(
                    caption,
                    style = MaterialTheme.typography.labelMedium,
                    color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                )
            }
        }
    }
}

/** Top row of a page opened from another one, with a progress line that never pushes the content */
@Composable
fun ToroBackHeader(
    title: String,
    onBack: () -> Unit,
    working: Boolean,
    modifier: Modifier = Modifier,
    subtitle: (@Composable () -> Unit)? = null,
    actions: @Composable RowScope.() -> Unit = {},
) {
    Column(modifier.fillMaxWidth()) {
        Row(
            Modifier.fillMaxWidth().padding(horizontal = 8.dp, vertical = 4.dp).heightIn(min = 52.dp),
            verticalAlignment = Alignment.CenterVertically,
        ) {
            IconButton(onClick = onBack, modifier = Modifier.size(48.dp)) {
                Icon(Icons.AutoMirrored.Rounded.ArrowBack, "Indietro")
            }
            Column(Modifier.weight(1f).padding(horizontal = 4.dp)) {
                Text(
                    title,
                    style = MaterialTheme.typography.titleLarge,
                    maxLines = 1,
                    overflow = TextOverflow.Ellipsis,
                    modifier = Modifier.semantics { heading() },
                )
                subtitle?.invoke()
            }
            actions()
        }
        ToroProgressLine(working)
    }
}

/** Heading inside a page or card */
@Composable
fun ToroCaption(
    text: String,
    modifier: Modifier = Modifier,
    color: Color = MaterialTheme.colorScheme.onSurfaceVariant,
) {
    Text(text, modifier, style = MaterialTheme.typography.labelMedium, color = color)
}

/** Reveals [content] only when waiting takes long enough to notice, so quick loads never flash */
@Composable
fun AfterDelay(delayMs: Long = 250, content: @Composable () -> Unit) {
    var due by remember { mutableStateOf(false) }
    LaunchedEffect(Unit) {
        delay(delayMs)
        due = true
    }
    if (due) content()
}

/** Activity line that always keeps its 2dp, so the content below stays where it is */
@Composable
fun ToroProgressLine(active: Boolean, modifier: Modifier = Modifier) {
    Box(modifier.fillMaxWidth().height(2.dp)) {
        if (active) AfterDelay {
            LinearProgressIndicator(
                Modifier.fillMaxSize(),
                color = ToroThemeTokens.colors.accent,
                trackColor = Color.Transparent,
                gapSize = 0.dp,
            )
        }
    }
}

/** Still placeholders for the very first load, when there is no local copy yet */
@Composable
fun ToroSkeleton(rows: Int = 4, rowHeight: Dp = 104.dp, modifier: Modifier = Modifier) {
    Column(modifier.fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(10.dp)) {
        AfterDelay {
            repeat(rows) { index ->
                Box(
                    Modifier
                        .fillMaxWidth()
                        .height(rowHeight)
                        .graphicsLayer { alpha = 1f - index * (0.7f / rows) }
                        .clip(RoundedCornerShape(16.dp))
                        .background(ToroThemeTokens.colors.cardSurface)
                )
            }
        }
    }
}

/**
 * Pull to refresh that spins only when the user pulled. Live updates and tab changes also set
 * [isLoading], and they refresh in silence.
 */
@Composable
fun ToroPullToRefresh(
    isLoading: Boolean,
    onRefresh: () -> Unit,
    modifier: Modifier = Modifier,
    content: @Composable BoxScope.() -> Unit,
) {
    val haptics = rememberToroHaptics()
    var pulled by remember { mutableStateOf(false) }
    LaunchedEffect(pulled, isLoading) {
        if (pulled && !isLoading) {
            delay(350)
            pulled = false
        }
    }
    val state = rememberPullToRefreshState()
    PullToRefreshBox(
        isRefreshing = pulled,
        onRefresh = {
            haptics.tick()
            pulled = true
            onRefresh()
        },
        modifier = modifier,
        state = state,
        indicator = {
            PullToRefreshDefaults.Indicator(
                state = state,
                isRefreshing = pulled,
                containerColor = MaterialTheme.colorScheme.surfaceContainerHigh,
                color = MaterialTheme.colorScheme.primary,
                modifier = Modifier.align(Alignment.TopCenter).statusBarsPadding(),
            )
        },
        content = content,
    )
}

/**
 * Text field and round button used wherever Edoardo writes to Toro. It looks the same while a
 * message is on its way, so the keyboard stays open and nothing around it shifts.
 */
@Composable
fun ToroComposer(
    value: String,
    onValueChange: (String) -> Unit,
    placeholder: String,
    actionIcon: ImageVector,
    actionLabel: String,
    actionEnabled: Boolean,
    onAction: () -> Unit,
    modifier: Modifier = Modifier,
    fieldModifier: Modifier = Modifier,
    enabled: Boolean = true,
    working: Boolean = false,
    maxLines: Int = 5,
    leading: (@Composable () -> Unit)? = null,
) {
    val scheme = MaterialTheme.colorScheme
    Row(modifier, verticalAlignment = Alignment.Bottom, horizontalArrangement = Arrangement.spacedBy(8.dp)) {
        Surface(
            shape = RoundedCornerShape(26.dp),
            color = ToroThemeTokens.colors.cardSurface,
            border = BorderStroke(1.dp, scheme.outline.copy(alpha = 0.7f)),
            modifier = Modifier.weight(1f),
        ) {
            Row(
                Modifier.heightIn(min = 52.dp).padding(start = if (leading == null) 18.dp else 4.dp, end = 16.dp),
                verticalAlignment = Alignment.Bottom,
            ) {
                if (leading != null) Box(Modifier.padding(bottom = 2.dp)) { leading() }
                BasicTextField(
                    value = value,
                    onValueChange = onValueChange,
                    enabled = enabled,
                    maxLines = maxLines,
                    textStyle = MaterialTheme.typography.bodyLarge.copy(color = scheme.onSurface),
                    cursorBrush = SolidColor(scheme.primary),
                    keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
                    modifier = fieldModifier.weight(1f).semantics { contentDescription = placeholder },
                    decorationBox = { field ->
                        Box(Modifier.padding(vertical = 13.dp), contentAlignment = Alignment.CenterStart) {
                            if (value.isEmpty()) {
                                Text(
                                    placeholder,
                                    style = MaterialTheme.typography.bodyLarge,
                                    color = scheme.onSurfaceVariant,
                                    maxLines = 1,
                                    overflow = TextOverflow.Ellipsis,
                                )
                            }
                            field()
                        }
                    },
                )
            }
        }
        val active = actionEnabled || working
        FilledIconButton(
            onClick = onAction,
            enabled = active,
            modifier = Modifier.size(52.dp),
            colors = IconButtonDefaults.filledIconButtonColors(
                containerColor = scheme.primary,
                contentColor = scheme.onPrimary,
                disabledContainerColor = scheme.surfaceContainerHigh,
                disabledContentColor = scheme.onSurfaceVariant.copy(alpha = 0.6f),
            ),
        ) {
            if (working) CuteThinkingDots(color = scheme.onPrimary, dotSize = 5.dp)
            else Icon(actionIcon, actionLabel)
        }
    }
}

/**
 * Room for the bottom bar or the keyboard, whichever is taller. A page keeps its bottom edge until
 * the keyboard rises above the bar, so opening it moves things once and in one direction.
 */
@Composable
fun Modifier.dockOrKeyboardPadding(bottomInset: Dp): Modifier = windowInsetsPadding(
    WindowInsets(bottom = bottomInset)
        .union(WindowInsets.navigationBars)
        .union(WindowInsets.ime)
        .only(WindowInsetsSides.Bottom)
)

@Composable
fun ToroEmptyState(
    title: String,
    subtitle: String,
    icon: ImageVector? = null,
    actionLabel: String? = null,
    onAction: (() -> Unit)? = null,
    modifier: Modifier = Modifier,
) {
    Column(
        modifier = modifier.fillMaxWidth().padding(horizontal = 28.dp, vertical = 32.dp),
        horizontalAlignment = Alignment.Start,
    ) {
        if (icon != null) {
            Icon(icon, contentDescription = null, tint = MaterialTheme.colorScheme.primary, modifier = Modifier.size(28.dp))
        } else {
            EbMark(height = 26.dp)
        }
        Spacer(Modifier.height(16.dp))
        Text(title, style = MaterialTheme.typography.headlineMedium, color = MaterialTheme.colorScheme.onBackground)
        Filetto(Modifier.padding(vertical = 12.dp))
        Text(
            subtitle,
            style = MaterialTheme.typography.bodyMedium,
            color = MaterialTheme.colorScheme.onSurfaceVariant,
        )
        if (actionLabel != null && onAction != null) {
            Spacer(Modifier.height(16.dp))
            FilledTonalButton(onClick = onAction, shape = RoundedCornerShape(14.dp)) {
                Text(actionLabel)
            }
        }
    }
}

data class DockTab(
    val id: String,
    val label: String,
    val icon: ImageVector,
    val badgeCount: Int = 0,
    val badgeUrgent: Boolean = false,
)

/** Height of [ToroDock] without the system navigation bar */
val DockHeight = 66.dp

/**
 * Bottom navigation. It stays put, also behind the keyboard: only the highlight fades between tabs.
 */
@Composable
fun ToroDock(
    tabs: List<DockTab>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val scheme = MaterialTheme.colorScheme
    val haptics = rememberToroHaptics()

    Column(modifier.fillMaxWidth().background(scheme.background)) {
        HorizontalDivider(color = ToroThemeTokens.colors.subtleBorder)
        Row(Modifier.fillMaxWidth().navigationBarsPadding().height(DockHeight - 1.dp)) {
            tabs.forEachIndexed { index, tab ->
                val selected = index == selectedIndex
                val highlight by animateColorAsState(
                    targetValue = if (selected) scheme.primaryContainer else scheme.primaryContainer.copy(alpha = 0f),
                    animationSpec = ToroMotion.fastTween(140),
                    label = "dockHighlight",
                )
                val content by animateColorAsState(
                    targetValue = if (selected) scheme.onBackground else scheme.onSurfaceVariant,
                    animationSpec = ToroMotion.fastTween(140),
                    label = "dockContent",
                )
                Column(
                    modifier = Modifier
                        .weight(1f)
                        .fillMaxHeight()
                        .selectable(
                            selected = selected,
                            interactionSource = null,
                            indication = null,
                            role = Role.Tab,
                            onClick = {
                                if (!selected) haptics.tick()
                                onSelect(index)
                            },
                        ),
                    horizontalAlignment = Alignment.CenterHorizontally,
                    verticalArrangement = Arrangement.Center,
                ) {
                    Box(
                        Modifier.size(width = 60.dp, height = 32.dp).background(highlight, CircleShape),
                        contentAlignment = Alignment.Center,
                    ) {
                        Icon(tab.icon, contentDescription = null, tint = content, modifier = Modifier.size(23.dp))
                        if (tab.badgeCount > 0) {
                            Text(
                                text = if (tab.badgeCount > 99) "99+" else tab.badgeCount.toString(),
                                style = ToroMonoLabel.copy(fontSize = 11.sp, lineHeight = 16.sp, fontWeight = FontWeight.Medium),
                                color = if (tab.badgeUrgent) scheme.onPrimary else Bosco,
                                textAlign = TextAlign.Center,
                                maxLines = 1,
                                modifier = Modifier
                                    .align(Alignment.TopEnd)
                                    .clip(CircleShape)
                                    .background(if (tab.badgeUrgent) scheme.primary else scheme.outline)
                                    .widthIn(min = 18.dp)
                                    .padding(horizontal = 4.dp, vertical = 1.dp),
                            )
                        }
                    }
                    Spacer(Modifier.height(3.dp))
                    Text(tab.label, style = MaterialTheme.typography.labelSmall, color = content, maxLines = 1)
                }
            }
        }
    }
}

@Composable
fun StatusBarScrim(modifier: Modifier = Modifier) {
    val bg = MaterialTheme.colorScheme.background
    Column(modifier = modifier.fillMaxWidth()) {
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .windowInsetsTopHeight(WindowInsets.statusBars)
                .background(bg)
        )
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(6.dp)
                .background(
                    Brush.verticalGradient(
                        0.0f to bg,
                        1.0f to Color.Transparent,
                    )
                )
        )
    }
}

@Composable
fun ToroSheetStatusBarSync() {
    val view = LocalView.current
    val isDark = ToroThemeTokens.colors.isDark
    SideEffect {
        val window = (view.parent as? DialogWindowProvider)?.window ?: return@SideEffect
        WindowCompat.getInsetsController(window, view).apply {
            isAppearanceLightStatusBars = !isDark
            isAppearanceLightNavigationBars = !isDark
        }
    }
}
