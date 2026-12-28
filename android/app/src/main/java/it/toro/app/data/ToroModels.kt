package it.toro.app.data

import androidx.compose.runtime.Immutable
import it.toro.app.optStr
import it.toro.app.rows
import it.toro.app.str
import java.time.Duration
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import org.json.JSONObject

private val shortTimeFormatter = DateTimeFormatter.ofPattern("HH:mm", Locale.ITALY)
    .withZone(ZoneId.systemDefault())
private val dateTimeFormatter = DateTimeFormatter.ofPattern("d MMM · HH:mm", Locale.ITALY)
    .withZone(ZoneId.systemDefault())

fun formatRelativeWait(iso: String?, now: Instant = Instant.now()): String {
    if (iso.isNullOrBlank()) return ""
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return ""
    return formatDurationCompact(Duration.between(instant, now).toMillis().coerceAtLeast(0))
}

fun formatDurationCompact(ms: Long): String {
    val secs = (ms / 1000).coerceAtLeast(0)
    if (secs < 60) return "ora"
    val mins = secs / 60
    if (mins < 60) return "${mins}m"
    val hrs = mins / 60
    val remMin = mins % 60
    if (hrs < 24) return if (remMin > 0) "${hrs}h ${remMin}m" else "${hrs}h"
    val days = hrs / 24
    return "${days}g"
}

fun formatElapsed(ms: Long): String {
    val secs = (ms / 1000).coerceAtLeast(0)
    if (secs < 60) return "${secs}s"
    val mins = secs / 60
    val remSec = secs % 60
    if (mins < 60) return if (remSec > 0) "${mins}m ${remSec}s" else "${mins}m"
    val hrs = mins / 60
    val remMin = mins % 60
    return if (remMin > 0) "${hrs}h ${remMin}m" else "${hrs}h"
}

fun formatTimestampCompact(iso: String?): String {
    if (iso.isNullOrBlank()) return ""
    val instant = runCatching { Instant.parse(iso) }.getOrNull() ?: return ""
    val today = Instant.now().atZone(ZoneId.systemDefault()).toLocalDate()
    val date = instant.atZone(ZoneId.systemDefault()).toLocalDate()
    return if (date == today) shortTimeFormatter.format(instant) else dateTimeFormatter.format(instant)
}

fun formatBytes(bytes: Long?): String {
    if (bytes == null || bytes < 0) return ""
    return when {
        bytes < 1024 -> "$bytes B"
        bytes < 1024 * 1024 -> String.format(Locale.ITALY, "%.1f KB", bytes / 1024.0)
        else -> String.format(Locale.ITALY, "%.1f MB", bytes / (1024.0 * 1024.0))
    }
}

// ============================================================================
// Decisions (Pending Actions)
// ============================================================================

@Immutable
data class DecisionAttachment(
    val filename: String,
    val sizeBytes: Long? = null,
    val sha256: String? = null,
    val contentType: String? = null,
) {
    val verifiedIdentity: Boolean get() = filename.isNotBlank() && sha256?.matches(Regex("[a-fA-F0-9]{64}")) == true

    companion object {
        fun read(obj: JSONObject) = DecisionAttachment(
            filename = obj.str("filename"),
            sizeBytes = if (obj.has("sizeBytes") && !obj.isNull("sizeBytes")) obj.optLong("sizeBytes") else null,
            sha256 = obj.optStr("sha256"),
            contentType = obj.optStr("contentType"),
        )
    }
}

internal fun decisionLabel(actionType: String, phase: String?): String = when (actionType) {
    "start_codex_session" -> "Avvia Codex"
    "continue_codex_session" -> "Continua Codex"
    "start_t3_thread" -> "Avvia T3"
    "continue_t3_thread" -> "Continua T3"
    "send_whatsapp_message" -> if (phase == "ack") "Primo riscontro WhatsApp" else "Risposta WhatsApp"
    "send_telegram_message" -> if (phase == "ack") "Primo riscontro Telegram" else "Risposta Telegram"
    "send_email" -> "Invia Email"
    "workflow_step" -> "Passaggio dell’automazione"
    "create_reminder" -> "Nuovo promemoria"
    "save_memory" -> "Salva memoria"
    "create_goal" -> "Nuovo obiettivo"
    "external_mcp_tool" -> "Strumento MCP"
    "delete_calendar_event" -> "Elimina evento"
    else -> actionType
}

