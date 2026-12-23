package it.toro.app

import it.toro.app.data.RunItem
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import java.util.UUID
import org.json.JSONArray
import org.json.JSONObject

internal fun JSONArray?.stringItems(): List<String> =
    if (this == null) emptyList() else List(length()) { getString(it) }

internal fun localKey(prefix: String, slug: String?): String =
    if (slug == null) "$prefix-general" else "$prefix-${UUID.nameUUIDFromBytes(slug.toByteArray())}"

internal data class ChatFile(
    val key: String, val filename: String, val contentType: String, val sizeBytes: Int
) {
    fun json() = JSONObject().put("key", key).put("filename", filename)
        .put("contentType", contentType).put("sizeBytes", sizeBytes)
}

internal data class ChatDraft(
    val text: String = "",
    val files: List<ChatFile> = emptyList(),
    val requestId: String = ""
) {
    val hasContent get() = text.isNotBlank() || files.isNotEmpty()

    fun json() = JSONObject().put("text", text).put("files", JSONArray(files.map { it.json() }))
        .put("requestId", requestId)

    companion object {
        fun read(root: JSONObject): ChatDraft = ChatDraft(
            root.str("text"), root.optJSONArray("files")?.rows().orEmpty().map {
                ChatFile(it.str("key"), it.str("filename"), it.str("contentType"), it.getInt("sizeBytes"))
            },
            root.str("requestId")
        )
    }
}

internal data class ChatMessage(
    val id: String,
    val isMine: Boolean,
    val content: String,
    val attachments: List<String>,
    val sentAt: String,
    val requestId: String
) {
    // All timestamps are formatted when a page is decoded on the I/O dispatcher.
    val timestamp: String = runCatching { time.format(Instant.parse(sentAt)) }.getOrDefault("")
    val answer = if (isMine) null else renderChatText(content)

    fun json() = JSONObject().put("id", id).put("role", if (isMine) "user" else "assistant")
        .put("content", content).put("sentAt", sentAt).put("attachments", JSONArray(attachments))
        .put("requestId", requestId)

    companion object {
        private val time = DateTimeFormatter.ofPattern("d MMM · HH:mm", Locale.ITALY)
            .withZone(ZoneId.systemDefault())

        fun read(row: JSONObject) = ChatMessage(
            row.getString("id"), row.str("role") == "user", row.str("content"),
            row.optJSONArray("attachments").stringItems().map { it.substringAfterLast('/') },
            row.str("sentAt"), row.str("requestId")
        )
    }
}

internal data class LinkChoice(val id: String, val field: String, val options: List<String>) {
    companion object {
        fun read(row: JSONObject): LinkChoice? {
            val field = row.optJSONArray("needs").stringItems().firstOrNull() ?: return null
            val options = row.optJSONArray("${field}Candidates")?.rows().orEmpty().map { candidate ->
                if (field == "chat") {
                    val platform = if (candidate.str("platform") == "telegram") "Telegram" else "WhatsApp"
                    "${candidate.str("title")} · $platform"
                } else {
                    val suffix = if (candidate.optBoolean("registered")) "" else " · da registrare"
                    candidate.str("slug") + suffix
                }
            }
            return LinkChoice(row.getString("id"), field, options)
        }
    }
}

/** Newest first, as displayed by the reverse-layout list. No implicit date sorting for ties. */
internal data class ChatWindow(
    val messages: List<ChatMessage> = emptyList(),
    val nextBefore: String = ""
) {
    fun extend(older: ChatWindow) = ChatWindow(
        (messages + older.messages).distinctBy(ChatMessage::id), older.nextBefore
    )

    fun refresh(latest: ChatWindow): ChatWindow {
        if (latest.nextBefore.isEmpty()) return latest
        if (messages.size >= latest.messages.size && latest.messages.indices.all { messages[it] == latest.messages[it] }) {
            return this
        }
        val overlap = messages.indexOfFirst { it.id == latest.messages.lastOrNull()?.id }
        if (overlap < 0) return latest
        return ChatWindow(latest.messages + messages.drop(overlap + 1), nextBefore)
    }

    fun json(): JSONObject = JSONObject().put("messages", JSONArray(messages.asReversed().map { it.json() }))
        .put("nextBefore", nextBefore)

    companion object {
        fun read(root: JSONObject) = ChatWindow(
            root.getJSONArray("messages").rows().asReversed().map { ChatMessage.read(it) },
            root.str("nextBefore")
        )
    }
}

internal data class ChatAnchor(val id: String = "", val offsetPx: Int = 0)

internal enum class Delivery { Sending, Verifying, Running, Uncertain, Failed }

internal data class ChatState(
    val isReady: Boolean = false,
    /** The history is known, from the local copy or the server, even when it is empty */
    val hasLoaded: Boolean = false,
    val window: ChatWindow = ChatWindow(),
    val draft: ChatDraft = ChatDraft(),
    val pending: ChatDraft? = null,
    /** Delivered, but not in [window] yet: stays on screen until the history that contains it arrives */
    val delivered: ChatDraft? = null,
    val delivery: Delivery = Delivery.Verifying,
    val isOffline: Boolean = false,
    val isLoading: Boolean = false,
    val isImporting: Boolean = false,
    val isWorking: Boolean = false,
    val isBusy: Boolean = false,
    val hasDecisions: Boolean = false,
    /** A receipt returned by the browser task API. The private task itself stays on Toro. */
    val activity: RunItem? = null,
    val choice: LinkChoice? = null,
    val notice: String? = null
) {
    val canSend get() = isReady && !isImporting && !isWorking && !isBusy &&
        draft.hasContent && pending == null

    /** Toro is working on an answer, as far as the phone knows */
    val isThinking get() = isBusy || pending != null && delivery != Delivery.Uncertain && delivery != Delivery.Failed

    /** Own message to draw below the history while the server has not returned it */
    val outgoing get() = (pending ?: delivered)?.takeIf { sent -> window.messages.none { it.requestId == sent.requestId } }
}
