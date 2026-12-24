package it.toro.app

import it.toro.app.core.network.LiveTopic
import it.toro.app.core.notifications.notificationChanges
import it.toro.app.data.*
import it.toro.app.feature.login.ViewerConnection
import it.toro.app.feature.login.ViewerEnd
import it.toro.app.feature.runs.*
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.test.*
import okio.ByteString
import okio.ByteString.Companion.decodeHex
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.*
import org.junit.Before
import org.junit.Test

private const val ID = "run_demo"
private val frame = "ffd8ff01".decodeHex()

private fun detail(revision: Int = 2, mine: Boolean = false): RunDetail {
    val controls = if (mine) """["return","cancel"]""" else """["pause","takeover","watch","cancel","unknown"]"""
    return RunDetail.read(JSONObject("""{
      "id":"$ID","browser":true,"goal":"Recupero documento","revision":$revision,"seq":${revision * 3},
      "state":"running","status":"running","allowed":$controls,
      "control":{"state":"${if (mine) "owner" else "toro"}","mine":$mine},
      "page":{"origin":"https://demo.test","label":"Area clienti"},
      "health":{"worker":"ok","browser":"connected"},
      "sessions":[{"closedAt":"2026-01-02T10:00:00Z","tabs":[{}]},
        {"closedAt":null,"tabs":[{"acting":true,"parentId":null},{"parentId":"tab_1","label":"Documento"}]}],
      "activity":{"verified":[{"label":"Aperta"}],"attempted":{"label":"Letta"},"next":{"label":"Confronto"}},
      "timeline":[{"ref":"E1","at":"2026-01-02T10:03:00Z"},{"ref":"E2","at":"2026-01-02T10:03:01Z"}],
      "budget":{"items":[{"id":"navigationCalls","used":0,"limit":null},{"id":"reviews","used":2}]}
    }"""))
}

private class PageConnection : ViewerConnection {
    override val frames = MutableStateFlow<ByteString?>(null)
    override val end = CompletableDeferred<ViewerEnd>()
    val sent = mutableListOf<ViewerInput>()
    override fun send(input: ViewerInput) { sent += input }
    override fun close() { end.complete(ViewerEnd.Lost) }
}

private class RunServer : RunEndpoint {
    override val configured = MutableStateFlow(true)
    var current = detail()
    var online = true
    var reads = 0
    var fail: IOException? = null
    val controls = mutableListOf<Pair<RunAction, Int>>()
    val grants = mutableListOf<Pair<Boolean, Int>>()
    val pages = mutableListOf<PageConnection>()
    val page get() = pages.last()
    override suspend fun run(runId: String): RunDetail {
        reads++
        if (!online) throw IOException()
        return current
    }
    override suspend fun control(runId: String, action: RunAction, revision: Int): RunDetail {
        controls += action to revision
        fail?.let { throw it }
        current = detail(revision + 1, action == RunAction.Takeover)
        return current
    }
    override suspend fun view(runId: String, drives: Boolean, revision: Int): LoginGrant.Viewer {
        grants += drives to revision
        return LoginGrant.Viewer("single-${grants.size}", "https://demo.test")
    }
    override fun dashboardUrl(runId: String) = "https://toro.test/#/runs/$runId"
    override fun connect(runId: String, grant: LoginGrant.Viewer) = PageConnection().also { pages += it }
}

@OptIn(ExperimentalCoroutinesApi::class)
class RunViewModelTest {
    private val main = StandardTestDispatcher()
    private val server = RunServer()
    private lateinit var model: RunViewModel
    private val state get() = model.state.value

    @Before fun start() = Dispatchers.setMain(main)
    @After fun stop() = Dispatchers.resetMain()

    private fun test(block: suspend TestScope.() -> Unit) = runTest(main) {
        model = RunViewModel(server) { currentTime }
        model.open(ID)
        runCurrent()
        block()
        model.leave()
        runCurrent()
    }