@Immutable
data class DecisionItem(
    val id: String,
    val version: String,
    val actionType: String,
    val status: String,
    val createdAt: String,
    val expiresAt: String,
    val resolvedAt: String?,
    val groupId: String?,
    val projectId: String?,
    val projectSlug: String?,
    val sourceConversationId: String?,
    val sourceMessageId: String?,
    val channel: String?,
    val sender: String?,
    val chatTitle: String?,
    val summary: String?,
    val reason: String?,
    val originalMessage: String?,
    val sentAt: String?,
    val context: String?,
    val priority: String,
    val recipient: String?,
    val subject: String?,
    val accountSlug: String?,
    val previewText: String,
    val text: String?,
    val originalText: String?,
    val dueAt: String?,
    val canRestyle: Boolean,
    val attachments: List<DecisionAttachment>,
    val sessionId: String?,
    val phase: String?,
    val proposalId: String?,
    val ackActionId: String?,
    val replyActionId: String?,
    val locked: Boolean = false,
) {
    val isUrgent: Boolean get() = priority == "urgent"
    val isPending: Boolean get() = status == "pending"
    val isCodex: Boolean get() = actionType == "start_codex_session" || actionType == "continue_codex_session"
    val isOutgoing: Boolean get() = actionType in setOf("send_whatsapp_message", "send_telegram_message", "send_email") ||
        actionType == "workflow_step" && channel in setOf("whatsapp", "telegram")
    val isReminder: Boolean get() = actionType == "create_reminder"
    val authorizesStep: Boolean get() = actionType == "workflow_step"
    val executionLabel: String get() = when {
        authorizesStep -> "Passaggio autorizzato. Esecuzione rimessa in coda."
        isOutgoing -> "Inviato correttamente."
        else -> "Confermato ed eseguito."
    }
    val isEditableText: Boolean get() = !locked && (isCodex || isOutgoing || isReminder)
    val canApprove: Boolean get() = isPending && version.isNotBlank() && (!locked ||
        (if (isOutgoing) !recipient.isNullOrBlank() && (text != null || attachments.isNotEmpty()) else previewText.isNotBlank()) &&
        attachments.all { it.verifiedIdentity })

    val typeLabel: String get() = decisionLabel(actionType, phase)

    /**
     * What he approves with a reminder, in the words of the server: also the repetition and the notes, which
     * the title in [text] does not show. Null when there is nothing but the title. A locked proposal has no title
     * to edit and is always shown whole.
     */
    val reminderPreview: String?
        get() = previewText.trim().takeIf { isReminder && !locked && it.isNotEmpty() && it != text?.trim() }

    /** The text on the card: the reply for an outgoing draft, else the message it comes from or the proposal */
    val cardSnippet: String
        get() = if (isOutgoing) text ?: previewText else originalMessage ?: reminderPreview ?: text ?: previewText

    /** The reminder on the card when [cardSnippet] is the message it comes from. He can approve from there */
    val cardReminder: String? get() = reminderPreview.takeIf { originalMessage != null }

    companion object {
        fun read(o: JSONObject) = DecisionItem(
            id = o.str("id"),
            version = o.str("version"),
            actionType = o.str("actionType"),
            status = o.str("status"),
            createdAt = o.str("createdAt"),
            expiresAt = o.str("expiresAt"),
            resolvedAt = o.optStr("resolvedAt"),
            groupId = o.optStr("groupId"),
            projectId = o.optStr("projectId"),
            projectSlug = o.optStr("projectSlug"),
            sourceConversationId = o.optStr("sourceConversationId"),
            sourceMessageId = o.optStr("sourceMessageId"),
            channel = o.optStr("channel"),
            sender = o.optStr("sender"),
            chatTitle = o.optStr("chatTitle"),
            summary = o.optStr("summary"),
            reason = o.optStr("reason"),
            originalMessage = o.optStr("originalMessage"),
            sentAt = o.optStr("sentAt"),
            context = o.optStr("context"),
            priority = o.str("priority").ifEmpty { "normal" },
            recipient = o.optStr("recipient"),
            subject = o.optStr("subject"),
            accountSlug = o.optStr("accountSlug"),
            previewText = o.str("previewText"),
            text = o.optStr("text"),
            originalText = o.optStr("originalText"),
            dueAt = o.optStr("dueAt"),
            canRestyle = !o.optBoolean("locked") && o.optBoolean("canRestyle", false),
            attachments = o.optJSONArray("attachments")?.rows()?.map(DecisionAttachment::read).orEmpty(),
            sessionId = o.optStr("sessionId"),
            phase = o.optStr("phase"),
            proposalId = o.optStr("proposalId"),
            ackActionId = o.optStr("ackActionId"),
            replyActionId = o.optStr("replyActionId"),
            locked = o.optBoolean("locked"),
        )
    }
}

