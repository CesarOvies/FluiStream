package com.cesarovies.fluistream

import android.content.Context
import android.graphics.Rect
import android.net.Uri
import android.opengl.GLES20
import android.os.Handler
import android.os.Looper
import android.view.View
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import androidx.annotation.OptIn
import androidx.core.content.ContextCompat
import androidx.media3.common.C
import androidx.media3.common.Effect
import androidx.media3.common.MediaItem
import androidx.media3.common.MimeTypes
import androidx.media3.common.PlaybackException
import androidx.media3.common.Player
import androidx.media3.common.VideoFrameProcessingException
import androidx.media3.common.VideoSize
import androidx.media3.common.util.GlProgram
import androidx.media3.common.util.GlUtil
import androidx.media3.common.util.Size
import androidx.media3.common.util.UnstableApi
import androidx.media3.datasource.DefaultHttpDataSource
import androidx.media3.effect.BaseGlShaderProgram
import androidx.media3.effect.DefaultVideoFrameProcessor
import androidx.media3.effect.GlEffect
import androidx.media3.effect.GlShaderProgram
import androidx.media3.exoplayer.DefaultRenderersFactory
import androidx.media3.exoplayer.ExoPlayer
import androidx.media3.exoplayer.Renderer
import androidx.media3.exoplayer.analytics.AnalyticsListener
import androidx.media3.exoplayer.mediacodec.MediaCodecSelector
import androidx.media3.exoplayer.source.DefaultMediaSourceFactory
import androidx.media3.exoplayer.video.CompositingVideoSinkProvider
import androidx.media3.exoplayer.video.MediaCodecVideoRenderer
import androidx.media3.exoplayer.video.VideoRendererEventListener
import androidx.media3.extractor.DefaultExtractorsFactory
import androidx.media3.extractor.ts.DefaultTsPayloadReaderFactory
import androidx.media3.ui.AspectRatioFrameLayout
import androidx.media3.ui.PlayerView

/**
 * Manages native AndroidX Media3 (ExoPlayer) playback for HLS, DASH, and MPEG-TS/progressive IPTV streams.
 */