    @Test fun listKeepsBrowserWaitsAndHistoryWithoutDuplicateJobs() {
        val jobs = JobsSnapshot.read(JSONObject("""{
          "active":[{"id":"run_1"},{"id":"job_1"}],"recent":[{"id":"run_2"},{"id":"run_3"},{"id":"job_2"}],
          "runs":{"active":[{"id":"run_1","browser":true,"need":{"kind":"login"}},
            {"id":"run_2","browser":true,"task":true,"need":{"kind":"login"}},
            {"id":"run_4","browser":true,"task":true,"need":{"kind":"approval"},"request":"https://toro.test/richieste#run_4"},
            {"id":"run_5","browser":false},{"id":"..","browser":true}],
            "history":[{"id":"run_3","browser":true,"result":{"outcome":"unverified"}}]}
        }"""))
        assertEquals(4, jobs.activeCount)
        assertEquals("job_1", jobs.otherActive.single().id)
        assertEquals("job_2", jobs.otherRecent.single().id)
        assertTrue(jobs.runs.active.first().waitsForLogin)
        assertFalse(jobs.runs.active[1].waitsForLogin)
        assertEquals(listOf("run_2", "run_4"), jobs.runs.asking.map { it.id })
        assertEquals("unverified", jobs.runs.browserHistory.single().outcome)
        assertEquals(1, JobsSnapshot.read(JSONObject("""{"active":[{"id":"legacy"}]}""")).activeCount)
    }

    @Test fun nonTaskApprovalWaitSurfacesInAskingWhileLoginUsesItsOwnCard() {
        val runs = RunsSnapshot.read(JSONObject("""{
          "active":[
            {"id":"run_login","browser":true,"need":{"kind":"login"}},
            {"id":"run_approval","browser":true,"need":{"kind":"approval"}},
            {"id":"run_preview","browser":true,"mode":"preview","need":{"kind":"approval"}}
          ]
        }"""))
        assertTrue(runs.active[0].waitsForLogin)
        assertFalse(runs.active[0].asks)
        assertFalse(runs.active[1].waitsForLogin)
        assertTrue(runs.active[1].asks)
        assertFalse(runs.active[2].asks)
        assertEquals(listOf("run_approval"), runs.asking.map { it.id })
    }

    @Test fun aGenericNotificationRingsOnceAndClearsWhenResolved() {
        val n = PhoneNotification.read(JSONObject("""{
          "kind":"run","key":"run:run_demo:payment:42","id":"run_demo","ring":true,
          "title":"PRIVATE","body":"PRIVATE https://demo.test"
        }"""))
        assertEquals(ID, n.id)
        assertEquals("Attività nel browser", n.title)
        assertFalse(n.body.contains("PRIVATE"))
        val first = notificationChanges(listOf(n), emptySet())
        assertEquals(n, first.show.single())
        assertTrue(notificationChanges(listOf(n), first.shown).show.isEmpty())
        assertEquals(setOf(n.key), notificationChanges(emptyList(), first.shown).cancel)
    }

    @Test fun aDeepLinkOnlyReadsTheSnapshotAndDeduplicatesUpdates() = test {
        val run = state.run!!
        assertEquals("demo.test · Area clienti", run.item.place)
        assertEquals(listOf(true, false), run.tabs.map { it.isActing })
        assertTrue(run.tabs.last().isPopup)
        assertEquals(listOf("E2", "E1"), run.timeline.map { it.ref })
        assertEquals(listOf(0L, 2L), run.budget!!.items.map { it.used })
        assertEquals(listOf("Aperta"), run.verified)
        assertEquals("Letta", run.attempted)
        assertEquals("Confronto", run.next)
        assertEquals(4, run.item.allowed.size)
        assertEquals(LiveTopic.Runs, LiveTopic.fromEventName("runs"))
        model.onNews(RunNews.read("""{"runId":"other","seq":7}"""))
        model.onNews(RunNews.read("""{"runId":"run_demo","seq":6}"""))
        runCurrent()
        assertEquals(1, server.reads)
        server.current = detail(3)
        model.onNews(RunNews.read("""{"runId":"run_demo","seq":9}"""))
        runCurrent()
        assertEquals(3, state.run!!.item.revision)
        model.onNews(RunNews.read("""{"reset":true}"""))
        runCurrent()
        assertEquals(3, server.reads)
        assertTrue(server.grants.isEmpty())
        assertTrue(server.controls.isEmpty())
    }

    @Test fun onlyASingleReviewedControlLeavesEvenIfItsAnswerIsLost() = test {
        model.act(RunAction.Cancel, 1)
        model.act(RunAction.Retry, 2)
        server.fail = IOException()
        model.act(RunAction.Pause, 2)
        model.act(RunAction.Pause, 2)
        runCurrent()
        assertEquals(listOf(RunAction.Pause to 2), server.controls)
        assertEquals(RunViewModel.NOT_CONFIRMED, state.notice)
        assertEquals(2, server.reads)
        server.online = false
        model.refresh()
        runCurrent()
        assertTrue(state.isOffline)
        assertEquals("ok", state.run!!.item.worker)
        model.act(RunAction.Cancel, 2)
        runCurrent()
        assertEquals(1, server.controls.size)
    }

