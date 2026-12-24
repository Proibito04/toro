package it.toro.app

import android.Manifest
import android.app.Activity
import android.app.ActivityManager
import android.app.Notification
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.Paint
import android.os.Build
import android.view.View
import android.view.ViewGroup
import android.view.WindowInsets
import android.view.WindowManager
import android.view.inputmethod.EditorInfo
import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.test.*
import androidx.compose.ui.test.junit4.createEmptyComposeRule
import androidx.test.core.app.ActivityScenario
import androidx.test.core.app.ApplicationProvider
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.runner.lifecycle.ActivityLifecycleMonitorRegistry
import androidx.test.runner.lifecycle.Stage
import androidx.test.uiautomator.By
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.Until
import it.toro.app.core.notifications.ToroNotifications
import it.toro.app.feature.login.RemotePageView
import java.io.ByteArrayOutputStream
import java.io.IOException
import java.util.concurrent.CopyOnWriteArrayList
import java.util.concurrent.LinkedBlockingQueue
import java.util.concurrent.TimeUnit
import javax.net.ssl.SSLException
import kotlinx.coroutines.runBlocking
import okhttp3.Response
import okhttp3.WebSocket
import okhttp3.WebSocketListener
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import okio.ByteString
import okio.ByteString.Companion.toByteString
import org.json.JSONArray
import org.json.JSONObject
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Assume.assumeFalse
import org.junit.Before
import org.junit.Rule
import org.junit.Test

private const val RUN = "run-1"
private const val KEY = "fake-key"

private fun authority() = HeldCertificate.Builder().commonName("Casa CA").certificateAuthority(0).build()

/** Toro with one job that waits for a sign-in. Codes work once, on one phone, and only the latest one. */
private class FakeToro(val ca: HeldCertificate = authority(), signer: HeldCertificate = ca) {
    val calls = CopyOnWriteArrayList<String>()
    val input = LinkedBlockingQueue<JSONObject>()
    val closed = LinkedBlockingQueue<String>()
    @Volatile var waiting = true
    @Volatile var signedIn = false
    /** The live events say that the list changed */
    @Volatile var announcing = false
    @Volatile var page: WebSocket? = null
    /** The line goes dead at the next message, without a goodbye */
    @Volatile var dropped = false
    @Volatile private var code: String? = null
    @Volatile private var device: String? = null
    private var codes = 0

