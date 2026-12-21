package it.toro.app.core.theme

import android.app.Activity
import androidx.compose.foundation.isSystemInDarkTheme
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material3.LocalContentColor
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Shapes
import androidx.compose.material3.darkColorScheme
import androidx.compose.material3.lightColorScheme
import androidx.compose.runtime.Composable
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.SideEffect
import androidx.compose.runtime.staticCompositionLocalOf
import androidx.compose.ui.graphics.Color
import androidx.compose.ui.platform.LocalView
import androidx.compose.ui.unit.dp
import androidx.core.view.WindowCompat

enum class ThemeMode(val key: String) {
    System("system"),
    Light("light"),
    Dark("dark");

    companion object {
        fun fromKey(key: String?): ThemeMode = entries.firstOrNull { it.key == key } ?: System
    }
}

@Immutable
data class ToroExtendedColors(
    val isDark: Boolean,
    val brass: Color,
    val brassContainer: Color,
    val onBrassContainer: Color,
    val success: Color,
    val successContainer: Color,
    val cardSurface: Color,
    val subtleBorder: Color,
    val dockSurface: Color,
    val dockIndicator: Color,
    val bubbleMine: Color,
    val onBubbleMine: Color,
    val bubbleToro: Color,
    val onBubbleToro: Color,
    val codeSurface: Color,
    val whatsapp: Color,
    val telegram: Color,
    val email: Color,
    val codex: Color,
)

private val LightExtended = ToroExtendedColors(
    isDark = false,
    brass = Ottone,
    brassContainer = OttoneLight,
    onBrassContainer = Color(0xFF5A4014),
    success = SuccessLight,
    successContainer = SuccessLightContainer,
    cardSurface = Bianco,
    subtleBorder = CartaBorder,
    dockSurface = Bosco,
    dockIndicator = Color(0xFF164A3B),
    bubbleMine = Bosco,
    onBubbleMine = Carta,
    bubbleToro = Bianco,
    onBubbleToro = Bosco,
    codeSurface = Color(0xFFEBE6D9),
    whatsapp = WhatsAppLight,
    telegram = TelegramLight,
    email = EmailLight,
    codex = CodexLight,
)

private val DarkExtended = ToroExtendedColors(
    isDark = true,
    brass = OttoneBright,
    brassContainer = Color(0xFF332613),
    onBrassContainer = Color(0xFFF3D9A6),
    success = SuccessDark,
    successContainer = SuccessDarkContainer,
    cardSurface = NightSurface,
    subtleBorder = NightBorder,
    dockSurface = NightSurfaceHigh,
    dockIndicator = Color(0xFF1D493C),
    bubbleMine = Edera,
    onBubbleMine = Carta,
    bubbleToro = NightSurface,
    onBubbleToro = Carta,
    codeSurface = Color(0xFF0A241D),
    whatsapp = WhatsAppDark,
    telegram = TelegramDark,
    email = EmailDark,
    codex = CodexDark,
)

val LocalToroColors = staticCompositionLocalOf { LightExtended }

private val ToroLightColorScheme = lightColorScheme(
    primary = Bosco,
    onPrimary = Carta,
    primaryContainer = SalviaSoft,
    onPrimaryContainer = Bosco,
    secondary = Edera,
    onSecondary = Carta,
    secondaryContainer = Color(0xFFE1ECE4),
    onSecondaryContainer = Bosco,
    tertiary = Ottone,
    onTertiary = BoscoDeep,
    tertiaryContainer = OttoneLight,
    onTertiaryContainer = Color(0xFF4A340E),
    background = Carta,
    onBackground = Bosco,
    surface = Carta,
    onSurface = Bosco,
    surfaceVariant = CartaMuted,
    onSurfaceVariant = LightTextMuted,
    surfaceContainerLowest = Bianco,
    surfaceContainerLow = CartaElevated,
    surfaceContainer = CartaElevated,
    surfaceContainerHigh = CartaMuted,
    surfaceContainerHighest = Color(0xFFDED8C9),
    outline = CartaBorder,
    outlineVariant = Color(0xFFE2DDD0),
    error = TerracottaError,
    onError = Bianco,
    errorContainer = TerracottaContainer,
    onErrorContainer = Color(0xFF691A0F),
)

private val ToroDarkColorScheme = darkColorScheme(
    primary = Salvia,
    onPrimary = BoscoDeep,
    primaryContainer = Color(0xFF163D31),
    onPrimaryContainer = Carta,
    secondary = Color(0xFF8EC5A5),
    onSecondary = BoscoDeep,
    secondaryContainer = Color(0xFF13362B),
    onSecondaryContainer = Salvia,
    tertiary = OttoneBright,
    onTertiary = BoscoDeep,
    tertiaryContainer = Color(0xFF362813),
    onTertiaryContainer = Color(0xFFF4DCAC),
    background = NightCanvas,
    onBackground = Carta,
    surface = NightCanvas,
    onSurface = Carta,
    surfaceVariant = NightSurfaceHigh,
    onSurfaceVariant = NightTextMuted,
    surfaceContainerLowest = Color(0xFF030F0C),
    surfaceContainerLow = NightSurface,
    surfaceContainer = NightSurface,
    surfaceContainerHigh = NightSurfaceHigh,
    surfaceContainerHighest = NightSurfaceTop,
    outline = NightBorder,
    outlineVariant = Color(0xFF15372D),
    error = CoralDarkError,
    onError = Color(0xFF4C110A),
    errorContainer = CoralDarkContainer,
    onErrorContainer = Color(0xFFFFDAD3),
)

val ToroShapes = Shapes(
    extraSmall = RoundedCornerShape(10.dp),
    small = RoundedCornerShape(14.dp),
    medium = RoundedCornerShape(20.dp),
    large = RoundedCornerShape(26.dp),
    extraLarge = RoundedCornerShape(32.dp),
)

@Composable
fun ToroTheme(
    mode: ThemeMode = ThemeMode.System,
    darkStatusBarOverride: Boolean = false,
    content: @Composable () -> Unit,
) {
    val dark = when (mode) {
        ThemeMode.System -> isSystemInDarkTheme()
        ThemeMode.Light -> false
        ThemeMode.Dark -> true
    }
    val scheme = if (dark) ToroDarkColorScheme else ToroLightColorScheme
    val extended = if (dark) DarkExtended else LightExtended

    val view = LocalView.current
    if (!view.isInEditMode) {
        SideEffect {
            val window = (view.context as? Activity)?.window ?: return@SideEffect
            val controller = WindowCompat.getInsetsController(window, view)
            controller.isAppearanceLightStatusBars = !dark && !darkStatusBarOverride
            controller.isAppearanceLightNavigationBars = !dark
        }
    }

    CompositionLocalProvider(
        LocalToroColors provides extended,
        LocalContentColor provides scheme.onBackground,
    ) {
        MaterialTheme(
            colorScheme = scheme,
            typography = ToroTypography,
            shapes = ToroShapes,
            content = content,
        )
    }
}

object ToroThemeTokens {
    val colors: ToroExtendedColors
        @Composable get() = LocalToroColors.current
}
