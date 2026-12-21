package it.toro.app

import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.font.FontFamily
import androidx.compose.ui.text.font.FontWeight
import androidx.compose.ui.text.withStyle
import androidx.compose.ui.unit.sp

private val inlineMarkup = Regex("`[^`\\n]+`|\\*\\*[^*\\n]+\\*\\*")
private val heading = Regex("^#{1,6} +")
private val code = SpanStyle(fontFamily = FontFamily.Monospace, fontSize = 13.5.sp)
private val strong = SpanStyle(fontWeight = FontWeight.SemiBold)

/**
 * Native, selectable rendering of common assistant Markdown. Never interpret
 * HTML or load a link/image. Preserve fenced source text and user messages.
 */
internal fun renderChatText(text: String): AnnotatedString {
    if (text.none { it == '*' || it == '`' || it == '#' || it == '-' }) return AnnotatedString(text)
    return buildAnnotatedString {
        var fenced = false
        var first = true
        for (line in text.lineSequence()) {
            if (line.startsWith("```")) {
                fenced = !fenced
                continue
            }
            if (!first) append('\n')
            first = false
            if (fenced) {
                withStyle(code) { append(line) }
                continue
            }
            val title = heading.find(line)
            if (title != null) pushStyle(strong)
            val content = when {
                title != null -> line.substring(title.value.length)
                line.startsWith("- ") || line.startsWith("* ") -> "• " + line.substring(2)
                else -> line
            }
            var start = 0
            for (match in inlineMarkup.findAll(content)) {
                append(content.substring(start, match.range.first))
                val mono = match.value.startsWith('`')
                val width = if (mono) 1 else 2
                withStyle(if (mono) code else strong) {
                    append(match.value.substring(width, match.value.length - width))
                }
                start = match.range.last + 1
            }
            append(content.substring(start))
            if (title != null) pop()
        }
    }
}