// ============================================================================
// Alerts Board
// ============================================================================

@Immutable
data class AlertMessage(
    val id: String,
    val senderName: String?,
    val sentAt: String,
    val content: String,
) {
    companion object {
        fun read(o: JSONObject) = AlertMessage(
            id = o.str("id"),
            senderName = o.optStr("senderName"),
            sentAt = o.str("sentAt"),
            content = o.str("content"),
        )
    }
}

@Immutable
data class AlertItem(
    val id: String,
    val messageId: String?,
    val conversationId: String,
    val title: String,
    val platform: String,
    val reason: String,
    val priority: String,
    val senderName: String?,
    val summary: String,
    val waitingMs: Long,
    val firstMessageAt: String,
    val snoozedUntil: String?,
    val deepLink: String?,
    val projectSlugs: List<String>,
    val context: String?,
    val messages: List<AlertMessage>,
    /** The reply that already waits for approval */
    val draftActionId: String? = null,
) {
    val isUrgent: Boolean get() = priority == "urgent"
    val displayWho: String get() = senderName?.takeIf(String::isNotBlank) ?: title

    companion object {
        fun read(o: JSONObject) = AlertItem(
            id = o.str("id"),
            messageId = o.optStr("messageId"),
            conversationId = o.str("conversationId"),
            title = o.str("title"),
            platform = o.str("platform"),
            reason = o.str("reason"),
            priority = o.str("priority").ifEmpty { "normal" },
            senderName = o.optStr("senderName"),
            summary = o.str("summary"),
            waitingMs = o.optLong("waitingMs", 0L),
            firstMessageAt = o.str("firstMessageAt"),
            snoozedUntil = o.optStr("snoozedUntil"),
            deepLink = o.optStr("deepLink"),
            projectSlugs = o.optJSONArray("projectSlugs")?.let { arr ->
                List(arr.length()) { arr.optString(it) }.filter(String::isNotBlank)
            }.orEmpty(),
            context = o.optStr("context"),
            messages = o.optJSONArray("messages")?.rows()?.map(AlertMessage::read).orEmpty(),
            draftActionId = o.optStr("draftActionId"),
        )
    }
}

@Immutable
data class MutedChat(
    val id: String,
    val title: String,
    val source: String,
    val mutedUntil: String?,
) {
    companion object {
        fun read(o: JSONObject) = MutedChat(
            id = o.str("id"),
            title = o.str("title"),
            source = o.str("source"),
            mutedUntil = o.optStr("mutedUntil"),
        )
    }
}

@Immutable
data class ExcludedChat(
    val id: String,
    val title: String,
    val source: String,
) {
    companion object {
        fun read(o: JSONObject) = ExcludedChat(
            id = o.str("id"),
            title = o.str("title"),
            source = o.str("source"),
        )
    }
}

/** An entry of the notification shade, as listed by Toro. */
data class PhoneNotification(
    val key: String,
    val kind: String,
    val id: String,
    val ring: Boolean,
    val title: String,
    val body: String,
) {
    /** A single request may also be in Today as a decision or a supervised run. */
    val workflowRequest: String? get() {
        val prefix = "workflow:$id:"
        if (kind != "workflow" || !isAutomationId(id) || !key.startsWith(prefix)) return null
        return key.removePrefix(prefix).takeIf { it.isNotBlank() }
    }

    companion object {
        fun read(o: JSONObject): PhoneNotification {
            // The lock screen shows these: which site, account or job they are about stays inside Toro
            val privateText = when (o.str("kind")) {
                "login" -> "Accesso richiesto" to "Un lavoro aspetta che tu acceda. Apri Toro per continuare."
                "run" -> "Attività nel browser" to "Toro ha bisogno di te. Apri l'app per continuare."
                "workflow" -> "Automazione in attesa" to "Apri Toro per controllare la richiesta e continuare."
                else -> null
            }
            return PhoneNotification(
                key = o.str("key"),
                kind = o.str("kind"),
                id = o.str("id"),
                ring = o.optBoolean("ring", false),
                title = privateText?.first ?: o.str("title").ifEmpty { decisionLabel(o.str("actionType"), o.optStr("phase")) },
                body = privateText?.second ?: o.str("body").ifEmpty {
                    when (o.str("kind")) {
                        "alert" -> "Messaggio urgente in attesa di risposta"
                        "reminder" -> "Promemoria in scadenza"
                        else -> ""
                    }
                },
            )
        }
    }
}

