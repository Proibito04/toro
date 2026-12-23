package it.toro.app.data

import androidx.compose.runtime.Immutable
import it.toro.app.optStr
import it.toro.app.rows
import it.toro.app.str
import java.time.Instant
import org.json.JSONArray
import org.json.JSONObject

/** What he can ask of a run. Toro says which ones are possible now. */
enum class RunAction(val wire: String, val label: String) {
    Pause("pause", "Metti in pausa"),
    Resume("resume", "Riprendi"),
    Takeover("takeover", "Prendi il controllo"),
    Return("return", "Restituisci a Toro"),
    Retry("retry", "Riprova"),
    Watch("watch", "Guarda la pagina"),
    Cancel("cancel", "Annulla attività");

    companion object {
        fun of(wire: String) = entries.firstOrNull { it.wire == wire }
    }
}

@Immutable
data class RunWait(val reason: String, val label: String, val until: Long?)

@Immutable
data class RunStep(val label: String, val deadlineAt: Long?)

/** `mine` = this phone holds the page */
@Immutable
data class RunControl(val state: String, val label: String?, val mine: Boolean, val until: Long?) {
    val isMine: Boolean get() = state == "owner" && mine
}

/** One run as the list shows it. Every text comes from Toro's own dictionary, never from a page. */
@Immutable
data class RunItem(
    val id: String,
    val goal: String,
    val isPreview: Boolean,
    val usesBrowser: Boolean,
    /** Goes back with every request: Toro refuses one that was decided on an older state */
    val revision: Int,
    val status: String,
    val state: String,
    val stateLabel: String,
    val needKind: String?,
    val needLabel: String?,
    val wait: RunWait?,
    val step: RunStep?,
    val hasPage: Boolean,
    /** Null = a page outside the site of this run */
    val pageOrigin: String?,
    val pageLabel: String?,
    /** ok, idle or lost */
    val worker: String,
    /** none, connected or lost */
    val browser: String,
    val control: RunControl,
    val allowed: Set<RunAction>,
    val progressAt: Long,
    val createdAt: Long,
    val updatedAt: Long,
    val attempts: Int,
    /** success, failure, cancelled or unverified. Null while it goes on */
    val outcome: String?,
    val resultLabel: String?,
    /** His page of the request, on Toro. There he answers, approves and pays. */
    val requestUrl: String?,
    val isTask: Boolean,
    val seq: Long,
) {
    val isOver: Boolean get() = outcome != null
    val headline: String get() = resultLabel ?: stateLabel
    val isWrong: Boolean get() = state == "stalled" || state == "unverified" || worker == "lost" || outcome == "failure"

    /** Waits for him, and no other part of this app says so: sign-ins and bills have their own cards */
    val asks: Boolean
        get() = !isPreview && (state == "stalled" || worker == "lost" || state == "unverified" ||
            needKind != null && (isTask || needKind != "login" && needKind != "approval"))

    /** The sign-in page of this app serves it. Those of a request are on its own page. */
    val waitsForLogin: Boolean get() = needKind == "login" && !isTask

    val place: String?
        get() = if (!hasPage) null
        else listOfNotNull(pageOrigin?.substringAfter("://"), pageLabel).joinToString(" · ").ifEmpty { "Altro sito" }

    companion object {
        fun read(o: JSONObject): RunItem {
            val need = o.optJSONObject("need")
            val wait = o.optJSONObject("wait")
            val step = o.optJSONObject("step")
            val page = o.optJSONObject("page")
            val health = o.optJSONObject("health")
            val control = o.optJSONObject("control")
            val result = o.optJSONObject("result")
            return RunItem(
                id = o.str("id"),
                goal = o.str("goal"),
                isPreview = o.str("mode") == "preview",
                usesBrowser = o.optBoolean("browser", false),
                revision = o.optInt("revision", 0),
                status = o.str("status"),
                state = o.str("state"),
                stateLabel = o.str("stateLabel"),
                needKind = need?.optStr("kind"),
                needLabel = need?.optStr("label"),
                wait = wait?.let { RunWait(it.str("reason"), it.str("label"), it.time("until")) },
                step = step?.let { RunStep(it.str("label"), it.time("deadlineAt")) },
                hasPage = page != null,
                pageOrigin = page?.optStr("origin"),
                pageLabel = page?.optStr("label"),
                worker = health?.str("worker").orEmpty(),
                browser = health?.str("browser").orEmpty(),
                control = RunControl(
                    state = control?.str("state").orEmpty(),
                    label = control?.optStr("label"),
                    mine = control?.optBoolean("mine", false) ?: false,
                    until = control?.time("until"),
                ),
                allowed = o.optJSONArray("allowed").strings().mapNotNullTo(mutableSetOf(), RunAction::of),
                progressAt = o.time("progressAt") ?: 0L,
                createdAt = o.time("createdAt") ?: 0L,
                updatedAt = o.time("updatedAt") ?: 0L,
                attempts = o.optInt("attempts", 0),
                outcome = result?.str("outcome"),
                resultLabel = result?.optStr("label"),
                requestUrl = o.optStr("request")?.takeIf { it.startsWith("https://") },
                isTask = o.optBoolean("task", false) || o.optStr("request") != null,
                seq = o.optLong("seq"),
            )
        }
    }
}

@Immutable
data class RunBudgetItem(val id: String, val label: String, val used: Long?, val limit: Long?)

@Immutable
data class RunBudget(val mode: String?, val items: List<RunBudgetItem>, val stop: String?, val extensions: Int)