    val web = MockWebServer().apply {
        val held = HeldCertificate.Builder().addSubjectAlternativeName("localhost").signedBy(signer).build()
        useHttps(HandshakeCertificates.Builder().heldCertificate(held, ca.certificate).build().sslSocketFactory(), false)
        dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest) = answer(request)
        }
        start()
    }
    val url = "https://localhost:${web.port}"
    val grants get() = calls.count { it == "grant" }

    private fun json(body: Any) = MockResponse().setBody(body.toString())

    private fun answer(request: RecordedRequest): MockResponse {
        if (request.getHeader("Authorization") != "Bearer $KEY") return MockResponse().setResponseCode(401)
        val item = JSONObject().put("runId", RUN).put("provider", "Portale Esempio").put("origin", "https://portale.esempio.test")
            .put("maskedAccount", "e•••@example.test").put("job", "Documento di dicembre")
        val login = JSONObject().put("key", "login:$RUN").put("kind", "login").put("id", RUN).put("ring", true)
        fun list(entry: JSONObject) = json(JSONObject().put("items", JSONArray().apply { if (waiting) put(entry) }))
        return when (request.path) {
            "/api/mobile/notifications" -> list(login)
            "/api/automations/logins" -> list(item)
            "/api/automations/logins/$RUN/grant" -> {
                calls += "grant"
                if (signedIn) {
                    waiting = false
                    return json(JSONObject().put("resumed", true))
                }
                device = JSONObject(request.body.readUtf8()).getString("deviceId")
                code = "code-${++codes}"
                json(JSONObject().put("grant", code).put("origin", item.getString("origin")).put("expiresAt", "2099-01-01T00:00:00Z"))
            }
            "/api/automations/logins/$RUN/cancel" -> {
                calls += "cancel"
                waiting = false
                json(JSONObject())
            }
            "/api/automations/viewer" -> {
                val valid = code != null && request.getHeader("X-Toro-Grant") == code &&
                    request.getHeader("X-Toro-Device") == device && request.getHeader("X-Toro-Run") == RUN
                if (!valid) return MockResponse().setResponseCode(403)
                calls += "page $code"
                code = null
                MockResponse().withWebSocketUpgrade(socket(calls.last()))
            }
            "/api/mobile/events" ->
                if (announcing) MockResponse().setHeader("Content-Type", "text/event-stream").setBody("event: logins\ndata: {}\n\n")
                else MockResponse().setResponseCode(404)
            "/api/mobile/decisions", "/api/mobile/projects" -> json("[]")
            "/api/mobile/alerts", "/api/mobile/jobs", "/api/mobile/briefing" -> json("{}")
            else -> MockResponse().setResponseCode(404)
        }
    }

    private fun socket(name: String) = object : WebSocketListener() {
        override fun onOpen(webSocket: WebSocket, response: Response) {
            page = webSocket
            webSocket.send(picture())
        }

        override fun onMessage(webSocket: WebSocket, text: String) {
            if (dropped) {
                dropped = false
                throw IOException("line dropped")
            }
            input += JSONObject(text)
        }

        override fun onClosing(webSocket: WebSocket, code: Int, reason: String) {
            closed += name
            webSocket.close(1000, null)
        }

        override fun onFailure(webSocket: WebSocket, t: Throwable, response: Response?) {
            closed += name
        }
    }

    fun next(): JSONObject = input.poll(5, TimeUnit.SECONDS) ?: error("Nothing arrived from the phone")

    companion object {
        /** A sign-in page in the shape of a phone, 400 x 800 */
        fun picture(): ByteString {
            val bitmap = Bitmap.createBitmap(400, 800, Bitmap.Config.ARGB_8888)
            val paint = Paint(Paint.ANTI_ALIAS_FLAG).apply { textSize = 28f }
            Canvas(bitmap).apply {
                drawColor(Color.WHITE)
                drawText("Portale Esempio", 40f, 120f, paint)
                paint.color = Color.LTGRAY
                drawRect(40f, 360f, 360f, 420f, paint)
                drawRect(40f, 560f, 360f, 620f, paint)
            }
            return ByteArrayOutputStream().also { bitmap.compress(Bitmap.CompressFormat.JPEG, 80, it) }.toByteArray().toByteString()
        }
    }
}

/**
 * The whole app against a fake Toro inside the phone, through a certificate he approved. Needs an app
 * that is not connected to a server: it is skipped on a phone in use, whose settings it would replace.
 */
class LoginFlowTest {
    @get:Rule val compose = createEmptyComposeRule()

    private val context: Context = ApplicationProvider.getApplicationContext()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val device = UiDevice.getInstance(instrumentation)
    private val shade = context.getSystemService(NotificationManager::class.java)
    private val api = (context as ToroApplication).api
    private var scenario: ActivityScenario<MainActivity>? = null
    private var connected = false
    private lateinit var toro: FakeToro

