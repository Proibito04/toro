package it.toro.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.os.SystemClock
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.collectAsState
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.core.content.ContextCompat
import androidx.core.splashscreen.SplashScreen.Companion.installSplashScreen
import it.toro.app.core.notifications.ToroNotifications
import it.toro.app.core.theme.ToroTheme
import it.toro.app.feature.app.DeepLinkTarget
import it.toro.app.feature.app.ToroRootApp

class MainActivity : ComponentActivity() {
    private val pendingShare = mutableStateOf<SharedInput?>(null)
    private val pendingDeepLink = mutableStateOf<DeepLinkTarget?>(null)
    private var notificationRequested = false
    private var firstScreenReady = false

    private val requestNotificationPermission =
        registerForActivityResult(ActivityResultContracts.RequestPermission()) { /* user choice respected */ }

    override fun onCreate(savedInstanceState: Bundle?) {
        // The splash hands over to a finished first screen instead of an empty one that fills up
        val holdUntil = SystemClock.uptimeMillis() + SPLASH_LIMIT_MS
        installSplashScreen().setKeepOnScreenCondition {
            !firstScreenReady && SystemClock.uptimeMillis() < holdUntil
        }
        super.onCreate(savedInstanceState)
        enableEdgeToEdge()
        preferHighRefreshRate()
        consumeIntent(intent)

        val app = application as ToroApplication
        setContent {
            val themeMode by app.api.themeMode.collectAsState()
            val configured by app.api.isConfigured.collectAsState()
            LaunchedEffect(configured) {
                if (configured && !notificationRequested) {
                    notificationRequested = true
                    maybeRequestNotifications()
                }
            }
            ToroTheme(mode = themeMode) {
                ToroRootApp(
                    api = app.api,
                    eventStream = app.eventStream,
                    pendingShare = pendingShare.value,
                    onClearShare = { pendingShare.value = null },
                    pendingDeepLink = pendingDeepLink.value,
                    onClearDeepLink = {
                        pendingDeepLink.value = null
                        // Turning the phone starts the activity again with the same intent
                        intent?.removeExtra(ToroNotifications.EXTRA_DEEP_LINK_KIND)
                    },
                    onReady = { firstScreenReady = true },
                )
            }
        }
    }

    override fun onNewIntent(intent: Intent) {
        super.onNewIntent(intent)
        setIntent(intent)
        consumeIntent(intent)
    }

    private fun consumeIntent(intent: Intent?) {
        if (intent == null) return
        // 1. Notification & widget deep links
        val kind = intent.getStringExtra(ToroNotifications.EXTRA_DEEP_LINK_KIND)
        val id = intent.getStringExtra(ToroNotifications.EXTRA_DEEP_LINK_ID).orEmpty()
        if (!kind.isNullOrBlank()) {
            pendingDeepLink.value = DeepLinkTarget(kind, id)
        }
        // 2. Android Share target (ACTION_SEND / ACTION_SEND_MULTIPLE)
        readToroShare(intent)?.let { shared ->
            pendingShare.value = shared
        }
    }

    private fun preferHighRefreshRate() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            runCatching {
                val currentDisplay = display ?: return
                val currentMode = currentDisplay.mode
                val sameResolutionModes = currentDisplay.supportedModes.filter {
                    it.physicalWidth == currentMode.physicalWidth &&
                        it.physicalHeight == currentMode.physicalHeight
                }
                val bestMode = (sameResolutionModes.ifEmpty { currentDisplay.supportedModes.toList() })
                    .maxByOrNull { it.refreshRate }
                if (bestMode != null && bestMode.refreshRate >= 90f &&
                    window.attributes.preferredDisplayModeId != bestMode.modeId
                ) {
                    window.attributes = window.attributes.apply {
                        preferredDisplayModeId = bestMode.modeId
                    }
                }
            }
        }
    }

    private fun maybeRequestNotifications() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
            if (!granted) {
                requestNotificationPermission.launch(Manifest.permission.POST_NOTIFICATIONS)
            }
        }
    }

    private companion object {
        /** Reading the local copy takes far less; never keep the user waiting longer than this */
        const val SPLASH_LIMIT_MS = 900L
    }
}
