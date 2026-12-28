package it.toro.app.feature.automations

import it.toro.app.ApiException
import it.toro.app.ToroApi
import it.toro.app.core.network.PrivateApi
import it.toro.app.data.AutomationItem
import it.toro.app.data.AutomationRun
import it.toro.app.data.RunChecklist
import it.toro.app.data.isAutomationId
import it.toro.app.rows
import java.io.IOException
import kotlinx.coroutines.flow.StateFlow
import okhttp3.Dns
import okhttp3.OkHttpClient
import org.json.JSONObject

internal enum class WorkflowControl(val path: String) {
    Pause("pause"), Resume("resume"), Cancel("cancel"), Answer("answer"), Approve("approve"), Reject("reject");

    fun allowed(seen: RunChecklist, answer: String = "") = when (this) {
        Pause -> seen.canPause
        Resume -> seen.canResume
        Cancel -> seen.run.active
        Answer -> seen.canAnswer && seen.input?.accepts(answer) == true
        Approve -> seen.canDecide && seen.approval?.complete == true
        Reject -> seen.canDecide
    }
}

internal interface AutomationEndpoint {
    val configured: StateFlow<Boolean>
    suspend fun automations(): List<AutomationItem>
    suspend fun history(automationId: String): List<AutomationRun>
    suspend fun checklist(runId: String): RunChecklist
    suspend fun control(seen: RunChecklist, action: WorkflowControl, answer: String): RunChecklist
}

internal class ToroAutomationEndpoint(
    client: OkHttpClient,
    server: () -> String,
    apiKey: () -> String,
    override val configured: StateFlow<Boolean>,
    names: Dns = Dns.SYSTEM,
) : AutomationEndpoint {
    constructor(api: ToroApi) : this(api.client, api::currentBaseUrl, api::currentToken, api.isConfigured)

    private val api = PrivateApi(client, server, apiKey, names, "Per seguire le automazioni") { status, _, _ ->
        ApiException(status, when (status) {
            400 -> "Controlla la richiesta e riprova."
            404 -> "Automazione o esecuzione non disponibile."
            409, 410 -> "La richiesta è cambiata o è già stata gestita. Verifica lo stato aggiornato."
            else -> ToroApi.parseErrorMessage("", status)
        })
    }

    override suspend fun automations() =
        api.array { api.request().get() }.rows().map(AutomationItem::read).distinctBy { it.id }

    override suspend fun history(automationId: String): List<AutomationRun> {
        if (!isAutomationId(automationId)) invalid()
        return api.array { api.request(automationId, "history").get() }.rows().map {
            AutomationRun.read(it).also { run -> if (run.automationId != automationId) invalid() }
        }.distinctBy { it.id }
    }

    override suspend fun checklist(runId: String): RunChecklist {
        if (!isAutomationId(runId)) invalid()
        return read(runId, api.call { api.request("runs", runId, "checklist").get() })
    }

    override suspend fun control(seen: RunChecklist, action: WorkflowControl, answer: String): RunChecklist {
        val runId = seen.run.id
        if (!isAutomationId(runId) || !action.allowed(seen, answer)) invalid()
        val body = JSONObject()
        when (action) {
            WorkflowControl.Answer -> body.put("id", seen.input!!.id).put("answer", answer)
            WorkflowControl.Approve, WorkflowControl.Reject ->
                body.put("id", seen.approval!!.id).put("version", seen.approval.version)
            // Cancel accepts no revision. Check again in case a new step began during confirmation.
            WorkflowControl.Cancel -> if (checklist(runId) != seen) {
                throw ApiException(409, "L’esecuzione è cambiata. Verifica di nuovo prima di annullare.")
            }
            WorkflowControl.Pause, WorkflowControl.Resume -> Unit
        }
        val result = api.call {
            api.request("runs", runId, action.path).post(api.decision(body))
        }
        // The existing cancel route returns the run alone.
        if (action == WorkflowControl.Cancel) {
            if (result.optString("id") != runId) invalid()
            return checklist(runId)
        }
        return read(runId, result)
    }

    private fun read(id: String, data: JSONObject) =
        RunChecklist.read(data).also { if (it.run.id != id) invalid() }

    private fun invalid(): Nothing = throw IOException(PrivateApi.BAD_ANSWER)
}