@Immutable
data class AlertsSnapshot(
    val waiting: List<AlertItem> = emptyList(),
    val snoozed: List<AlertItem> = emptyList(),
    val muted: List<MutedChat> = emptyList(),
    val excluded: List<ExcludedChat> = emptyList(),
    val quietHours: String = "",
    val quietNow: Boolean = false,
) {
    companion object {
        fun read(o: JSONObject) = AlertsSnapshot(
            waiting = o.optJSONArray("waiting")?.rows()?.map(AlertItem::read).orEmpty(),
            snoozed = o.optJSONArray("snoozed")?.rows()?.map(AlertItem::read).orEmpty(),
            muted = o.optJSONArray("muted")?.rows()?.map(MutedChat::read).orEmpty(),
            excluded = o.optJSONArray("excluded")?.rows()?.map(ExcludedChat::read).orEmpty(),
            quietHours = o.str("quietHours"),
            quietNow = o.optBoolean("quietNow", false),
        )
    }
}

// ============================================================================
// Jobs & Activity
// ============================================================================

@Immutable
data class JobStepItem(
    val label: String,
    val status: String,
    val detail: String?,
    val startedAt: Long,
    val finishedAt: Long?,
) {
    companion object {
        fun read(o: JSONObject) = JobStepItem(
            label = o.str("label"),
            status = o.str("status"),
            detail = o.optStr("detail"),
            startedAt = o.optLong("startedAt", 0L),
            finishedAt = if (o.has("finishedAt") && !o.isNull("finishedAt")) o.optLong("finishedAt") else null,
        )
    }
}

@Immutable
data class TrackedJobItem(
    val id: String,
    val kind: String,
    val title: String,
    val status: String,
    val phase: String,
    val steps: List<JobStepItem>,
    val startedAt: Long,
    val finishedAt: Long?,
    val summary: String?,
    val error: String?,
    val canCancel: Boolean,
    val projectSlug: String?,
    val sessionId: String?,
) {
    companion object {
        fun read(o: JSONObject): TrackedJobItem {
            val meta = o.optJSONObject("meta")
            return TrackedJobItem(
                id = o.str("id"),
                kind = o.str("kind"),
                title = o.str("title"),
                status = o.str("status"),
                phase = o.str("phase"),
                steps = o.optJSONArray("steps")?.rows()?.map(JobStepItem::read).orEmpty(),
                startedAt = o.optLong("startedAt", 0L),
                finishedAt = if (o.has("finishedAt") && !o.isNull("finishedAt")) o.optLong("finishedAt") else null,
                summary = o.optStr("summary"),
                error = o.optStr("error"),
                canCancel = o.optBoolean("canCancel", false),
                projectSlug = meta?.optStr("projectSlug"),
                sessionId = meta?.optStr("sessionId"),
            )
        }
    }
}

@Immutable
data class TriageWindowItem(
    val projectSlug: String,
    val chatTitle: String,
    val platform: String?,
    val messageCount: Int,
    val nextCheckAt: String?,
) {
    companion object {
        fun read(o: JSONObject) = TriageWindowItem(
            projectSlug = o.str("projectSlug"),
            chatTitle = o.str("chatTitle"),
            platform = o.optStr("platform"),
            messageCount = o.optInt("messageCount", 0),
            nextCheckAt = o.optStr("nextCheckAt"),
        )
    }
}

