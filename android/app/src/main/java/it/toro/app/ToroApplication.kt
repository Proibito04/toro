package it.toro.app

import android.app.Application
import android.app.UiModeManager
import android.os.Build
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import it.toro.app.core.network.ToroEventStream
import it.toro.app.core.notifications.ToroNotifications
import it.toro.app.core.notifications.ToroPush
import it.toro.app.core.theme.ThemeMode
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.flow.drop
import kotlinx.coroutines.launch

class ToroApplication : Application() {
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    lateinit var vault: ToroVault
        private set
    lateinit var api: ToroApi
        private set
    lateinit var eventStream: ToroEventStream
        private set

    val wantsPush: Boolean get() = api.isConfigured.value && api.notificationsEnabled.value

    override fun onCreate() {
        super.onCreate()
        vault = ToroVault(this)
        api = ToroApi(vault)
        eventStream = ToroEventStream(api, appScope)

        // Android draws the splash before the app runs, so it has to know the theme chosen in Toro
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) appScope.launch {
            val uiMode = getSystemService(UiModeManager::class.java)
            api.themeMode.collect { mode ->
                uiMode.setApplicationNightMode(
                    when (mode) {
                        ThemeMode.System -> UiModeManager.MODE_NIGHT_AUTO
                        ThemeMode.Light -> UiModeManager.MODE_NIGHT_NO
                        ThemeMode.Dark -> UiModeManager.MODE_NIGHT_YES
                    }
                )
            }
        }

        ToroNotifications.ensureChannels(this)
        ToroNotifications.scheduleBackgroundSync(this)
        ToroPush.init(this, api)
        // Server connected or removed, notifications turned on or off
        appScope.launch {
            combine(api.isConfigured, api.notificationsEnabled) { configured, enabled -> configured && enabled }
                .distinctUntilChanged()
                .drop(1)
                .collect { on ->
                    if (on) ToroPush.register(this@ToroApplication, api) else ToroPush.unregister(api)
                }
        }

        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                if (api.isConfigured.value) eventStream.start()
                if (wantsPush) appScope.launch { ToroPush.register(this@ToroApplication, api) }
            }

            override fun onStop(owner: LifecycleOwner) {
                eventStream.stop()
            }
        })
    }
}
