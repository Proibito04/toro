package it.toro.app

import it.toro.app.core.network.LiveTopic
import it.toro.app.core.notifications.notificationChanges
import it.toro.app.data.*
import it.toro.app.feature.automations.*
import it.toro.app.feature.today.TodayUiState
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

private fun sample(status: String = "running", id: String = "run_1"): RunChecklist =
    RunChecklist.read(JSONObject("""{
        "run":{"id":"$id","automationId":"auto_1","status":"$status","revision":3,"preview":false},
        "steps":[
            {"stepId":"a","action":"email.read","status":"succeeded","durationMs":1700,"result":"4 items"},
            {"stepId":"b","action":"control.condition","status":"skipped","durationMs":0},
            {"stepId":"c","title":"Priorità","action":"ai.classify","status":"waiting_for_input","aiUsed":true,
                "durationMs":null,"error":"ambiguous"},
            {"stepId":"d","action":"telegram.send","status":"pending"}
        ],"paused":false,"approval":null,
        "input":${if (status == "review") """{"id":"q1","stepId":"c","question":"Quale?","options":["A","B"]}""" else "null"}
    }"""))

private fun approval(version: String = "v1") = sample("waiting_for_approval").copy(
    approval = WorkflowApproval("act1", version, "d", "telegram", "user1", "Testo", "Nota",
        DecisionAttachment("elenco.pdf", 1024, "a".repeat(64), "application/pdf"), "Preview"),
)

private class AutomationServer : AutomationEndpoint {
    override val configured = MutableStateFlow(true)
    var current = sample("review")
    val item = AutomationItem("auto_1", "Elenco", 4, "workflow", "Manuale", true, false, false, null)
    val controls = mutableListOf<Pair<WorkflowControl, String>>()
    val reads = mutableListOf<String>()
    var reading: CompletableDeferred<Unit>? = null
    var submitting: CompletableDeferred<Unit>? = null
    var refusal: IOException? = null
    var readError: IOException? = null
    override suspend fun automations() = listOf(item)
    override suspend fun history(automationId: String) = listOf(current.run)
    override suspend fun checklist(runId: String): RunChecklist {
        reads += runId
        val copy = current
        reading?.await()
        readError?.let { throw it }
        return copy
    }

    override suspend fun control(seen: RunChecklist, action: WorkflowControl, answer: String): RunChecklist {
        controls.add(action to answer)
        submitting?.await()
        refusal?.let { throw it }
        current = sample()
        return current
    }
}

@OptIn(ExperimentalCoroutinesApi::class)
class AutomationsViewModelTest {
    private val dispatcher = StandardTestDispatcher()
    private val server = AutomationServer()
    private lateinit var model: AutomationsViewModel
    private val state get() = model.state.value

    @Before fun start() {
        Dispatchers.setMain(dispatcher)
        model = AutomationsViewModel(server)
    }

    @After fun stop() {
        model.leave()
        Dispatchers.resetMain()
    }

    @Test fun listHistoryAndBackKeepTheSelectedRunSeparateFromTheActiveRevision() = runTest(dispatcher) {
        model.open()
        runCurrent()
        model.history(state.items!!.single())
        runCurrent()
        model.checklist("run_other")
        assertNull(state.runId)
        model.checklist(state.history!!.single().id)
        runCurrent()
        val detail = state.checklist!!
        assertEquals(4, state.selected!!.revision)
        assertEquals(3, detail.run.revision)
        assertEquals(2, detail.completed)
        assertEquals("4 items", detail.steps[0].result)
        assertEquals(0L, detail.steps[1].durationMs)
        assertNull(detail.steps[2].durationMs)
        assertTrue(detail.steps[2].aiUsed)
        assertEquals("ambiguous", detail.steps[2].error)
        assertEquals("Passaggio 3 · Priorità", detail.stepLabel("c"))
        model.back()
        runCurrent()
        assertNull(state.checklist)
        assertEquals(1, state.history!!.size)
        model.back()
        runCurrent()
        assertNull(state.selected)
        model.back()
        assertFalse(state.open)
    }

