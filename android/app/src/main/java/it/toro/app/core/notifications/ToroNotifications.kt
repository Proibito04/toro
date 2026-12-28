package it.toro.app.core.notifications

import android.Manifest
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.work.BackoffPolicy
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.ExistingWorkPolicy
import androidx.work.NetworkType
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.OutOfQuotaPolicy
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import it.toro.app.MainActivity
import it.toro.app.R
import it.toro.app.ToroApi
import it.toro.app.ToroApplication
import it.toro.app.data.PhoneNotification
import it.toro.app.rows
import it.toro.app.widget.ToroRemindersWidget
import java.util.concurrent.TimeUnit
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.sync.Mutex
import kotlinx.coroutines.sync.withLock
import kotlinx.coroutines.withContext
import org.json.JSONObject

/** What to change in the shade, and the keys to remember as already shown. */
internal data class NotificationChanges(
    val show: List<PhoneNotification>,
    val cancel: Set<String>,
    val shown: Set<String>,
)

/**
 * Compares Toro's list with what this phone already showed. Each item appears once and leaves the
 * shade when Toro no longer lists it: he replied, decided on Telegram, or the draft was withdrawn.
 */
internal fun notificationChanges(items: List<PhoneNotification>, shown: Set<String>): NotificationChanges {
    val waiting = items.mapTo(mutableSetOf()) { it.key }
    val news = items.filter { it.ring && it.key !in shown }
    return NotificationChanges(
        // After a long time offline only the most important ones appear; the rest wait in the app
        show = news.take(MAX_NEW_AT_ONCE),
        cancel = shown - waiting,
        shown = (shown intersect waiting) + news.map { it.key },
    )
}

private const val MAX_NEW_AT_ONCE = 6

object ToroNotifications {
    const val CHANNEL_URGENT = "toro_urgent_alerts"
    const val CHANNEL_DECISIONS = "toro_decisions"
    const val CHANNEL_REMINDERS = "toro_reminders"

    const val EXTRA_DEEP_LINK_KIND = "toro_dl_kind"
    const val EXTRA_DEEP_LINK_ID = "toro_dl_id"

    /** Each notification has its own tag, so one ID is enough */
    private const val NOTIFICATION_ID = 1
    private const val TAG_UNREAD = "unread"
    private const val TAG_TEST = "test"

    /** Android gives a push about 20 seconds, retries included */
    private const val READ_TIMEOUT_MS = 10_000L

    private val syncLock = Mutex()

    fun ensureChannels(context: Context) {
        val manager = context.getSystemService(NotificationManager::class.java) ?: return
        manager.createNotificationChannels(
            listOf(
                NotificationChannel(CHANNEL_URGENT, "Avvisi urgenti (VIP e menzioni)", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Messaggi urgenti in attesa di risposta"
                },
                NotificationChannel(CHANNEL_DECISIONS, "Decisioni e approvazioni", NotificationManager.IMPORTANCE_DEFAULT).apply {
                    description = "Proposte Codex, risposte e bozze email in attesa di conferma"
                },
                NotificationChannel(CHANNEL_REMINDERS, "Promemoria in scadenza", NotificationManager.IMPORTANCE_HIGH).apply {
                    description = "Scadenze dei tuoi promemoria"
                },
            )
        )
    }

