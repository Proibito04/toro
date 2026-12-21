package it.toro.app.core.theme

import androidx.compose.ui.graphics.Color

// ============================================================================
// Edoardo Balzano Personal Brand Kit
// Primary palette: Bosco, Carta, Salvia, Edera, Ottone, Bianco
// ============================================================================

val Bosco = Color(0xFF062F24)          // Deep forest pine — hero & light primary
val BoscoDeep = Color(0xFF04221A)      // Deeper forest anchor
val Carta = Color(0xFFF3F0E8)          // Warm editorial parchment — light canvas
val CartaElevated = Color(0xFFFAF8F3)  // Lifted warm paper
val CartaMuted = Color(0xFFE7E2D6)     // Soft recessed paper container
val CartaBorder = Color(0xFFD5CEBF)    // Crisp warm hairline border
val Bianco = Color(0xFFFFFFFF)         // Pure elevated card surface in light mode
val Salvia = Color(0xFFB6D4BC)         // Soft botanical sage — dark primary & gentle tint
val SalviaSoft = Color(0xFFDCEBE0)     // Pale sage container for light chips/highlights
val Edera = Color(0xFF32644F)          // Deep ivy — secondary accent & active links
val Ottone = Color(0xFFBC985C)         // Warm brushed brass — priority, VIP, subtle warmth
val OttoneLight = Color(0xFFF4EAD6)    // Soft brass wash for light badges
val OttoneBright = Color(0xFFD9B472)   // Luminous brass for dark AMOLED readability

// Dark AMOLED surfaces tuned for Galaxy S24 Ultra LTPO Dynamic AMOLED 2X
val NightCanvas = Color(0xFF051612)      // Rich near-black pine — zero harsh glare, saves OLED power
val NightSurface = Color(0xFF09211B)     // Primary card surface
val NightSurfaceHigh = Color(0xFF0E2C24) // Elevated sheet / floating pill bar
val NightSurfaceTop = Color(0xFF15392F)  // Selected chip / composer fill
val NightBorder = Color(0xFF1E473B)      // Subtle architectural hairline
val NightTextMuted = Color(0xFF9EB5A8)   // High-contrast sage gray (> 6.5:1 on NightCanvas)
val LightTextMuted = Color(0xFF476057)   // Readable forest slate (> 6.2:1 on Carta)

// Semantic status colors harmonized with Bosco & Carta
val TerracottaError = Color(0xFFB83B28)
val TerracottaContainer = Color(0xFFF9E2DD)
val CoralDarkError = Color(0xFFF28B76)
val CoralDarkContainer = Color(0xFF4A1B14)

val SuccessLight = Color(0xFF1F6E4A)
val SuccessLightContainer = Color(0xFFD6EFE1)
val SuccessDark = Color(0xFF7FD9A8)
val SuccessDarkContainer = Color(0xFF113926)

// Channel identity accents (harmonized, refined — never garish)
val WhatsAppLight = Color(0xFF1F7A4C)
val WhatsAppDark = Color(0xFF6AD69A)
val TelegramLight = Color(0xFF1C6F9E)
val TelegramDark = Color(0xFF70BEEA)
val EmailLight = Color(0xFF8C6223)
val EmailDark = Color(0xFFE0B46B)
val CodexLight = Color(0xFF32644F)
val CodexDark = Color(0xFFB6D4BC)