@Immutable
data class JobsSnapshot(
    val active: List<TrackedJobItem> = emptyList(),
    val recent: List<TrackedJobItem> = emptyList(),
    val pendingTriageWindows: List<TriageWindowItem> = emptyList(),
    val runs: RunsSnapshot = RunsSnapshot(),
) {
    /** A run in the browser is also a job while the worker has it. Its card there says more. */
    private val browserIds = (runs.inBrowser + runs.browserHistory).mapTo(mutableSetOf()) { it.id }
    val otherActive = active.filterNot { it.id in browserIds }
    val otherRecent = recent.filterNot { it.id in browserIds }
    val activeCount: Int get() = otherActive.size + runs.inBrowser.size

    companion object {
        fun read(o: JSONObject) = JobsSnapshot(
            active = o.optJSONArray("active")?.rows()?.map(TrackedJobItem::read).orEmpty(),
            recent = o.optJSONArray("recent")?.rows()?.map(TrackedJobItem::read).orEmpty(),
            pendingTriageWindows = o.optJSONArray("pendingTriageWindows")?.rows()?.map(TriageWindowItem::read).orEmpty(),
            runs = RunsSnapshot.read(o.optJSONObject("runs")),
        )
    }
}

// ============================================================================
// Projects & Codex Sessions
// ============================================================================

@Immutable
data class ProjectOptionItem(
    val slug: String,
    val name: String,
    val rootPath: String,
    val description: String,
    val registered: Boolean,
) {
    fun toJson(): JSONObject = JSONObject()
        .put("slug", slug)
        .put("name", name)
        .put("rootPath", rootPath)
        .put("description", description)
        .put("registered", registered)

    companion object {
        fun read(o: JSONObject) = ProjectOptionItem(
            slug = o.str("slug"),
            name = o.str("name").ifEmpty { o.str("slug") },
            rootPath = o.str("rootPath"),
            description = o.str("description"),
            registered = o.optBoolean("registered", true),
        )
    }
}

@Immutable
data class ProjectFileItem(
    val fileName: String,
    val sizeBytes: Long,
    val savedAt: String,
    val mimeType: String,
    val kind: String,
) {
    companion object {
        fun read(o: JSONObject) = ProjectFileItem(
            fileName = o.str("fileName"),
            sizeBytes = o.optLong("sizeBytes", 0L),
            savedAt = o.str("savedAt"),
            mimeType = o.str("mimeType"),
            kind = o.str("kind"),
        )
    }
}

@Immutable
data class GitStatusInfo(
    val branch: String,
    val changedFiles: Int,
    val status: String,
    val log: String,
) {
    companion object {
        fun read(o: JSONObject) = GitStatusInfo(
            branch = o.str("branch"),
            changedFiles = o.optInt("changedFiles", 0),
            status = o.str("status"),
            log = o.str("log"),
        )
    }
}

@Immutable
data class CodexSessionSummary(
    val id: String,
    val projectSlug: String,
    val title: String,
    val status: String,
    val sandboxMode: String,
    val codexThreadId: String?,
    val cwd: String,
    val worktreePath: String?,
    val lastPrompt: String,
    val lastResponse: String,
    val updatedAt: String,
) {
    val isRunning: Boolean get() = status == "running"

    companion object {
        fun read(o: JSONObject) = CodexSessionSummary(
            id = o.str("id"),
            projectSlug = o.str("projectSlug").ifEmpty { "host" },
            title = o.str("title").ifEmpty { "Sessione Codex" },
            status = o.str("status").ifEmpty { "idle" },
            sandboxMode = o.str("sandboxMode"),
            codexThreadId = o.optStr("codexThreadId"),
            cwd = o.str("cwd"),
            worktreePath = o.optStr("worktreePath"),
            lastPrompt = o.str("lastPrompt"),
            lastResponse = o.str("lastResponse"),
            updatedAt = o.str("updatedAt"),
        )
    }
}

