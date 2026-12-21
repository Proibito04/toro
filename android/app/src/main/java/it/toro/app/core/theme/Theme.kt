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
    /** Ottone. Only for thin rules and borders, never for fills or text. */
    val filetto: Color,
    /** Dots and small marks for something in progress */
    val accent: Color,
    val accentContainer: Color,
    val onAccentContainer: Color,
    val success: Color,
    val successContainer: Color,
    val cardSurface: Color,
    val subtleBorder: Color,
    /** The monogram: Bosco on Carta, white on Bosco */
    val mark: Color,
    val bubbleMine: Color,
    val onBubbleMine: Color,
    val bubbleToro: Color,
    val onBubbleToro: Color,
    val codeSurface: Color,
)

private val LightExtended = ToroExtendedColors(
    isDark = false,
    filetto = Ottone,
    accent = Edera,
    accentContainer = SalviaSoft,
    onAccentContainer = Bosco,
    success = SuccessLight,
    successContainer = SalviaSoft,
    cardSurface = CartaRaised,
    subtleBorder = CartaLine,
    mark = Bosco,
    bubbleMine = Bosco,
    onBubbleMine = Carta,
    bubbleToro = CartaRaised,
    onBubbleToro = Bosco,
    codeSurface = CartaSunken,
)

private val DarkExtended = ToroExtendedColors(
    isDark = true,
    filetto = Ottone,
    accent = Salvia,
    accentContainer = BoscoTop,
    onAccentContainer = Carta,
    success = SuccessDark,
    successContainer = BoscoTop,
    cardSurface = BoscoRaised,
    subtleBorder = BoscoLine,
    mark = Bianco,
    bubbleMine = Edera,
    onBubbleMine = Carta,
    bubbleToro = BoscoRaised,
    onBubbleToro = Carta,
    codeSurface = Color(0xFF04261D),
)

val LocalToroColors = staticCompositionLocalOf { LightExtended }

private val ToroLightColorScheme = lightColorScheme(
    primary = Bosco,
    onPrimary = Carta,
    primaryContainer = SalviaSoft,
    onPrimaryContainer = Bosco,
    secondary = Edera,
    onSecondary = Carta,
    secondaryContainer = SalviaSoft,
    onSecondaryContainer = Bosco,
    tertiary = Edera,
    onTertiary = Carta,
    tertiaryContainer = SalviaSoft,
    onTertiaryContainer = Bosco,
    background = Carta,
    onBackground = Bosco,
    surface = Carta,
    onSurface = Bosco,
    surfaceVariant = CartaSunken,
    onSurfaceVariant = Edera,
    surfaceContainerLowest = CartaRaised,
    surfaceContainerLow = CartaRaised,
    surfaceContainer = CartaRaised,
    surfaceContainerHigh = CartaSunken,
    surfaceContainerHighest = CartaDeep,
    inverseSurface = Bosco,
    inverseOnSurface = Carta,
    inversePrimary = Salvia,
    outline = Color(0xFF8FA096),
    outlineVariant = CartaLine,
    error = ErrorLight,
    onError = Bianco,
    errorContainer = ErrorLightContainer,
    onErrorContainer = Color(0xFF6B1C10),
)

private val ToroDarkColorScheme = darkColorScheme(
    primary = Salvia,
    onPrimary = Bosco,
    primaryContainer = BoscoTop,
    onPrimaryContainer = Carta,
    secondary = Salvia,
    onSecondary = Bosco,
    secondaryContainer = BoscoTop,
    onSecondaryContainer = Carta,
    tertiary = Salvia,
    onTertiary = Bosco,
    tertiaryContainer = BoscoTop,
    onTertiaryContainer = Carta,
    background = Bosco,
    onBackground = Carta,
    surface = Bosco,
    onSurface = Carta,
    surfaceVariant = BoscoHigh,
    onSurfaceVariant = SalviaMuted,
    surfaceContainerLowest = BoscoRaised,
    surfaceContainerLow = BoscoRaised,
    surfaceContainer = BoscoRaised,
    surfaceContainerHigh = BoscoHigh,
    surfaceContainerHighest = BoscoTop,
    inverseSurface = Carta,
    inverseOnSurface = Bosco,
    inversePrimary = Edera,
    outline = Color(0xFF6E9382),
    outlineVariant = BoscoLine,
    error = ErrorDark,
    onError = Color(0xFF4C110A),
    errorContainer = ErrorDarkContainer,
    onErrorContainer = Color(0xFFFFDAD3),
)

val ToroShapes = Shapes(
    extraSmall = RoundedCornerShape(8.dp),
    small = RoundedCornerShape(10.dp),
    medium = RoundedCornerShape(14.dp),
    large = RoundedCornerShape(16.dp),
    extraLarge = RoundedCornerShape(20.dp),
)

@Composable
fun ToroTheme(
    mode: ThemeMode = ThemeMode.System,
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
            controller.isAppearanceLightStatusBars = !dark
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
