import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

const DEFAULT_ANDROID_DIR = path.join('src-tauri', 'gen', 'android');
const ANDROIDX_MEDIA_DEP = 'implementation("androidx.media:media:1.7.0")';

export const PROGUARD_MEDIA_PRO = `-keepattributes *Annotation*
-keep class com.siddtify.app.SiddtifyMediaBridge {
  @android.webkit.JavascriptInterface public <methods>;
}
-keep class com.siddtify.app.MediaPlaybackService { *; }
`;

export const MEDIA_PLAYBACK_SERVICE_KT = `package com.siddtify.app

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.BroadcastReceiver
import android.content.Context
import android.content.Intent
import android.content.IntentFilter
import android.content.pm.ServiceInfo
import android.graphics.Bitmap
import android.graphics.BitmapFactory
import android.media.AudioManager
import android.net.wifi.WifiManager
import android.os.Build
import android.os.Handler
import android.os.IBinder
import android.os.Looper
import android.os.PowerManager
import android.support.v4.media.MediaMetadataCompat
import android.support.v4.media.session.MediaSessionCompat
import android.support.v4.media.session.PlaybackStateCompat
import android.util.Log
import android.webkit.WebView
import androidx.core.app.NotificationCompat
import androidx.core.app.ServiceCompat
import androidx.core.content.ContextCompat
import androidx.media.app.NotificationCompat.MediaStyle
import java.io.ByteArrayOutputStream
import java.lang.ref.WeakReference
import java.net.HttpURLConnection
import java.net.URL
import java.util.concurrent.Executors

class MediaPlaybackService : Service() {

    private lateinit var mediaSession: MediaSessionCompat
    private lateinit var notificationManager: NotificationManager
    private val artworkExecutor = Executors.newSingleThreadExecutor()

    private var wakeLock: PowerManager.WakeLock? = null
    private var wifiLock: WifiManager.WifiLock? = null
    private var noisyReceiverRegistered = false
    private var isDestroyed = false

    private var currentTitle = "Kymo"
    private var currentArtist = ""
    private var currentAlbum = ""
    private var currentCoverUrl = ""
    private var currentPositionMs = 0L
    private var currentDurationMs = 0L
    private var buffering = false

    private var cachedCoverUrl: String? = null
    private var pendingCoverUrl: String? = null
    private var currentAlbumArt: Bitmap? = null

    // A healthy WebView sends position updates every 10s. If its timers get
    // throttled in the background, ask the player to inspect the media clock.
    private val playbackCheck = object : Runnable {
        override fun run() {
            if (isDestroyed || !isPlaying) return
            if (webViewRef?.get() == null) {
                stopPlaybackService()
                return
            }
            dispatchActionToWebView("check")
            mainHandler.postDelayed(this, PLAYBACK_CHECK_MS)
        }
    }

    private val detachForegroundRunnable = Runnable {
        if (!isPlaying && !isDestroyed) {
            releaseWakeLock()
            releaseWifiLock()
            unregisterNoisyReceiver()
            if (isInForeground) {
                ServiceCompat.stopForeground(this@MediaPlaybackService, ServiceCompat.STOP_FOREGROUND_DETACH)
                isInForeground = false
            }
            notifySafe(buildNotification(false))
        }
    }

    private val noisyReceiver = object : BroadcastReceiver() {
        override fun onReceive(context: Context?, intent: Intent?) {
            if (intent?.action == AudioManager.ACTION_AUDIO_BECOMING_NOISY) {
                dispatchActionToWebView("pause")
            }
        }
    }

    override fun onCreate() {
        super.onCreate()
        isRunning = true
        notificationManager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
        createNotificationChannel()

        val powerManager = getSystemService(Context.POWER_SERVICE) as? PowerManager
        wakeLock = powerManager?.newWakeLock(
            PowerManager.PARTIAL_WAKE_LOCK,
            "Kymo::MediaWakeLock"
        )?.apply {
            setReferenceCounted(false)
        }

        val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as? WifiManager
        @Suppress("DEPRECATION")
        val wifiLockMode = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
            WifiManager.WIFI_MODE_FULL_LOW_LATENCY
        } else {
            WifiManager.WIFI_MODE_FULL_HIGH_PERF
        }
        wifiLock = try {
            wifiManager?.createWifiLock(wifiLockMode, "Kymo::MediaWifiLock")?.apply {
                setReferenceCounted(false)
            }
        } catch (_: Exception) {
            null
        }

        mediaSession = MediaSessionCompat(this, "KymoMediaSession").apply {
            setCallback(object : MediaSessionCompat.Callback() {
                override fun onPlay() {
                    if (!isInForeground) startForegroundSafe(buildNotification(true))
                    dispatchActionToWebView("play")
                }

                override fun onPause() {
                    dispatchActionToWebView("pause")
                }

                override fun onSkipToNext() {
                    if (!isInForeground) startForegroundSafe(buildNotification(true))
                    dispatchActionToWebView("next")
                }

                override fun onSkipToPrevious() {
                    if (!isInForeground) startForegroundSafe(buildNotification(true))
                    dispatchActionToWebView("previous")
                }

                override fun onSeekTo(pos: Long) {
                    dispatchActionToWebView("seek", maxOf(0L, pos))
                }

                override fun onStop() {
                    dispatchActionToWebView("stop")
                    stopPlaybackService()
                }
            })
            isActive = true
        }
    }

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        if (intent == null) {
            if (webViewRef?.get() == null) {
                stopPlaybackService()
            }
            return START_NOT_STICKY
        }
        isRunning = true
        when (intent.action) {
            ACTION_PLAY_PAUSE, ACTION_NEXT, ACTION_PREV -> {
                if (webViewRef?.get() == null) {
                    // PendingIntent.getForegroundService() on API 26+ demands a
                    // startForeground() call even when there is nobody to act on
                    // the intent, otherwise the OS kills the app.
                    startForegroundSafe(buildNotification(false))
                    stopPlaybackService()
                    return START_NOT_STICKY
                }
                if (!isInForeground) startForegroundSafe(buildNotification(isPlaying))
                when (intent.action) {
                    ACTION_PLAY_PAUSE -> dispatchActionToWebView("toggle")
                    ACTION_NEXT -> dispatchActionToWebView("next")
                    else -> dispatchActionToWebView("previous")
                }
            }
            ACTION_STOP -> stopPlaybackService()
            ACTION_UPDATE -> handleUpdate(intent)
        }
        return START_STICKY
    }

    override fun onTaskRemoved(rootIntent: Intent?) {
        if (!isPlaying) {
            stopPlaybackService()
        }
        super.onTaskRemoved(rootIntent)
    }

    override fun onDestroy() {
        isDestroyed = true
        isPlaying = false
        isRunning = false
        isInForeground = false
        mainHandler.removeCallbacks(playbackCheck)
        mainHandler.removeCallbacks(detachForegroundRunnable)
        releaseWakeLock()
        releaseWifiLock()
        unregisterNoisyReceiver()
        artworkExecutor.shutdownNow()
        if (::mediaSession.isInitialized) {
            mediaSession.isActive = false
            mediaSession.release()
        }
        super.onDestroy()
    }

    private fun handleUpdate(intent: Intent) {
        currentTitle = intent.getStringExtra(EXTRA_TITLE)?.trim().orEmpty().ifEmpty { "Unknown track" }
        currentArtist = intent.getStringExtra(EXTRA_ARTIST)?.trim().orEmpty().ifEmpty { "Unknown artist" }
        currentAlbum = intent.getStringExtra(EXTRA_ALBUM)?.trim().orEmpty()
        val coverUrl = intent.getStringExtra(EXTRA_COVER_URL)?.trim().orEmpty()
        val playing = intent.getBooleanExtra(EXTRA_IS_PLAYING, false)
        buffering = playing && intent.getBooleanExtra(EXTRA_BUFFERING, false)
        currentPositionMs = maxOf(0L, intent.getLongExtra(EXTRA_POSITION_MS, 0L))
        currentDurationMs = maxOf(0L, intent.getLongExtra(EXTRA_DURATION_MS, 0L))

        isPlaying = playing
        mediaSession.isActive = true

        // Not guarded by "URL changed": a failed download leaves cachedCoverUrl
        // unset, so the same URL must be able to retry instead of staying blank.
        currentCoverUrl = coverUrl
        if (coverUrl.isEmpty()) {
            cachedCoverUrl = null
            pendingCoverUrl = null
            currentAlbumArt = null
        } else if (coverUrl != cachedCoverUrl && coverUrl != pendingCoverUrl) {
            currentAlbumArt = null
            loadArtworkAsync(coverUrl)
        }

        updateMediaSession(playing)
        val notification = buildNotification(playing)

        mainHandler.removeCallbacks(playbackCheck)
        if (playing) {
            mainHandler.postDelayed(playbackCheck, PLAYBACK_CHECK_MS)
            mainHandler.removeCallbacks(detachForegroundRunnable)
            acquireWakeLock()
            acquireWifiLock()
            registerNoisyReceiver()
            startForegroundSafe(notification)
        } else {
            notifySafe(notification)
            // Keep foreground & wakelock briefly so track transitions, seeks,
            // or quick pauses never drop foreground privilege in background.
            mainHandler.removeCallbacks(detachForegroundRunnable)
            mainHandler.postDelayed(detachForegroundRunnable, PAUSE_DETACH_DELAY_MS)
        }
    }

    private fun updateMediaSession(playing: Boolean) {
        val actions = PlaybackStateCompat.ACTION_PLAY or
            PlaybackStateCompat.ACTION_PAUSE or
            PlaybackStateCompat.ACTION_PLAY_PAUSE or
            PlaybackStateCompat.ACTION_SKIP_TO_NEXT or
            PlaybackStateCompat.ACTION_SKIP_TO_PREVIOUS or
            PlaybackStateCompat.ACTION_SEEK_TO or
            PlaybackStateCompat.ACTION_STOP

        val playbackState = PlaybackStateCompat.Builder()
            .setActions(actions)
            .setState(
                when {
                    !playing -> PlaybackStateCompat.STATE_PAUSED
                    buffering -> PlaybackStateCompat.STATE_BUFFERING
                    else -> PlaybackStateCompat.STATE_PLAYING
                },
                currentPositionMs,
                if (playing && !buffering) 1.0f else 0.0f
            )
            .build()
        mediaSession.setPlaybackState(playbackState)

        val metadata = MediaMetadataCompat.Builder()
            .putString(MediaMetadataCompat.METADATA_KEY_TITLE, currentTitle)
            .putString(MediaMetadataCompat.METADATA_KEY_ARTIST, currentArtist)
            .putString(MediaMetadataCompat.METADATA_KEY_ALBUM, currentAlbum)
            .putLong(MediaMetadataCompat.METADATA_KEY_DURATION, currentDurationMs)
        currentAlbumArt?.let { art ->
            metadata.putBitmap(MediaMetadataCompat.METADATA_KEY_ALBUM_ART, art)
        }
        mediaSession.setMetadata(metadata.build())
    }

    private fun buildNotification(playing: Boolean): Notification {
        val openIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openPendingIntent = PendingIntent.getActivity(
            this,
            0,
            openIntent,
            PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        )

        val prevPendingIntent = serviceActionIntent(ACTION_PREV, 1)
        val togglePendingIntent = serviceActionIntent(ACTION_PLAY_PAUSE, 2)
        val nextPendingIntent = serviceActionIntent(ACTION_NEXT, 3)

        val playPauseIcon = if (playing) {
            android.R.drawable.ic_media_pause
        } else {
            android.R.drawable.ic_media_play
        }
        val playPauseTitle = if (playing) "Pause" else "Play"

        return NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(R.mipmap.ic_launcher)
            .setContentTitle(currentTitle)
            .setContentText(currentArtist)
            .setSubText(currentAlbum.ifBlank { null })
            .setLargeIcon(currentAlbumArt)
            .setContentIntent(openPendingIntent)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setCategory(NotificationCompat.CATEGORY_TRANSPORT)
            .setOnlyAlertOnce(true)
            .setShowWhen(false)
            .setOngoing(playing)
            .addAction(android.R.drawable.ic_media_previous, "Previous", prevPendingIntent)
            .addAction(playPauseIcon, playPauseTitle, togglePendingIntent)
            .addAction(android.R.drawable.ic_media_next, "Next", nextPendingIntent)
            .setStyle(
                MediaStyle()
                    .setMediaSession(mediaSession.sessionToken)
                    .setShowActionsInCompactView(0, 1, 2)
            )
            .build()
    }

    private fun serviceActionIntent(action: String, requestCode: Int): PendingIntent {
        val intent = Intent(this, MediaPlaybackService::class.java).apply {
            this.action = action
        }
        val flags = PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT
        return if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            PendingIntent.getForegroundService(this, requestCode, intent, flags)
        } else {
            PendingIntent.getService(this, requestCode, intent, flags)
        }
    }

    private fun createNotificationChannel() {
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
        val channel = NotificationChannel(
            CHANNEL_ID,
            "Media Playback",
            NotificationManager.IMPORTANCE_LOW
        ).apply {
            setShowBadge(false)
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        notificationManager.createNotificationChannel(channel)
    }

    private fun startForegroundSafe(notification: Notification) {
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                ServiceCompat.startForeground(
                    this,
                    NOTIF_ID,
                    notification,
                    ServiceInfo.FOREGROUND_SERVICE_TYPE_MEDIA_PLAYBACK
                )
            } else {
                startForeground(NOTIF_ID, notification)
            }
            isInForeground = true
        } catch (error: Exception) {
            // API 31+ can throw ForegroundServiceStartNotAllowedException from background.
            Log.w("KymoPlayback", "Foreground promotion failed", error)
            notifySafe(notification)
        }
    }

    private fun notifySafe(notification: Notification) {
        try {
            notificationManager.notify(NOTIF_ID, notification)
        } catch (_: SecurityException) {
            // POST_NOTIFICATIONS not granted yet.
        }
    }

    private fun stopPlaybackService() {
        isPlaying = false
        isRunning = false
        mainHandler.removeCallbacks(playbackCheck)
        mainHandler.removeCallbacks(detachForegroundRunnable)
        releaseWakeLock()
        releaseWifiLock()
        unregisterNoisyReceiver()
        if (::mediaSession.isInitialized) {
            mediaSession.isActive = false
        }
        if (isInForeground) {
            ServiceCompat.stopForeground(this, ServiceCompat.STOP_FOREGROUND_REMOVE)
            isInForeground = false
        }
        try {
            notificationManager.cancel(NOTIF_ID)
        } catch (_: Exception) {
            // Ignore cancel errors during teardown.
        }
        stopSelf()
    }

    private fun acquireWakeLock() {
        try {
            wakeLock?.let { lock ->
                if (!lock.isHeld) {
                    lock.acquire(WAKE_LOCK_TIMEOUT_MS)
                }
            }
        } catch (_: Exception) {
            // Ignore power manager failures.
        }
    }

    private fun releaseWakeLock() {
        try {
            wakeLock?.let { lock ->
                if (lock.isHeld) {
                    lock.release()
                }
            }
        } catch (_: Exception) {
            // Ignore already-released wakelock.
        }
    }

    private fun acquireWifiLock() {
        try {
            wifiLock?.let { lock ->
                if (!lock.isHeld) {
                    lock.acquire()
                }
            }
        } catch (_: Exception) {
            // Ignore wifi lock failures.
        }
    }

    private fun releaseWifiLock() {
        try {
            wifiLock?.let { lock ->
                if (lock.isHeld) {
                    lock.release()
                }
            }
        } catch (_: Exception) {
            // Ignore already-released wifi lock.
        }
    }

    private fun registerNoisyReceiver() {
        if (noisyReceiverRegistered) return
        try {
            ContextCompat.registerReceiver(
                this,
                noisyReceiver,
                IntentFilter(AudioManager.ACTION_AUDIO_BECOMING_NOISY),
                ContextCompat.RECEIVER_NOT_EXPORTED
            )
            noisyReceiverRegistered = true
        } catch (_: Exception) {
            noisyReceiverRegistered = false
        }
    }

    private fun unregisterNoisyReceiver() {
        if (!noisyReceiverRegistered) return
        try {
            unregisterReceiver(noisyReceiver)
        } catch (_: Exception) {
            // Receiver was already unregistered.
        } finally {
            noisyReceiverRegistered = false
        }
    }

    private fun loadArtworkAsync(coverUrl: String) {
        if (pendingCoverUrl == coverUrl) return
        val parsed = try {
            URL(coverUrl)
        } catch (_: Exception) {
            return
        }
        if (!parsed.protocol.equals("http", ignoreCase = true) &&
            !parsed.protocol.equals("https", ignoreCase = true)
        ) {
            return
        }

        pendingCoverUrl = coverUrl
        try {
            artworkExecutor.execute {
                val bitmap = downloadScaledBitmap(parsed)
                mainHandler.post {
                    if (pendingCoverUrl == coverUrl) {
                        pendingCoverUrl = null
                    }
                    if (isDestroyed || currentCoverUrl != coverUrl || bitmap == null) return@post
                    cachedCoverUrl = coverUrl
                    currentAlbumArt = bitmap
                    updateMediaSession(isPlaying)
                    val notification = buildNotification(isPlaying)
                    if (isPlaying && isInForeground) {
                        startForegroundSafe(notification)
                    } else {
                        notifySafe(notification)
                    }
                }
            }
        } catch (_: Exception) {
            pendingCoverUrl = null
        }
    }

    private fun downloadScaledBitmap(url: URL): Bitmap? {
        var conn: HttpURLConnection? = null
        return try {
            conn = (url.openConnection() as HttpURLConnection).apply {
                connectTimeout = ARTWORK_TIMEOUT_MS
                readTimeout = ARTWORK_TIMEOUT_MS
                instanceFollowRedirects = true
                setRequestProperty("User-Agent", "SiddTify/1.0")
            }
            if (conn.responseCode !in 200..299) return null

            val bytes = conn.inputStream.use { input ->
                val out = ByteArrayOutputStream()
                val buf = ByteArray(8192)
                var total = 0
                while (true) {
                    val read = input.read(buf)
                    if (read == -1) break
                    total += read
                    if (total > MAX_ARTWORK_BYTES) return null
                    out.write(buf, 0, read)
                }
                out.toByteArray()
            }
            if (bytes.isEmpty()) return null

            val bounds = BitmapFactory.Options().apply { inJustDecodeBounds = true }
            BitmapFactory.decodeByteArray(bytes, 0, bytes.size, bounds)
            val maxDim = maxOf(bounds.outWidth, bounds.outHeight)
            if (maxDim <= 0) return null

            var sampleSize = 1
            while (maxDim / (sampleSize * 2) >= MAX_ARTWORK_PX) {
                sampleSize *= 2
            }

            val decodeOpts = BitmapFactory.Options().apply { inSampleSize = sampleSize }
            val decoded = BitmapFactory.decodeByteArray(bytes, 0, bytes.size, decodeOpts)
                ?: return null

            val largest = maxOf(decoded.width, decoded.height)
            if (largest <= MAX_ARTWORK_PX) {
                decoded
            } else {
                val scale = MAX_ARTWORK_PX.toFloat() / largest.toFloat()
                val targetW = maxOf(1, (decoded.width * scale).toInt())
                val targetH = maxOf(1, (decoded.height * scale).toInt())
                val scaled = Bitmap.createScaledBitmap(decoded, targetW, targetH, true)
                if (scaled !== decoded) {
                    decoded.recycle()
                }
                scaled
            }
        } catch (_: Exception) {
            null
        } finally {
            conn?.disconnect()
        }
    }

    companion object {
        const val CHANNEL_ID = "siddtify_media_playback"
        const val NOTIF_ID = 1001

        const val ACTION_UPDATE = "com.siddtify.app.action.MEDIA_UPDATE"
        const val ACTION_STOP = "com.siddtify.app.action.MEDIA_STOP"
        const val ACTION_PLAY_PAUSE = "com.siddtify.app.action.MEDIA_PLAY_PAUSE"
        const val ACTION_NEXT = "com.siddtify.app.action.MEDIA_NEXT"
        const val ACTION_PREV = "com.siddtify.app.action.MEDIA_PREV"

        const val EXTRA_TITLE = "title"
        const val EXTRA_ARTIST = "artist"
        const val EXTRA_ALBUM = "album"
        const val EXTRA_COVER_URL = "coverUrl"
        const val EXTRA_IS_PLAYING = "isPlaying"
        const val EXTRA_BUFFERING = "buffering"
        const val EXTRA_POSITION_MS = "positionMs"
        const val EXTRA_DURATION_MS = "durationMs"

        private const val ARTWORK_TIMEOUT_MS = 4000
        private const val MAX_ARTWORK_PX = 512
        private const val MAX_ARTWORK_BYTES = 5 * 1024 * 1024
        private const val WAKE_LOCK_TIMEOUT_MS = 4 * 60 * 60 * 1000L
        private const val PAUSE_DETACH_DELAY_MS = 15_000L
        private const val PLAYBACK_CHECK_MS = 15_000L

        private val ALLOWED_ACTIONS = setOf(
            "check",
            "play",
            "pause",
            "toggle",
            "next",
            "previous",
            "seek",
            "stop"
        )
        private val RESUME_ACTIONS = setOf("play", "toggle", "next", "previous")
        private val mainHandler = Handler(Looper.getMainLooper())

        @Volatile
        var isPlaying: Boolean = false

        @Volatile
        var isRunning: Boolean = false

        // Read from the bridge on the WebView thread: it decides whether an
        // update can be a plain startService() or must promote to foreground.
        @Volatile
        var isInForeground: Boolean = false

        var webViewRef: WeakReference<WebView>? = null

        fun dispatchActionToWebView(action: String, argMs: Long? = null) {
            if (action !in ALLOWED_ACTIONS) return
            val argJs = argMs?.toString() ?: "undefined"
            val js = "window.__siddtifyMediaAction && window.__siddtifyMediaAction('$action', $argJs)"
            mainHandler.post {
                val webView = webViewRef?.get() ?: return@post
                try {
                    if (action == "check" && !isPlaying) return@post
                    if (action in RESUME_ACTIONS || action == "check") {
                        webView.onResume()
                        webView.resumeTimers()
                    }
                    webView.evaluateJavascript(js, null)
                } catch (_: Exception) {
                    // WebView may no longer be attached.
                }
            }
        }
    }
}
`;

