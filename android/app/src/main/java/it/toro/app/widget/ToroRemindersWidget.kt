package it.toro.app.widget

import android.app.PendingIntent
import android.appwidget.AppWidgetManager
import android.appwidget.AppWidgetProvider
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.view.View
import android.widget.RemoteViews
import it.toro.app.MainActivity
import it.toro.app.R
import it.toro.app.Reminder
import it.toro.app.ReminderGroup
import it.toro.app.ReminderRecurrence
import it.toro.app.ToroApplication
import it.toro.app.core.notifications.ToroNotifications
import it.toro.app.formatReminderDue
import it.toro.app.localKey
import it.toro.app.rows
import java.time.Instant
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.launch
import org.json.JSONArray
import org.json.JSONObject

object ToroRemindersWidget {
    const val ACTION_REFRESH = "it.toro.app.widget.ACTION_REFRESH"
    const val ACTION_COMPLETE = "it.toro.app.widget.ACTION_COMPLETE"
    const val EXTRA_ITEM_ACTION = "widget_item_action"
    const val ITEM_ACTION_OPEN = "open"
    const val ITEM_ACTION_COMPLETE = "complete"
    const val EXTRA_REMINDER_ID = "widget_reminder_id"
    const val EXTRA_UPDATED_AT = "widget_updated_at"

    private const val CACHE_KEY = "reminders-open-general"
    private const val WIDGET_LIMIT = 25

    fun widgetIds(context: Context): IntArray {
        val manager = AppWidgetManager.getInstance(context)
        return manager.getAppWidgetIds(ComponentName(context, ToroRemindersWidgetProvider::class.java))
    }

    fun isPinSupported(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        return runCatching {
            AppWidgetManager.getInstance(context).isRequestPinAppWidgetSupported
        }.getOrDefault(false)
    }

    fun requestPin(context: Context): Boolean {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return false
        val manager = AppWidgetManager.getInstance(context)
        if (!manager.isRequestPinAppWidgetSupported) return false
        val provider = ComponentName(context, ToroRemindersWidgetProvider::class.java)
        return runCatching {
            manager.requestPinAppWidget(provider, null, null)
        }.getOrDefault(false)
    }