@Immutable
data class RunTab(val origin: String?, val label: String?, val isActing: Boolean, val isPopup: Boolean) {
    val place: String get() = listOfNotNull(origin?.substringAfter("://"), label).joinToString(" · ").ifEmpty { "Altro sito" }
}

@Immutable
data class RunEvent(val ref: String, val at: Long, val outcome: String?, val actor: String, val text: String)

/** Everything about one run. What Toro has verified, tried and proposes stay apart. */
@Immutable
data class RunDetail(
    val item: RunItem,
    val summary: String,
    val verified: List<String>,
    val attempted: String?,
    val next: String?,
    val reason: String?,
    val question: String?,
    val advice: String?,
    val elapsedMs: Long,
    val waitedMs: Long,
    /** Null = no assistant was used, or its use could not be read */
    val budget: RunBudget?,
    val isBudgetUnknown: Boolean,
    val tabs: List<RunTab>,
    /** The latest first */
    val timeline: List<RunEvent>,
) {
    companion object {
        fun read(o: JSONObject): RunDetail {
            val activity = o.optJSONObject("activity") ?: JSONObject()
            val budget = o.optJSONObject("budget")
            return RunDetail(
                item = RunItem.read(o),
                summary = o.str("summary"),
                verified = activity.optJSONArray("verified")?.rows().orEmpty().map { it.str("label") },
                attempted = activity.optJSONObject("attempted")?.optStr("label"),
                next = activity.optJSONObject("next")?.optStr("label"),
                reason = activity.optStr("reason"),
                question = activity.optStr("question"),
                advice = activity.optStr("advice"),
                elapsedMs = o.optLong("elapsedMs", 0L),
                waitedMs = o.optLong("waitedMs", 0L),
                budget = budget?.let {
                    RunBudget(
                        mode = it.optStr("mode"),
                        items = it.optJSONArray("items")?.rows().orEmpty().map { row ->
                            RunBudgetItem(row.str("id"), row.str("label"), row.number("used"), row.number("limit"))
                        },
                        stop = it.optStr("stop"),
                        extensions = it.optInt("extensions", 0),
                    )
                },
                isBudgetUnknown = o.optStr("budget") == "unknown",
                tabs = o.optJSONArray("sessions")?.rows().orEmpty().filter { it.isNull("closedAt") }
                    .flatMap { it.optJSONArray("tabs")?.rows().orEmpty() }
                    .map { RunTab(it.optStr("origin"), it.optStr("label"), it.optBoolean("acting", false), it.optStr("parentId") != null) },
                timeline = o.optJSONArray("timeline")?.rows().orEmpty().map {
                    RunEvent(it.str("ref"), it.time("at") ?: 0L, it.optStr("outcomeLabel"), it.str("actorLabel"), it.str("text"))
                }.asReversed(),
            )
        }
    }
}

/** Runs of automations and requests: those that go on or wait, and the latest that ended. */
@Immutable
data class RunsSnapshot(
    val active: List<RunItem> = emptyList(),
    val history: List<RunItem> = emptyList(),
    /** Toro's clock when it answered */
    val at: Long = 0L,
    val clockOffset: Long = if (at == 0L) 0L else at - System.currentTimeMillis(),
    /** Some steps could not be stored, so this may lack something */
    val isDegraded: Boolean = false,
) {
    val inBrowser = active.filter { it.usesBrowser }
    val browserHistory = history.filter { it.usesBrowser }
    val asking = inBrowser.filter { it.asks }
    /** Changes that can add or clear a notification. Routine progress should not sync the shade. */
    val attention = (asking + browserHistory.filter { it.asks }).map { it.id to it.revision }

    companion object {
        /** Null = this Toro does not supervise runs */
        fun read(o: JSONObject?): RunsSnapshot = if (o == null) RunsSnapshot() else RunsSnapshot(
            active = o.items("active"),
            history = o.items("history"),
            at = o.time("at") ?: 0L,
            isDegraded = o.optBoolean("degraded", false),
        )

        private fun JSONObject.items(name: String) =
            optJSONArray(name)?.rows().orEmpty().map(RunItem::read).filter { isOpaqueId(it.id) }
    }
}

/** What the live channel says about a run. Only a reason to read it again, never the state itself. */
sealed interface RunNews {
    /** Some changes were missed */
    data object Reset : RunNews
    data class Changed(val runId: String, val seq: Long) : RunNews

    companion object {
        fun read(payload: String): RunNews {
            val o = runCatching { JSONObject(payload) }.getOrNull() ?: return Reset
            val id = o.str("runId")
            return if (o.optBoolean("reset", false) || id.isEmpty()) Reset else Changed(id, o.optLong("seq"))
        }
    }
}

internal fun JSONObject.time(name: String): Long? =
    optStr(name)?.let { runCatching { Instant.parse(it).toEpochMilli() }.getOrNull() }

private fun JSONObject.number(name: String): Long? = if (isNull(name)) null else optLong(name)

private fun JSONArray?.strings(): List<String> = if (this == null) emptyList() else List(length()) { optString(it) }

/** "4 min", "1 h 5 min": the same words as on the web page */
fun spanLabel(ms: Long): String {
    val s = ((ms + 500) / 1000).coerceAtLeast(0)
    val m = s / 60
    val h = m / 60
    return when {
        s < 60 -> "$s s"
        m < 60 -> if (m < 10 && s % 60 > 0) "$m min ${s % 60} s" else "$m min"
        h < 48 -> "$h h ${m % 60} min"
        else -> "${h / 24} giorni"
    }
}