export const SIDDTIFY_MEDIA_BRIDGE_KT = `package com.siddtify.app

import android.content.Context
import android.content.Intent
import android.media.AudioManager
import android.net.Uri
import android.util.Log
import android.webkit.JavascriptInterface
import androidx.core.content.ContextCompat

class SiddtifyMediaBridge(private val context: Context) {

    // WebView owns audio focus. Don't request it a second time or restart
    // paused media over a call or another active player.
    @JavascriptInterface
    fun canRecoverPlayback(paused: Boolean): Boolean {
        val manager = context.getSystemService(Context.AUDIO_SERVICE) as? AudioManager ?: return false
        return manager.mode == AudioManager.MODE_NORMAL && (!paused || !manager.isMusicActive)
    }

    @JavascriptInterface
    fun updateState(
        title: String?,
        artist: String?,
        album: String?,
        coverUrl: String?,
        isPlaying: Boolean,
        positionMs: Long,
        durationMs: Long,
        buffering: Boolean
    ) {
        val safeTitle = (title ?: "").trim().ifEmpty { "Unknown track" }
        val safeArtist = (artist ?: "").trim().ifEmpty { "Unknown artist" }
        val safeAlbum = (album ?: "").trim()
        val safeCover = (coverUrl ?: "").trim()

        MediaPlaybackService.isPlaying = isPlaying

        val appContext = context.applicationContext
        val intent = Intent(appContext, MediaPlaybackService::class.java).apply {
            action = MediaPlaybackService.ACTION_UPDATE
            putExtra(MediaPlaybackService.EXTRA_TITLE, safeTitle)
            putExtra(MediaPlaybackService.EXTRA_ARTIST, safeArtist)
            putExtra(MediaPlaybackService.EXTRA_ALBUM, safeAlbum)
            putExtra(MediaPlaybackService.EXTRA_COVER_URL, safeCover)
            putExtra(MediaPlaybackService.EXTRA_IS_PLAYING, isPlaying)
            putExtra(MediaPlaybackService.EXTRA_BUFFERING, buffering)
            putExtra(MediaPlaybackService.EXTRA_POSITION_MS, maxOf(0L, positionMs))
            putExtra(MediaPlaybackService.EXTRA_DURATION_MS, maxOf(0L, durationMs))
        }

        try {
            if (MediaPlaybackService.isRunning) {
                // The service already holds the foreground slot, so a plain
                // startService() is enough. Calling startForegroundService()
                // again from the background risks Android 12+ cancelling the app
                // with FOREGROUND_SERVICE_DID_NOT_START_IN_TIME.
                appContext.startService(intent)
            } else if (isPlaying) {
                ContextCompat.startForegroundService(appContext, intent)
            }
        } catch (error: Exception) {
            Log.w("KymoPlayback", "Media service update failed", error)
        }
    }

    @JavascriptInterface
    fun stop() {
        MediaPlaybackService.isPlaying = false
        if (!MediaPlaybackService.isRunning) return
        val appContext = context.applicationContext
        val intent = Intent(appContext, MediaPlaybackService::class.java).apply {
            action = MediaPlaybackService.ACTION_STOP
        }
        try {
            appContext.startService(intent)
        } catch (_: Exception) {
            // Service is already stopped.
        }
    }

    @JavascriptInterface
    fun openUrl(url: String?): Boolean {
        val safeUrl = (url ?: "").trim()
        if (safeUrl.isEmpty()) return false
        val uri = try {
            Uri.parse(safeUrl)
        } catch (_: Exception) {
            return false
        }
        val scheme = uri.scheme?.lowercase() ?: return false
        if (scheme != "http" && scheme != "https") return false
        return try {
            val intent = Intent(Intent.ACTION_VIEW, uri).apply {
                addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
            }
            context.applicationContext.startActivity(intent)
            true
        } catch (_: Exception) {
            false
        }
    }
}
`;