    @Test fun aNotificationCanOnlyReadTheRunAndDisconnectDropsItsContents() = runTest(dispatcher) {
        model.fromNotification("../x")
        runCurrent()
        assertFalse(state.open)
        model.fromNotification("run_1")
        runCurrent()
        assertTrue(state.checklist!!.canAnswer)
        assertTrue(server.controls.isEmpty())
        assertEquals(listOf("run_1"), server.reads)
        server.configured.value = false
        runCurrent()
        assertFalse(state.open)
        assertNull(state.checklist)
        model.fromNotification("run_1")
        runCurrent()
        assertFalse(state.open)
    }

    @Test fun onlyAnAllowedAnswerForTheCurrentQuestionCanLeaveOnce() = runTest(dispatcher) {
        model.fromNotification("run_1")
        runCurrent()
        val seen = state.checklist!!
        for (invalid in listOf("", " ", "C", "A".repeat(4001))) model.act(seen, WorkflowControl.Answer, invalid)
        model.act(seen, WorkflowControl.Pause)
        model.act(seen, WorkflowControl.Approve)
        model.act(seen.copy(input = seen.input!!.copy(id = "q0")), WorkflowControl.Answer, "B")
        runCurrent()
        assertTrue(server.controls.isEmpty())
        server.submitting = CompletableDeferred()
        model.act(seen, WorkflowControl.Answer, "A")
        model.act(seen, WorkflowControl.Answer, "B")
        model.refresh()
        runCurrent()
        assertFalse(state.canAct)
        assertEquals(listOf(WorkflowControl.Answer to "A"), server.controls)
        assertEquals(1, server.reads.size)
        server.submitting!!.complete(Unit)
        runCurrent()
        assertEquals(2, server.reads.size)
        assertNull(state.checklist!!.input)
        model.act(seen, WorkflowControl.Answer, "B")
        runCurrent()
        assertEquals(1, server.controls.size)
    }

    @Test fun staleApprovalReloadsButNeverApprovesTheReplacement() = runTest(dispatcher) {
        server.current = approval()
        model.fromNotification("run_1")
        runCurrent()
        val seen = state.checklist!!
        server.current = approval("v2")
        server.refusal = ApiException(409, "Già gestita")
        model.act(seen, WorkflowControl.Approve)
        model.act(seen, WorkflowControl.Reject)
        runCurrent()
        assertEquals("Già gestita", state.notice)
        assertEquals("v2", state.checklist!!.approval!!.version)
        model.act(seen, WorkflowControl.Approve)
        runCurrent()
        assertEquals(listOf(WorkflowControl.Approve to ""), server.controls)
    }

    @Test fun aLostResponseRequiresAFreshReadAndForbiddenReadsClearTheReview() = runTest(dispatcher) {
        server.current = approval()
        model.fromNotification("run_1")
        runCurrent()
        val seen = state.checklist!!
        server.refusal = IOException()
        server.readError = IOException()
        model.act(seen, WorkflowControl.Reject)
        runCurrent()
        assertFalse(state.canAct)
        assertNull(state.checklist)
        model.act(seen, WorkflowControl.Approve)
        runCurrent()
        assertEquals(1, server.controls.size)
        server.readError = null
        model.refresh()
        runCurrent()
        assertTrue(state.canAct)
        server.readError = ApiException(403, "Accesso negato")
        model.refresh()
        runCurrent()
        assertNull(state.checklist)
        assertEquals("Accesso negato", state.problem)
    }

    @Test fun rapidUpdatesCoalesceAndAnOldReadCannotReplaceAnotherRun() = runTest(dispatcher) {
        server.reading = CompletableDeferred()
        model.fromNotification("run_1")
        runCurrent()
        repeat(5) { model.refresh() }
        server.current = sample("succeeded")
        server.reading!!.complete(Unit)
        runCurrent()
        assertEquals(2, server.reads.size)
        assertFalse(state.checklist!!.run.active)
        server.reading = CompletableDeferred()
        model.refresh()
        runCurrent()
        server.current = sample(id = "run_2")
        model.fromNotification("run_2")
        server.reading!!.complete(Unit)
        runCurrent()
        assertEquals("run_2", state.checklist!!.run.id)
    }