    /** The backup of the push: the only check when Firebase is not set up on the server. */
    fun scheduleBackgroundSync(context: Context) {
        val req = PeriodicWorkRequestBuilder<ToroSyncWorker>(15, TimeUnit.MINUTES)
            .setConstraints(online())
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            "toro_periodic_check",
            ExistingPeriodicWorkPolicy.KEEP,
            req,
        )
    }

    /** Toro could not be reached after a push: try again as soon as the network allows it. */
    fun retrySoon(context: Context) {
        val req = OneTimeWorkRequestBuilder<ToroSyncWorker>()
            .setConstraints(online())
            .setBackoffCriteria(BackoffPolicy.EXPONENTIAL, 15, TimeUnit.SECONDS)
            .apply {
                // Before Android 12 expedited work needs a foreground service
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    setExpedited(OutOfQuotaPolicy.RUN_AS_NON_EXPEDITED_WORK_REQUEST)
                }
            }
            .build()
        WorkManager.getInstance(context).enqueueUniqueWork("toro_push_retry", ExistingWorkPolicy.REPLACE, req)
    }

    private fun online() = Constraints.Builder().setRequiredNetworkType(NetworkType.CONNECTED).build()

    /** Brings the shade in line with Toro. Throws when Toro cannot be reached. */
    suspend fun sync(context: Context, api: ToroApi, forToday: Boolean = false) = withContext(Dispatchers.IO) {
        syncLock.withLock { syncLocked(context, api, forToday) }
    }

    /** Return the waiting run and request IDs for Today, even if Android has silenced notifications. */
    private suspend fun syncLocked(context: Context, api: ToroApi, forToday: Boolean): Map<String, String> {
        if (!api.isConfigured.value || !forToday && !api.notificationsEnabled.value) return emptyMap()
        val items = JSONObject(api.get("/api/mobile/notifications", READ_TIMEOUT_MS))
            .getJSONArray("items").rows().map(PhoneNotification::read)
        val workflows = items.mapNotNull { item -> item.workflowRequest?.let { item.id to it } }.toMap()
        if (!api.notificationsEnabled.value) return workflows
        val changes = notificationChanges(items, api.getShownNotifications())
        val manager = NotificationManagerCompat.from(context)
        manager.cancel(TAG_UNREAD, NOTIFICATION_ID)
        changes.cancel.forEach { manager.cancel(it, NOTIFICATION_ID) }
        // Without the permission nothing appears: keep the items new until he grants it
        if (!canNotify(context)) return workflows
        // The most important one is posted last and ends up on top
        changes.show.asReversed().forEach { item ->
            show(
                context,
                channel = when (item.kind) {
                    "alert" -> CHANNEL_URGENT
                    "reminder" -> CHANNEL_REMINDERS
                    else -> CHANNEL_DECISIONS
                },
                tag = item.key,
                title = item.title,
                body = item.body,
                kind = item.kind,
                targetId = item.id,
            )
        }
        api.setShownNotifications(changes.shown)
        return workflows
    }

    /** Removes the notification of an item handled in the app, without waiting for the next check. */
    fun dismiss(context: Context, key: String) = NotificationManagerCompat.from(context).cancel(key, NOTIFICATION_ID)

    /** Something is new but Toro did not answer, for example because the VPN is off. */
    fun showUnread(context: Context) =
        show(context, CHANNEL_URGENT, TAG_UNREAD, "Novità su Toro", "Il server non risponde. Controlla la VPN o apri Toro.", "today", "")

    fun showTest(context: Context) =
        show(context, CHANNEL_URGENT, TAG_TEST, "Notifiche istantanee attive", "Toro può avvisarti anche a schermo spento.", "today", "")

    private fun canNotify(context: Context): Boolean =
        Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU ||
            ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED

    private fun show(context: Context, channel: String, tag: String, title: String, body: String, kind: String, targetId: String) {
        if (!canNotify(context)) return
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_DEEP_LINK_KIND, kind)
            putExtra(EXTRA_DEEP_LINK_ID, targetId)
        }
        val pi = PendingIntent.getActivity(
            context,
            tag.hashCode(),
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        val notification = NotificationCompat.Builder(context, channel)
            .setSmallIcon(R.drawable.ic_eb_mark_small)
            .setColor(context.getColor(R.color.toro_edera))
            .setContentTitle(title)
            .setContentText(body)
            .setAutoCancel(true)
            .setContentIntent(pi)
            .build()
        @Suppress("MissingPermission") // checked in canNotify
        NotificationManagerCompat.from(context).notify(tag, NOTIFICATION_ID, notification)
    }
}

/** Checks Toro every 15 minutes, in case a push is missed or Firebase is not set up. */
class ToroSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as? ToroApplication ?: return Result.success()
        if (!app.api.isConfigured.value) return Result.success()

        return runCatching {
            val widgetIds = ToroRemindersWidget.widgetIds(applicationContext)
            if (widgetIds.isNotEmpty()) {
                ToroRemindersWidget.updateAll(applicationContext, widgetIds, fetchRemote = true)
            }
            ToroNotifications.sync(applicationContext, app.api)
            Result.success()
        }.getOrElse { Result.retry() }
    }
}
