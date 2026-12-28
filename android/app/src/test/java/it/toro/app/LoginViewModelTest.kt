package it.toro.app

import it.toro.app.data.LoginGrant
import it.toro.app.data.LoginRequest
import it.toro.app.data.ViewerInput
import it.toro.app.feature.login.LoginBlockedException
import it.toro.app.feature.login.LoginEndpoint
import it.toro.app.feature.login.LoginStage
import it.toro.app.feature.login.LoginViewModel
import it.toro.app.feature.login.ViewerConnection
import it.toro.app.feature.login.ViewerEnd
import java.io.IOException
import kotlinx.coroutines.CompletableDeferred
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.test.StandardTestDispatcher
import kotlinx.coroutines.test.TestScope
import kotlinx.coroutines.test.advanceTimeBy
import kotlinx.coroutines.test.currentTime
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.runCurrent
import kotlinx.coroutines.test.runTest
import kotlinx.coroutines.test.setMain
import okio.ByteString
import okio.ByteString.Companion.decodeHex
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test

private const val RUN = "run-1"
private val PICTURE = "ffd8ff01".decodeHex()

private class FakePage(private val log: MutableList<String>, private val code: String) : ViewerConnection {
    override val frames = MutableStateFlow<ByteString?>(null)
    override val end = CompletableDeferred<ViewerEnd>()
    val sent = mutableListOf<ViewerInput>()
    override fun send(input: ViewerInput) { sent += input }
    override fun close() {
        if (end.complete(ViewerEnd.Lost)) log += "close $code"
    }
}

private class FakeToro : LoginEndpoint {
    override val configured = MutableStateFlow(true)
    var items = listOf(LoginRequest(RUN, "Portale", "https://portale.esempio.test", "e•••@example.test", "Recupero documento"))
    var listProblem: IOException? = null
    var cancelProblem: IOException? = null
    var grant: () -> LoginGrant = { LoginGrant.Viewer("g${codes + 1}", "https://portale.esempio.test") }
    var codes = 0
    val pages = mutableListOf<FakePage>()
    val log = mutableListOf<String>()
    val page get() = pages.last()

    override suspend fun pending(): List<LoginRequest> = listProblem?.let { throw it } ?: items
    override suspend fun grant(runId: String): LoginGrant {
        log += "grant"
        return grant.invoke().also { codes++ }
    }
    override suspend fun cancel(runId: String) {
        log += "cancel"
        cancelProblem?.let { throw it }
        items = emptyList()
    }
    override fun connect(runId: String, grant: LoginGrant.Viewer) =
        FakePage(log, grant.code).also { pages += it; log += "open ${grant.code}" }
}

@OptIn(ExperimentalCoroutinesApi::class)
class LoginViewModelTest {
    private val main = StandardTestDispatcher()
    private val toro = FakeToro()
    private lateinit var model: LoginViewModel
    private val handled = mutableListOf<String>()

    @Before
    fun start() = Dispatchers.setMain(main)

    @After
    fun stop() = Dispatchers.resetMain()

    private val stage get() = model.state.value.open?.stage

    private fun test(block: suspend TestScope.() -> Unit) = runTest(main) {
        model = LoginViewModel(toro) { currentTime }
        backgroundScope.launch { model.handled.collect { handled += it } }
        runCurrent()
        block()
    }

    private fun TestScope.signIn() {
        model.open(RUN)
        runCurrent()
        model.signIn()
        runCurrent()
    }

    private fun TestScope.goLive() {
        signIn()
        toro.page.frames.value = PICTURE
        runCurrent()
        assertEquals(LoginStage.Live, stage)
    }

    @Test
    fun aNotificationOnlyShowsTheRequest() = test {
        model.open(RUN)
        assertEquals(LoginStage.Checking, stage)
        model.signIn() // Toro has not confirmed it yet
        runCurrent()
        assertEquals(LoginStage.Ready, stage)
        assertEquals("Portale", model.state.value.open!!.request!!.provider)
        advanceTimeBy(600_000)
        model.onBackground()
        model.onForeground()
        runCurrent()
        assertTrue(toro.log.isEmpty())
    }

    @Test
    fun aRequestToroDoesNotListCannotBeOpened() = test {
        model.open("made-up")
        runCurrent()
        assertEquals(LoginStage.Closed, stage)
        model.signIn()
        runCurrent()
        assertTrue(toro.log.isEmpty())
        assertEquals(listOf("login:made-up"), handled)
    }