@Immutable
data class CodexTurnItem(
    val id: String,
    val prompt: String,
    val responseText: String,
    val status: String,
    val exitCode: Int?,
    val durationMs: Long?,
    val gitDiffStat: String?,
) {
    companion object {
        fun readFromRun(o: JSONObject) = CodexTurnItem(
            id = o.str("id"),
            prompt = o.str("prompt"),
            responseText = o.str("responseText"),
            status = if (o.optStr("finishedAt") != null) {
                val code = if (o.has("exitCode") && !o.isNull("exitCode")) o.optInt("exitCode") else null
                if (code == 0) "completed" else "exit $code"
            } else "inProgress",
            exitCode = if (o.has("exitCode") && !o.isNull("exitCode")) o.optInt("exitCode") else null,
            durationMs = if (o.has("durationMs") && !o.isNull("durationMs")) o.optLong("durationMs") else null,
            gitDiffStat = o.optStr("gitDiffStat"),
        )

        fun readFromTurn(o: JSONObject) = CodexTurnItem(
            id = o.str("id"),
            prompt = o.str("prompt"),
            responseText = o.str("responseText"),
            status = o.str("status").ifEmpty { "completed" },
            exitCode = null,
            durationMs = if (o.has("durationMs") && !o.isNull("durationMs")) o.optLong("durationMs") else null,
            gitDiffStat = o.optStr("gitDiffStat"),
        )
    }
}

@Immutable
data class CodexSessionDetail(
    val session: CodexSessionSummary,
    val projectSlug: String,
    val turns: List<CodexTurnItem>,
    val turnId: String?,
) {
    companion object {
        fun read(o: JSONObject): CodexSessionDetail {
            val sObj = o.getJSONObject("session")
            val projectSlug = o.optJSONObject("project")?.optStr("slug") ?: sObj.optStr("projectSlug") ?: "host"
            val summary = CodexSessionSummary.read(sObj).copy(projectSlug = projectSlug)
            val sharedTurns = o.optJSONArray("turns")?.rows()?.map(CodexTurnItem::readFromTurn).orEmpty()
            val localRuns = o.optJSONArray("runs")?.rows()?.map(CodexTurnItem::readFromRun).orEmpty().asReversed()
            val turns = if (sharedTurns.isNotEmpty()) sharedTurns else localRuns
            val activeTurn = o.optStr("turnId") ?: turns.firstOrNull { it.status == "inProgress" }?.id
            return CodexSessionDetail(summary, projectSlug, turns, activeTurn)
        }
    }
}

@Immutable
data class ProjectDetailSnapshot(
    val slug: String,
    val name: String,
    val rootPath: String,
    val description: String,
    val defaultSandbox: String,
    val git: GitStatusInfo?,
    val runningWorkers: Int,
    val recentSessions: List<CodexSessionSummary>,
    val linkedChats: List<String>,
    val files: List<ProjectFileItem>,
) {
    companion object {
        fun read(o: JSONObject): ProjectDetailSnapshot {
            val p = o.getJSONObject("project")
            val slug = p.str("slug")
            return ProjectDetailSnapshot(
                slug = slug,
                name = p.str("name").ifEmpty { slug },
                rootPath = p.str("rootPath"),
                description = p.str("description"),
                defaultSandbox = p.str("defaultSandbox"),
                git = o.optJSONObject("git")?.let(GitStatusInfo::read),
                runningWorkers = o.optInt("runningWorkers", 0),
                recentSessions = o.optJSONArray("recentSessions")?.rows()?.map {
                    CodexSessionSummary.read(it).copy(projectSlug = slug)
                }.orEmpty(),
                linkedChats = o.optJSONArray("linkedChats")?.let { arr ->
                    List(arr.length()) { arr.optString(it) }.filter(String::isNotBlank)
                }.orEmpty(),
                files = o.optJSONArray("files")?.rows()?.map(ProjectFileItem::read).orEmpty(),
            )
        }
    }
}

@Immutable
data class ChatProjectLink(
    val id: String,
    val projectSlug: String,
    val projectName: String,
    val conversationId: String,
    val chatTitle: String,
    val platform: String,
    val chatType: String,
    val autoTriage: Boolean,
    val triageInstructions: String?,
) {
    companion object {
        fun read(o: JSONObject) = ChatProjectLink(
            id = o.str("id"),
            projectSlug = o.str("projectSlug"),
            projectName = o.str("projectName"),
            conversationId = o.str("conversationId"),
            chatTitle = o.str("chatTitle"),
            platform = o.str("platform"),
            chatType = o.str("chatType"),
            autoTriage = o.optBoolean("autoTriage", true),
            triageInstructions = o.optStr("triageInstructions"),
        )
    }
}

// ============================================================================
// Hub: Briefing, Emails, Notes, Memories, Goals, Contexts, Rules, Models, MCP
// ============================================================================

