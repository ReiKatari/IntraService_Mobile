package com.lantaservice.intra.data.worker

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
import androidx.work.Data
import androidx.work.ExistingWorkPolicy
import androidx.work.OneTimeWorkRequestBuilder
import androidx.work.WorkManager
import com.lantaservice.intra.MainActivity
import com.lantaservice.intra.R
import com.lantaservice.intra.data.model.TicketItem
import com.lantaservice.intra.util.DateAndTextFormatter
import java.time.Duration
import java.time.LocalDateTime
import java.time.ZoneId
import java.util.concurrent.TimeUnit

/**
 * Pure JVM detector identifying newly assigned tickets and approaching deadlines (<= 60 min).
 */
object DeadlineUrgencyDetector {

    fun parseDeadlineDateTime(ticket: TicketItem): LocalDateTime? {
        val raw = ticket.deadlineRaw?.trim().orEmpty()
        if (raw.isNotEmpty() && !raw.equals("Без срока", ignoreCase = true)) {
            DateAndTextFormatter.parseDateTime(raw)?.let { return it }
            DateAndTextFormatter.parseDateOnly(raw)?.let { return it.atTime(23, 59) }
        }
        val text = ticket.deadlineText.trim()
        if (text.isEmpty() || text.equals("Без срока", ignoreCase = true)) return null
        DateAndTextFormatter.parseDateTime(text)?.let { return it }
        return DateAndTextFormatter.parseDateOnly(text)?.atTime(23, 59)
    }

    fun deadlineAlertKey(ticket: TicketItem): String {
        val stamp = ticket.deadlineRaw?.trim()?.takeIf { it.isNotEmpty() }
            ?: ticket.deadlineText.trim()
        return "${ticket.id}|$stamp"
    }

    fun findNewTickets(
        previousSeenIds: Set<Int>,
        currentTickets: List<TicketItem>
    ): List<TicketItem> {
        if (previousSeenIds.isEmpty()) return emptyList()
        return currentTickets.filter {
            it.id !in previousSeenIds &&
                !it.hasHadRepairedStatus &&
                !it.isClosed &&
                !it.isObserverTicket
        }
    }

    fun findUrgentDeadlines(
        tickets: List<TicketItem>,
        now: LocalDateTime,
        alreadyAlertedKeys: Set<String>,
        thresholdMinutes: Long = 60L
    ): List<Pair<TicketItem, Long>> {
        val urgent = mutableListOf<Pair<TicketItem, Long>>()
        for (ticket in tickets) {
            if (ticket.hasHadRepairedStatus || ticket.isClosed || ticket.isObserverTicket) continue
            val deadlineDt = parseDeadlineDateTime(ticket) ?: continue
            val minutesLeft = Duration.between(now, deadlineDt).toMinutes()
            if (minutesLeft in 0L..thresholdMinutes) {
                val alertKey = deadlineAlertKey(ticket)
                if (alertKey !in alreadyAlertedKeys) {
                    urgent += ticket to minutesLeft
                }
            }
        }
        return urgent
    }
}

object TicketNotificationHelper {

    const val EXTRA_OPEN_TASK_ID = "intra_open_task_id"
    private const val CHANNEL_ID = "intra_ticket_alerts"
    private const val PREFS_NAME = "intra_notif_state"
    private const val KEY_SEEDED_PREFIX = "seeded_"
    private const val KEY_SEEN_IDS_PREFIX = "seen_ids_"
    private const val KEY_ALERTED_DEADLINES_PREFIX = "alerted_deadlines_"
    private const val KEY_SCHEDULED_IDS_PREFIX = "scheduled_deadlines_"

