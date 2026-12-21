package it.toro.app

import android.app.Application
import androidx.lifecycle.DefaultLifecycleObserver
import androidx.lifecycle.LifecycleOwner
import androidx.lifecycle.ProcessLifecycleOwner
import it.toro.app.core.network.ToroEventStream
import it.toro.app.core.notifications.ToroNotifications
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob

class ToroApplication : Application() {
    val appScope = CoroutineScope(SupervisorJob() + Dispatchers.Default)
    lateinit var vault: ToroVault
        private set
    lateinit var api: ToroApi
        private set
    lateinit var eventStream: ToroEventStream
        private set

    override fun onCreate() {
        super.onCreate()
        vault = ToroVault(this)
        api = ToroApi(vault)
        eventStream = ToroEventStream(api, appScope)

        ToroNotifications.ensureChannels(this)
        ToroNotifications.scheduleBackgroundSync(this)

        ProcessLifecycleOwner.get().lifecycle.addObserver(object : DefaultLifecycleObserver {
            override fun onStart(owner: LifecycleOwner) {
                if (api.isConfigured.value) eventStream.start()
            }

            override fun onStop(owner: LifecycleOwner) {
                eventStream.stop()
            }
        })
    }
}
