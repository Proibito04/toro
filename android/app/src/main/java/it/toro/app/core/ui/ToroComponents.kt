package it.toro.app.core.ui

import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.animateColorAsState
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.RepeatMode
import androidx.compose.animation.core.animateDpAsState
import androidx.compose.animation.core.animateFloat
import androidx.compose.animation.core.animateFloatAsState
import androidx.compose.animation.core.infiniteRepeatable
import androidx.compose.animation.core.rememberInfiniteTransition
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.scaleIn
import androidx.compose.animation.scaleOut
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.Canvas
import androidx.compose.foundation.background
import androidx.compose.foundation.clickable
import androidx.compose.foundation.interaction.MutableInteractionSource
import androidx.compose.foundation.interaction.collectIsPressedAsState
import androidx.compose.foundation.layout.*
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material3.*
import androidx.compose.runtime.*
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.draw.clip
import androidx.compose.ui.graphics.Brush
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.graphics.StrokeCap
import androidx.compose.ui.graphics.drawscope.Stroke
import androidx.compose.ui.graphics.graphicsLayer
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.contentDescription
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.Dp
import androidx.compose.ui.unit.dp
import androidx.compose.ui.window.DialogWindowProvider
import androidx.core.view.WindowCompat
import it.toro.app.R
import it.toro.app.core.theme.ToroMonoLabel
import it.toro.app.core.theme.ToroMotion
import it.toro.app.core.theme.ToroThemeTokens
import it.toro.app.core.theme.rememberReducedMotion
import kotlin.math.PI
import kotlin.math.sin

/**
 * Edoardo Balzano geometric Portico brand emblem, optionally with a subtle alive breathing glow.
 */
@Composable
fun PorticoMark(
    modifier: Modifier = Modifier,
    size: Dp = 24.dp,
    tint: Color = MaterialTheme.colorScheme.primary,
    alive: Boolean = false,
) {
    val reduced = rememberReducedMotion()
    val scaleState: State<Float>? = if (alive && !reduced) {
        val transition = rememberInfiniteTransition(label = "porticoPulse")
        transition.animateFloat(
            initialValue = 0.96f,
            targetValue = 1.05f,
            animationSpec = infiniteRepeatable(
                animation = tween(1400, easing = FastOutSlowInEasing),
                repeatMode = RepeatMode.Reverse,
            ),
            label = "porticoScale",
        )
    } else null

    Icon(
        painter = painterResource(R.drawable.ic_toro_portico),
        contentDescription = null,
        tint = tint,
        modifier = modifier
            .size(size)
            .graphicsLayer {
                val s = scaleState?.value ?: 1f
                scaleX = s
                scaleY = s
            },
    )
}

/**
 * Cute Telegram-style 3-dot wave indicator when Toro is thinking or Codex is running.
 */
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
                        translationY = (-offset * 3.5f).dp.toPx()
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

/**
 * Cute spring-animated check circle with subtle celebratory ring pop (Telegram-feel).
 */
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
    val reduced = rememberReducedMotion()
    val scaleState = animateFloatAsState(
        targetValue = if (checked) 1.06f else 1f,
        animationSpec = if (reduced) ToroMotion.fastTween(1) else ToroMotion.microBounce(),
        label = "checkScale",
    )
    val fillColor by animateColorAsState(
        targetValue = if (checked) accentColor else Color.Transparent,
        animationSpec = ToroMotion.fastTween(180),
        label = "checkFill",
    )
    val borderColor by animateColorAsState(
        targetValue = if (checked) accentColor else MaterialTheme.colorScheme.outline,
        animationSpec = ToroMotion.fastTween(180),
        label = "checkBorder",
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
            modifier = Modifier
                .size(24.dp)
                .graphicsLayer {
                    val s = scaleState.value
                    scaleX = s
                    scaleY = s
                },
            shape = CircleShape,
            color = fillColor,
            border = BorderStroke(1.8.dp, borderColor),
        ) {
            Box(contentAlignment = Alignment.Center) {
                AnimatedVisibility(
                    visible = checked,
                    enter = scaleIn(ToroMotion.microBounce()) + fadeIn(ToroMotion.fastTween(120)),
                    exit = scaleOut(ToroMotion.fastTween(100)) + fadeOut(ToroMotion.fastTween(100)),
                ) {
                    Icon(
                        imageVector = Icons.Rounded.Check,
                        contentDescription = null,
                        tint = MaterialTheme.colorScheme.onPrimary,
                        modifier = Modifier.size(15.dp),
                    )
                }
            }
        }
    }
}

/**
 * Editorial tactile card using Bosco/Carta surfaces with delicate press-scale spring.
 */