export const MAIN_ACTIVITY_KT = `package com.siddtify.app

import android.Manifest
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.os.Bundle
import android.webkit.WebView
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.core.app.ActivityCompat
import androidx.core.content.ContextCompat
import java.lang.ref.WeakReference

class MainActivity : TauriActivity() {
    private var mediaWebView: WebView? = null
    private var notificationPermissionRequested = false

    override fun onCreate(savedInstanceState: Bundle?) {
        enableEdgeToEdge()
        super.onCreate(savedInstanceState)
        requestNotificationPermissionIfNeeded()

        onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
            override fun handleOnBackPressed() {
                val webView = mediaWebView
                if (webView == null) {
                    handleRootBack(this)
                    return
                }
                try {
                    webView.evaluateJavascript(
                        "(function(){ return window.__siddtifyHandleBack ? !!window.__siddtifyHandleBack() : false; })()"
                    ) { result ->
                        if (result != "true") {
                            handleRootBack(this)
                        }
                    }
                } catch (_: Exception) {
                    handleRootBack(this)
                }
            }
        })
    }

    private fun handleRootBack(callback: OnBackPressedCallback) {
        // The evaluateJavascript callback can arrive after the Activity is gone.
        if (isDestroyed || isFinishing) return
        if (MediaPlaybackService.isPlaying) {
            moveTaskToBack(true)
            return
        }
        callback.isEnabled = false
        onBackPressedDispatcher.onBackPressed()
        callback.isEnabled = true
    }

    override fun onWebViewCreate(webView: WebView) {
        super.onWebViewCreate(webView)
        mediaWebView = webView
        webView.settings.mediaPlaybackRequiresUserGesture = false
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            try {
                webView.setRendererPriorityPolicy(WebView.RENDERER_PRIORITY_IMPORTANT, false)
            } catch (_: Exception) {
                // Ignore on OEM WebViews that restrict renderer priority changes.
            }
        }
        MediaPlaybackService.webViewRef = WeakReference(webView)
        webView.addJavascriptInterface(SiddtifyMediaBridge(this), "SiddtifyAndroidMedia")
    }

    override fun onPause() {
        super.onPause()
        if (MediaPlaybackService.isPlaying) {
            mediaWebView?.onResume()
            mediaWebView?.resumeTimers()
        }
    }

    override fun onStop() {
        super.onStop()
        if (MediaPlaybackService.isPlaying) {
            mediaWebView?.onResume()
            mediaWebView?.resumeTimers()
        }
    }

    override fun onDestroy() {
        val current = mediaWebView
        if (current != null && MediaPlaybackService.webViewRef?.get() === current) {
            MediaPlaybackService.webViewRef = null
        }
        mediaWebView = null
        if (isFinishing && !MediaPlaybackService.isPlaying && MediaPlaybackService.isRunning) {
            try {
                stopService(Intent(this, MediaPlaybackService::class.java))
            } catch (_: Exception) {
                // Ignore service teardown failures.
            }
        }
        super.onDestroy()
    }

    private fun requestNotificationPermissionIfNeeded() {
        if (notificationPermissionRequested) return
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.TIRAMISU) return
        val granted = ContextCompat.checkSelfPermission(
            this,
            Manifest.permission.POST_NOTIFICATIONS
        ) == PackageManager.PERMISSION_GRANTED
        if (!granted) {
            notificationPermissionRequested = true
            ActivityCompat.requestPermissions(
                this,
                arrayOf(Manifest.permission.POST_NOTIFICATIONS),
                REQ_POST_NOTIFICATIONS
            )
        }
    }

    companion object {
        private const val REQ_POST_NOTIFICATIONS = 1001
    }
}
`;