@OptIn(UnstableApi::class)
class VideoPlayerManager(
    private val context: Context,
    private val overlayContainer: FrameLayout,
    private val playerView: PlayerView,
    private val topHud: LinearLayout,
    private val titleText: TextView,
    private val errorText: TextView,
    private val aspectButton: Button,
    private val closeButton: Button,
    private val onOpened: () -> Unit = {},
    private val onClosed: () -> Unit,
    private val onFullscreenChanged: (Boolean) -> Unit = {},
    private val boostButton: Button? = null,
    private val onImageBoostChanged: (String) -> Unit = {},
    private val skyLiveEpgOverlay: SkyLiveEpgOverlay? = null,
    private val onTimeUpdate: (Double, Double, Double, Boolean) -> Unit = { _, _, _, _ -> }
) {

    private var exoPlayer: ExoPlayer? = null
    private var currentAspectRatio: String = "auto"
    private var currentImageBoost: String = "off"
    private var forceColorTransfersForHdr: Boolean = false
    private var boostStutterStrikes: Int = 0
    private var naturalVideoAspectRatio: Float = 0f
    private val pendingFallbackUrls = ArrayDeque<String>()
    private var hasExplicitFallbackUrls: Boolean = false
    private var currentPlayTitle: String = ""
    private var currentPlayItemType: String = "live"
    private var currentPlayStreamMode: String = "auto"
    private var currentPlayUrl: String = ""
    private var isPlayingStream: Boolean = false
    private var isFullscreenMode: Boolean = false
    private val lastBounds: Rect = Rect(0, 0, 0, 0)
    private var lastLayoutVisible: Boolean = true
    private val mainHandler = Handler(Looper.getMainLooper())
    private var autoReconnectEnabled: Boolean = true
    private var autoReconnectMaxRetries: Int = 0
    private var reconnectAttempts: Int = 0
    private var playbackGeneration: Long = 0L
    private var pendingReconnectRunnable: Runnable? = null
    private var allCandidateUrls: List<String> = emptyList()
    private var lastVodResumePositionMs: Long = 0L
    private var pendingStartPositionMs: Long = 0L
    private var progressReportRunnable: Runnable? = null
    private val reconnectBackoffMs = longArrayOf(2_000L, 3_000L, 5_000L, 8_000L, 10_000L)

    private val aspectCycle = listOf("auto", "16:9", "4:3", "fill")
    private val boostCycle = listOf("off", "hd_plus", "ultra_2k")

    init {
        boostButton?.setOnClickListener {
            cycleImageBoost()
        }
        updateBoostButtonText(currentImageBoost)

        aspectButton.setOnClickListener {
            cycleAspectRatio()
        }

        closeButton.setOnClickListener {
            if (isFullscreenMode) {
                setFullscreen(false)
            } else {
                stop()
            }
        }

        playerView.setFullscreenButtonClickListener {
            if (isFullscreenMode) {
                setFullscreen(false)
            } else {
                setFullscreen(true)
            }
        }

        playerView.setControllerVisibilityListener(
            PlayerView.ControllerVisibilityListener { visibility ->
                topHud.visibility = if (isFullscreenMode && !isLiveStream()) visibility else View.GONE
            }
        )
        updateInteractionMode()
    }

    fun isOverlayVisible(): Boolean = overlayContainer.visibility == View.VISIBLE

    fun isFullscreen(): Boolean = isFullscreenMode && isPlayingStream

    fun isLiveStream(): Boolean = isPlayingStream && currentPlayItemType.equals("live", ignoreCase = true)

    fun setPendingFallbackUrls(urls: List<String>) {
        pendingFallbackUrls.clear()
        urls.asSequence()
            .map { it.trim() }
            .filter { it.isNotEmpty() }
            .distinct()
            .forEach { pendingFallbackUrls.addLast(it) }
        hasExplicitFallbackUrls = true
    }

    fun setAutoReconnectConfig(enabled: Boolean, maxRetries: Int) {
        autoReconnectEnabled = enabled
        autoReconnectMaxRetries = maxRetries.coerceIn(0, 999)
        if (!autoReconnectEnabled) {
            cancelPendingReconnect()
        }
    }

    private fun cancelPendingReconnect() {
        pendingReconnectRunnable?.let { mainHandler.removeCallbacks(it) }
        pendingReconnectRunnable = null
    }

    fun setPendingStartPositionMs(positionMs: Long) {
        pendingStartPositionMs = positionMs.coerceAtLeast(0L)
    }

    private fun stopProgressReporting() {
        progressReportRunnable?.let { mainHandler.removeCallbacks(it) }
        progressReportRunnable = null
    }

    private fun emitVodProgressSnapshot(forceEnded: Boolean = false) {
        if (!isPlayingStream || isLiveStream()) return
        val player = exoPlayer ?: return
        val durMs = player.duration
        if (durMs == C.TIME_UNSET || durMs <= 0L) return
        val posMs = if (forceEnded) durMs else player.currentPosition.coerceIn(0L, durMs)
        lastVodResumePositionMs = posMs
        val curSec = posMs / 1000.0
        val durSec = durMs / 1000.0
        val ratio = (curSec / durSec).coerceIn(0.0, 1.0)
        onTimeUpdate(curSec, durSec, ratio, player.isCurrentMediaItemSeekable)
    }

    private fun startProgressReporting() {
        stopProgressReporting()
        if (isLiveStream()) return
        val runnable = object : Runnable {
            override fun run() {
                if (!isPlayingStream || isLiveStream()) {
                    progressReportRunnable = null
                    return
                }
                emitVodProgressSnapshot()
                mainHandler.postDelayed(this, 1_000L)
            }
        }
        progressReportRunnable = runnable
        mainHandler.postDelayed(runnable, 1_000L)
    }

    fun play(url: String, title: String, itemType: String, streamMode: String) {
        cancelPendingReconnect()
        stopProgressReporting()
        playbackGeneration++
        reconnectAttempts = 0
        boostStutterStrikes = 0
        val preserveFullscreen = isFullscreenMode && isPlayingStream && itemType.equals("live", ignoreCase = true)
        val initialStartPosMs = if (itemType.equals("live", ignoreCase = true)) 0L else pendingStartPositionMs
        pendingStartPositionMs = 0L
        lastVodResumePositionMs = initialStartPosMs
        ensurePlayer()
        currentPlayTitle = title
        currentPlayItemType = itemType
        currentPlayStreamMode = streamMode
        isPlayingStream = true
        if (!preserveFullscreen) {
            isFullscreenMode = false
        }

        if (!hasExplicitFallbackUrls) {
            pendingFallbackUrls.clear()
        }
        hasExplicitFallbackUrls = false

        val normalizedCandidates = pendingFallbackUrls
            .filter { it != url }
            .distinct()
        pendingFallbackUrls.clear()
        normalizedCandidates.forEach { pendingFallbackUrls.addLast(it) }

        if (pendingFallbackUrls.isEmpty()) {
            buildDefaultFallbackUrls(url, itemType, streamMode)
                .filter { it.isNotEmpty() && it != url }
                .distinct()
                .forEach { pendingFallbackUrls.addLast(it) }
        }
        allCandidateUrls = listOf(url) + pendingFallbackUrls.toList()

        titleText.text = title.ifBlank { context.getString(R.string.app_name) }
        errorText.visibility = View.GONE
        updateInteractionMode()
        applyOverlayLayout()
        if (preserveFullscreen) {
            if (isLiveStream()) {
                playerView.hideController()
                topHud.visibility = View.GONE
                skyLiveEpgOverlay?.show()
            } else {
                playerView.showController()
            }
        }
        onOpened()

        startPlaybackUrl(url, resumePositionMs = initialStartPosMs)
        if (!isLiveStream()) {
            startProgressReporting()
        }

        applyAspectRatio(currentAspectRatio)
    }

    fun setImageBoost(mode: String) {
        val normalized = when (mode.trim().lowercase()) {
            "hd_plus" -> "hd_plus"
            "ultra_2k" -> "ultra_2k"
            else -> "off"
        }
        val modeChanged = normalized != currentImageBoost
        currentImageBoost = normalized
        boostStutterStrikes = 0
        if (modeChanged) {
            forceColorTransfersForHdr = false
        }
        updateBoostButtonText(normalized)

        val player = exoPlayer ?: return
        if (!modeChanged) return

        if (isPlayingStream && currentPlayUrl.isNotEmpty()) {
            restartPlaybackWithCurrentBoost(player, currentPlayUrl)
        } else {
            // Drop idle player so the next play() initializes VideoSink cleanly for the new mode.
            release()
        }
    }

    fun updateLayout(x: Int, y: Int, width: Int, height: Int, visible: Boolean) {
        lastLayoutVisible = visible
        if (!isFullscreenMode && width > 0 && height > 0) {
            lastBounds.set(x, y, x + width, y + height)
        }
        applyOverlayLayout()
    }

    fun setFullscreen(fullscreen: Boolean) {
        if (!isPlayingStream && fullscreen) return
        if (isFullscreenMode == fullscreen) {
            applyOverlayLayout()
            return
        }
        isFullscreenMode = fullscreen
        updateInteractionMode()
        applyOverlayLayout()
        applyAspectRatio(currentAspectRatio)
        if (isFullscreenMode) {
            if (isLiveStream()) {
                topHud.visibility = View.GONE
                playerView.hideController()
                skyLiveEpgOverlay?.show()
            } else {
                skyLiveEpgOverlay?.hide()
                topHud.visibility = View.VISIBLE
                playerView.showController()
            }
            playerView.requestFocus()
        } else {
            playerView.hideController()
            topHud.visibility = View.GONE
            skyLiveEpgOverlay?.hide()
        }
        onFullscreenChanged(isFullscreenMode)
    }

    fun toggleFullscreen() {
        setFullscreen(!isFullscreenMode)
    }

    fun stop() {
        val wasActive = isPlayingStream || isOverlayVisible()
        val wasFullscreen = isFullscreenMode
        if (isPlayingStream && !isLiveStream()) {
            emitVodProgressSnapshot()
        }
        stopProgressReporting()
        cancelPendingReconnect()
        playbackGeneration++
        reconnectAttempts = 0
        boostStutterStrikes = 0
        allCandidateUrls = emptyList()
        lastVodResumePositionMs = 0L
        pendingStartPositionMs = 0L
        isPlayingStream = false
        isFullscreenMode = false
        currentPlayUrl = ""
        pendingFallbackUrls.clear()
        hasExplicitFallbackUrls = false
        exoPlayer?.let { player ->
            player.playWhenReady = false
            player.stop()
            player.clearMediaItems()
        }
        errorText.visibility = View.GONE
        skyLiveEpgOverlay?.clear()
        updateInteractionMode()
        overlayContainer.visibility = View.GONE
        if (wasFullscreen) {
            onFullscreenChanged(false)
        }
        if (wasActive) {
            onClosed()
        }
    }

    private fun updateInteractionMode() {
        if (isFullscreenMode) {
            if (isLiveStream()) {
                playerView.useController = false
                playerView.hideController()
                topHud.visibility = View.GONE
                overlayContainer.isClickable = false
                overlayContainer.setOnClickListener(null)
                overlayContainer.isFocusable = false
                playerView.isFocusable = true
                playerView.isClickable = true
                playerView.setOnClickListener {
                    if (isFullscreenMode && isLiveStream()) {
                        skyLiveEpgOverlay?.toggleOrWake()
                    }
                }
            } else {
                skyLiveEpgOverlay?.hide()
                playerView.useController = true
                playerView.isClickable = false
                playerView.setOnClickListener(null)
                overlayContainer.isClickable = false
                overlayContainer.setOnClickListener(null)
                overlayContainer.isFocusable = false
                playerView.isFocusable = true
                topHud.visibility = View.VISIBLE
            }
        } else {
            skyLiveEpgOverlay?.hide()
            playerView.useController = false
            playerView.hideController()
            topHud.visibility = View.GONE
            overlayContainer.isFocusable = false
            playerView.isFocusable = false
            val enterFullscreenOnTap = View.OnClickListener {
                if (!isFullscreenMode && isPlayingStream) {
                    setFullscreen(true)
                }
            }
            playerView.isClickable = true
            playerView.setOnClickListener(enterFullscreenOnTap)
            overlayContainer.isClickable = true
            overlayContainer.setOnClickListener(enterFullscreenOnTap)
        }
    }

    private fun applyOverlayLayout() {
        if (!isPlayingStream) {
            if (overlayContainer.visibility != View.GONE) {
                overlayContainer.visibility = View.GONE
            }
            return
        }

        if (isFullscreenMode) {
            val lp = (overlayContainer.layoutParams as? FrameLayout.LayoutParams)
                ?: FrameLayout.LayoutParams(
                    FrameLayout.LayoutParams.MATCH_PARENT,
                    FrameLayout.LayoutParams.MATCH_PARENT
                )
            if (lp.width != FrameLayout.LayoutParams.MATCH_PARENT ||
                lp.height != FrameLayout.LayoutParams.MATCH_PARENT ||
                lp.leftMargin != 0 ||
                lp.topMargin != 0
            ) {
                lp.width = FrameLayout.LayoutParams.MATCH_PARENT
                lp.height = FrameLayout.LayoutParams.MATCH_PARENT
                lp.setMargins(0, 0, 0, 0)
                overlayContainer.layoutParams = lp
            }
            if (overlayContainer.visibility != View.VISIBLE) {
                overlayContainer.visibility = View.VISIBLE
            }
            overlayContainer.requestLayout()
            playerView.requestLayout()
            return
        }

        val w = lastBounds.width()
        val h = lastBounds.height()
        if (!lastLayoutVisible || w <= 0 || h <= 0) {
            if (overlayContainer.visibility != View.GONE) {
                overlayContainer.visibility = View.GONE
            }
            return
        }

        val lp = (overlayContainer.layoutParams as? FrameLayout.LayoutParams)
            ?: FrameLayout.LayoutParams(w, h)
        if (lp.width != w || lp.height != h || lp.leftMargin != lastBounds.left || lp.topMargin != lastBounds.top) {
            lp.width = w
            lp.height = h
            lp.setMargins(lastBounds.left, lastBounds.top, 0, 0)
            overlayContainer.layoutParams = lp
        }
        if (overlayContainer.visibility != View.VISIBLE) {
            overlayContainer.visibility = View.VISIBLE
        }
        overlayContainer.requestLayout()
        playerView.requestLayout()
    }

    fun togglePlayPause() {
        val player = exoPlayer ?: return
        if (player.isPlaying) {
            player.pause()
        } else {
            player.play()
        }
        if (isLiveStream()) {
            skyLiveEpgOverlay?.show()
        } else {
            playerView.showController()
        }
    }

    fun setLiveEpgOverlayData(json: String) {
        skyLiveEpgOverlay?.updateData(json)
    }

    fun stepLiveEpgProgram(delta: Int): Boolean {
        return skyLiveEpgOverlay?.stepProgram(delta) ?: false
    }

    fun jumpLiveEpgHours(hours: Int): Boolean {
        return skyLiveEpgOverlay?.jumpHours(hours) ?: false
    }

    fun jumpLiveEpgToNow(): Boolean {
        return skyLiveEpgOverlay?.jumpToNow() ?: false
    }

    fun toggleLiveEpgOverlay() {
        skyLiveEpgOverlay?.toggleOrWake()
    }

    fun isLiveEpgOverlayVisible(): Boolean {
        return skyLiveEpgOverlay?.isVisible() ?: false
    }

    fun cycleAspectRatio() {
        val nextIdx = (aspectCycle.indexOf(currentAspectRatio) + 1) % aspectCycle.size
        setAspectRatio(aspectCycle[nextIdx])
    }

    fun cycleImageBoost() {
        val currentIdx = boostCycle.indexOf(currentImageBoost).let { if (it >= 0) it else 0 }
        val nextMode = boostCycle[(currentIdx + 1) % boostCycle.size]
        setImageBoost(nextMode)
        onImageBoostChanged(currentImageBoost)
    }

    fun setAspectRatio(ratio: String) {
        currentAspectRatio = ratio
        applyAspectRatio(ratio)
        aspectButton.text = when (ratio) {
            "16:9" -> context.getString(R.string.player_aspect_16_9)
            "4:3" -> context.getString(R.string.player_aspect_4_3)
            "fill" -> context.getString(R.string.player_aspect_fill)
            else -> context.getString(R.string.player_aspect_auto)
        }
    }

    fun showController() {
        playerView.showController()
    }

    fun isControllerFullyVisible(): Boolean = playerView.isControllerFullyVisible

    fun onPause() {
        if (isPlayingStream && !isLiveStream()) {
            emitVodProgressSnapshot()
        }
        stopProgressReporting()
        cancelPendingReconnect()
        playbackGeneration++
        exoPlayer?.pause()
    }

    fun release() {
        stopProgressReporting()
        cancelPendingReconnect()
        playbackGeneration++
        reconnectAttempts = 0
        boostStutterStrikes = 0
        allCandidateUrls = emptyList()
        lastVodResumePositionMs = 0L
        pendingStartPositionMs = 0L
        skyLiveEpgOverlay?.clear()
        playerView.player = null
        exoPlayer?.release()
        exoPlayer = null
    }

    private fun ensurePlayer() {
        if (exoPlayer != null) return

        val appVersion = BuildConfig.VERSION_NAME
        val iptvUserAgent = "IPTVSmartersPro/3.1.5 (Linux;Android 11) VLC/3.0.20"
        val httpDataSourceFactory = DefaultHttpDataSource.Factory()
            .setUserAgent(iptvUserAgent)
            .setDefaultRequestProperties(
                mapOf(
                    "User-Agent" to iptvUserAgent,
                    "Accept" to "*/*"
                )
            )
            .setAllowCrossProtocolRedirects(true)
            .setConnectTimeoutMs(25_000)
            .setReadTimeoutMs(25_000)

        val extractorsFactory = DefaultExtractorsFactory()
            .setTsExtractorFlags(
                DefaultTsPayloadReaderFactory.FLAG_ALLOW_NON_IDR_KEYFRAMES or
                    DefaultTsPayloadReaderFactory.FLAG_DETECT_ACCESS_UNITS
            )

        val mediaSourceFactory = DefaultMediaSourceFactory(context, extractorsFactory)
            .setDataSourceFactory(httpDataSourceFactory)

        val renderersFactory = object : DefaultRenderersFactory(context) {
            override fun buildVideoRenderers(
                context: Context,
                extensionRendererMode: Int,
                mediaCodecSelector: MediaCodecSelector,
                enableDecoderFallback: Boolean,
                eventHandler: Handler,
                eventListener: VideoRendererEventListener,
                allowedVideoJoiningTimeMs: Long,
                out: ArrayList<Renderer>
            ) {
                if (currentImageBoost == "off") {
                    super.buildVideoRenderers(
                        context,
                        extensionRendererMode,
                        mediaCodecSelector,
                        enableDecoderFallback,
                        eventHandler,
                        eventListener,
                        allowedVideoJoiningTimeMs,
                        out
                    )
                    return
                }
                val frameProcessorFactory = DefaultVideoFrameProcessor.Factory.Builder()
                    .setEnableColorTransfers(forceColorTransfersForHdr)
                    .build()
                val videoSinkProvider = CompositingVideoSinkProvider.Builder(context)
                    .setVideoFrameProcessorFactory(frameProcessorFactory)
                    .build()
                out.add(
                    MediaCodecVideoRenderer(
                        context,
                        getCodecAdapterFactory(),
                        mediaCodecSelector,
                        allowedVideoJoiningTimeMs,
                        enableDecoderFallback,
                        eventHandler,
                        eventListener,
                        20,
                        30f,
                        videoSinkProvider
                    )
                )
            }
        }.setEnableDecoderFallback(true)

        val player = ExoPlayer.Builder(context)
            .setRenderersFactory(renderersFactory)
            .setMediaSourceFactory(mediaSourceFactory)
            .build()

        player.addListener(object : Player.Listener {
            override fun onPlayerError(error: PlaybackException) {
                android.util.Log.e(
                    "VideoPlayerManager",
                    "PlaybackException (code=${error.errorCode}): ${error.message}",
                    error
                )
                if (currentImageBoost != "off" &&
                    !forceColorTransfersForHdr &&
                    error.errorCode == PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSOR_INIT_FAILED
                ) {
                    android.util.Log.w(
                        "VideoPlayerManager",
                        "Video frame processor init failed with gamma path; retrying with enableColorTransfers=true",
                        error
                    )
                    forceColorTransfersForHdr = true
                    errorText.visibility = View.GONE
                    val retryUrl = currentPlayUrl
                    if (isPlayingStream && retryUrl.isNotEmpty()) {
                        playerView.post {
                            if (isPlayingStream && currentPlayUrl == retryUrl && exoPlayer === player) {
                                restartPlaybackWithCurrentBoost(player, retryUrl)
                            }
                        }
                        return
                    }
                }
                if (currentImageBoost != "off" &&
                    (error.errorCode == PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSOR_INIT_FAILED ||
                        error.errorCode == PlaybackException.ERROR_CODE_VIDEO_FRAME_PROCESSING_FAILED)
                ) {
                    android.util.Log.w(
                        "VideoPlayerManager",
                        "Video frame processor error (${error.errorCode}); falling back to boost=off",
                        error
                    )
                    forceColorTransfersForHdr = false
                    currentImageBoost = "off"
                    applyImageBoostEffects(player, "off")
                    updateBoostButtonText("off")
                    onImageBoostChanged("off")
                    errorText.visibility = View.GONE
                    val fallbackUrl = currentPlayUrl
                    if (isPlayingStream && fallbackUrl.isNotEmpty()) {
                        playerView.post {
                            if (isPlayingStream && currentPlayUrl == fallbackUrl && exoPlayer === player) {
                                restartPlaybackWithCurrentBoost(player, fallbackUrl)
                            }
                        }
                        return
                    }
                }
                if (!isLiveStream()) {
                    val pos = (exoPlayer?.currentPosition ?: 0L).coerceAtLeast(0L)
                    if (pos > 0L) {
                        lastVodResumePositionMs = pos
                    }
                }
                if (pendingFallbackUrls.isNotEmpty()) {
                    val nextUrl = pendingFallbackUrls.removeFirst()
                    errorText.visibility = View.GONE
                    startPlaybackUrl(nextUrl)
                    return
                }
                if (scheduleReconnectIfAllowed()) {
                    return
                }
                errorText.setTextColor(ContextCompat.getColor(context, R.color.gh_error))
                errorText.text = if (autoReconnectEnabled && autoReconnectMaxRetries > 0 && reconnectAttempts >= autoReconnectMaxRetries) {
                    context.getString(R.string.player_error_retries_exhausted, reconnectAttempts)
                } else {
                    when (error.errorCode) {
                        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_FAILED,
                        PlaybackException.ERROR_CODE_IO_NETWORK_CONNECTION_TIMEOUT,
                        PlaybackException.ERROR_CODE_IO_BAD_HTTP_STATUS -> {
                            context.getString(R.string.player_error_network)
                        }
                        else -> context.getString(R.string.player_error_playback)
                    }
                }
                errorText.visibility = View.VISIBLE
            }

            override fun onPlaybackStateChanged(playbackState: Int) {
                if (playbackState == Player.STATE_READY) {
                    errorText.visibility = View.GONE
                } else if (playbackState == Player.STATE_ENDED && isPlayingStream) {
                    if (isLiveStream()) {
                        if (!scheduleReconnectIfAllowed()) {
                            errorText.setTextColor(ContextCompat.getColor(context, R.color.gh_error))
                            errorText.text = context.getString(R.string.player_error_network)
                            errorText.visibility = View.VISIBLE
                        }
                    } else {
                        emitVodProgressSnapshot(forceEnded = true)
                        stopProgressReporting()
                    }
                }
            }

            override fun onIsPlayingChanged(isPlaying: Boolean) {
                if (isPlaying) {
                    cancelPendingReconnect()
                    reconnectAttempts = 0
                    errorText.visibility = View.GONE
                }
            }

            override fun onVideoSizeChanged(videoSize: VideoSize) {
                if (videoSize.width > 0 && videoSize.height > 0) {
                    naturalVideoAspectRatio =
                        (videoSize.width * videoSize.pixelWidthHeightRatio) / videoSize.height.toFloat()
                    if (currentAspectRatio == "auto") {
                        applyAspectRatio("auto")
                    }
                }
            }
        })

        player.addAnalyticsListener(object : AnalyticsListener {
            override fun onDroppedVideoFrames(
                eventTime: AnalyticsListener.EventTime,
                droppedFrames: Int,
                elapsedMs: Long
            ) {
                if (currentImageBoost == "off" || !isPlayingStream || exoPlayer !== player) return
                if (droppedFrames >= 20 && elapsedMs in 1L..4000L) {
                    boostStutterStrikes += 1
                } else if (elapsedMs > 4000L) {
                    boostStutterStrikes = (boostStutterStrikes - 1).coerceAtLeast(0)
                }
                if (boostStutterStrikes >= 2) {
                    android.util.Log.w(
                        "VideoPlayerManager",
                        "Sustained dropped video frames ($droppedFrames in ${elapsedMs}ms) with boost=$currentImageBoost; falling back to boost=off"
                    )
                    boostStutterStrikes = 0
                    forceColorTransfersForHdr = false
                    currentImageBoost = "off"
                    applyImageBoostEffects(player, "off")
                    updateBoostButtonText("off")
                    onImageBoostChanged("off")
                    val fallbackUrl = currentPlayUrl
                    if (isPlayingStream && fallbackUrl.isNotEmpty()) {
                        playerView.post {
                            if (isPlayingStream && currentPlayUrl == fallbackUrl && exoPlayer === player) {
                                restartPlaybackWithCurrentBoost(player, fallbackUrl)
                            }
                        }
                    }
                }
            }
        })

        if (currentImageBoost != "off") {
            applyImageBoostEffects(player, currentImageBoost)
        }

        exoPlayer = player
        playerView.player = player
    }

    private fun updateBoostButtonText(mode: String) {
        boostButton?.text = when (mode) {
            "hd_plus" -> context.getString(R.string.player_boost_hd_plus)
            "ultra_2k" -> context.getString(R.string.player_boost_ultra_2k)
            else -> context.getString(R.string.player_boost_off)
        }
    }

    private fun applyImageBoostEffects(player: ExoPlayer, mode: String) {
        val effects: List<Effect> = when (mode) {
            "hd_plus" -> listOf(
                CasSharpenGlEffect(sharpness = 0.55f, detailGain = 0.32f, deblock = 0.20f)
            )
            "ultra_2k" -> listOf(
                CasSharpenGlEffect(sharpness = 0.88f, detailGain = 0.54f, deblock = 0.30f)
            )
            else -> emptyList()
        }
        runCatching {
            player.setVideoEffects(effects)
        }.onFailure { err ->
            android.util.Log.w("VideoPlayerManager", "Failed to apply video effects ($mode)", err)
        }
    }

    private fun restartPlaybackWithCurrentBoost(player: ExoPlayer, url: String) {
        val hadBoostFocus = boostButton?.hasFocus() == true
        val shouldPlay = player.playWhenReady
        val resumePos = if (!player.isCurrentMediaItemLive && player.isCurrentMediaItemSeekable) {
            player.currentPosition.coerceAtLeast(0L)
        } else {
            0L
        }
        errorText.visibility = View.GONE
        // Recreate ExoPlayer so MediaCodecVideoRenderer cleanly binds or detaches VideoSink before prepare().
        release()
        ensurePlayer()
        startPlaybackUrl(url, resumePositionMs = resumePos, autoPlay = shouldPlay)
        applyAspectRatio(currentAspectRatio)
        if (isFullscreenMode) {
            if (isLiveStream()) {
                skyLiveEpgOverlay?.show()
            } else {
                playerView.showController()
                if (hadBoostFocus) {
                    boostButton?.requestFocus()
                }
            }
        }
    }

    private fun applyAspectRatio(ratio: String) {
        val contentFrame = playerView.findViewById<AspectRatioFrameLayout>(
            androidx.media3.ui.R.id.exo_content_frame
        )

        when (ratio) {
            "fill" -> {
                playerView.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FILL
            }
            "16:9" -> {
                playerView.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                contentFrame?.setAspectRatio(16f / 9f)
            }
            "4:3" -> {
                playerView.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                contentFrame?.setAspectRatio(4f / 3f)
            }
            else -> {
                playerView.resizeMode = AspectRatioFrameLayout.RESIZE_MODE_FIT
                if (naturalVideoAspectRatio > 0f) {
                    contentFrame?.setAspectRatio(naturalVideoAspectRatio)
                }
            }
        }
    }

    private fun scheduleReconnectIfAllowed(): Boolean {
        if (!isPlayingStream || !autoReconnectEnabled || allCandidateUrls.isEmpty()) return false
        if (autoReconnectMaxRetries > 0 && reconnectAttempts >= autoReconnectMaxRetries) return false

        cancelPendingReconnect()
        reconnectAttempts += 1
        val delayMs = reconnectBackoffMs[(reconnectAttempts - 1).coerceAtMost(reconnectBackoffMs.lastIndex)]
        val generation = playbackGeneration

        errorText.setTextColor(ContextCompat.getColor(context, R.color.accent_amber))
        errorText.text = if (autoReconnectMaxRetries > 0) {
            context.getString(R.string.player_reconnecting, reconnectAttempts, autoReconnectMaxRetries)
        } else {
            context.getString(R.string.player_reconnecting_infinite, reconnectAttempts)
        }
        errorText.visibility = View.VISIBLE

        val runnable = Runnable {
            pendingReconnectRunnable = null
            if (!isPlayingStream || generation != playbackGeneration || allCandidateUrls.isEmpty()) return@Runnable
            pendingFallbackUrls.clear()
            allCandidateUrls.drop(1).forEach { pendingFallbackUrls.addLast(it) }
            ensurePlayer()
            val resumePos = if (isLiveStream()) 0L else lastVodResumePositionMs
            startPlaybackUrl(allCandidateUrls.first(), resumePositionMs = resumePos, autoPlay = true)
            applyAspectRatio(currentAspectRatio)
        }
        pendingReconnectRunnable = runnable
        mainHandler.postDelayed(runnable, delayMs)
        return true
    }

    private fun startPlaybackUrl(
        url: String,
        resumePositionMs: Long = 0L,
        autoPlay: Boolean = true
    ) {
        currentPlayUrl = url
        val player = exoPlayer ?: return
        val mediaItemBuilder = MediaItem.Builder().setUri(Uri.parse(url))
        detectMimeType(url, currentPlayItemType, currentPlayStreamMode)?.let { mime ->
            mediaItemBuilder.setMimeType(mime)
        }
        if (isLiveStream()) {
            mediaItemBuilder.setLiveConfiguration(
                MediaItem.LiveConfiguration.Builder()
                    .setMinPlaybackSpeed(1.0f)
                    .setMaxPlaybackSpeed(1.0f)
                    .build()
            )
        }

        player.stop()
        player.clearMediaItems()
        player.setMediaItem(mediaItemBuilder.build())
        if (resumePositionMs > 0L) {
            player.seekTo(resumePositionMs)
        }
        player.prepare()
        player.playWhenReady = autoPlay
    }

    private fun buildDefaultFallbackUrls(url: String, itemType: String, streamMode: String): List<String> {
        if (streamMode == "direct") return emptyList()
        val uri = runCatching { Uri.parse(url) }.getOrNull() ?: return emptyList()
        val path = uri.path.orEmpty()
        val lowerPath = path.lowercase()
        if (lowerPath.endsWith(".mp4") || lowerPath.endsWith(".mkv") || lowerPath.endsWith(".avi") || lowerPath.endsWith(".webm")) {
            return emptyList()
        }

        val fallbacks = mutableListOf<String>()
        if (itemType == "live" && lowerPath.endsWith(".m3u8")) {
            val tsPath = path.dropLast(5) + ".ts"
            fallbacks.add(uri.buildUpon().path(tsPath).build().toString())
        } else if (lowerPath.endsWith(".ts")) {
            val hlsPath = path.dropLast(3) + ".m3u8"
            fallbacks.add(uri.buildUpon().path(hlsPath).build().toString())
        }
        return fallbacks
    }

    private fun detectMimeType(url: String, itemType: String, streamMode: String): String? {
        val path = Uri.parse(url).path?.lowercase().orEmpty()
        return when {
            path.endsWith(".m3u8") || path.contains(".m3u8") -> MimeTypes.APPLICATION_M3U8
            path.endsWith(".mpd") -> MimeTypes.APPLICATION_MPD
            path.endsWith(".ts") || streamMode == "ts" -> null // Handled natively by DefaultExtractorsFactory (TsExtractor)
            streamMode == "hls" -> MimeTypes.APPLICATION_M3U8
            itemType == "live" && streamMode == "auto" -> MimeTypes.APPLICATION_M3U8
            else -> null
        }
    }
}