@Composable
fun ToroCard(
    modifier: Modifier = Modifier,
    onClick: (() -> Unit)? = null,
    containerColor: Color = ToroThemeTokens.colors.cardSurface,
    borderColor: Color = ToroThemeTokens.colors.subtleBorder,
    shape: RoundedCornerShape = RoundedCornerShape(22.dp),
    contentPadding: PaddingValues = PaddingValues(16.dp),
    content: @Composable ColumnScope.() -> Unit,
) {
    val interaction = remember { MutableInteractionSource() }
    val pressed by interaction.collectIsPressedAsState()
    val reduced = rememberReducedMotion()
    val scaleState = animateFloatAsState(
        targetValue = if (pressed && onClick != null && !reduced) 0.985f else 1f,
        animationSpec = ToroMotion.snappySpring(),
        label = "cardScale",
    )
    val cardModifier = modifier
        .graphicsLayer {
            val s = scaleState.value
            scaleX = s
            scaleY = s
        }
        .then(
            if (onClick != null) {
                Modifier.clip(shape).clickable(interactionSource = interaction, indication = ripple(), onClick = onClick)
            } else Modifier
        )

    Surface(
        modifier = cardModifier,
        shape = shape,
        color = containerColor,
        border = BorderStroke(1.dp, borderColor),
        tonalElevation = 0.dp,
    ) {
        Column(Modifier.padding(contentPadding), content = content)
    }
}

@Composable
fun ChannelBadge(
    channel: String,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    val norm = channel.lowercase()
    val (label, tint) = when {
        "whatsapp" in norm -> "WhatsApp" to ext.whatsapp
        "telegram" in norm -> "Telegram" to ext.telegram
        "email" in norm || "mail" in norm -> "Email" to ext.email
        "codex" in norm -> "Codex" to ext.codex
        else -> channel.replaceFirstChar { it.uppercase() } to MaterialTheme.colorScheme.primary
    }
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(8.dp),
        color = tint.copy(alpha = 0.13f),
    ) {
        Text(
            text = label,
            style = ToroMonoLabel,
            color = tint,
            maxLines = 1,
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
    val ext = ToroThemeTokens.colors
    val bg = if (urgent) ext.brassContainer else MaterialTheme.colorScheme.surfaceContainerHigh
    val fg = if (urgent) ext.onBrassContainer else MaterialTheme.colorScheme.onSurfaceVariant
    Surface(
        modifier = modifier,
        shape = RoundedCornerShape(999.dp),
        color = bg,
    ) {
        Row(
            modifier = Modifier.padding(horizontal = 9.dp, vertical = 3.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(5.dp),
        ) {
            if (urgent) {
                Box(Modifier.size(6.dp).clip(CircleShape).background(ext.brass))
            }
            Text(label, style = ToroMonoLabel, color = fg, maxLines = 1)
        }
    }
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
            Surface(
                shape = RoundedCornerShape(999.dp),
                color = MaterialTheme.colorScheme.primaryContainer,
            ) {
                Text(
                    text = count.toString(),
                    style = ToroMonoLabel,
                    color = MaterialTheme.colorScheme.onPrimaryContainer,
                    modifier = Modifier.padding(horizontal = 8.dp, vertical = 2.dp),
                )
            }
        }
        Spacer(Modifier.weight(1f))
        trailing?.invoke()
    }
}

@Composable
fun OfflineNoticePill(
    message: String,
    onRetry: () -> Unit,
    modifier: Modifier = Modifier,
) {
    Surface(
        modifier = modifier.fillMaxWidth().padding(horizontal = 16.dp, vertical = 4.dp),
        shape = RoundedCornerShape(16.dp),
        color = MaterialTheme.colorScheme.surfaceContainerHigh,
        border = BorderStroke(1.dp, ToroThemeTokens.colors.subtleBorder),
    ) {
        Row(
            modifier = Modifier.padding(start = 14.dp, end = 6.dp, top = 4.dp, bottom = 4.dp),
            verticalAlignment = Alignment.CenterVertically,
            horizontalArrangement = Arrangement.spacedBy(10.dp),
        ) {
            Icon(
                Icons.Rounded.CloudOff,
                contentDescription = null,
                tint = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.size(18.dp),
            )
            Text(
                message,
                style = MaterialTheme.typography.bodySmall,
                color = MaterialTheme.colorScheme.onSurfaceVariant,
                modifier = Modifier.weight(1f),
                maxLines = 2,
                overflow = TextOverflow.Ellipsis,
            )
            TextButton(onClick = onRetry) {
                Icon(Icons.Rounded.Refresh, null, Modifier.size(16.dp))
                Spacer(Modifier.width(4.dp))
                Text("Riprova")
            }
        }
    }
}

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
            Surface(
                shape = RoundedCornerShape(16.dp),
                color = MaterialTheme.colorScheme.primaryContainer.copy(alpha = 0.7f),
            ) {
                Icon(
                    icon,
                    contentDescription = null,
                    tint = MaterialTheme.colorScheme.primary,
                    modifier = Modifier.padding(12.dp).size(24.dp),
                )
            }
            Spacer(Modifier.height(14.dp))
        } else {
            PorticoMark(size = 28.dp, tint = MaterialTheme.colorScheme.primary)
            Spacer(Modifier.height(14.dp))
        }
        Text(title, style = MaterialTheme.typography.headlineMedium, color = MaterialTheme.colorScheme.onBackground)
        Spacer(Modifier.height(6.dp))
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