    @Test
    fun theCheckHasToSucceedBeforeAccedi() = test {
        toro.listProblem = IOException()
        model.open(RUN)
        runCurrent()
        assertEquals(LoginStage.Failed, stage)
        model.signIn()
        runCurrent()
        assertTrue(toro.log.isEmpty())
        toro.listProblem = LoginBlockedException("serve https")
        model.recheck()
        runCurrent()
        assertEquals("serve https", model.state.value.open!!.message)
        toro.listProblem = null
        model.recheck()
        runCurrent()
        assertEquals(LoginStage.Ready, stage)
    }

    @Test
    fun signsInAndHandsThePageBack() = test {
        signIn()
        assertEquals(LoginStage.Connecting, stage)
        model.send(ViewerInput.Key.Enter) // nothing on screen yet
        toro.page.frames.value = PICTURE
        runCurrent()
        assertEquals(LoginStage.Live, stage)
        assertEquals(PICTURE, model.frame.value)
        model.send(ViewerInput.Key.Tab)
        assertEquals(listOf<ViewerInput>(ViewerInput.Key.Tab), toro.page.sent)

        toro.page.end.complete(ViewerEnd.Done)
        runCurrent()
        assertEquals(LoginStage.Verifying, stage)
        assertNull(model.frame.value)
        model.send(ViewerInput.Key.Enter) // Toro is in control again
        assertEquals(1, toro.page.sent.size)
        assertTrue(handled.isEmpty())

        toro.items = emptyList()
        advanceTimeBy(3_000)
        assertEquals(LoginStage.Resumed, stage)
        assertEquals(listOf("login:$RUN"), handled)
        assertEquals(listOf("grant", "open g1"), toro.log)
    }

    @Test
    fun aChangedPortalAfterAnAppSwitchNeedsAnotherTap() = test {
        goLive()
        model.onBackground()
        val newOrigin = "https://portale.esempio.test:4567"
        toro.items = listOf(toro.items.single().copy(origin = newOrigin))
        toro.grant = { LoginGrant.Viewer("g${toro.codes + 1}", newOrigin) }
        model.onForeground()
        runCurrent()
        assertNull(model.frame.value)
        assertEquals(LoginStage.Ready, stage)
        assertEquals(LoginViewModel.ORIGIN_CHANGED, model.state.value.open?.message)
        assertEquals(newOrigin, model.state.value.open?.request?.origin)
        assertEquals(1, toro.pages.size)
        model.signIn()
        runCurrent()
        assertEquals("open g3", toro.log.last())
    }

    @Test
    fun alreadySignedInNeedsNoPage() = test {
        toro.grant = { LoginGrant.Resumed }
        signIn()
        assertEquals(LoginStage.Resumed, stage)
        assertEquals(listOf("login:$RUN"), handled)
        assertTrue(model.state.value.items.isEmpty())
        assertTrue(toro.pages.isEmpty())
    }

    /** Coming back alone could take the page from another phone, or open the browser over and over */
    @Test
    fun whatToroClosesOnPurposeWaitsForHim() = test {
        mapOf(
            ViewerEnd.Superseded to LoginViewModel.SUPERSEDED,
            ViewerEnd.Expired to LoginViewModel.EXPIRED,
            ViewerEnd.Mismatch to LoginViewModel.WRONG_ACCOUNT,
            ViewerEnd.BrowserGone to LoginViewModel.BROWSER_GONE,
            ViewerEnd.Stopping to LoginViewModel.STOPPING,
        ).forEach { (end, message) ->
            goLive()
            val codes = toro.codes
            toro.page.end.complete(end)
            advanceTimeBy(120_000)
            assertEquals(end.name, LoginStage.Failed, stage)
            assertEquals(message, model.state.value.open!!.message)
            assertNull(model.frame.value)
            assertEquals(codes, toro.codes)
            assertTrue(model.state.value.open!!.canSignIn)
            model.leave()
        }
        assertTrue(handled.isEmpty())
    }

    @Test
    fun aSignInThatWasNotCompleteGoesOnWithANewCode() = test {
        goLive()
        toro.page.end.complete(ViewerEnd.LoginRequired)
        advanceTimeBy(1_001)
        toro.page.frames.value = PICTURE
        runCurrent()
        assertEquals(LoginStage.Live, stage)
        assertEquals(2, toro.codes)
    }