    @Test fun controlsDistinguishRequestedAndSettledPausesAndUnknownOutcomes() {
        assertTrue(sample("queued").canPause)
        assertTrue(sample().canPause)
        assertFalse(sample().copy(paused = true).canResume)
        assertTrue(sample("review").copy(input = null, paused = true).canResume)
        for (status in listOf("succeeded", "uncertain", "cancelled", "expired", "rejected", "failed")) {
            assertFalse(WorkflowControl.entries.any { it.allowed(sample(status)) })
        }
        val step = approval()
        val incomplete = step.copy(approval = step.approval!!.copy(attachment = DecisionAttachment("memo.txt")))
        assertFalse(WorkflowControl.Approve.allowed(incomplete))
        assertTrue(WorkflowControl.Reject.allowed(incomplete))
        val generic = step.copy(approval = step.approval!!.copy(channel = "calendar", text = null, attachment = null))
        assertTrue(WorkflowControl.Approve.allowed(generic))
        assertFalse(WorkflowControl.Approve.allowed(step.copy(run = step.run.copy(preview = true))))
    }

    @Test fun onePrivateNotificationPerRequestAndOneCardEvenWithSupervisionAndALockedDecision() {
        assertEquals(LiveTopic.Workflows, LiveTopic.fromEventName("workflows"))
        val msg = PhoneNotification.read(JSONObject("""{
          "kind":"workflow","id":"run_1","key":"workflow:run_1:act1","ring":true,"title":"PRIVATE","body":"PRIVATE"
        }"""))
        assertFalse("PRIVATE" in msg.title || "PRIVATE" in msg.body)
        assertEquals("act1", msg.workflowRequest)
        assertNull(msg.copy(id = "other").workflowRequest)
        val first = notificationChanges(listOf(msg), emptySet())
        assertTrue(notificationChanges(listOf(msg), first.shown).show.isEmpty())
        val next = notificationChanges(listOf(msg.copy(key = "workflow:run_1:q2")), first.shown)
        assertEquals(setOf(msg.key), next.cancel)
        assertEquals("q2", next.show.single().workflowRequest)

        val locked = DecisionItem.read(JSONObject("""{
           "id":"act1","version":"v1","locked":true,"status":"pending","actionType":"workflow_step",
           "channel":"telegram","recipient":"user1","text":"  exact caption  ","canRestyle":true,
           "attachments":[{"sizeBytes":123,"filename":"nota.pdf","sha256":"${"a".repeat(64)}","contentType":"application/pdf"}]
        }"""))
        assertTrue(locked.canApprove)
        assertEquals("Passaggio autorizzato. Esecuzione rimessa in coda.", locked.executionLabel)
        assertEquals("Inviato correttamente.", locked.copy(actionType = "send_telegram_message").executionLabel)
        assertFalse(locked.isEditableText)
        assertFalse(locked.canRestyle)
        assertEquals("  exact caption  ", locked.text)
        assertEquals("application/pdf", locked.attachments.single().contentType)
        assertFalse(locked.copy(attachments = listOf(DecisionAttachment("nota.pdf"))).canApprove)
        val today = TodayUiState(
            jobs = JobsSnapshot.read(JSONObject("""{
                "runs":{"active":[{"id":"run_1","browser":true,"need":{"kind":"approval"}}]}
            }""")),
            decisions = listOf(locked),
        )
        val waiting = mapOf(msg.id to msg.workflowRequest!!)
        assertTrue(today.decisionsWithoutWorkflows(waiting).isEmpty())
        assertEquals(1, today.badgeCountWith(waiting))
    }
}
