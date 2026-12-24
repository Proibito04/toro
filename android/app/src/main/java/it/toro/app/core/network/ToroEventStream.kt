package it.toro.app.core.network

import it.toro.app.ToroApi
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.MutableSharedFlow
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.SharedFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asSharedFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import okhttp3.Response
import okhttp3.sse.EventSource
import okhttp3.sse.EventSourceListener
import okhttp3.sse.EventSources

enum class LiveTopic {
    Connected,
    Jobs,
    Decisions,
    Alerts,
    Logins,
    Reminders,
    Runs,
    Workflows;

    companion object {
        fun fromEventName(name: String?): LiveTopic? = when (name) {
            "connected" -> Connected
            "jobs" -> Jobs
            "decisions" -> Decisions
            "alerts" -> Alerts
            "logins" -> Logins
            "reminders" -> Reminders
            "runs" -> Runs
            "workflows" -> Workflows
            else -> null
        }
    }
}

data class ToroLiveEvent(val topic: LiveTopic, val payload: String)

enum class ConnectionState { Disconnected, Connecting, Live, Offline }

/**
 * Foreground-only Server-Sent Events (SSE) client subscribed to /api/mobile/events.
 * Automatically pauses when the app moves to background and reconnects cleanly with
 * exponential backoff on return or transient drops. After a drop it names the last change of a run
 * it passed on, so Toro sends the ones in between, once each.
 */
class ToroEventStream(
    private val api: ToroApi,
    private val scope: CoroutineScope,
) {
    private val _events = MutableSharedFlow<ToroLiveEvent>(extraBufferCapacity = 32)
    val events: SharedFlow<ToroLiveEvent> = _events.asSharedFlow()

    private val _connectionState = MutableStateFlow(ConnectionState.Disconnected)
    val connectionState: StateFlow<ConnectionState> = _connectionState.asStateFlow()

    private var activeSource: EventSource? = null
    private var reconnectJob: Job? = null
    private var active = false
    private var backoffMs = 1_500L
    @Volatile
    private var lastRunChange: String? = null

    fun start() {
        if (!api.isConfigured.value) {
            stop()
            return
        }
        if (active) return
        active = true
        backoffMs = 1_500L
        connect()
    }

    fun stop() {
        active = false
        reconnectJob?.cancel()
        reconnectJob = null
        activeSource?.cancel()
        activeSource = null
        _connectionState.value = ConnectionState.Disconnected
    }

    /** Also after connecting to another Toro, whose changes have other numbers */
    fun restart() {
        stop()
        lastRunChange = null
        start()
    }

    private fun connect() {
        if (!active || !api.isConfigured.value) return
        activeSource?.cancel()
        _connectionState.value = ConnectionState.Connecting
        val req = runCatching {
            api.buildRequest("GET", "/api/mobile/events", null)
                .newBuilder()
                .header("Accept", "text/event-stream")
                .apply { lastRunChange?.let { header("Last-Event-ID", it) } }
                .build()
        }.getOrElse {
            _connectionState.value = ConnectionState.Offline
            scheduleReconnect()
            return
        }

        val factory = EventSources.createFactory(api.sseClient)
        activeSource = factory.newEventSource(req, object : EventSourceListener() {
            override fun onOpen(eventSource: EventSource, response: Response) {
                backoffMs = 1_500L
                _connectionState.value = ConnectionState.Live
            }

            override fun onEvent(eventSource: EventSource, id: String?, type: String?, data: String) {
                val topic = LiveTopic.fromEventName(type) ?: return
                val passed = _events.tryEmit(ToroLiveEvent(topic, data))
                if (topic != LiveTopic.Runs) return
                // One that could not be passed on is asked for again
                if (passed) lastRunChange = id else eventSource.cancel()
            }

            override fun onClosed(eventSource: EventSource) {
                if (active) {
                    _connectionState.value = ConnectionState.Offline
                    scheduleReconnect()
                }
            }

            override fun onFailure(eventSource: EventSource, t: Throwable?, response: Response?) {
                if (active) {
                    _connectionState.value = ConnectionState.Offline
                    scheduleReconnect()
                }
            }
        })
    }

    private fun scheduleReconnect() {
        if (!active) return
        reconnectJob?.cancel()
        val wait = backoffMs
        backoffMs = (backoffMs * 2).coerceAtMost(30_000L)
        reconnectJob = scope.launch(Dispatchers.IO) {
            delay(wait)
            if (isActive && active) connect()
        }
    }
}