/** A row of the email list. In the briefing only account, sender, subject and priority are known. */
@Immutable
data class EmailItem(
    val id: String,
    val accountSlug: String,
    val fromName: String,
    val fromAddress: String,
    val to: String,
    val subject: String,
    val snippet: String,
    val sentAt: String,
    val isRead: Boolean,
    val isFlagged: Boolean,
    val priority: Boolean,
    /** He wrote it himself: only a search shows these */
    val outgoing: Boolean,
    /** A reply waits for his approval */
    val hasDraft: Boolean,
) {
    companion object {
        fun read(o: JSONObject) = EmailItem(
            id = o.str("id"),
            accountSlug = o.str("accountSlug"),
            fromName = o.optStr("fromName") ?: o.str("fromAddr").substringBefore(" <"),
            fromAddress = o.str("fromAddress"),
            to = o.str("to"),
            subject = o.str("subject").ifEmpty { "(Senza oggetto)" },
            snippet = o.str("snippet"),
            sentAt = o.str("sentAt"),
            isRead = o.optBoolean("isRead", false),
            isFlagged = o.optBoolean("isFlagged", false),
            priority = o.optBoolean("priority", false),
            outgoing = o.optBoolean("outgoing", false),
            hasDraft = o.optBoolean("hasDraft", false),
        )
    }
}

@Immutable
data class EmailPage(val messages: List<EmailItem>, val unread: Int, val hasMore: Boolean) {
    companion object {
        fun read(o: JSONObject) = EmailPage(
            messages = o.optJSONArray("messages")?.rows()?.map(EmailItem::read).orEmpty(),
            unread = o.optInt("unread"),
            hasMore = o.optBoolean("hasMore"),
        )
    }
}

/** An email to read: clean text, the earlier thread apart, and what Toro knows about the sender. */
@Immutable
data class EmailDetail(
    val item: EmailItem,
    val body: String,
    val quoted: String,
    val canReply: Boolean,
    val draftActionId: String?,
    val answeredAt: String?,
    val context: String?,
    /** The latest emails before this one with the same person, newest first */
    val history: List<EmailHistoryItem>,
) {
    companion object {
        fun read(o: JSONObject) = EmailDetail(
            item = EmailItem.read(o),
            body = o.str("body"),
            quoted = o.str("quoted"),
            canReply = o.optBoolean("canReply"),
            draftActionId = o.optStr("draftActionId"),
            answeredAt = o.optStr("answeredAt"),
            context = o.optStr("context"),
            history = o.optJSONArray("history")?.rows()?.map(EmailHistoryItem::read).orEmpty(),
        )
    }
}

@Immutable
data class EmailHistoryItem(val id: String, val subject: String, val sentAt: String, val outgoing: Boolean) {
    companion object {
        fun read(o: JSONObject) = EmailHistoryItem(
            id = o.str("id"),
            subject = o.str("subject").ifEmpty { "(Senza oggetto)" },
            sentAt = o.str("sentAt"),
            outgoing = o.optBoolean("outgoing"),
        )
    }
}

@Immutable
data class EmailAccountItem(
    val id: String,
    val slug: String,
    val emailAddress: String,
    val displayName: String,
    val lastSyncAt: String?,
    /** Toro reads new mail as it arrives: alerts, sender contexts and reply drafts */
    val listening: Boolean = false,
) {
    companion object {
        fun read(o: JSONObject) = EmailAccountItem(
            id = o.str("id"),
            slug = o.str("slug"),
            emailAddress = o.str("emailAddress"),
            displayName = o.str("displayName"),
            lastSyncAt = o.optStr("lastSyncAt"),
            listening = o.optBoolean("listening", false),
        )
    }
}

@Immutable
data class NoteItem(
    val id: String,
    val title: String,
    val body: String,
    val tags: List<String>,
    val notebookSlug: String?,
    val notebookName: String,
    val noteDate: String?,
    val status: String,
    val updatedAt: String,
) {
    companion object {
        fun read(o: JSONObject) = NoteItem(
            id = o.str("id"),
            title = o.str("title"),
            body = o.str("body"),
            tags = o.optJSONArray("tags")?.let { arr ->
                List(arr.length()) { arr.optString(it) }.filter(String::isNotBlank)
            }.orEmpty(),
            notebookSlug = o.optStr("notebookSlug"),
            notebookName = o.str("notebookName").ifEmpty { "Senza categoria" },
            noteDate = o.optStr("noteDate"),
            status = o.str("status").ifEmpty { "active" },
            updatedAt = o.str("updatedAt"),
        )
    }
}