/**
 * Floating Telegram-alive bottom pill navigation bar designed for Galaxy S24 Ultra one-handed reach.
 * Animated spring highlight pill + playful icon bounce + crisp haptic ticks + 48dp+ touch targets.
 */
@Composable
fun FloatingDockNavBar(
    tabs: List<DockTab>,
    selectedIndex: Int,
    onSelect: (Int) -> Unit,
    modifier: Modifier = Modifier,
) {
    val ext = ToroThemeTokens.colors
    val bgCanvas = MaterialTheme.colorScheme.background
    val haptics = rememberToroHaptics()
    val reduced = rememberReducedMotion()

    Box(
        modifier = modifier
            .fillMaxWidth()
            .background(
                Brush.verticalGradient(
                    0.0f to Color.Transparent,
                    0.28f to bgCanvas.copy(alpha = 0.96f),
                    0.65f to bgCanvas,
                    1.0f to bgCanvas,
                )
            )
            .navigationBarsPadding()
            .padding(start = 16.dp, end = 16.dp, top = 8.dp, bottom = 6.dp),
    ) {
        Surface(
            modifier = Modifier.fillMaxWidth(),
            shape = RoundedCornerShape(28.dp),
            color = ext.dockSurface,
            border = BorderStroke(
                1.dp,
                if (ext.isDark) ext.subtleBorder else Color.White.copy(alpha = 0.08f)
            ),
            shadowElevation = 10.dp,
        ) {
            Row(
                modifier = Modifier.padding(horizontal = 6.dp, vertical = 6.dp),
                horizontalArrangement = Arrangement.spacedBy(4.dp),
                verticalAlignment = Alignment.CenterVertically,
            ) {
                tabs.forEachIndexed { index, tab ->
                    val selected = index == selectedIndex
                    val bg by animateColorAsState(
                        targetValue = if (selected) ext.dockIndicator else Color.Transparent,
                        animationSpec = if (reduced) ToroMotion.fastTween(1) else ToroMotion.snappySpring(),
                        label = "dockBg",
                    )
                    val iconScaleState = animateFloatAsState(
                        targetValue = if (selected) 1.12f else 1f,
                        animationSpec = if (reduced) ToroMotion.fastTween(1) else ToroMotion.microBounce(),
                        label = "dockIcon",
                    )
                    val contentColor by animateColorAsState(
                        targetValue = if (selected) Color(0xFFF3F0E8) else Color(0xFFA7BFB2),
                        animationSpec = ToroMotion.fastTween(160),
                        label = "dockFg",
                    )
                    Box(
                        modifier = Modifier
                            .weight(1f)
                            .heightIn(min = 52.dp)
                            .clip(RoundedCornerShape(22.dp))
                            .background(bg)
                            .clickable(role = Role.Tab) {
                                if (!selected) haptics.tick()
                                onSelect(index)
                            }
                            .padding(vertical = 6.dp, horizontal = 4.dp),
                        contentAlignment = Alignment.Center,
                    ) {
                        Column(
                            horizontalAlignment = Alignment.CenterHorizontally,
                            verticalArrangement = Arrangement.spacedBy(2.dp),
                        ) {
                            Box(contentAlignment = Alignment.TopEnd) {
                                Icon(
                                    imageVector = tab.icon,
                                    contentDescription = tab.label,
                                    tint = contentColor,
                                    modifier = Modifier
                                        .size(22.dp)
                                        .graphicsLayer {
                                            val s = iconScaleState.value
                                            scaleX = s
                                            scaleY = s
                                        },
                                )
                                if (tab.badgeCount > 0) {
                                    val badgeColor = if (tab.badgeUrgent) ext.brass else Color(0xFFB6D4BC)
                                    val badgeFg = Color(0xFF062F24)
                                    Box(
                                        modifier = Modifier
                                            .offset(x = 9.dp, y = (-5).dp)
                                            .defaultMinSize(minWidth = 17.dp, minHeight = 17.dp)
                                            .clip(CircleShape)
                                            .background(badgeColor)
                                            .padding(horizontal = 4.dp),
                                        contentAlignment = Alignment.Center,
                                    ) {
                                        Text(
                                            text = if (tab.badgeCount > 99) "99+" else tab.badgeCount.toString(),
                                            style = ToroMonoLabel.copy(fontWeight = FontWeight.Bold),
                                            color = badgeFg,
                                            maxLines = 1,
                                        )
                                    }
                                }
                            }
                            Text(
                                text = tab.label,
                                style = MaterialTheme.typography.labelSmall.copy(
                                    fontWeight = if (selected) FontWeight.SemiBold else FontWeight.Normal
                                ),
                                color = contentColor,
                                maxLines = 1,
                                overflow = TextOverflow.Ellipsis,
                            )
                        }
                    }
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
                .background(bg.copy(alpha = 0.98f))
        )
        Box(
            modifier = Modifier
                .fillMaxWidth()
                .height(10.dp)
                .background(
                    Brush.verticalGradient(
                        0.0f to bg.copy(alpha = 0.95f),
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
