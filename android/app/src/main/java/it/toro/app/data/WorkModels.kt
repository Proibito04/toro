package it.toro.app.data

import androidx.compose.runtime.Immutable
import it.toro.app.optStr
import it.toro.app.rows
import it.toro.app.str
import java.time.Instant
import org.json.JSONObject

// ============================================================================
// Coding work: T3 threads and Codex sessions, read live from Toro
// ============================================================================

/** Whether the app can list T3's threads. [Off] = this Toro does not use T3. */
enum class T3Access { Unknown, Off, Unavailable, Ready }

@Immutable
data class T3ThreadSummary(
    val threadId: String,
    val title: String,
    /** Null when the thread's project exists only in T3 */
    val projectSlug: String?,
    val projectName: String?,
    val status: String,
    val waitingForInput: Boolean,
    val provider: String,
    val model: String,
    val updatedAt: String,
) {
    val phase: WorkPhase get() = t3Phase(status, waitingForInput)

    companion object {
        fun read(o: JSONObject) = T3ThreadSummary(
            threadId = o.str("threadId"),
            title = o.str("title").ifEmpty { "Lavoro T3" },
            projectSlug = o.optStr("projectSlug"),
            projectName = o.optStr("projectName"),
            status = o.str("status").ifEmpty { "idle" },
            waitingForInput = o.optBoolean("waitingForInput", false),
            provider = o.str("provider"),
            model = o.str("model"),
            updatedAt = o.str("updatedAt"),
        )
    }
}

@Immutable
data class T3Message(val position: Int, val isMine: Boolean, val text: String, val truncated: Boolean, val at: String)

@Immutable
data class T3Question(val id: String, val text: String, val options: List<String>)

@Immutable
data class T3QuestionRequest(val requestId: String, val questions: List<T3Question>) {
    companion object {
        fun read(o: JSONObject) = T3QuestionRequest(
            requestId = o.str("requestId"),
            questions = o.optJSONArray("questions")?.rows().orEmpty().map { q ->
                val options = q.optJSONArray("options")
                T3Question(
                    id = q.str("id"),
                    text = q.optStr("question") ?: q.optStr("prompt") ?: q.optStr("header") ?: q.str("id"),
                    options = if (options == null) emptyList() else List(options.length()) { index ->
                        options.optJSONObject(index)?.str("label") ?: options.optString(index)
                    }.filter(String::isNotBlank),
                )
            },
        )
    }
}

@Immutable
data class T3ThreadDetail(
    val thread: T3ThreadSummary,
    val branch: String?,
    val worktreePath: String?,
    /** Oldest first */
    val messages: List<T3Message>,
    /** T3 has messages before these */
    val hasEarlier: Boolean,
    val requests: List<T3QuestionRequest> = emptyList(),
) {
    companion object {
        fun read(o: JSONObject) = T3ThreadDetail(
            thread = T3ThreadSummary.read(o),
            branch = o.optStr("branch"),
            worktreePath = o.optStr("worktreePath"),
            messages = o.optJSONArray("messages")?.rows().orEmpty().map {
                T3Message(it.optInt("position"), it.str("from") == "user", it.str("text"), it.optBoolean("truncated"), it.str("at"))
            },
            hasEarlier = o.has("earlierPosition") && !o.isNull("earlierPosition"),
        )
    }
}

enum class WorkSource { T3, Codex }

enum class WorkPhase {
    NeedsAnswer, Active, Done, Failed, Stopped, Idle;

    /** Still going, or stopped until Edoardo answers */
    val isOpen: Boolean get() = this == NeedsAnswer || this == Active
}

internal fun t3Phase(status: String, waitingForInput: Boolean): WorkPhase = when {
    waitingForInput || status == "waiting" -> WorkPhase.NeedsAnswer
    status in setOf("preparing", "queued", "starting", "running") -> WorkPhase.Active
    status == "completed" -> WorkPhase.Done
    status == "failed" -> WorkPhase.Failed
    status in setOf("interrupted", "cancelled", "rolled_back") -> WorkPhase.Stopped
    else -> WorkPhase.Idle
}

