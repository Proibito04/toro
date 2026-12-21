package it.toro.app

import java.text.Normalizer
import java.time.Instant
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.util.Locale
import org.json.JSONArray
import org.json.JSONObject

internal enum class ReminderRecurrence(val value: String, val label: String) {
    None("none", "Mai"),
    Daily("daily", "Ogni giorno"),
    Weekly("weekly", "Ogni settimana"),
    Monthly("monthly", "Ogni mese")
}

internal enum class ReminderGroup(val label: String) {
    Overdue("In ritardo"), Today("Oggi"), Tomorrow("Domani"), ThisWeek("Nei prossimi giorni"),
    Later("Più avanti"), Undated("Senza scadenza"), Done("Completati")
}

internal data class Reminder(
    val id: String,
    val title: String,
    val notes: String = "",
    val recurrence: ReminderRecurrence = ReminderRecurrence.None,
    val categories: List<String> = emptyList(),
    val dueAt: Instant? = null,
    val status: String = "pending",
    val sourceLabel: String = "",
    val sourceMessageId: String = "",
    val updatedAt: String = ""
) {
    val isDone get() = status == "done"
    val isOpen get() = status == "pending" || status == "notified"

    fun group(now: Instant, zone: ZoneId = ZoneId.systemDefault()): ReminderGroup {
        if (isDone) return ReminderGroup.Done
        val due = dueAt ?: return ReminderGroup.Undated
        if (due < now) return ReminderGroup.Overdue
        val days = due.atZone(zone).toLocalDate().toEpochDay() - now.atZone(zone).toLocalDate().toEpochDay()
        return when {
            days <= 0 -> ReminderGroup.Today
            days == 1L -> ReminderGroup.Tomorrow
            days < 7L -> ReminderGroup.ThisWeek
            else -> ReminderGroup.Later
        }
    }

    fun patch(previous: Reminder) = JSONObject().apply {
        if (title != previous.title) put("title", title)
        if (notes != previous.notes) put("notes", notes)
        if (recurrence != previous.recurrence) put("recurrence", recurrence.value)
        if (categories != previous.categories) put("categories", JSONArray(categories))
        if (dueAt != previous.dueAt) put("dueAt", dueAt?.toString() ?: JSONObject.NULL)
    }

    companion object {
        fun read(row: JSONObject) = Reminder(
            row.getString("id"), row.getString("title"), row.str("notes"),
            ReminderRecurrence.entries.firstOrNull { it.value == row.str("recurrence") } ?: ReminderRecurrence.None,
            row.optJSONArray("categories").stringItems(),
            row.str("dueAt").takeIf(String::isNotEmpty)?.let(Instant::parse),
            row.str("status"), row.str("sourceLabel"), row.str("sourceMessageId"), row.str("updatedAt")
        )
    }
}

internal fun formatReminderDue(
    dueAt: Instant?,
    now: Instant = Instant.now(),
    zone: ZoneId = ZoneId.systemDefault()
): String {
    val due = dueAt?.atZone(zone) ?: return "Senza scadenza"
    val day = now.atZone(zone).toLocalDate()
    val date = when (due.toLocalDate()) {
        day -> "Oggi"
        day.plusDays(1) -> "Domani"
        day.minusDays(1) -> "Ieri"
        else -> due.format(DateTimeFormatter.ofPattern(if (day.year == due.year) "EEE d MMM" else "d MMM yyyy", Locale.ITALY))
    }
    return "$date · ${due.format(DateTimeFormatter.ofPattern("HH:mm", Locale.ITALY))}"
}

internal fun displayCategories(categories: List<String>) = categories.joinToString(", ") {
    it.replace("\\", "\\\\").replace(",", "\\,")
}

internal fun parseCategories(text: String): List<String> {
    // Existing calendar labels may themselves contain commas or backslashes.
    val names = mutableListOf<String>()
    val name = StringBuilder()
    var escaped = false
    for (char in text) {
        when {
            escaped -> {
                if (char != ',' && char != '\\') name.append('\\')
                name.append(char)
                escaped = false
            }
            char == '\\' -> escaped = true
            char == ',' -> {
                names += name.toString()
                name.clear()
            }
            else -> name.append(char)
        }
    }
    if (escaped) name.append('\\')
    names += name.toString()
    return names.map { Normalizer.normalize(it.trim().trimStart('#').trim(), Normalizer.Form.NFC) }
        .filter(String::isNotBlank).distinctBy { it.lowercase(Locale.ROOT) }
}

internal data class ReminderFilter(
    val projectSlug: String? = null,
    val category: String? = null, // empty string = uncategorized
    val isDone: Boolean = false,
    val limit: Int = 100
)

internal data class ReminderDraft(val text: String = "", val requestId: String = "")

internal data class ReminderNotice(val text: String, val undo: (suspend () -> Unit)? = null)

internal data class ReminderState(
    val filter: ReminderFilter = ReminderFilter(),
    val items: List<Reminder> = emptyList(),
    val categories: List<String> = emptyList(),
    val hasMore: Boolean = false,
    val isLoading: Boolean = false,
    val isOffline: Boolean = false,
    val isReady: Boolean = false,
    /** The list for [filter] is known, from the local copy or the server, even when it is empty */
    val hasLoaded: Boolean = false,
    val isWorking: Boolean = false,
    val isAdding: Boolean = false,
    /** Ticked by the user and on their way to the server */
    val toggling: Set<String> = emptySet(),
    val notice: ReminderNotice? = null,
    val draft: ReminderDraft = ReminderDraft(),
    val detail: Reminder? = null,
    val original: String? = null
)
