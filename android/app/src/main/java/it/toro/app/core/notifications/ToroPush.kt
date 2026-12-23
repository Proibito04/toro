package it.toro.app.core.notifications

import android.content.Context
import android.os.SystemClock
import android.util.Log
import com.google.firebase.FirebaseApp
import com.google.firebase.FirebaseOptions
import com.google.firebase.messaging.FirebaseMessaging
import com.google.firebase.messaging.FirebaseMessagingService
import com.google.firebase.messaging.RemoteMessage
import it.toro.app.ToroApi
import it.toro.app.ToroApplication
import it.toro.app.str
import kotlin.coroutines.resume
import kotlin.coroutines.resumeWithException
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.suspendCancellableCoroutine
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import org.json.JSONObject

/**
 * Instant notifications through Firebase. The Firebase project is Edoardo's own: the app receives its
 * settings from Toro, so nothing about it is in the APK. Without one the periodic check remains.
 */
object ToroPush {
    private const val TAG = "ToroPush"

    /** Opening the app and a new token can ask for the same registration together */
    private val registration = Mutex()
    private val _active = MutableStateFlow(false)

    /** True once Toro knows how to wake this phone */
    val active: StateFlow<Boolean> = _active.asStateFlow()

    /** A push can start the app from nothing: Firebase must be ready before it is delivered. */
    fun init(context: Context, api: ToroApi) {
        val saved = api.getPushConfig()
        if (saved.isBlank()) return
        runCatching { useProject(context, JSONObject(saved)) }
            .onSuccess { _active.value = true }
            .onFailure { Log.w(TAG, "Saved Firebase settings do not work", it) }
    }

    /** Asks Toro for the Firebase project and tells it how to reach this phone. */
    suspend fun register(context: Context, api: ToroApi) = registration.withLock {
        try {
            val firebase = JSONObject(api.get("/api/mobile/push")).optJSONObject("firebase")
            if (firebase == null) {
                forget(api)
                return@withLock
            }
            useProject(context, firebase)
            api.post("/api/mobile/push/devices", JSONObject().put("token", currentToken()))
            api.setPushConfig(firebase.toString())
            _active.value = true
        } catch (e: CancellationException) {
            throw e
        } catch (e: Exception) {
            // Offline, or an older Toro: the periodic check goes on and the next opening tries again
            Log.w(TAG, "Push registration failed: ${e.message}")
        }
    }

    /** Notifications off or server removed: the token stops working and Toro drops it at the next push. */
    fun unregister(api: ToroApi) {
        runCatching { if (_active.value) FirebaseMessaging.getInstance().deleteToken() }
        forget(api)
    }

    private fun forget(api: ToroApi) {
        api.setPushConfig("")
        _active.value = false
    }

    private fun useProject(context: Context, config: JSONObject) {
        val options = FirebaseOptions.Builder()
            .setProjectId(config.str("projectId"))
            .setApplicationId(config.str("appId"))
            .setApiKey(config.str("apiKey"))
            .setGcmSenderId(config.str("senderId"))
            .build()
        val current = FirebaseApp.getApps(context).firstOrNull { it.name == FirebaseApp.DEFAULT_APP_NAME }
        if (current?.options == options) return
        current?.delete()
        FirebaseApp.initializeApp(context, options)
    }

    private suspend fun currentToken(): String = suspendCancellableCoroutine { cont ->
        FirebaseMessaging.getInstance().token
            .addOnSuccessListener { cont.resume(it) }
            .addOnFailureListener { cont.resumeWithException(it) }
    }
}

/** Receives the wake-up from Toro. It carries no content: that is read from Toro over the private network. */
class ToroMessagingService : FirebaseMessagingService() {
    override fun onNewToken(token: String) {
        val app = application as ToroApplication
        if (app.wantsPush) app.appScope.launch { ToroPush.register(app, app.api) }
    }

    override fun onMessageReceived(message: RemoteMessage) {
        val app = application as ToroApplication
        if (!app.wantsPush) return
        if (message.data["type"] == "test") {
            ToroNotifications.showTest(app)
            return
        }
        // Android keeps the phone awake only until this returns
        if (!runBlocking { readFromToro(app) }) {
            if (message.data["news"] == "1") ToroNotifications.showUnread(app)
            ToroNotifications.retrySoon(app)
        }
    }

    /** The VPN can need a few seconds to wake up with the phone, and later retries wait for Android's convenience. */
    private suspend fun readFromToro(app: ToroApplication): Boolean {
        val lastStart = SystemClock.elapsedRealtime() + RETRY_WINDOW_MS
        while (true) {
            if (runCatching { ToroNotifications.sync(app, app.api) }.isSuccess) return true
            if (SystemClock.elapsedRealtime() + RETRY_PAUSE_MS > lastStart) return false
            delay(RETRY_PAUSE_MS)
        }
    }

    private companion object {
        /** No new attempt after this; the last one may take ToroNotifications.READ_TIMEOUT_MS more */
        const val RETRY_WINDOW_MS = 8_000L
        const val RETRY_PAUSE_MS = 1_500L
    }
}
