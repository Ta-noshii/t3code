package expo.modules.t3nativecontrols

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.ContentValues
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.Uri
import android.os.Build
import android.os.Environment
import android.os.IBinder
import android.provider.MediaStore
import android.text.format.Formatter
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import expo.modules.kotlin.Promise
import java.io.File
import java.io.InputStream
import java.io.OutputStream
import java.net.HttpURLConnection
import java.net.URI
import java.util.concurrent.ConcurrentHashMap
import java.util.concurrent.atomic.AtomicInteger

/**
 * Saves or downloads one file per job while the app is in the background.
 * Gallery saves stream straight into a pending MediaStore item, so a cancelled
 * or failed save leaves nothing behind. JS passes translated notification copy.
 */
class T3MediaTransferService : Service() {
  private class Job(
    val id: String,
    val source: String,
    val destination: String,
    val name: String,
    val mimeType: String,
    val labels: Map<String, String>,
    val promise: Promise,
    val notificationId: Int
  ) {
    @Volatile var cancelled = false
    @Volatile var connection: HttpURLConnection? = null
    var lastNotified = 0L
    var lastEmitted = 0L
  }

  private class Cancelled : Exception()

  companion object {
    private const val CHANNEL = "t3-media-transfers"
    private const val ACTION_START = "expo.modules.t3nativecontrols.MEDIA_TRANSFER_START"
    private const val ACTION_CANCEL = "expo.modules.t3nativecontrols.MEDIA_TRANSFER_CANCEL"
    private val nextNotificationId = AtomicInteger(7400)
    private val waiting = ConcurrentHashMap<String, Job>()
    private val running = ConcurrentHashMap<String, Job>()
    private val cancelledBeforeStart = ConcurrentHashMap.newKeySet<String>()
    private val notificationIds = ConcurrentHashMap<String, Int>()

    @Volatile
    var emitter: ((Map<String, Any?>) -> Unit)? = null

    @Suppress("LongParameterList")
    fun start(
      context: Context,
      id: String,
      source: String,
      destination: String,
      name: String,
      mimeType: String,
      labels: Map<String, String>,
      promise: Promise
    ) {
      if (cancelledBeforeStart.remove(id)) {
        promise.resolve(mapOf("status" to "cancelled", "uri" to null))
        return
      }
      val notificationId = nextNotificationId.incrementAndGet()
      notificationIds[id] = notificationId
      waiting[id] = Job(id, source, destination, name, mimeType, labels, promise, notificationId)
      // The user starts every transfer from the app, so the service may start in the foreground.
      ContextCompat.startForegroundService(
        context,
        Intent(context, T3MediaTransferService::class.java).setAction(ACTION_START).putExtra("id", id)
      )
    }

    fun cancel(id: String) {
      val job = running[id] ?: waiting[id]
      if (job == null) {
        cancelledBeforeStart.add(id)
        return
      }
      job.cancelled = true
      runCatching { job.connection?.disconnect() }
    }

    fun dismiss(context: Context, id: String) {
      val notificationId = notificationIds.remove(id) ?: return
      context.getSystemService(NotificationManager::class.java).cancel(notificationId)
    }
  }

  override fun onBind(intent: Intent?): IBinder? = null

  override fun onCreate() {
    super.onCreate()
    val manager = getSystemService(NotificationManager::class.java)
    if (manager.getNotificationChannel(CHANNEL) == null) {
      manager.createNotificationChannel(
        NotificationChannel(CHANNEL, "Saves and downloads", NotificationManager.IMPORTANCE_LOW)
      )
    }
  }

