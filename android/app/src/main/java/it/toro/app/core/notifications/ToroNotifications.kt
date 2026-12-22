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
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import it.toro.app.MainActivity
import it.toro.app.R
import it.toro.app.ToroApi
import it.toro.app.ToroApplication
import it.toro.app.data.AlertsSnapshot
import it.toro.app.data.DecisionItem
import it.toro.app.rows
import it.toro.app.widget.ToroRemindersWidget
import java.util.concurrent.TimeUnit
import org.json.JSONArray
import org.json.JSONObject

object ToroNotifications {
    const val CHANNEL_URGENT = "toro_urgent_alerts"
    const val CHANNEL_DECISIONS = "toro_decisions"
    const val CHANNEL_REMINDERS = "toro_reminders"

    const val EXTRA_DEEP_LINK_KIND = "toro_dl_kind"
    const val EXTRA_DEEP_LINK_ID = "toro_dl_id"

    const val NOTIFICATION_ALERT = 1001
    const val NOTIFICATION_DECISION = 1002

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

    fun scheduleBackgroundSync(context: Context) {
        val constraints = Constraints.Builder()
            .setRequiredNetworkType(NetworkType.CONNECTED)
            .build()
        val req = PeriodicWorkRequestBuilder<ToroSyncWorker>(15, TimeUnit.MINUTES)
            .setConstraints(constraints)
            .build()
        WorkManager.getInstance(context).enqueueUniquePeriodicWork(
            "toro_periodic_check",
            ExistingPeriodicWorkPolicy.KEEP,
            req,
        )
    }

    /**
     * Takes down the alert or decision notification once that item no longer waits for Edoardo:
     * he replied from the phone, decided on Telegram, or Toro withdrew the draft.
     * [decisions] and [waitingAlertIds] must come from a fresh server read.
     */
    fun clearHandled(context: Context, api: ToroApi, decisions: List<DecisionItem>, waitingAlertIds: Collection<String>) {
        val manager = NotificationManagerCompat.from(context)
        val lastDecision = api.getLastNotifiedId("decision")
        if (lastDecision.isNotEmpty() && decisions.none { it.id == lastDecision && it.isPending }) {
            manager.cancel(NOTIFICATION_DECISION)
        }
        val lastAlert = api.getLastNotifiedId("alert")
        if (lastAlert.isNotEmpty() && lastAlert !in waitingAlertIds) {
            manager.cancel(NOTIFICATION_ALERT)
        }
    }

    fun showDeepLinkNotification(
        context: Context,
        channel: String,
        notificationId: Int,
        title: String,
        body: String,
        kind: String,
        targetId: String,
    ) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            val granted = ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) ==
                PackageManager.PERMISSION_GRANTED
            if (!granted) return
        }
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_DEEP_LINK_KIND, kind)
            putExtra(EXTRA_DEEP_LINK_ID, targetId)
        }
        val pi = PendingIntent.getActivity(
            context,
            notificationId,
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
        NotificationManagerCompat.from(context).notify(notificationId, notification)
    }
}

/**
 * Battery-friendly background sync using WorkManager (no permanent background socket).
 * Respects Toro's server-side quiet hours and sends opaque deep-link notifications only for new items.
 */
class ToroSyncWorker(
    appContext: Context,
    params: WorkerParameters,
) : CoroutineWorker(appContext, params) {
    override suspend fun doWork(): Result {
        val app = applicationContext as? ToroApplication ?: return Result.success()
        val api: ToroApi = app.api
        if (!api.isConfigured.value) return Result.success()

        return runCatching {
            val widgetIds = ToroRemindersWidget.widgetIds(applicationContext)
            if (widgetIds.isNotEmpty()) {
                ToroRemindersWidget.updateAll(applicationContext, widgetIds, fetchRemote = true)
            }
            if (!api.notificationsEnabled.value) return Result.success()

            val alerts = AlertsSnapshot.read(JSONObject(api.get("/api/mobile/alerts")))
            val decisions = JSONArray(api.get("/api/mobile/decisions")).rows().map(DecisionItem::read)
            ToroNotifications.clearHandled(applicationContext, api, decisions, alerts.waiting.map { it.id })
            if (alerts.quietNow) return Result.success()

            val urgentAlert = alerts.waiting.firstOrNull { it.isUrgent }
            if (urgentAlert != null && api.getLastNotifiedId("alert") != urgentAlert.id) {
                api.setLastNotifiedId("alert", urgentAlert.id)
                ToroNotifications.showDeepLinkNotification(
                    context = applicationContext,
                    channel = ToroNotifications.CHANNEL_URGENT,
                    notificationId = ToroNotifications.NOTIFICATION_ALERT,
                    title = "${urgentAlert.displayWho} · ${urgentAlert.platform}",
                    body = urgentAlert.summary.ifBlank { "Messaggio urgente in attesa di risposta" },
                    kind = "alert",
                    targetId = urgentAlert.id,
                )
            }

            // The draft of the alert just announced is not a second piece of news
            val news = decisions.filter { it.isPending && (urgentAlert == null || it.id != urgentAlert.draftActionId) }
            val topDecision = news.firstOrNull { it.isUrgent } ?: news.firstOrNull()
            if (topDecision != null && api.getLastNotifiedId("decision") != topDecision.id) {
                api.setLastNotifiedId("decision", topDecision.id)
                ToroNotifications.showDeepLinkNotification(
                    context = applicationContext,
                    channel = ToroNotifications.CHANNEL_DECISIONS,
                    notificationId = ToroNotifications.NOTIFICATION_DECISION,
                    title = topDecision.typeLabel,
                    body = topDecision.summary ?: topDecision.previewText.take(120),
                    kind = "decision",
                    targetId = topDecision.id,
                )
            }
            Result.success()
        }.getOrElse { Result.retry() }
    }
}
