package it.toro.app.data

import androidx.compose.runtime.Immutable
import it.toro.app.rows
import it.toro.app.str
import org.json.JSONObject

/** A job on the server that waits for Edoardo to sign in to a site. */
@Immutable
data class LoginRequest(
    val runId: String,
    val provider: String,
    /** The site the server's browser is on, as verified by Toro */
    val origin: String,
    val maskedAccount: String,
    val job: String,
) {
    companion object {
        fun readAll(o: JSONObject): List<LoginRequest> =
            o.optJSONArray("items")?.rows().orEmpty()
                .map {
                    LoginRequest(
                        runId = it.str("runId"),
                        provider = it.str("provider"),
                        origin = it.str("origin"),
                        maskedAccount = it.str("maskedAccount"),
                        job = it.str("job"),
                    )
                }
                .filter { isOpaqueId(it.runId) }
    }
}

/** Safe as a header and as one path segment, which "." and ".." are not */
internal fun isOpaqueId(value: String): Boolean =
    value.length in 1..2048 && value.all { it in '!'..'~' } && value != "." && value != ".."

/** Toro's answer to "Accedi". Not a data class: the code must not end up in a log through toString. */
sealed interface LoginGrant {
    /** The account is already signed in and the job goes on */
    data object Resumed : LoginGrant

    /** Opens the page once, on this phone */
    class Viewer(val code: String, val origin: String) : LoginGrant
}

/** What the phone sends to the page. It goes straight to the socket and is never kept or logged. */
sealed interface ViewerInput {
    fun json(): String

    /** A point of the page, from 0 to 1 */
    class Tap(val x: Double, val y: Double) : ViewerInput {
        override fun json() = JSONObject().put("type", "tap").put("x", x).put("y", y).toString()
    }

    /** Page pixels, positive towards the end of the page */
    class Scroll(dy: Int) : ViewerInput {
        val dy = dy.coerceIn(-MAX_SCROLL, MAX_SCROLL)
        override fun json() = JSONObject().put("type", "scroll").put("dy", dy).toString()
    }

    class Text internal constructor(private val text: String) : ViewerInput {
        override fun json() = JSONObject().put("type", "text").put("text", text).toString()
    }

    enum class Key : ViewerInput {
        Enter, Tab, Backspace, ArrowUp, ArrowDown;

        override fun json() = JSONObject().put("type", "key").put("key", name).toString()
    }

    companion object {
        const val MAX_TEXT = 64
        const val MAX_SCROLL = 800

        /** Splits what the keyboard wrote into messages Toro accepts, with new lines and tabs as keys */
        fun typed(text: CharSequence): List<ViewerInput> = buildList {
            val part = StringBuilder()
            fun flush() {
                if (part.isNotEmpty()) add(Text(part.toString()))
                part.clear()
            }
            var i = 0
            while (i < text.length) {
                val code = Character.codePointAt(text, i)
                val size = Character.charCount(code)
                i += size
                when {
                    code == '\n'.code -> { flush(); add(Key.Enter) }
                    code == '\t'.code -> { flush(); add(Key.Tab) }
                    // Toro hangs up on these: controls, line separators and half characters
                    Character.isISOControl(code) || code == 0x2028 || code == 0x2029 || code in 0xD800..0xDFFF -> Unit
                    else -> {
                        if (part.length + size > MAX_TEXT) flush()
                        part.appendCodePoint(code)
                    }
                }
            }
            flush()
        }
    }
}
