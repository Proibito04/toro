package it.toro.app.core.theme

import androidx.compose.material3.Typography
import androidx.compose.ui.text.ExperimentalTextApi
import androidx.compose.ui.text.TextStyle
import androidx.compose.ui.text.font.Font
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontVariation
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.unit.em
import androidx.compose.ui.unit.sp
import it.toro.app.R

@OptIn(ExperimentalTextApi::class)
val ManropeFamily = FontFamily(
    Font(
        resId = R.font.manrope_variable,
        weight = FontWeight.Medium,
        variationSettings = FontVariation.Settings(FontVariation.weight(500))
    ),
    Font(
        resId = R.font.manrope_variable,
        weight = FontWeight.SemiBold,
        variationSettings = FontVariation.Settings(FontVariation.weight(600))
    ),
    Font(
        resId = R.font.manrope_variable,
        weight = FontWeight.Bold,
        variationSettings = FontVariation.Settings(FontVariation.weight(700))
    ),
    Font(
        resId = R.font.manrope_variable,
        weight = FontWeight.ExtraBold,
        variationSettings = FontVariation.Settings(FontVariation.weight(800))
    ),
)

@OptIn(ExperimentalTextApi::class)
val InstrumentSansFamily = FontFamily(
    Font(
        resId = R.font.instrument_sans_variable,
        weight = FontWeight.Normal,
        variationSettings = FontVariation.Settings(FontVariation.weight(400))
    ),
    Font(
        resId = R.font.instrument_sans_variable,
        weight = FontWeight.Medium,
        variationSettings = FontVariation.Settings(FontVariation.weight(500))
    ),
    Font(
        resId = R.font.instrument_sans_variable,
        weight = FontWeight.SemiBold,
        variationSettings = FontVariation.Settings(FontVariation.weight(600))
    ),
    Font(
        resId = R.font.instrument_sans_variable,
        weight = FontWeight.Bold,
        variationSettings = FontVariation.Settings(FontVariation.weight(700))
    ),
)

val DmMonoFamily = FontFamily(
    Font(resId = R.font.dm_mono_regular, weight = FontWeight.Normal),
    Font(resId = R.font.dm_mono_medium, weight = FontWeight.Medium),
)

// Brand kit: titles at 36 px, line height 1.1 and -0.035 em; text at 1.5 and -0.01 em.
private fun title(size: Int, lineHeight: Int) = TextStyle(
    fontFamily = ManropeFamily,
    fontWeight = FontWeight.SemiBold,
    fontSize = size.sp,
    lineHeight = lineHeight.sp,
    letterSpacing = (-0.035).em,
)

private fun text(size: Double, lineHeight: Double, weight: FontWeight = FontWeight.Normal) = TextStyle(
    fontFamily = InstrumentSansFamily,
    fontWeight = weight,
    fontSize = size.sp,
    lineHeight = lineHeight.sp,
    letterSpacing = (-0.01).em,
)

val ToroTypography = Typography(
    displaySmall = title(36, 40),
    headlineLarge = title(30, 34),
    headlineMedium = title(25, 29),
    headlineSmall = title(22, 27),
    titleLarge = title(20, 25),
    titleMedium = text(17.0, 23.0, FontWeight.Medium),
    titleSmall = text(15.5, 21.0, FontWeight.Medium),
    bodyLarge = text(17.0, 25.0),
    bodyMedium = text(15.5, 22.5),
    bodySmall = text(13.5, 19.0),
    labelLarge = text(15.5, 20.0, FontWeight.Medium),
    labelMedium = text(13.0, 17.0, FontWeight.Medium),
    labelSmall = text(12.0, 16.0, FontWeight.Medium),
)

/** Code, commands and git output. DM Mono keeps its original spacing. */
val ToroMonoBody = TextStyle(
    fontFamily = DmMonoFamily,
    fontWeight = FontWeight.Normal,
    fontSize = 13.5.sp,
    lineHeight = 20.sp,
    letterSpacing = 0.sp,
)

/** Times, counts, ids, paths and slugs. Words use the Instrument Sans labels instead. */
val ToroMonoLabel = TextStyle(
    fontFamily = DmMonoFamily,
    fontWeight = FontWeight.Normal,
    fontSize = 12.5.sp,
    lineHeight = 17.sp,
    letterSpacing = 0.sp,
)