internal fun t3StatusLabel(status: String, waitingForInput: Boolean): String = when {
    waitingForInput || status == "waiting" -> "Aspetta una risposta"
    status == "idle" -> "Non avviato"
    status == "preparing" -> "In preparazione"
    status == "queued" -> "In coda"
    status == "starting" -> "In avvio"
    status == "running" -> "In corso"
    status == "completed" -> "Completato"
    status == "interrupted" -> "Interrotto"
    status == "failed" -> "Non riuscito"
    status == "cancelled" -> "Annullato"
    status == "rolled_back" -> "Modifiche annullate"
    else -> status
}

/** The agent T3 runs the thread with, such as "T3 · Claude" */
internal fun t3AgentLabel(provider: String): String {
    val name = when {
        provider.isBlank() -> return "T3"
        "claude" in provider.lowercase() -> "Claude"
        "codex" in provider.lowercase() -> "Codex"
        else -> provider.replaceFirstChar { it.uppercase() }
    }
    return "T3 · $name"
}

internal fun codexPhase(status: String): WorkPhase = when (status) {
    "running" -> WorkPhase.Active
    "completed" -> WorkPhase.Done
    "failed" -> WorkPhase.Failed
    else -> WorkPhase.Idle
}

/** Codex keeps a session `idle` between turns, whatever the last turn did: do not call it completed. */
internal fun codexStatusLabel(status: String): String = when (status) {
    "running" -> "In corso"
    "completed" -> "Completato"
    "failed" -> "Non riuscito"
    "idle" -> "Inattivo"
    else -> status
}

internal fun codexTurnLabel(status: String): String = when (status) {
    "inProgress" -> "In corso"
    "completed" -> "Completato"
    "failed" -> "Non riuscito"
    "interrupted" -> "Interrotto"
    else -> if (status.startsWith("exit ")) "Non riuscito ($status)" else status
}

/** One row of the work lists, whoever runs it */
@Immutable
data class WorkItem(
    val id: String,
    val source: WorkSource,
    /** Who does the work: "T3 · Claude", "Codex" */
    val agent: String,
    val projectSlug: String?,
    val projectLabel: String?,
    val title: String,
    val phase: WorkPhase,
    val statusLabel: String,
    val updatedAt: String,
) {
    val key: String get() = "$source-$id"
    internal val updatedMs: Long = runCatching { Instant.parse(updatedAt).toEpochMilli() }.getOrDefault(0L)
}

/** Waiting for an answer first, then running, then the newest. */
fun workItems(threads: List<T3ThreadSummary>, sessions: List<CodexSessionSummary>): List<WorkItem> {
    val inT3 = threads.map {
        WorkItem(
            id = it.threadId, source = WorkSource.T3, agent = t3AgentLabel(it.provider), projectSlug = it.projectSlug,
            projectLabel = it.projectName ?: it.projectSlug, title = it.title, phase = it.phase,
            statusLabel = t3StatusLabel(it.status, it.waitingForInput), updatedAt = it.updatedAt,
        )
    }
    val inCodex = sessions.map {
        val isHost = it.projectSlug == "host"
        WorkItem(
            id = it.id, source = WorkSource.Codex, agent = "Codex", projectSlug = if (isHost) null else it.projectSlug,
            projectLabel = if (isHost) "Server" else it.projectSlug, title = it.title, phase = codexPhase(it.status),
            statusLabel = codexStatusLabel(it.status), updatedAt = it.updatedAt,
        )
    }
    return (inT3 + inCodex).distinctBy { it.key }.sortedWith(
        compareBy<WorkItem> { if (it.phase.isOpen) it.phase.ordinal else Int.MAX_VALUE }.thenByDescending { it.updatedMs }
    )
}
