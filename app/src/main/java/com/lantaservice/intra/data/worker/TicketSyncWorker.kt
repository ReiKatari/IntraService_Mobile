package com.lantaservice.intra.data.worker

import android.content.Context
import androidx.work.Constraints
import androidx.work.CoroutineWorker
import androidx.work.ExistingPeriodicWorkPolicy
import androidx.work.NetworkType
import androidx.work.PeriodicWorkRequestBuilder
import androidx.work.WorkManager
import androidx.work.WorkerParameters
import com.lantaservice.intra.IntraApplication
import com.lantaservice.intra.data.model.TicketItem
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.withContext
import java.io.IOException
import java.time.Duration
import java.time.LocalDateTime
import java.util.concurrent.TimeUnit

/**
 * Periodic WorkManager job polling assigned tickets in background (every 15 min)
 * using full IntraRepository auth (Login, Email local-part, auth hint & WebForm fallback)
 * so engineers receive notifications about new assignments and < 1 hour deadlines
 * even when the app is closed or minimized.
 */
class TicketSyncWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val app = applicationContext as? IntraApplication ?: return@withContext Result.success()
        val outcome = app.repository.refreshTicketsForBackgroundAlerts()
        if (outcome.isSuccess) {
            return@withContext Result.success()
        }
        val err = outcome.exceptionOrNull()
        val transient = err is IOException || err?.cause is IOException
        if (transient && runAttemptCount < 3) {
            Result.retry()
        } else {
            Result.success()
        }
    }

    companion object {
        private const val UNIQUE_WORK_NAME = "intra_ticket_monitor"

        fun schedulePeriodic(context: Context) {
            val constraints = Constraints.Builder()
                .setRequiredNetworkType(NetworkType.CONNECTED)
                .build()
            val workReq = PeriodicWorkRequestBuilder<TicketSyncWorker>(15, TimeUnit.MINUTES)
                .setConstraints(constraints)
                .build()
            runCatching {
                WorkManager.getInstance(context.applicationContext).enqueueUniquePeriodicWork(
                    UNIQUE_WORK_NAME,
                    ExistingPeriodicWorkPolicy.UPDATE,
                    workReq
                )
            }
        }
    }
}

/**
 * One-shot WorkManager trigger scheduled for ~1 hour prior to a ticket's deadline
 * so the deadline alert does not wait for the next 15-minute periodic window.
 */
class TicketDeadlineAlertWorker(
    appContext: Context,
    workerParams: WorkerParameters
) : CoroutineWorker(appContext, workerParams) {

    override suspend fun doWork(): Result = withContext(Dispatchers.IO) {
        val taskId = inputData.getInt(KEY_TASK_ID, 0)
        val userId = inputData.getInt(KEY_USER_ID, 0)
        if (taskId <= 0 || userId <= 0) return@withContext Result.success()

        val app = applicationContext as? IntraApplication ?: return@withContext Result.success()
        val cachedList = app.repository.getCachedTicketsForUser(userId)
        val existing = cachedList.firstOrNull { it.id == taskId }
        if (existing != null && (existing.hasHadRepairedStatus || existing.isClosed)) {
            return@withContext Result.success()
        }

        val target = existing ?: TicketItem(
            id = taskId,
            name = inputData.getString(KEY_TASK_NAME)?.takeIf { it.isNotBlank() } ?: "Заявка #$taskId",
            descriptionPreview = "",
            statusId = null,
            statusName = "",
            priorityId = null,
            priorityName = "",
            serviceName = "",
            creatorName = "",
            createdText = "",
            changedText = "",
            changedRaw = "",
            deadlineText = inputData.getString(KEY_DEADLINE_TEXT).orEmpty(),
            isOverdue = false,
            attachmentCount = 0,
            hasHadRepairedStatus = false,
            isLifetimeChecked = false,
            deadlineRaw = inputData.getString(KEY_DEADLINE_RAW).orEmpty()
        )

        val alertKey = DeadlineUrgencyDetector.deadlineAlertKey(target)
        if (TicketNotificationHelper.isDeadlineAlreadyAlerted(applicationContext, userId, alertKey)) {
            return@withContext Result.success()
        }

        val deadlineDt = DeadlineUrgencyDetector.parseDeadlineDateTime(target) ?: return@withContext Result.success()
        val minsLeft = Duration.between(LocalDateTime.now(), deadlineDt).toMinutes()
        if (minsLeft in 0L..70L) {
            if (TicketNotificationHelper.notifyUrgentDeadline(applicationContext, target, minsLeft)) {
                TicketNotificationHelper.markDeadlineAlerted(applicationContext, userId, alertKey)
            }
        }
        Result.success()
    }

    companion object {
        const val KEY_TASK_ID = "task_id"
        const val KEY_USER_ID = "user_id"
        const val KEY_TASK_NAME = "task_name"
        const val KEY_DEADLINE_TEXT = "deadline_text"
        const val KEY_DEADLINE_RAW = "deadline_raw"
    }
}