    @Test
    fun aRequestThatStoppedWaitingIsNotCalledASuccess() = test {
        goLive()
        toro.items = emptyList()
        toro.page.end.complete(ViewerEnd.NotWaiting)
        runCurrent()
        assertEquals(LoginStage.Closed, stage)
    }

    @Test
    fun aBrowserThatDoesNotOpenIsNotStartedOverAndOver() = test {
        toro.grant = { throw ApiException(503, "browser") }
        signIn()
        advanceTimeBy(120_000)
        assertEquals("browser", model.state.value.open!!.message)
        assertEquals(listOf("grant"), toro.log)
        // Busy with another sign-in: the request is still there
        toro.grant = { throw ApiException(409, "busy") }
        model.signIn()
        advanceTimeBy(120_000)
        assertEquals("busy", model.state.value.open!!.message)
        assertEquals(LoginStage.Failed, stage)
        assertEquals(2, toro.log.size)
    }

    @Test
    fun aGoodbyeIsBelievedOnlyWhenTheRequestIsGone() = test {
        goLive()
        toro.page.end.complete(ViewerEnd.Done)
        advanceTimeBy(60_000)
        assertEquals(LoginStage.Failed, stage)
        assertEquals(LoginViewModel.STILL_WAITING, model.state.value.open!!.message)
        assertTrue(handled.isEmpty())
        assertEquals(1, toro.codes) // no new page unless he asks
        model.signIn()
        runCurrent()
        assertEquals(2, toro.codes)
    }

    @Test
    fun tappingTwiceOpensOnePage() = test {
        model.open(RUN)
        model.open(RUN)
        runCurrent()
        model.signIn()
        model.signIn()
        runCurrent()
        toro.page.frames.value = PICTURE
        runCurrent()
        model.signIn()
        model.open(RUN) // the notification again
        runCurrent()
        assertEquals(LoginStage.Live, stage)
        assertEquals(listOf("grant", "open g1"), toro.log)
    }

    @Test
    fun aDroppedConnectionUsesANewCodeEachTimeAndGivesUp() = test {
        goLive()
        toro.page.end.complete(ViewerEnd.Lost)
        runCurrent()
        assertEquals(LoginStage.Reconnecting, stage)
        assertNotNull(model.frame.value)
        model.send(ViewerInput.Key.Enter)
        assertTrue(toro.page.sent.isEmpty())
        advanceTimeBy(1_001)
        assertEquals(listOf("grant", "open g1", "grant", "open g2"), toro.log)
        toro.page.frames.value = PICTURE
        runCurrent()
        assertEquals(LoginStage.Live, stage)

        // Now the line never holds
        repeat(20) {
            if (!toro.page.end.isCompleted) toro.page.end.complete(ViewerEnd.Lost)
            advanceTimeBy(10_000)
        }
        assertEquals(LoginStage.Failed, stage)
        assertEquals(1 + LoginViewModel.MAX_RETRIES, toro.codes)
        assertNull(model.frame.value)
        assertTrue(model.state.value.open!!.canSignIn)
    }

    @Test
    fun usedOrExpiredCodesAreReplacedOnlyAFewTimes() = test {
        signIn()
        repeat(10) {
            toro.page.end.complete(ViewerEnd.Lost)
            advanceTimeBy(10_000)
        }
        assertEquals(LoginStage.Failed, stage)
        assertEquals(1 + LoginViewModel.MAX_RETRIES, toro.codes)
        assertEquals((1..5).flatMap { listOf("grant", "open g$it") }, toro.log)
    }

    @Test
    fun aPageThatNeverAppearsIsClosed() = test {
        signIn()
        advanceTimeBy(LoginViewModel.FIRST_PICTURE_MS + 1)
        assertEquals("close g1", toro.log[2])
        assertEquals(LoginStage.Reconnecting, stage)
    }

    @Test
    fun comesBackWhenTheServerRestarts() = test {
        goLive()
        toro.grant = { throw IOException("restarting") }
        toro.page.end.complete(ViewerEnd.Lost)
        advanceTimeBy(3_500)
        assertEquals(LoginStage.Reconnecting, stage)
        toro.grant = { LoginGrant.Viewer("fresh", "https://portale.esempio.test") }
        advanceTimeBy(5_000)
        toro.page.frames.value = PICTURE
        runCurrent()
        assertEquals(LoginStage.Live, stage)
        assertEquals("open fresh", toro.log.last())
    }