@OptIn(UnstableApi::class)
private data class CasSharpenGlEffect(
    private val sharpness: Float,
    private val detailGain: Float,
    private val deblock: Float
) : GlEffect {
    override fun toGlShaderProgram(context: Context, useHdr: Boolean): GlShaderProgram {
        return CasSharpenShaderProgram(useHdr, sharpness, detailGain, deblock)
    }

    override fun isNoOp(inputWidth: Int, inputHeight: Int): Boolean {
        return sharpness <= 0f && detailGain <= 0f && deblock <= 0f
    }
}

@OptIn(UnstableApi::class)
private class CasSharpenShaderProgram(
    useHdr: Boolean,
    sharpness: Float,
    detailGain: Float,
    deblock: Float
) : BaseGlShaderProgram(useHdr, 2) {

    private val glProgram: GlProgram = try {
        GlProgram(VERTEX_SHADER, FRAGMENT_SHADER).apply {
            setBufferAttribute(
                "aFramePosition",
                GlUtil.getNormalizedCoordinateBounds(),
                GlUtil.HOMOGENEOUS_COORDINATE_VECTOR_SIZE
            )
            setFloatsUniform("uTexelSize", floatArrayOf(1f / 1920f, 1f / 1080f))
            setFloatUniform("uSharpness", sharpness)
            setFloatUniform("uDetailGain", detailGain)
            setFloatUniform("uDeblock", deblock)
        }
    } catch (e: GlUtil.GlException) {
        throw VideoFrameProcessingException(e)
    }

    override fun configure(inputWidth: Int, inputHeight: Int): Size {
        val safeW = inputWidth.coerceAtLeast(1)
        val safeH = inputHeight.coerceAtLeast(1)
        glProgram.setFloatsUniform("uTexelSize", floatArrayOf(1f / safeW.toFloat(), 1f / safeH.toFloat()))
        return Size(inputWidth, inputHeight)
    }

    override fun drawFrame(inputTexId: Int, presentationTimeUs: Long) {
        try {
            glProgram.use()
            glProgram.setSamplerTexIdUniform("uTexSampler", inputTexId, 0)
            glProgram.bindAttributesAndUniforms()
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
        } catch (e: GlUtil.GlException) {
            throw VideoFrameProcessingException(e, presentationTimeUs)
        }
    }

    override fun release() {
        super.release()
        try {
            glProgram.delete()
        } catch (e: GlUtil.GlException) {
            throw VideoFrameProcessingException(e)
        }
    }

    companion object {
        private const val VERTEX_SHADER = """
#version 100
attribute vec4 aFramePosition;
varying vec2 vTexSamplingCoord;
void main() {
  gl_Position = aFramePosition;
  vTexSamplingCoord = aFramePosition.xy * 0.5 + 0.5;
}
"""

        private const val FRAGMENT_SHADER = """
#version 100
precision mediump float;

uniform sampler2D uTexSampler;
#ifdef GL_FRAGMENT_PRECISION_HIGH
uniform highp vec2 uTexelSize;
varying highp vec2 vTexSamplingCoord;
#else
uniform vec2 uTexelSize;
varying vec2 vTexSamplingCoord;
#endif
uniform float uSharpness;
uniform float uDetailGain;
uniform float uDeblock;

float luma(vec3 c) {
  return dot(c, vec3(0.2126, 0.7152, 0.0722));
}

void main() {
  vec2 uv = vTexSamplingCoord;
  vec2 dx = vec2(uTexelSize.x, 0.0);
  vec2 dy = vec2(0.0, uTexelSize.y);

  vec3 b = texture2D(uTexSampler, uv - dy).rgb;
  vec3 d = texture2D(uTexSampler, uv - dx).rgb;
  vec4 centerTex = texture2D(uTexSampler, uv);
  vec3 e = centerTex.rgb;
  vec3 f = texture2D(uTexSampler, uv + dx).rgb;
  vec3 h = texture2D(uTexSampler, uv + dy).rgb;

  float le = luma(e);
  float lb = luma(b);
  float ld = luma(d);
  float lf = luma(f);
  float lh = luma(h);

  // Fast edge-preserving linear tent deblock (no exp() transcendentals)
  float wb = max(0.0, 1.0 - abs(lb - le) * 14.0);
  float wd = max(0.0, 1.0 - abs(ld - le) * 14.0);
  float wf = max(0.0, 1.0 - abs(lf - le) * 14.0);
  float wh = max(0.0, 1.0 - abs(lh - le) * 14.0);
  float wSum = 1.0 + wb + wd + wf + wh;
  vec3 smoothBase = (e + b * wb + d * wd + f * wf + h * wh) / wSum;
  vec3 base = mix(e, smoothBase, clamp(uDeblock * 0.55, 0.0, 0.5));
  float lBase = luma(base);

  // Fast 5-tap luminance-preserving AMD FidelityFX CAS
  float minL = min(min(min(ld, lf), min(lb, lh)), lBase);
  float maxL = max(max(max(ld, lf), max(lb, lh)), lBase);

  float ampL = clamp(min(minL, max(2.0 - maxL, 0.0)) / max(maxL, 0.0001), 0.0, 1.0);
  ampL = sqrt(ampL);

  float peak = -1.0 / mix(8.5, 5.2, clamp(uSharpness, 0.0, 1.0));
  float wL = max(ampL * peak, -0.19);
  float casLuma = (lb * wL + ld * wL + lf * wL + lh * wL + lBase) / (1.0 + 4.0 * wL);

  // Anti-ringing unsharp detail gated in dark shadows
  float blurL = (lb + ld + lf + lh) * 0.25;
  float detailL = (lBase - blurL) * (uDetailGain * 0.65);
  float shadowGuard = smoothstep(0.015, 0.075, le);
  float targetLuma = clamp(lBase + ((casLuma - lBase) + detailL) * shadowGuard, minL, maxL);
  float deltaL = targetLuma - lBase;

  vec3 minRGB = min(min(min(d, f), min(b, h)), base);
  vec3 maxRGB = max(max(max(d, f), max(b, h)), base);
  vec3 color = clamp(base + vec3(deltaL), minRGB, maxRGB);

  gl_FragColor = vec4(color, centerTex.a);
}
"""
    }
}