    fun requestUpdate(context: Context, fetchRemote: Boolean = false) {
        val appContext = context.applicationContext
        val ids = widgetIds(appContext)
        if (ids.isEmpty()) return
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            updateAll(appContext, ids, fetchRemote = fetchRemote)
        }
    }

    fun completeAsync(context: Context, reminderId: String, updatedAt: String) {
        val appContext = context.applicationContext
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            completeFromWidget(appContext, reminderId, updatedAt)
        }
    }

    internal suspend fun updateAll(
        context: Context,
        appWidgetIds: IntArray,
        fetchRemote: Boolean,
    ) {
        if (appWidgetIds.isEmpty()) return
        val app = context.applicationContext as? ToroApplication ?: return
        val api = app.api
        val manager = AppWidgetManager.getInstance(context)

        if (!api.isConfigured.value) {
            val views = buildUnconfiguredViews(context)
            appWidgetIds.forEach { manager.updateAppWidget(it, views) }
            return
        }

        // 1. Show encrypted local cache right away if we are going to fetch remotely
        val cachedReminders = readCachedReminders(app)
        var isOffline = false
        var reminders = cachedReminders

        if (fetchRemote) {
            if (cachedReminders.isNotEmpty()) {
                val quickViews = buildLoadedViews(context, cachedReminders, offline = false)
                appWidgetIds.forEach { manager.updateAppWidget(it, quickViews) }
            }
            val remote = runCatching {
                val raw = api.get("/api/reminders?status=open&limit=$WIDGET_LIMIT")
                val parsed = JSONArray(raw).rows().map(Reminder::read).filter { it.isOpen }
                runCatching { api.write(localKey("reminders-open", null), raw) }
                parsed
            }.getOrNull()

            if (remote != null) {
                reminders = remote
                isOffline = false
            } else {
                isOffline = true
            }
        }

        val sorted = sortForWidget(reminders)
        val views = buildLoadedViews(context, sorted, offline = isOffline)
        appWidgetIds.forEach { id ->
            manager.updateAppWidget(id, views)
            if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) {
                @Suppress("DEPRECATION")
                manager.notifyAppWidgetViewDataChanged(id, R.id.widget_reminders_list)
            }
        }
    }

    internal suspend fun completeFromWidget(
        context: Context,
        reminderId: String,
        updatedAt: String,
    ) {
        val app = context.applicationContext as? ToroApplication ?: return
        val api = app.api
        if (!api.isConfigured.value || reminderId.isBlank()) return
        val ids = widgetIds(app)
        if (ids.isEmpty()) return

        // Optimistic immediate UI update from cached list
        val optimistic = readCachedReminders(app).filterNot { it.id == reminderId }
        val optimisticViews = buildLoadedViews(app, sortForWidget(optimistic), offline = false)
        val manager = AppWidgetManager.getInstance(app)
        ids.forEach { manager.updateAppWidget(it, optimisticViews) }

        // Complete on backend using optimistic concurrency version
        runCatching {
            val body = JSONObject().put("updatedAt", updatedAt)
            api.post("/api/mobile/reminders/${Uri.encode(reminderId)}/complete", body)
        }

        // Re-sync from server to capture next recurring reminder or server truth
        updateAll(app, ids, fetchRemote = true)
    }

    internal suspend fun readCachedReminders(app: ToroApplication): List<Reminder> =
        runCatching {
            val raw = app.api.read(CACHE_KEY).orEmpty()
            if (raw.isBlank()) emptyList()
            else JSONArray(raw).rows().map(Reminder::read).filter { it.isOpen }
        }.getOrDefault(emptyList())

    internal fun sortForWidget(reminders: List<Reminder>, now: Instant = Instant.now()): List<Reminder> {
        val groupRank = mapOf(
            ReminderGroup.Overdue to 0,
            ReminderGroup.Today to 1,
            ReminderGroup.Tomorrow to 2,
            ReminderGroup.ThisWeek to 3,
            ReminderGroup.Later to 4,
            ReminderGroup.Undated to 5,
            ReminderGroup.Done to 6,
        )
        return reminders
            .filter { it.isOpen }
            .sortedWith(
                compareBy<Reminder>(
                    { groupRank[it.group(now)] ?: 9 },
                    { it.dueAt?.toEpochMilli() ?: Long.MAX_VALUE },
                    { it.title.lowercase() },
                )
            )
    }

    internal fun formatWidgetMeta(reminder: Reminder, now: Instant = Instant.now()): String {
        val group = reminder.group(now)
        val duePart = when {
            reminder.dueAt == null -> "Senza scadenza"
            group == ReminderGroup.Overdue -> "In ritardo · ${formatReminderDue(reminder.dueAt, now)}"
            else -> formatReminderDue(reminder.dueAt, now)
        }
        val recurrencePart = reminder.recurrence.takeUnless { it == ReminderRecurrence.None }?.label
        val tagsPart = reminder.categories.take(2).takeIf { it.isNotEmpty() }?.joinToString(" ") { "#$it" }
        return listOfNotNull(duePart, recurrencePart, tagsPart).joinToString(" · ")
    }

    internal fun buildRowRemoteViews(context: Context, reminder: Reminder, now: Instant = Instant.now()): RemoteViews {
        val isOverdue = reminder.group(now) == ReminderGroup.Overdue
        val layoutId = if (isOverdue) R.layout.widget_reminder_item_overdue else R.layout.widget_reminder_item
        return RemoteViews(context.packageName, layoutId).apply {
            setTextViewText(R.id.widget_row_title, reminder.title)
            setTextViewText(R.id.widget_row_meta, formatWidgetMeta(reminder, now))

            // Row content tap -> open exact reminder in MainActivity via ListView template
            val openFillIn = Intent().apply {
                putExtra(EXTRA_ITEM_ACTION, ITEM_ACTION_OPEN)
                putExtra(EXTRA_REMINDER_ID, reminder.id)
            }
            setOnClickFillInIntent(R.id.widget_row_content, openFillIn)

            // Check circle tap -> complete reminder in background with zero screen flash
            val completeFillIn = Intent().apply {
                putExtra(EXTRA_ITEM_ACTION, ITEM_ACTION_COMPLETE)
                putExtra(EXTRA_REMINDER_ID, reminder.id)
                putExtra(EXTRA_UPDATED_AT, reminder.updatedAt)
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                setCompoundButtonChecked(R.id.widget_row_check, false)
                setOnCheckedChangeResponse(
                    R.id.widget_row_check,
                    RemoteViews.RemoteResponse.fromFillInIntent(completeFillIn),
                )
            } else {
                setOnClickFillInIntent(R.id.widget_row_check, completeFillIn)
            }
        }
    }

    private fun buildUnconfiguredViews(context: Context): RemoteViews {
        return RemoteViews(context.packageName, R.layout.widget_reminders).apply {
            bindHeaderIntents(context, this)
            setTextViewText(R.id.widget_count_badge, "0")
            setViewVisibility(R.id.widget_overdue_badge, View.GONE)
            setViewVisibility(R.id.widget_reminders_list, View.GONE)
            setViewVisibility(R.id.widget_empty_container, View.VISIBLE)
            setTextViewText(R.id.widget_empty_title, "Collega Toro")
            setTextViewText(R.id.widget_empty_subtitle, "Tocca qui per configurare il tuo server Toro e sincronizzare i promemoria.")
            setViewVisibility(R.id.widget_footer_status, View.GONE)
            setOnClickPendingIntent(R.id.widget_empty_container, openAppIntent(context, "reminders", "", 4001))
        }
    }

    private fun buildLoadedViews(
        context: Context,
        reminders: List<Reminder>,
        offline: Boolean,
    ): RemoteViews {
        val now = Instant.now()
        val overdueCount = reminders.count { it.group(now) == ReminderGroup.Overdue }

        return RemoteViews(context.packageName, R.layout.widget_reminders).apply {
            bindHeaderIntents(context, this)
            setTextViewText(R.id.widget_count_badge, reminders.size.toString())

            if (overdueCount > 0) {
                setViewVisibility(R.id.widget_overdue_badge, View.VISIBLE)
                setTextViewText(
                    R.id.widget_overdue_badge,
                    if (overdueCount == 1) "1 in ritardo" else "$overdueCount in ritardo",
                )
            } else {
                setViewVisibility(R.id.widget_overdue_badge, View.GONE)
            }

            if (reminders.isEmpty()) {
                setViewVisibility(R.id.widget_reminders_list, View.GONE)
                setViewVisibility(R.id.widget_empty_container, View.VISIBLE)
                setTextViewText(R.id.widget_empty_title, "Tutto in ordine")
                setTextViewText(
                    R.id.widget_empty_subtitle,
                    if (offline) "Server non raggiungibile · tocca ↻ per aggiornare."
                    else "Nessun promemoria aperto. Tocca + per aggiungerne uno.",
                )
                setOnClickPendingIntent(R.id.widget_empty_container, openAppIntent(context, "reminder_new", "", 4002))
            } else {
                setViewVisibility(R.id.widget_empty_container, View.GONE)
                setViewVisibility(R.id.widget_reminders_list, View.VISIBLE)

                // Displayless Activity template for ListView fill-in intents (100% BAL-safe on Android 14-17)
                val templateIntent = Intent(context, WidgetActionActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_NO_ANIMATION
                }
                val templateFlags = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_MUTABLE
                } else {
                    PendingIntent.FLAG_UPDATE_CURRENT
                }
                val templatePi = PendingIntent.getActivity(context, 4010, templateIntent, templateFlags)
                setPendingIntentTemplate(R.id.widget_reminders_list, templatePi)

                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.S) {
                    val builder = RemoteViews.RemoteCollectionItems.Builder()
                        .setHasStableIds(true)
                        .setViewTypeCount(2)
                    reminders.forEach { reminder ->
                        builder.addItem(
                            reminder.id.hashCode().toLong(),
                            buildRowRemoteViews(context, reminder, now),
                        )
                    }
                    setRemoteAdapter(R.id.widget_reminders_list, builder.build())
                } else {
                    val serviceIntent = Intent(context, ToroRemindersWidgetService::class.java)
                    @Suppress("DEPRECATION")
                    setRemoteAdapter(R.id.widget_reminders_list, serviceIntent)
                }
            }

            if (offline) {
                setViewVisibility(R.id.widget_footer_status, View.VISIBLE)
                setTextViewText(R.id.widget_footer_status, "Copia locale · tocca ↻ per sincronizzare")
            } else {
                setViewVisibility(R.id.widget_footer_status, View.GONE)
            }
        }
    }

    private fun bindHeaderIntents(context: Context, views: RemoteViews) {
        val openListPi = openAppIntent(context, "reminders", "", 4003)
        views.setOnClickPendingIntent(R.id.widget_logo, openListPi)
        views.setOnClickPendingIntent(R.id.widget_title, openListPi)
        views.setOnClickPendingIntent(R.id.widget_count_badge, openListPi)
        views.setOnClickPendingIntent(R.id.widget_overdue_badge, openListPi)

        val addPi = openAppIntent(context, "reminder_new", "", 4004)
        views.setOnClickPendingIntent(R.id.widget_add_btn, addPi)

        val refreshIntent = Intent(context, ToroRemindersWidgetProvider::class.java).apply {
            action = ACTION_REFRESH
        }
        val refreshPi = PendingIntent.getBroadcast(
            context,
            4005,
            refreshIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
        views.setOnClickPendingIntent(R.id.widget_refresh_btn, refreshPi)
    }

    private fun openAppIntent(context: Context, kind: String, id: String, requestCode: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            action = "it.toro.app.OPEN_WIDGET_$kind"
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(ToroNotifications.EXTRA_DEEP_LINK_KIND, kind)
            putExtra(ToroNotifications.EXTRA_DEEP_LINK_ID, id)
        }
        return PendingIntent.getActivity(
            context,
            requestCode,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE,
        )
    }
}