  override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
    val id = intent?.getStringExtra("id")
    if (intent?.action == ACTION_CANCEL) {
      if (id != null && (running.containsKey(id) || waiting.containsKey(id))) cancel(id)
      if (running.isEmpty() && waiting.isEmpty()) stopSelf()
      return START_NOT_STICKY
    }
    val job = id?.let { waiting.remove(it) }
    if (job == null) {
      // startForegroundService still needs a foreground notification before stopping.
      if (running.isEmpty()) stopSelf()
      return START_NOT_STICKY
    }
    running[job.id] = job
    goForeground(job, progressNotification(job, 0, -1))
    if (job.cancelled) {
      finish(job, null, null)
      return START_NOT_STICKY
    }
    Thread({ runJob(job) }, "t3-media-transfer").start()
    return START_NOT_STICKY
  }

  // Android 15 caps dataSync services. Stop cleanly instead of crashing.
  override fun onTimeout(startId: Int, fgsType: Int) {
    running.values.forEach { cancel(it.id) }
  }

  private fun goForeground(job: Job, notification: android.app.Notification) {
    ServiceCompat.startForeground(
      this,
      job.notificationId,
      notification,
      if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) ServiceInfo.FOREGROUND_SERVICE_TYPE_DATA_SYNC else 0
    )
  }

  @Suppress("TooGenericExceptionCaught") // Every failure becomes a rejected promise and a notification.
  private fun runJob(job: Job) {
    try {
      val saved = transfer(job)
      finish(job, saved, null)
    } catch (_: Cancelled) {
      finish(job, null, null)
    } catch (error: Exception) {
      if (job.cancelled) finish(job, null, null) else finish(job, null, error)
    }
  }

  private fun transfer(job: Job): Uri {
    val gallery = when (job.destination) {
      "gallery-image" -> MediaStore.Images.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to
        Environment.DIRECTORY_PICTURES
      "gallery-video" -> MediaStore.Video.Media.getContentUri(MediaStore.VOLUME_EXTERNAL_PRIMARY) to
        Environment.DIRECTORY_MOVIES
      else -> null
    }
    if (gallery == null) {
      val file = File(requireNotNull(Uri.parse(job.destination).path) { "Invalid destination." })
      try {
        open(job) { input, total -> file.outputStream().use { copy(job, input, it, total) } }
      } catch (error: Exception) {
        file.delete()
        throw error
      }
      return Uri.fromFile(file)
    }
    check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) { "Saving to the gallery needs Android 10 or later." }
    val resolver = contentResolver
    val target = resolver.insert(
      gallery.first,
      ContentValues().apply {
        put(MediaStore.MediaColumns.DISPLAY_NAME, job.name)
        put(MediaStore.MediaColumns.MIME_TYPE, job.mimeType)
        put(MediaStore.MediaColumns.RELATIVE_PATH, "${gallery.second}/T3 Code")
        put(MediaStore.MediaColumns.IS_PENDING, 1)
      }
    ) ?: error("Could not create the file in ${gallery.second}.")
    try {
      open(job) { input, total ->
        val output = resolver.openOutputStream(target) ?: error("Could not write the file.")
        output.use { copy(job, input, it, total) }
      }
      resolver.update(
        target,
        ContentValues().apply { put(MediaStore.MediaColumns.IS_PENDING, 0) },
        null,
        null
      )
    } catch (error: Exception) {
      resolver.delete(target, null, null)
      throw error
    }
    return target
  }

  private fun open(job: Job, body: (InputStream, Long) -> Unit) {
    val source = Uri.parse(job.source)
    if (source.scheme == "http" || source.scheme == "https") {
      val connection = URI(job.source).toURL().openConnection() as HttpURLConnection
      connection.connectTimeout = 20_000
      connection.readTimeout = 60_000
      job.connection = connection
      try {
        if (job.cancelled) throw Cancelled()
        val status = connection.responseCode
        check(status in 200..299) { "The server answered $status." }
        connection.inputStream.use { body(it, connection.contentLengthLong) }
      } finally {
        connection.disconnect()
        job.connection = null
      }
    } else {
      val total = runCatching {
        contentResolver.openAssetFileDescriptor(source, "r")?.use { it.length }
      }.getOrNull() ?: -1L
      val input = contentResolver.openInputStream(source) ?: error("The file is no longer available.")
      input.use { body(it, total) }
    }
  }

  private fun copy(job: Job, input: InputStream, output: OutputStream, total: Long) {
    val buffer = ByteArray(65536)
    var received = 0L
    report(job, 0, total, force = true)
    while (true) {
      if (job.cancelled) throw Cancelled()
      val count = input.read(buffer)
      if (count < 0) break
      output.write(buffer, 0, count)
      received += count
      report(job, received, total, force = false)
    }
    if (job.cancelled) throw Cancelled()
    report(job, received, total, force = true)
  }

  private fun report(job: Job, received: Long, total: Long, force: Boolean) {
    val now = System.currentTimeMillis()
    if (force || now - job.lastEmitted >= 150) {
      job.lastEmitted = now
      runCatching {
        emitter?.invoke(
          mapOf("id" to job.id, "received" to received.toDouble(), "total" to total.toDouble())
        )
      }
    }
    // Android drops notification updates sent faster than a few per second.
    if (force || now - job.lastNotified >= 500) {
      job.lastNotified = now
      notify(job.notificationId, progressNotification(job, received, total))
    }
  }

  @Synchronized
  private fun finish(job: Job, saved: Uri?, error: Exception?) {
    running.remove(job.id)
    val next = running.values.firstOrNull()
    if (next != null) {
      // Hand the foreground slot to a job that is still running.
      goForeground(next, progressNotification(next, 0, -1))
    } else {
      ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_DETACH)
    }
    when {
      saved != null -> {
        notify(job.notificationId, doneNotification(job, saved))
        if (job.destination.startsWith("gallery-")) notificationIds.remove(job.id)
        job.promise.resolve(mapOf("status" to "done", "uri" to saved.toString()))
      }
      error != null -> {
        notificationIds.remove(job.id)
        notify(job.notificationId, failedNotification(job, error.message))
        job.promise.reject("MEDIA_TRANSFER_FAILED", error.message ?: "The transfer failed.", error)
      }
      else -> {
        notificationIds.remove(job.id)
        getSystemService(NotificationManager::class.java).cancel(job.notificationId)
        job.promise.resolve(mapOf("status" to "cancelled", "uri" to null))
      }
    }
    if (next == null) stopSelf()
  }

  private fun notify(id: Int, notification: android.app.Notification) {
    // Without POST_NOTIFICATIONS the system drops these; the in-app dialog still shows progress.
    runCatching { getSystemService(NotificationManager::class.java).notify(id, notification) }
  }

  private fun label(job: Job, key: String) = job.labels[key].orEmpty()

  private fun appIntent(requestCode: Int): PendingIntent? {
    val launch = packageManager.getLaunchIntentForPackage(packageName) ?: return null
    return PendingIntent.getActivity(
      this,
      requestCode,
      launch,
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
  }

  private fun progressNotification(job: Job, received: Long, total: Long): android.app.Notification {
    val cancel = PendingIntent.getService(
      this,
      job.notificationId,
      Intent(this, T3MediaTransferService::class.java).setAction(ACTION_CANCEL).putExtra("id", job.id),
      PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
    )
    val known = total > 0
    val size = if (known) {
      "${Formatter.formatShortFileSize(this, received)} / ${Formatter.formatShortFileSize(this, total)}"
    } else if (received > 0) Formatter.formatShortFileSize(this, received) else null
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_sys_download)
      .setContentTitle(label(job, "running"))
      .setContentText(job.name)
      .setSubText(size)
      .setProgress(100, if (known) (received * 100 / total).toInt().coerceIn(0, 100) else 0, !known)
      .setOngoing(true)
      .setOnlyAlertOnce(true)
      .setSilent(true)
      .setCategory(NotificationCompat.CATEGORY_PROGRESS)
      .setContentIntent(appIntent(job.notificationId))
      .setForegroundServiceBehavior(NotificationCompat.FOREGROUND_SERVICE_IMMEDIATE)
      .addAction(0, label(job, "cancel"), cancel)
      .build()
  }

  private fun doneNotification(job: Job, saved: Uri): android.app.Notification {
    val open = if (job.destination.startsWith("gallery-")) {
      PendingIntent.getActivity(
        this,
        job.notificationId,
        Intent(Intent.ACTION_VIEW)
          .setDataAndType(saved, job.mimeType)
          .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION or Intent.FLAG_ACTIVITY_NEW_TASK),
        PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
      )
    } else appIntent(job.notificationId)
    return NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_sys_download_done)
      .setContentTitle(label(job, "done"))
      .setContentText(label(job, "doneDetail").ifEmpty { job.name })
      .setAutoCancel(true)
      .setSilent(true)
      .setContentIntent(open)
      .build()
  }

  private fun failedNotification(job: Job, message: String?): android.app.Notification =
    NotificationCompat.Builder(this, CHANNEL)
      .setSmallIcon(android.R.drawable.stat_notify_error)
      .setContentTitle(label(job, "failed"))
      .setContentText(listOfNotNull(job.name, message).joinToString(" · "))
      .setAutoCancel(true)
      .setContentIntent(appIntent(job.notificationId))
      .build()
}
