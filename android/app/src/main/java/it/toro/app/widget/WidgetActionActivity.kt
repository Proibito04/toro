package it.toro.app.widget

import android.app.Activity
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.widget.RemoteViews
import it.toro.app.MainActivity
import it.toro.app.core.notifications.ToroNotifications

/**
 * Displayless router activity used as the PendingIntent template for the scrollable
 * Reminders widget ListView. Satisfies Android 12–17 RemoteCollectionItems fill-in
 * rules and Android 14–17 Background Activity Launch rules with zero visual flash
 * when checking off a reminder directly on the Home Screen.
 */
class WidgetActionActivity : Activity() {
    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val actionType = intent?.getStringExtra(ToroRemindersWidget.EXTRA_ITEM_ACTION).orEmpty()
        val reminderId = intent?.getStringExtra(ToroRemindersWidget.EXTRA_REMINDER_ID).orEmpty()
        val updatedAt = intent?.getStringExtra(ToroRemindersWidget.EXTRA_UPDATED_AT).orEmpty()

        when (actionType) {
            ToroRemindersWidget.ITEM_ACTION_COMPLETE -> {
                val checked = intent?.getBooleanExtra(RemoteViews.EXTRA_CHECKED, true) ?: true
                if (checked && reminderId.isNotBlank()) {
                    ToroRemindersWidget.completeAsync(applicationContext, reminderId, updatedAt)
                }
            }
            ToroRemindersWidget.ITEM_ACTION_OPEN -> {
                val launch = Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                        Intent.FLAG_ACTIVITY_SINGLE_TOP or
                        Intent.FLAG_ACTIVITY_CLEAR_TOP
                    putExtra(ToroNotifications.EXTRA_DEEP_LINK_KIND, "reminder")
                    putExtra(ToroNotifications.EXTRA_DEEP_LINK_ID, reminderId)
                }
                startActivity(launch)
            }
        }

        finish()
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.UPSIDE_DOWN_CAKE) {
            overrideActivityTransition(OVERRIDE_TRANSITION_CLOSE, 0, 0)
        } else {
            @Suppress("DEPRECATION")
            overridePendingTransition(0, 0)
        }
    }
}
