package it.toro.app.feature.email

import androidx.compose.ui.graphics.Color
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.LinkAnnotation
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.TextLinkStyles
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextDecoration
import androidx.compose.ui.text.withLink
import it.toro.app.data.EmailItem
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale

private val LINK = Regex("""https?://[^\s<>"]+""")
private const val SHORT_LINK = 42

/**
 * How a link reads in an email: tracking addresses run over many lines, so only the site is shown.
 * Never the text the sender chose, so nobody can pass off one site as another.
 */
internal fun shortLink(url: String): String {
    val bare = url.substringAfter("://").removePrefix("www.").trimEnd('/')
    if (bare.length <= SHORT_LINK) return bare
    // "https://bank.test@evil.test/…" goes to evil.test
    val authority = bare.takeWhile { it != '/' && it != '?' && it != '#' && it != '\\' }
    return authority.substringAfterLast('@') + "/…"
}

internal fun emailText(body: String, linkColor: Color): AnnotatedString = buildAnnotatedString {
    val style = TextLinkStyles(SpanStyle(color = linkColor, textDecoration = TextDecoration.Underline))
    var at = 0
    for (match in LINK.findAll(body)) {
        // The full stop or bracket after a link belongs to the sentence
        val url = match.value.trimEnd('.', ',', ';', ':', '!', '?', ')', ']', '\'')
        append(body, at, match.range.first)
        withLink(LinkAnnotation.Url(url, style)) { append(shortLink(url)) }
        at = match.range.first + url.length
    }
    append(body, at, body.length)
}

/** The heading an email stands under, newest first */
internal fun emailSection(sentAt: String, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault()): String {
    val date = localDate(sentAt, zone) ?: return "Meno recenti"
    return when {
        !date.isBefore(today) -> "Oggi"
        date == today.minusDays(1) -> "Ieri"
        date.isAfter(today.minusDays(7)) -> "Ultimi 7 giorni"
        else -> "Meno recenti"
    }
}

/** The hour under "Oggi" and "Ieri", the day below them */
internal fun emailTime(sentAt: String, today: LocalDate = LocalDate.now(), zone: ZoneId = ZoneId.systemDefault()): String {
    val date = localDate(sentAt, zone) ?: return ""
    val pattern = when {
        !date.isBefore(today.minusDays(1)) -> "HH:mm"
        date.isAfter(today.minusDays(7)) -> "EEE d"
        date.year == today.year -> "d MMM"
        else -> "d MMM yyyy"
    }
    return DateTimeFormatter.ofPattern(pattern, Locale.ITALY).withZone(zone).format(Instant.parse(sentAt))
}

private fun localDate(iso: String, zone: ZoneId): LocalDate? =
    runCatching { Instant.parse(iso).atZone(zone).toLocalDate() }.getOrNull()

/** One or two letters for the round mark next to a name */
internal fun initials(name: String): String {
    val words = name.split(' ', '.', '_', '-', '@').filter { word -> word.firstOrNull()?.isLetterOrDigit() == true }
    return (words.take(1) + words.drop(1).takeLast(1)).take(if ('@' in name) 1 else 2)
        .joinToString("") { it.first().uppercase() }.ifEmpty { "?" }
}

/** Who the row is about: the sender, or whom he wrote to */
internal val EmailItem.who: String get() = if (outgoing) "A: $to" else fromName