    @Test
    fun confirmingInAnotherAppClosesThePageAndOpensItAgain() = test {
        goLive()
        model.onBackground()
        runCurrent()
        assertEquals(LoginStage.Paused, stage)
        assertNull(model.frame.value)
        assertEquals("close g1", toro.log.last())
        advanceTimeBy(60_000)
        assertEquals(1, toro.codes)
        model.open(RUN) // he comes back through the notification
        model.onForeground()
        runCurrent()
        toro.page.frames.value = PICTURE
        runCurrent()
        assertEquals(LoginStage.Live, stage)
        assertEquals(listOf("grant", "open g1", "close g1", "grant", "open g2"), toro.log)
    }

    @Test
    fun afterALongTimeAwayHeHasToAskAgain() = test {
        goLive()
        model.onBackground()
        advanceTimeBy(LoginViewModel.RETURN_WINDOW_MS + 1)
        model.onForeground()
        runCurrent()
        assertEquals(LoginStage.Ready, stage)
        assertEquals(LoginViewModel.AWAY_TOO_LONG, model.state.value.open!!.message)
        assertEquals(1, toro.codes)
    }

    @Test
    fun anExpiredRequestEndsWithoutRetries() = test {
        toro.grant = { throw ApiException(410, "scaduta") }
        model.open(RUN)
        runCurrent()
        toro.items = emptyList()
        model.signIn()
        advanceTimeBy(60_000)
        assertEquals(LoginStage.Closed, stage)
        assertEquals(listOf("grant"), toro.log)
    }

    @Test
    fun aRejectedKeyIsNotTriedAgain() = test {
        toro.grant = { throw ApiException(401, "chiave non valida") }
        signIn()
        advanceTimeBy(60_000)
        assertEquals(LoginStage.Failed, stage)
        assertEquals("chiave non valida", model.state.value.open!!.message)
        assertEquals(listOf("grant"), toro.log)
    }

    @Test
    fun cancellingClosesThePageFirst() = test {
        goLive()
        model.cancel()
        assertEquals(LoginStage.Cancelling, stage)
        assertNull(model.frame.value)
        runCurrent()
        assertEquals(LoginStage.Cancelled, stage)
        assertEquals(listOf("grant", "open g1", "close g1", "cancel"), toro.log)
        assertEquals(listOf("login:$RUN"), handled)
    }

    @Test
    fun anUnconfirmedCancellationIsNotCalledDone() = test {
        toro.cancelProblem = IOException()
        goLive()
        model.cancel()
        runCurrent()
        assertEquals(LoginStage.Failed, stage)
        assertTrue(handled.isEmpty())
        assertEquals(1, model.state.value.items.size)
    }

    @Test
    fun goingBackKeepsTheRequestAndDisconnectingForgetsEverything() = test {
        goLive()
        model.closePage()
        runCurrent()
        assertEquals(LoginStage.Ready, stage)
        assertEquals("close g1", toro.log.last())
        model.leave()
        assertNull(stage)
        assertEquals(1, model.state.value.items.size)

        goLive()
        toro.configured.value = false
        runCurrent()
        assertNull(stage)
        assertNull(model.frame.value)
        assertTrue(model.state.value.items.isEmpty())
        assertTrue(toro.page.end.isCompleted)
    }

    @Test
    fun theListFollowsToro() = test {
        model.refresh()
        runCurrent()
        assertEquals(listOf(RUN), model.state.value.items.map { it.runId })
        toro.listProblem = IOException()
        model.refresh()
        runCurrent()
        assertEquals(1, model.state.value.items.size) // offline
        toro.listProblem = ApiException(404, "")
        model.refresh()
        runCurrent()
        assertTrue(model.state.value.items.isEmpty()) // a Toro without automations

        // Handled elsewhere while he looks at it
        toro.listProblem = null
        model.open(RUN)
        runCurrent()
        assertEquals(LoginStage.Ready, stage)
        toro.items = emptyList()
        model.refresh()
        runCurrent()
        assertEquals(LoginStage.Closed, stage)
        assertFalse(model.state.value.open!!.canSignIn)
    }
}