@Immutable
data class MemoryItem(
    val id: String,
    val title: String,
    val content: String,
    val category: String,
    val tags: List<String>,
    val pinned: Boolean,
    val updatedAt: String,
) {
    companion object {
        fun read(o: JSONObject) = MemoryItem(
            id = o.str("id"),
            title = o.str("title"),
            content = o.str("content"),
            category = o.str("category").ifEmpty { "note" },
            tags = o.optJSONArray("tags")?.let { arr ->
                List(arr.length()) { arr.optString(it) }.filter(String::isNotBlank)
            }.orEmpty(),
            pinned = o.optBoolean("pinned", false),
            updatedAt = o.str("updatedAt"),
        )
    }
}

@Immutable
data class GoalItem(
    val id: String,
    val title: String,
    val description: String,
    val status: String,
    val priority: String,
    val targetDate: String?,
    val progressNotes: String,
) {
    companion object {
        fun read(o: JSONObject) = GoalItem(
            id = o.str("id"),
            title = o.str("title"),
            description = o.str("description"),
            status = o.str("status").ifEmpty { "active" },
            priority = o.str("priority").ifEmpty { "medium" },
            targetDate = o.optStr("targetDate"),
            progressNotes = o.str("progressNotes"),
        )
    }
}

@Immutable
data class ChatContextItem(
    val conversationId: String,
    val externalId: String,
    val title: String,
    val platform: String,
    val chatType: String,
    val context: String,
    val updatedAt: String?,
    val newMessages: Int,
) {
    companion object {
        fun read(o: JSONObject) = ChatContextItem(
            conversationId = o.str("conversationId"),
            externalId = o.str("externalId"),
            title = o.str("title"),
            platform = o.str("platform"),
            chatType = o.str("chatType"),
            context = o.str("context"),
            updatedAt = o.optStr("updatedAt"),
            newMessages = o.optInt("newMessages", 0),
        )
    }
}

@Immutable
data class ModelsInfo(
    val brainModel: String = "",
    val brainEffort: String = "",
    val workModel: String = "",
    val workEffort: String = "",
    val sandbox: String = "",
    val tools: List<String> = emptyList(),
) {
    companion object {
        fun read(o: JSONObject) = ModelsInfo(
            brainModel = o.str("brainModel"),
            brainEffort = o.str("brainEffort"),
            workModel = o.str("workModel"),
            workEffort = o.str("workEffort"),
            sandbox = o.str("sandbox"),
            tools = o.optJSONArray("tools")?.let { arr ->
                List(arr.length()) { arr.optString(it) }.filter(String::isNotBlank)
            }.orEmpty(),
        )
    }
}

@Immutable
data class McpServerItem(
    val name: String,
    val transport: String,
    val status: String,
    val toolCount: Int,
    val error: String?,
) {
    companion object {
        fun read(o: JSONObject) = McpServerItem(
            name = o.str("name"),
            transport = o.str("transport"),
            status = o.str("status"),
            toolCount = o.optInt("toolCount", 0),
            error = o.optStr("error"),
        )
    }
}

@Immutable
data class BriefingSnapshot(
    val openRemindersCount: Int = 0,
    val topReminders: List<Pair<String, String?>> = emptyList(),
    val goals: List<GoalItem> = emptyList(),
    val emails: List<EmailItem> = emptyList(),
    val sessions: List<CodexSessionSummary> = emptyList(),
) {
    val hasContent: Boolean
        get() = topReminders.isNotEmpty() || goals.isNotEmpty() || emails.isNotEmpty() || sessions.isNotEmpty()

    companion object {
        fun read(o: JSONObject): BriefingSnapshot {
            val rems = o.optJSONArray("reminders")?.rows().orEmpty()
            return BriefingSnapshot(
                openRemindersCount = rems.size,
                topReminders = rems.map { it.str("title") to it.optStr("dueAt") },
                goals = o.optJSONArray("goals")?.rows()?.map(GoalItem::read).orEmpty(),
                emails = o.optJSONArray("emails")?.rows()?.map(EmailItem::read).orEmpty(),
                sessions = o.optJSONArray("sessions")?.rows()?.map(CodexSessionSummary::read).orEmpty(),
            )
        }
    }
}
