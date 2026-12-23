package it.toro.app.core.theme

import androidx.compose.ui.graphics.Color

// ============================================================================
// Edoardo Balzano brand kit. Bosco and Carta lead; Ottone is for hairlines only.
// ============================================================================

val Bosco = Color(0xFF062F24)
val Carta = Color(0xFFF3F0E8)
val Salvia = Color(0xFFB6D4BC)
val Edera = Color(0xFF32644F)
val Ottone = Color(0xFFBC985C)
val Bianco = Color(0xFFFFFFFF)

// Light steps between Carta and Bosco
internal val CartaRaised = Color(0xFFFBFAF6)
internal val CartaSunken = Color(0xFFE9E8DE)
internal val CartaDeep = Color(0xFFDFE0D5)
internal val CartaLine = Color(0xFFC9CDC4) // Bosco at 18% on Carta
internal val CartaOutline = Color(0xFF6F8378) // Borders of controls: 3.5:1 on Carta
internal val SalviaSoft = Color(0xFFD3E3D3)

// Dark steps above Bosco
internal val BoscoRaised = Color(0xFF0D3A2E)
internal val BoscoHigh = Color(0xFF164636)
internal val BoscoTop = Color(0xFF1E5342)
internal val BoscoLine = Color(0xFF2B5043) // Salvia at 21% on Bosco
internal val BoscoOutline = Color(0xFF7FA392) // Borders of controls: 4.5:1 on raised cards
internal val SalviaMuted = Color(0xFFA9C8B1)

// Status colors, tuned to sit next to the palette
internal val ErrorLight = Color(0xFFA83524)
internal val ErrorLightContainer = Color(0xFFF7E1DC)
internal val ErrorDark = Color(0xFFF5A898)
internal val ErrorDarkContainer = Color(0xFF52261E)
internal val SuccessLight = Color(0xFF1F6E4A)
internal val SuccessDark = Color(0xFF8ADBAE)