    @Before
    fun connect() {
        assumeFalse("The app is connected to a server", api.isConfigured.value)
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            instrumentation.uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.POST_NOTIFICATIONS)
        }
        toro = FakeToro()
        connectTo(toro)
    }

    private fun connectTo(server: FakeToro) {
        connected = true
        api.setShownNotifications(emptySet())
        api.pinCertificate("localhost", ToroApi.sha256Fingerprint(server.ca.certificate.encoded))
        api.saveCredentials(server.url, KEY)
    }

    @After
    fun disconnect() {
        if (!connected) return
        api.disconnect()
        scenario?.close()
        resumed()?.let { activity -> instrumentation.runOnMainSync { activity.finish() } }
        shade.cancelAll()
        toro.web.shutdown()
    }

    // region Helpers

    private fun launch(kind: String? = null, id: String = "") {
        val intent = Intent(context, MainActivity::class.java)
            .putExtra(ToroNotifications.EXTRA_DEEP_LINK_KIND, kind)
            .putExtra(ToroNotifications.EXTRA_DEEP_LINK_ID, id)
        scenario = ActivityScenario.launch(intent)
    }

    private fun waitFor(what: String, condition: () -> Boolean) = try {
        compose.waitUntil(15_000, condition)
    } catch (e: ComposeTimeoutException) {
        throw AssertionError("Waited for $what. Toro saw ${toro.calls}", e)
    }

    private fun waitForText(text: String) =
        waitFor(text) { compose.onAllNodesWithText(text, substring = true).fetchSemanticsNodes().isNotEmpty() }

    /** "Accedi" is there from the start and works once Toro has confirmed the request */
    private fun tapAccedi() {
        waitFor("Accedi") { compose.onAllNodes(hasTestTag("loginStart") and isEnabled()).fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("loginStart").performClick()
    }

    private fun waitForPage(code: Int) = waitFor("page $code") {
        "page code-$code" in toro.calls &&
            compose.onAllNodes(hasTestTag("loginKeyboard") and isEnabled()).fetchSemanticsNodes().isNotEmpty()
    }

    private fun resumed(): Activity? {
        var activity: Activity? = null
        instrumentation.runOnMainSync {
            activity = ActivityLifecycleMonitorRegistry.getInstance().getActivitiesInStage(Stage.RESUMED).firstOrNull()
        }
        return activity
    }

    private fun comeBack() {
        context.getSystemService(ActivityManager::class.java).appTasks.first().moveToFront()
        waitFor("the app") { resumed() != null }
    }

    private fun secure() = resumed()!!.window.attributes.flags and WindowManager.LayoutParams.FLAG_SECURE != 0

    private fun pageView(): RemotePageView {
        fun find(view: View): RemotePageView? = view as? RemotePageView
            ?: (view as? ViewGroup)?.let { group -> (0 until group.childCount).firstNotNullOfOrNull { find(group.getChildAt(it)) } }
        return find(resumed()!!.window.decorView)!!
    }

    private fun notified() = shade.activeNotifications.firstOrNull { it.tag == "login:$RUN" }?.notification

    // endregion

    @Test
    fun fromTheNotificationToTheFinishedSignIn() {
        runBlocking { ToroNotifications.sync(context, api) }
        waitFor("the notification") { notified() != null }
        val texts = notified()!!.extras.run { "${getCharSequence(Notification.EXTRA_TITLE)} ${getCharSequence(Notification.EXTRA_TEXT)}" }
        listOf("Portale", "esempio.test", "example", "Documento", RUN).forEach { assertFalse(texts, it in texts) }

        // No screen of the app is open: the tap has to start it
        device.pressHome()
        device.openNotification()
        device.wait(Until.findObject(By.text("Accesso richiesto")), 10_000).click()
        waitForText("Portale Esempio")
        listOf("https://portale.esempio.test", "e•••@example.test", "Documento di dicembre").forEach { compose.onNodeWithText(it).assertIsDisplayed() }
        assertTrue(secure())
        compose.waitForIdle()
        assertEquals(0, toro.grants)

        tapAccedi()
        waitForPage(1)
        compose.onNodeWithTag("loginOrigin").assertTextEquals("https://portale.esempio.test")
        assertTrue(secure())

        compose.onNodeWithTag("loginViewer").performTouchInput { click(center) }
        toro.next().let {
            assertEquals("tap", it.getString("type"))
            assertEquals(0.5, it.getDouble("x"), 0.02)
            assertEquals(0.5, it.getDouble("y"), 0.02)
        }
        compose.onNodeWithTag("loginViewer").performTouchInput { swipeUp(startY = centerY, endY = centerY - 300f) }
        toro.next().let {
            assertEquals("scroll", it.getString("type"))
            assertTrue(it.getInt("dy") in 1..800)
        }
        waitFor("the end of the scroll") { toro.input.poll(300, TimeUnit.MILLISECONDS) == null }

        compose.onNodeWithTag("loginKeyboard").performClick()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            waitFor("the keyboard") { resumed()!!.window.decorView.rootWindowInsets.isVisible(WindowInsets.Type.ime()) }
        }
        waitFor("the focus") { pageView().isFocused }
        instrumentation.sendStringSync("Ab1@")
        assertEquals("Ab1@", (1..4).joinToString("") { toro.next().getString("text") })
        compose.onNodeWithText("Invio").performClick()
        assertEquals("Enter", toro.next().getString("key"))

        // Toro closes the page, checks the account and goes on with the job
        toro.page!!.close(1000, "login_complete")
        waitForText("Toro ha chiuso la pagina")
        compose.onNodeWithTag("loginViewer").assertDoesNotExist()
        toro.waiting = false
        waitForText("Accesso riuscito")
        waitFor("the notification to go") { notified() == null }
        compose.onNodeWithText("Fine").performClick()
        waitForText("Tutto risolto.")
        compose.waitForIdle()
        assertFalse(secure())
        assertEquals(listOf("grant", "page code-1"), toro.calls.toList())
    }

    @Test
    fun aLinkFromOutsideNeverOpensThePage() {
        launch("login", "../../made-up")
        waitForText("Richiesta chiusa")
        compose.onNodeWithTag("loginStart").assertDoesNotExist()
        assertTrue(toro.calls.isEmpty())
    }

    @Test
    fun confirmingInAnotherAppNeedsANewCode() {
        launch()
        waitFor("the list") { compose.onAllNodesWithTag("loginCard-$RUN").fetchSemanticsNodes().isNotEmpty() }
        compose.onNodeWithTag("loginCard-$RUN").performClick()
        tapAccedi()
        waitForPage(1)

        device.pressHome()
        assertEquals("page code-1", toro.closed.poll(10, TimeUnit.SECONDS))
        assertEquals(1, toro.grants)
        comeBack()
        waitForPage(2)

        // He confirmed there: this time Toro finds the account signed in
        toro.signedIn = true
        device.pressHome()
        assertEquals("page code-2", toro.closed.poll(10, TimeUnit.SECONDS))
        comeBack()
        waitForText("Accesso riuscito")
        assertEquals(listOf("grant", "page code-1", "grant", "page code-2", "grant"), toro.calls.toList())
    }

    @Test
    fun aNewRequestAppearsWhileTheAppIsOpen() {
        toro.waiting = false
        launch()
        waitForText("Tutto risolto.")
        toro.waiting = true
        toro.announcing = true
        waitFor("the new request") { compose.onAllNodesWithTag("loginCard-$RUN").fetchSemanticsNodes().isNotEmpty() }
        waitFor("its notification") { notified() != null }
        assertEquals(0, toro.grants)
    }

    @Test
    fun theWrongAccountAndAnotherPhoneAreExplained() {
        launch("login", RUN)
        tapAccedi()
        waitForPage(1)
        toro.page!!.close(4003, "account_mismatch")
        waitForText("account diverso")
        tapAccedi()
        waitForPage(2)
        toro.page!!.close(4000, "superseded")
        waitForText("aperta altrove")
        Thread.sleep(2_500) // longer than the first retry of a dropped line
        assertEquals(2, toro.grants)
    }

    @Test
    fun aDroppedLineComesBackAndTurningThePhoneChangesNothing() {
        launch("login", RUN)
        tapAccedi()
        waitForPage(1)
        scenario!!.recreate()
        waitForPage(1)
        assertEquals(1, toro.grants)

        toro.dropped = true
        compose.onNodeWithText("Tab").performClick()
        waitForPage(2)
        assertEquals(listOf("grant", "page code-1", "grant", "page code-2"), toro.calls.toList())
    }

    @Test
    fun cancellingAsksFirstAndClosesThePage() {
        launch("login", RUN)
        tapAccedi()
        waitForPage(1)
        compose.onNodeWithText("Annulla").performClick()
        compose.onNodeWithText("Continua").performClick()
        assertFalse("cancel" in toro.calls)
        compose.onNodeWithText("Annulla").performClick()
        compose.onNodeWithText("Annulla accesso").performClick()
        waitForText("Accesso annullato")
        assertEquals("page code-1", toro.closed.poll(5, TimeUnit.SECONDS))
        assertEquals("cancel", toro.calls.last())
        // Turning the phone does not bring the old notification link back
        compose.onNodeWithText("Fine").performClick()
        waitForText("Tutto risolto.")
        scenario!!.recreate()
        waitForText("Tutto risolto.")
    }

    @Test
    fun anUnprotectedServerIsRefusedWithAReason() {
        api.saveCredentials(toro.url.replace("https:", "http:"), KEY)
        launch("login", RUN)
        waitForText("HTTPS privato")
        compose.onNodeWithTag("loginRecheck").assertIsEnabled()
        assertTrue(toro.calls.isEmpty())
    }

    @Test
    fun onlyTheApprovedServerGetsTheKey() {
        assertTrue(runBlocking { api.get("/api/automations/logins") }.contains(RUN))
        // It has the public certificate he approved, and a certificate of its own signed by somebody else
        val impostor = FakeToro(ca = toro.ca, signer = authority())
        try {
            connectTo(impostor)
            assertThrows(SSLException::class.java) { runBlocking { api.get("/api/automations/logins") } }
            assertEquals(0, impostor.web.requestCount)
        } finally {
            impostor.web.shutdown()
        }
    }

    @Test
    fun pairingTrustsTheIssuerOnlyIfItSignedTheCertificateHeCompares() {
        api.clearPinnedCertificate()
        fun offered(server: FakeToro) =
            assertThrows(UntrustedCertificateException::class.java) { runBlocking { api.testConnection(server.url, KEY) } }.cert
        offered(toro).let {
            assertEquals(ToroApi.sha256Fingerprint(toro.ca.certificate.encoded), it.pinSha256)
            assertNotEquals(it.sha256, it.pinSha256)
        }
        val mixed = FakeToro(signer = authority())
        try {
            offered(mixed).let { assertEquals(it.sha256, it.pinSha256) }
        } finally {
            mixed.web.shutdown()
        }
    }

    @Test
    fun theKeyboardIsToldNotToLearnAndKeepsNothing() {
        launch("login", RUN)
        tapAccedi()
        waitForPage(1)
        val view = pageView()
        assertTrue("Portale Esempio" in view.contentDescription)
        val info = EditorInfo()
        instrumentation.runOnMainSync {
            val keyboard = view.onCreateInputConnection(info)
            keyboard.commitText("segreta😀", 1)
            keyboard.setComposingText("e", 1)
            keyboard.setComposingText("è", 1)
            keyboard.finishComposingText()
            keyboard.deleteSurroundingText(2, 0)
            keyboard.performEditorAction(EditorInfo.IME_ACTION_GO)
            assertEquals("", keyboard.getTextBeforeCursor(50, 0).toString())
        }
        assertEquals(listOf("segreta😀", "è"), List(2) { toro.next().getString("text") })
        assertEquals(listOf("Backspace", "Backspace", "Enter"), List(3) { toro.next().getString("key") })
        assertNotEquals(0, info.imeOptions and EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING)
        assertNotEquals(0, info.inputType and android.text.InputType.TYPE_TEXT_VARIATION_PASSWORD)

        // The portrait page may be narrower than the view. Measure the same tap on both
        // sides of the pinch so the check works across screen sizes and gesture thresholds.
        fun tapBesideCenter(): Double {
            compose.onNodeWithTag("loginViewer").performTouchInput {
                click(center + Offset(minOf(width, height / 2) * 0.2f, 0f))
            }
            val tap = toro.next()
            assertEquals("tap", tap.getString("type"))
            return tap.getDouble("x") - 0.5
        }
        val beforeZoom = tapBesideCenter()
        assertEquals(0.2, beforeZoom, 0.01)
        compose.onNodeWithTag("loginViewer").performTouchInput {
            val start = Offset(width * 0.1f, 0f)
            val end = Offset(width * 0.45f, 0f)
            pinch(center - start, center - end, center + start, center + end, durationMillis = 500)
        }
        val afterZoom = tapBesideCenter()
        assertTrue("$beforeZoom to $afterZoom", afterZoom > 0.01 && afterZoom < 0.7 * beforeZoom)
        // However large, it stays inside its frame: above it are the name and address of the site
        val drawn = Bitmap.createBitmap(view.width, view.height + 100, Bitmap.Config.ARGB_8888)
        instrumentation.runOnMainSync { view.draw(Canvas(drawn).apply { translate(0f, 100f) }) }
        assertEquals(Color.TRANSPARENT, drawn.getPixel(view.width / 2, 99))
        assertNotEquals(Color.TRANSPARENT, drawn.getPixel(view.width / 2, 101))

        compose.onNodeWithTag("loginViewer").performTouchInput { click(center) }
        toro.next().let {
            assertEquals("tap", it.getString("type"))
            assertEquals(0.5, it.getDouble("x"), 0.03)
            assertEquals(0.5, it.getDouble("y"), 0.03)
        }
    }
}