export function patchBuildGradleKts(content) {
  if (typeof content !== 'string' || !/dependencies\s*\{/.test(content)) {
    throw new Error('Invalid build.gradle.kts: missing dependencies block');
  }
  if (content.includes('androidx.media:media:')) {
    return content;
  }
  return content.replace(
    /(dependencies\s*\{[ \t]*\r?\n)/,
    `$1    ${ANDROIDX_MEDIA_DEP}\n`
  );
}

function writeIfChanged(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const existing = fs.existsSync(filePath) ? fs.readFileSync(filePath, 'utf8') : null;
  if (existing === content) return false;
  fs.writeFileSync(filePath, content, 'utf8');
  return true;
}

export function patchAndroidMediaProject(androidDir = DEFAULT_ANDROID_DIR) {
  const root = path.resolve(androidDir);
  const gradlePath = path.join(root, 'app', 'build.gradle.kts');
  if (!fs.existsSync(gradlePath)) {
    throw new Error(`Android build.gradle.kts not found at: ${gradlePath}`);
  }

  const originalGradle = fs.readFileSync(gradlePath, 'utf8');
  const updatedGradle = patchBuildGradleKts(originalGradle);
  const gradleChanged = updatedGradle !== originalGradle;
  if (gradleChanged) {
    fs.writeFileSync(gradlePath, updatedGradle, 'utf8');
  }

  const kotlinDir = path.join(root, 'app', 'src', 'main', 'java', 'com', 'siddtify', 'app');
  const proguardChanged = writeIfChanged(
    path.join(root, 'app', 'proguard-media.pro'),
    PROGUARD_MEDIA_PRO
  );
  const serviceChanged = writeIfChanged(
    path.join(kotlinDir, 'MediaPlaybackService.kt'),
    MEDIA_PLAYBACK_SERVICE_KT
  );
  const bridgeChanged = writeIfChanged(
    path.join(kotlinDir, 'SiddtifyMediaBridge.kt'),
    SIDDTIFY_MEDIA_BRIDGE_KT
  );
  const activityChanged = writeIfChanged(
    path.join(kotlinDir, 'MainActivity.kt'),
    MAIN_ACTIVITY_KT
  );

  return {
    gradlePath,
    gradleChanged,
    proguardChanged,
    serviceChanged,
    bridgeChanged,
    activityChanged
  };
}

function parseArgs(argv) {
  let androidDir = DEFAULT_ANDROID_DIR;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === '--android-dir' && argv[i + 1]) {
      androidDir = argv[i + 1];
      i += 1;
    }
  }
  return { androidDir };
}

function main() {
  const { androidDir } = parseArgs(process.argv.slice(2));
  try {
    const result = patchAndroidMediaProject(androidDir);
    const changes = [
      result.gradleChanged && 'build.gradle.kts',
      result.proguardChanged && 'proguard-media.pro',
      result.serviceChanged && 'MediaPlaybackService.kt',
      result.bridgeChanged && 'SiddtifyMediaBridge.kt',
      result.activityChanged && 'MainActivity.kt'
    ].filter(Boolean);

    if (changes.length > 0) {
      console.log(`Patched Android media integration (${changes.join(', ')})`);
    } else {
      console.log('Android media integration already up to date');
    }
  } catch (error) {
    console.error(error?.message || error);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
