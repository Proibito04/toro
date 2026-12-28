package it.toro.app.data

import androidx.compose.runtime.Immutable
import it.toro.app.optStr
import it.toro.app.str
import java.io.IOException
import org.json.JSONObject

private val routeId = Regex("[A-Za-z0-9_-]{1,128}")
internal fun isAutomationId(id: String) = routeId.matches(id) && id !in setOf("runs", "logins", "viewer")

private fun invalid(): Nothing = throw IOException("Risposta di Toro non valida.")
private fun JSONObject.id(field: String) = str(field).takeIf(::isAutomationId) ?: invalid()
private fun JSONObject.revision() = optInt("revision").takeIf { it > 0 } ?: invalid()

/** Only list metadata is needed on the phone. Do not retain definitions, account settings or prompts. */
@Immutable
internal data class AutomationItem(
    val id: String,
    val name: String,
    val revision: Int,
    val handler: String,
    val trigger: String,
    val enabled: Boolean,
    val retired: Boolean,
    val preview: Boolean,
    val nextAt: String?,
) {
    val state get() = when {
        retired -> "Archiviata"
        !enabled -> "Disattivata"
        preview -> "Anteprima"
        else -> "Attiva"
    }

    companion object {
        fun read(o: JSONObject): AutomationItem {
            val trigger = o.optJSONObject("trigger")
            return AutomationItem(
                o.id("id"), o.str("name"), o.revision(), o.str("handler"),
                when (trigger?.str("kind")) {
                    "manual" -> "Manuale"
                    "mail" -> "Email in arrivo"
                    "cron" -> "Programmata · " + trigger.str("expression") + " · " + trigger.str("timezone")
                    else -> "Altro avvio"
                },
                o.optBoolean("enabled"), o.optBoolean("retired"), o.str("mode") == "preview", o.optStr("nextAt"),
            )
        }
    }
}

@Immutable
internal data class AutomationRun(
    val id: String,
    val automationId: String,
    val revision: Int,
    val status: String,
    val result: String?,
    val createdAt: String,
    val updatedAt: String,
    val preview: Boolean,
) {
    val active get() = status in setOf("running", "queued", "review", "waiting_for_login", "waiting_for_approval")
    val label get() = when {
        status == "queued" && result == "step_approved" -> "Passaggio autorizzato · in coda"
        status == "review" && result == "workflow_paused" -> "In pausa"
        status == "review" && result in setOf("owner_input_required", "ambiguity_review", "step_error_review") -> "Serve una risposta"
        else -> automationStatus(status)
    }

    companion object {
        fun read(o: JSONObject) = AutomationRun(
            o.id("id"), o.id("automationId"), o.revision(), o.str("status"),
            o.optStr("result"), o.str("createdAt"), o.str("updatedAt"), o.optBoolean("preview"),
        )
    }
}

internal fun automationStatus(status: String) = when (status) {
    "pending" -> "Da eseguire"
    "queued" -> "In coda"
    "running" -> "In corso"
    "waiting_for_login" -> "Serve l’accesso"
    "waiting_for_input" -> "Serve una risposta"
    "waiting_for_approval" -> "Da approvare"
    "review" -> "Da verificare"
    "uncertain" -> "Esito incerto"
    "failed" -> "Errore"
    "cancelled" -> "Annullato"
    "rejected" -> "Rifiutato"
    "expired" -> "Scaduto"
    "succeeded" -> "Completato"
    "skipped" -> "Saltato"
    else -> "Stato non disponibile"
}

@Immutable
internal data class ChecklistStep(
    val id: String,
    val action: String,
    val title: String?,
    val status: String,
    val aiUsed: Boolean,
    val durationMs: Long?,
    val result: String?,
    val error: String?,
) {
    companion object {
        fun read(o: JSONObject) = ChecklistStep(
            o.optStr("stepId") ?: invalid(), o.str("action"), o.optStr("title"), o.str("status"),
            o.optBoolean("aiUsed"), o.optLong("durationMs", -1).takeIf { it >= 0 }, o.optStr("result"), o.optStr("error"),
        )
    }
}

@Immutable
internal data class WorkflowInput(val id: String, val stepId: String, val question: String, val options: List<String>) {
    fun accepts(answer: String) = answer.isNotBlank() && answer.length <= 4000 && (options.isEmpty() || answer in options)

    companion object {
        fun read(o: JSONObject): WorkflowInput {
            val options = if (o.isNull("options")) null else o.optJSONArray("options") ?: invalid()
            val choices = options?.let { values ->
                List(values.length()) { values.opt(it) as? String ?: invalid() }
            }.orEmpty()
            return WorkflowInput(o.id("id"), o.str("stepId"), o.optStr("question") ?: invalid(), choices)
        }
    }
}

@Immutable
internal data class WorkflowApproval(
    val id: String,
    val version: String,
    val stepId: String,
    val channel: String,
    val recipient: String,
    val text: String?,
    val caption: String?,
    val attachment: DecisionAttachment?,
    val previewText: String,
) {
    val delivery get() = channel == "telegram" || channel == "whatsapp"
    val complete get() = channel.isNotBlank() && recipient.isNotBlank() &&
        (attachment == null || attachment.verifiedIdentity) &&
        (if (delivery) attachment != null || !text.isNullOrBlank() else previewText.isNotBlank())

    companion object {
        fun read(o: JSONObject) = WorkflowApproval(
            o.id("id"), o.optStr("version") ?: invalid(), o.str("stepId"), o.str("channel"), o.str("recipient"),
            o.opt("text") as? String, o.opt("caption") as? String,
            if (o.isNull("attachmentName") && o.isNull("attachmentSha256") && o.isNull("sizeBytes")) null
            else DecisionAttachment(
                o.str("attachmentName"), o.optLong("sizeBytes", -1).takeIf { it >= 0 },
                o.optStr("attachmentSha256"), o.optStr("contentType"),
            ),
            o.str("previewText"),
        )
    }
}

@Immutable
internal data class RunChecklist(
    val run: AutomationRun,
    val steps: List<ChecklistStep>,
    val input: WorkflowInput?,
    val approval: WorkflowApproval?,
    val paused: Boolean,
) {
    val completed get() = steps.count { it.status == "succeeded" || it.status == "skipped" }
    val canPause get() = !paused && (run.status == "running" || run.status == "queued")
    val canResume get() = paused && run.status == "review"
    val canAnswer get() = !run.preview && !paused && run.status == "review" && input != null
    val canDecide get() = !run.preview && run.status == "waiting_for_approval" && approval != null

    fun stepLabel(id: String): String {
        val index = steps.indexOfFirst { it.id == id }
        if (index < 0) return id
        return "Passaggio " + (index + 1) + " · " + (steps[index].title ?: steps[index].action)
    }

    companion object {
        fun read(o: JSONObject): RunChecklist {
            val run = AutomationRun.read(o.optJSONObject("run") ?: invalid())
            val rows = o.optJSONArray("steps") ?: invalid()
            val steps = List(rows.length()) { ChecklistStep.read(rows.optJSONObject(it) ?: invalid()) }
            if (steps.distinctBy { it.id }.size != steps.size) invalid()
            val input = o.optJSONObject("input")?.let(WorkflowInput::read)
            val approval = o.optJSONObject("approval")?.let(WorkflowApproval::read)
            if (input != null && steps.none { it.id == input.stepId }) invalid()
            if (approval != null && steps.none { it.id == approval.stepId }) invalid()
            return RunChecklist(run, steps, input, approval, o.opt("paused") as? Boolean ?: invalid())
        }
    }
}