    fun ensureChannel(context: Context) {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val nm = context.getSystemService(Context.NOTIFICATION_SERVICE) as? NotificationManager ?: return
            val existing = nm.getNotificationChannel(CHANNEL_ID)
            if (existing == null) {
                val channel = NotificationChannel(
                    CHANNEL_ID,
                    "Заявки и сроки IntraService",
                    NotificationManager.IMPORTANCE_HIGH
                ).apply {
                    description = "Уведомления о новых назначенных заявках и сроках < 1 часа"
                    enableVibration(true)
                    setShowBadge(true)
                }
                nm.createNotificationChannel(channel)
            }
        }
    }

    fun canPostNotifications(context: Context): Boolean {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU) {
            if (ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS)
                != PackageManager.PERMISSION_GRANTED
            ) {
                return false
            }
        }
        return NotificationManagerCompat.from(context).areNotificationsEnabled()
    }

    fun isDeadlineAlreadyAlerted(context: Context, userId: Int, alertKey: String): Boolean {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val set = prefs.getStringSet("$KEY_ALERTED_DEADLINES_PREFIX$userId", emptySet()).orEmpty()
        return alertKey in set
    }

    fun markDeadlineAlerted(context: Context, userId: Int, alertKey: String) {
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val alertedKey = "$KEY_ALERTED_DEADLINES_PREFIX$userId"
        val updated = prefs.getStringSet(alertedKey, emptySet()).orEmpty().toMutableSet()
        updated += alertKey
        prefs.edit().putStringSet(alertedKey, updated.takeLastCompat(250)).apply()
    }

    fun processTicketsAndNotify(
        context: Context,
        userId: Int,
        tickets: List<TicketItem>
    ) {
        ensureChannel(context)
        val activeTickets = tickets.filter { !it.isObserverTicket && !it.isClosed }
        syncDeadlineSchedules(context, userId, activeTickets)

        // Do NOT swallow unseen tickets or urgent deadlines while notification permission is missing
        if (!canPostNotifications(context)) return

        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val seededKey = "$KEY_SEEDED_PREFIX$userId"
        val seenKey = "$KEY_SEEN_IDS_PREFIX$userId"
        val alertedKey = "$KEY_ALERTED_DEADLINES_PREFIX$userId"

        val currentIdSet = activeTickets.map { it.id.toString() }.toSet()
        val wasSeeded = prefs.getBoolean(seededKey, false)
        val prevSeenIds = prefs.getStringSet(seenKey, emptySet()).orEmpty()
            .mapNotNull { it.toIntOrNull() }
            .toSet()
        val alertedDeadlines = prefs.getStringSet(alertedKey, emptySet()).orEmpty().toMutableSet()
        val nowDt = LocalDateTime.now()

        if (!wasSeeded) {
            prefs.edit()
                .putBoolean(seededKey, true)
                .putStringSet(seenKey, currentIdSet)
                .apply()

            val urgentInitial = DeadlineUrgencyDetector.findUrgentDeadlines(
                tickets = activeTickets,
                now = nowDt,
                alreadyAlertedKeys = alertedDeadlines
            )
            if (urgentInitial.isNotEmpty()) {
                urgentInitial.forEach { (ticket, mins) ->
                    if (notifyUrgentDeadline(context, ticket, mins)) {
                        alertedDeadlines += DeadlineUrgencyDetector.deadlineAlertKey(ticket)
                    }
                }
                prefs.edit().putStringSet(alertedKey, alertedDeadlines.takeLastCompat(250)).apply()
            }
            return
        }

        val newTickets = DeadlineUrgencyDetector.findNewTickets(prevSeenIds, activeTickets)
        val urgentDeadlines = DeadlineUrgencyDetector.findUrgentDeadlines(
            tickets = activeTickets,
            now = nowDt,
            alreadyAlertedKeys = alertedDeadlines
        )

        newTickets.forEach { ticket ->
            notifyNewTicket(context, ticket)
        }
        urgentDeadlines.forEach { (ticket, mins) ->
            if (notifyUrgentDeadline(context, ticket, mins)) {
                alertedDeadlines += DeadlineUrgencyDetector.deadlineAlertKey(ticket)
            }
        }

        val mergedSeen = (prevSeenIds.map { it.toString() } + currentIdSet).toSet()
        prefs.edit()
            .putStringSet(seenKey, mergedSeen)
            .putStringSet(alertedKey, alertedDeadlines.takeLastCompat(250))
            .apply()
    }

    private fun syncDeadlineSchedules(
        context: Context,
        userId: Int,
        tickets: List<TicketItem>
    ) {
        val wm = runCatching { WorkManager.getInstance(context.applicationContext) }.getOrNull() ?: return
        val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val schedKey = "$KEY_SCHEDULED_IDS_PREFIX$userId"
        val prevScheduledIds = prefs.getStringSet(schedKey, emptySet()).orEmpty()
        val zone = ZoneId.systemDefault()
        val nowMs = System.currentTimeMillis()
        val nextScheduledIds = mutableSetOf<String>()

        for (ticket in tickets) {
            if (ticket.hasHadRepairedStatus || ticket.isClosed || ticket.isObserverTicket) continue
            val deadlineDt = DeadlineUrgencyDetector.parseDeadlineDateTime(ticket) ?: continue
            val deadlineMs = deadlineDt.atZone(zone).toInstant().toEpochMilli()
            val alertAtMs = deadlineMs - 3_600_000L
            val delayMs = alertAtMs - nowMs
            // Schedule exact 1h-before-deadline worker for tickets whose 1h mark is still ahead
            if (delayMs > 60_000L && delayMs <= 30L * 86_400_000L) {
                val idStr = ticket.id.toString()
                nextScheduledIds += idStr
                val input = Data.Builder()
                    .putInt(TicketDeadlineAlertWorker.KEY_TASK_ID, ticket.id)
                    .putInt(TicketDeadlineAlertWorker.KEY_USER_ID, userId)
                    .putString(TicketDeadlineAlertWorker.KEY_TASK_NAME, ticket.name)
                    .putString(TicketDeadlineAlertWorker.KEY_DEADLINE_TEXT, ticket.deadlineText)
                    .putString(TicketDeadlineAlertWorker.KEY_DEADLINE_RAW, ticket.deadlineRaw.orEmpty())
                    .build()
                val req = OneTimeWorkRequestBuilder<TicketDeadlineAlertWorker>()
                    .setInitialDelay(delayMs, TimeUnit.MILLISECONDS)
                    .setInputData(input)
                    .addTag("intra_deadline_alert")
                    .build()
                runCatching {
                    wm.enqueueUniqueWork(
                        "intra_deadline_alert_${ticket.id}",
                        ExistingWorkPolicy.REPLACE,
                        req
                    )
                }
            }
        }

        val staleIds = prevScheduledIds - nextScheduledIds
        staleIds.forEach { staleId ->
            runCatching { wm.cancelUniqueWork("intra_deadline_alert_$staleId") }
        }
        prefs.edit().putStringSet(schedKey, nextScheduledIds).apply()
    }

    private fun Set<String>.takeLastCompat(limit: Int): Set<String> {
        if (size <= limit) return this
        return toList().takeLast(limit).toSet()
    }

    private fun buildTicketPendingIntent(context: Context, taskId: Int, requestOffset: Int): PendingIntent {
        val intent = Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
            putExtra(EXTRA_OPEN_TASK_ID, taskId)
        }
        return PendingIntent.getActivity(
            context,
            taskId * 10 + requestOffset,
            intent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )
    }

    fun notifyNewTicket(context: Context, ticket: TicketItem): Boolean {
        if (!canPostNotifications(context)) return false
        ensureChannel(context)
        val content = if (ticket.deadlineText.isNotBlank() && ticket.deadlineText != "Без срока") {
            "${ticket.name} - Срок: ${ticket.deadlineText}"
        } else {
            ticket.name
        }
        val notif = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification_intra)
            .setContentTitle("Новая заявка #${ticket.id}")
            .setContentText(content)
            .setStyle(NotificationCompat.BigTextStyle().bigText(content))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(buildTicketPendingIntent(context, ticket.id, 1))
            .build()

        return runCatching {
            NotificationManagerCompat.from(context).notify(10_000 + ticket.id, notif)
            true
        }.getOrDefault(false)
    }

    fun notifyUrgentDeadline(context: Context, ticket: TicketItem, minutesLeft: Long): Boolean {
        if (!canPostNotifications(context)) return false
        ensureChannel(context)
        val minsLabel = if (minutesLeft <= 0L) "менее минуты" else "$minutesLeft мин"
        val content = "До просрочки осталось $minsLabel (срок ${ticket.deadlineText}): ${ticket.name}"
        val notif = NotificationCompat.Builder(context, CHANNEL_ID)
            .setSmallIcon(R.drawable.ic_notification_intra)
            .setContentTitle("Истекает срок по заявке #${ticket.id}")
            .setContentText(content)
            .setStyle(NotificationCompat.BigTextStyle().bigText(content))
            .setPriority(NotificationCompat.PRIORITY_HIGH)
            .setDefaults(NotificationCompat.DEFAULT_ALL)
            .setAutoCancel(true)
            .setContentIntent(buildTicketPendingIntent(context, ticket.id, 2))
            .build()

        return runCatching {
            NotificationManagerCompat.from(context).notify(20_000 + ticket.id, notif)
            true
        }.getOrDefault(false)
    }
}
