package it.toro.app.core.chatgpt

import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Context
import android.content.Intent
import android.net.Uri
import androidx.compose.foundation.BorderStroke
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material3.Icon
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.unit.dp
import it.toro.app.ToroApi
import it.toro.app.core.theme.ToroThemeTokens
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import org.json.JSONObject

/**
 * "Chiedi a ChatGPT", the same for alerts, drafts and emails: Toro prepares a request and the phone
 * opens ChatGPT with a prompt that names it. ChatGPT reads the message from Toro and saves the reply
 * Edoardo confirms as a draft, which still waits for his approval here.
 */
enum class ChatgptKind(val wire: String) { Alert("alert"), Decision("decision"), Email("email") }

@Immutable
data class ChatgptLink(val url: String, val prompt: String) {
    companion object {
        fun read(o: JSONObject) = ChatgptLink(url = o.optString("url"), prompt = o.optString("prompt"))
    }

    /** The phone opens whatever the server says: only ever ChatGPT */
    val isValid: Boolean get() = url.startsWith("https://chatgpt.com/")
}

suspend fun ToroApi.askChatgpt(kind: ChatgptKind, id: String): ChatgptLink = withContext(Dispatchers.IO) {
    val body = JSONObject().put("kind", kind.wire).put("id", id)
    ChatgptLink.read(JSONObject(post("/api/mobile/chatgpt-requests", body)))
}

/** The prompt holds only the id of the request, so it can wait in the clipboard if the link fails. */
fun Context.openChatgpt(link: ChatgptLink): Boolean {
    getSystemService(ClipboardManager::class.java)?.setPrimaryClip(ClipData.newPlainText("ChatGPT", link.prompt))
    if (!link.isValid) return false
    return try {
        startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(link.url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK))
        true
    } catch (_: ActivityNotFoundException) {
        false
    }
}

/** Opens a link once it arrives in the screen's state. */
@Composable
fun OpenChatgptEffect(link: ChatgptLink?, onOpened: (opened: Boolean) -> Unit) {
    val context = LocalContext.current
    LaunchedEffect(link) {
        if (link != null) onOpened(context.openChatgpt(link))
    }
}

const val CHATGPT_NOT_OPENED = "ChatGPT non si apre: la richiesta è negli appunti, incollala nella chat."

@Composable
fun AskChatgptButton(onClick: () -> Unit, enabled: Boolean, modifier: Modifier = Modifier) {
    OutlinedButton(
        onClick = onClick,
        enabled = enabled,
        shape = RoundedCornerShape(14.dp),
        border = BorderStroke(1.dp, ToroThemeTokens.colors.subtleBorder),
        modifier = modifier.heightIn(min = 48.dp).testTag("askChatgpt"),
    ) {
        Icon(Icons.AutoMirrored.Rounded.OpenInNew, null, Modifier.size(17.dp))
        Spacer(Modifier.width(6.dp))
        Text("Chiedi a ChatGPT")
    }
}