    @Test fun aConflictingControlShowsTheNewStateAndRequiresANewDecision() = test {
        server.current = detail(3)
        server.fail = RunRefusedException(409, "changed", "Ricontrolla", server.current)
        model.act(RunAction.Takeover, 2)
        runCurrent()
        assertEquals("Ricontrolla", state.notice)
        assertEquals(3, state.run!!.item.revision)
        assertEquals(listOf(RunAction.Takeover to 2), server.controls)
        assertTrue(server.grants.isEmpty())
    }

    @Test fun watchingUsesANewGrantAfterADropAndNeverSendsAnyInput() = test {
        model.look(drives = true)
        model.act(RunAction.Watch, 2)
        runCurrent()
        assertEquals(listOf(false to 2), server.grants)
        server.page.frames.value = frame
        runCurrent()
        assertEquals(frame, model.frame.value)
        model.send(ViewerInput.Key.Enter)
        assertTrue(server.page.sent.isEmpty())
        server.page.end.complete(ViewerEnd.Lost)
        runCurrent()
        assertNull(model.frame.value)
        advanceTimeBy(1_000)
        runCurrent()
        assertEquals(listOf(false to 2, false to 2), server.grants)
        server.page.end.complete(ViewerEnd.Sensitive)
        advanceTimeBy(60_000)
        assertEquals(RunViewModel.SENSITIVE, state.notice)
        assertNull(state.page)
        assertEquals(2, server.grants.size)
        assertTrue(server.controls.isEmpty())
    }

    @Test fun takeoverDoesNotStreamUntilAskedAndReturnStopsInputImmediately() = test {
        model.act(RunAction.Takeover, 2)
        runCurrent()
        assertTrue(state.run!!.item.control.isMine)
        assertTrue(server.grants.isEmpty())
        model.look(drives = true)
        runCurrent()
        assertEquals(listOf(true to 3), server.grants)
        model.send(ViewerInput.Key.Tab)
        server.page.frames.value = frame
        runCurrent()
        model.send(ViewerInput.Key.Enter)
        model.act(RunAction.Return, 3)
        model.send(ViewerInput.Key.Tab)
        runCurrent()
        assertEquals(listOf(ViewerInput.Key.Enter), server.page.sent)
        assertTrue(server.page.end.isCompleted)
        assertNull(model.frame.value)
        assertNull(state.page)
        assertEquals(listOf(RunAction.Takeover to 2, RunAction.Return to 3), server.controls)
    }

    @Test fun aNewSnapshotRevokesWatchAndAnOlderResponseCannotRestoreIt() = test {
        model.look(drives = false)
        runCurrent()
        server.page.frames.value = frame
        runCurrent()
        val newer = detail(3)
        server.current = newer.copy(item = newer.item.copy(allowed = emptySet()))
        model.onNews(RunNews.Changed(ID, newer.item.seq))
        runCurrent()
        assertNull(state.page)
        assertNull(model.frame.value)
        assertTrue(server.page.end.isCompleted)
        server.current = detail(2)
        model.refresh()
        runCurrent()
        model.look(drives = false)
        runCurrent()
        assertEquals(3, state.run!!.item.revision)
        assertEquals(1, server.grants.size)
    }

    @Test fun backgroundAndDisconnectClearTheLinkAndViewerWithoutGivingControlOrReopening() = test {
        model.showDashboardLink()
        assertEquals("https://toro.test/#/runs/$ID", state.dashboardUrl)
        model.onBackground()
        assertNull(state.dashboardUrl)
        model.onForeground()
        model.look(drives = false)
        runCurrent()
        server.page.frames.value = frame
        runCurrent()
        model.onBackground()
        runCurrent()
        assertNull(model.frame.value)
        assertTrue(server.page.end.isCompleted)
        model.onForeground()
        advanceTimeBy(60_000)
        assertEquals(1, server.grants.size)
        server.configured.value = false
        runCurrent()
        assertNull(state.runId)
        assertTrue(server.controls.isEmpty())
    }
}