class ToroRemindersWidgetProvider : AppWidgetProvider() {
    override fun onUpdate(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetIds: IntArray,
    ) {
        val pending = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                ToroRemindersWidget.updateAll(context.applicationContext, appWidgetIds, fetchRemote = true)
            } finally {
                pending.finish()
            }
        }
    }

    override fun onAppWidgetOptionsChanged(
        context: Context,
        appWidgetManager: AppWidgetManager,
        appWidgetId: Int,
        newOptions: Bundle,
    ) {
        val pending = goAsync()
        CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
            try {
                ToroRemindersWidget.updateAll(context.applicationContext, intArrayOf(appWidgetId), fetchRemote = false)
            } finally {
                pending.finish()
            }
        }
    }

    override fun onReceive(context: Context, intent: Intent) {
        super.onReceive(context, intent)
        when (intent.action) {
            ToroRemindersWidget.ACTION_REFRESH -> {
                val pending = goAsync()
                CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                    try {
                        val ids = ToroRemindersWidget.widgetIds(context.applicationContext)
                        ToroRemindersWidget.updateAll(context.applicationContext, ids, fetchRemote = true)
                    } finally {
                        pending.finish()
                    }
                }
            }
            ToroRemindersWidget.ACTION_COMPLETE -> {
                val id = intent.getStringExtra(ToroRemindersWidget.EXTRA_REMINDER_ID).orEmpty()
                val updatedAt = intent.getStringExtra(ToroRemindersWidget.EXTRA_UPDATED_AT).orEmpty()
                if (id.isNotBlank()) {
                    val pending = goAsync()
                    CoroutineScope(SupervisorJob() + Dispatchers.IO).launch {
                        try {
                            ToroRemindersWidget.completeFromWidget(context.applicationContext, id, updatedAt)
                        } finally {
                            pending.finish()
                        }
                    }
                }
            }
        }
    }
}
