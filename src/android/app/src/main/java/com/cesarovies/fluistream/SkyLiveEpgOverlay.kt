package com.cesarovies.fluistream

import android.content.Context
import android.graphics.Color
import android.graphics.Typeface
import android.graphics.drawable.GradientDrawable
import android.os.Handler
import android.os.Looper
import android.text.TextUtils
import android.util.TypedValue
import android.view.Gravity
import android.view.View
import android.widget.FrameLayout
import android.widget.HorizontalScrollView
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import kotlin.math.abs
import kotlin.math.roundToInt

/**
 * Native SKY-style 3-row Live TV EPG overlay rendered directly over ExoPlayer.
 */
class SkyLiveEpgOverlay(
    private val context: Context,
    private val container: LinearLayout,
    private val onChannelStep: (Int) -> Unit = {},
    private val onExitFullscreen: () -> Unit = {},
    private val onCycleBoost: () -> Unit = {},
    private val onCycleAspect: () -> Unit = {}
) {

    private data class EpgProgram(
        val title: String,
        val desc: String,
        val category: String,
        val startMs: Long,
        val stopMs: Long,
        val formattedStart: String,
        val formattedStop: String,
        val dateLabel: String
    )

    private data class OverlayPayload(
        val channelId: String = "",
        val channelNumber: String = "",
        val channelName: String = "",
        val qualityBadge: String = "",
        val nowMs: Long = 0L,
        val currentIndex: Int = -1,
        val noEpgLabel: String = "Sem informações de programação",
        val endedLabel: String = "Encerrado",
        val nowLabel: String = "Agora",
        val navHint: String = "",
        val minus12Label: String = "-12h",
        val plus12Label: String = "+12h",
        val resetFocus: Boolean = false,
        val programs: List<EpgProgram> = emptyList()
    )

    private val mainHandler = Handler(Looper.getMainLooper())
    private val hideRunnable = Runnable { hide() }
    private val timeFormatter = SimpleDateFormat("HH:mm", Locale.getDefault())
    private val dateFormatter = SimpleDateFormat("EEE dd/MM", Locale.getDefault())

    private var payload: OverlayPayload = OverlayPayload()
    private var lastChannelId: String = ""
    private var focusedIndex: Int = -1
    private var lastAutoHideMs: Long = DEFAULT_AUTO_HIDE_MS
    private var rulerAnchorMs: Long = 0L
    private var rulerWindowMs: Long = RULER_WINDOW_MS
    private var viewsBuilt: Boolean = false

    // Cached shell views
    private lateinit var rulerDateText: TextView
    private lateinit var rulerTicksFrame: FrameLayout
    private lateinit var rulerLabelsRow: LinearLayout
    private lateinit var nowTickView: View
    private lateinit var channelNumberText: TextView
    private lateinit var channelNameText: TextView
    private lateinit var timelineScrollView: HorizontalScrollView
    private lateinit var timelineTrack: LinearLayout
    private lateinit var shortcutMinus12Text: TextView
    private lateinit var shortcutPlus12Text: TextView
    private lateinit var shortcutNowGroup: LinearLayout
    private lateinit var shortcutNowText: TextView
    private lateinit var footerTimeText: TextView
    private lateinit var footerCategoryPill: TextView
    private lateinit var footerStatusText: TextView
    private lateinit var footerSynopsisText: TextView

    private var focusedProgramView: View? = null

    private fun ensureViews() {
        if (viewsBuilt) return
        viewsBuilt = true

        container.removeAllViews()
        container.orientation = LinearLayout.VERTICAL
        container.isClickable = true
        container.isFocusable = false
        container.setPadding(dp(16), dp(36), dp(16), dp(12))
        container.background = GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            intArrayOf(
                Color.TRANSPARENT,
                Color.parseColor("#66060D1A"),
                Color.parseColor("#E6060D1A")
            )
        )

        val panel = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
            setPadding(dp(1), dp(1), dp(1), dp(1))
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(6).toFloat()
                setColor(Color.parseColor("#2EFFFFFF"))
            }
            clipToOutline = true
        }

        panel.addView(buildRulerRow())
        panel.addView(buildMainTimelineRow())
        panel.addView(buildFooterRow())
        container.addView(panel)
    }

    private fun buildRulerRow(): LinearLayout {
        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            minimumHeight = dp(32)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(32)
            )
            setBackgroundColor(Color.parseColor("#C20F172A"))
        }

        rulerDateText = TextView(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                dp(CHANNEL_CELL_WIDTH_DP),
                LinearLayout.LayoutParams.MATCH_PARENT
            )
            gravity = Gravity.CENTER_VERTICAL or Gravity.START
            setPadding(dp(12), 0, dp(8), 0)
            setTextColor(Color.parseColor("#CBD5E1"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        row.addView(rulerDateText)

        row.addView(buildVerticalDivider(Color.parseColor("#2EFFFFFF")))

        rulerTicksFrame = FrameLayout(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.MATCH_PARENT,
                1f
            )
        }

        rulerLabelsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.MATCH_PARENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        rulerTicksFrame.addView(rulerLabelsRow)

        nowTickView = View(context).apply {
            layoutParams = FrameLayout.LayoutParams(dp(4), dp(14), Gravity.BOTTOM or Gravity.START)
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(2).toFloat()
                setColor(Color.WHITE)
                setStroke(dp(1), Color.parseColor("#99FFFFFF"))
            }
            elevation = dp(4).toFloat()
            visibility = View.GONE
        }
        rulerTicksFrame.addView(nowTickView)
        rulerTicksFrame.addOnLayoutChangeListener { _, left, _, right, _, oldLeft, _, oldRight, _ ->
            if ((right - left) != (oldRight - oldLeft)) {
                positionNowTick()
            }
        }
        row.addView(rulerTicksFrame)

        val actionsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            setPadding(dp(6), 0, dp(8), 0)
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.MATCH_PARENT
            )
        }
        actionsRow.addView(
            buildRulerActionButton("\u26A1", "Boost") {
                resetAutoHide()
                onCycleBoost()
            }
        )
        actionsRow.addView(
            buildRulerActionButton("\u26F6", "Aspect") {
                resetAutoHide()
                onCycleAspect()
            }
        )
        actionsRow.addView(
            buildRulerActionButton("\u2715", "Close") {
                onExitFullscreen()
            }
        )
        row.addView(actionsRow)

        return row
    }

    private fun buildRulerActionButton(symbol: String, description: String, onClick: () -> Unit): TextView {
        return TextView(context).apply {
            text = symbol
            contentDescription = description
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#E2E8F0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            setTypeface(null, Typeface.BOLD)
            isClickable = true
            isFocusable = true
            layoutParams = LinearLayout.LayoutParams(dp(30), dp(22)).apply {
                marginStart = dp(4)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(4).toFloat()
                setColor(Color.parseColor("#33FFFFFF"))
                setStroke(dp(1), Color.parseColor("#3DFFFFFF"))
            }
            setOnClickListener { onClick() }
        }
    }

    private fun buildMainTimelineRow(): LinearLayout {
        val wrapper = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        wrapper.addView(buildHorizontalDivider(Color.parseColor("#2EFFFFFF")))

        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(58)
            )
        }

        val channelCell = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                dp(CHANNEL_CELL_WIDTH_DP),
                LinearLayout.LayoutParams.MATCH_PARENT
            )
            setPadding(dp(12), dp(6), dp(6), dp(6))
            background = GradientDrawable(
                GradientDrawable.Orientation.TOP_BOTTOM,
                intArrayOf(
                    Color.parseColor("#B8404E66"),
                    Color.parseColor("#E61E293B")
                )
            )
        }

        val channelInfoCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.MATCH_PARENT,
                1f
            )
        }

        channelNumberText = TextView(context).apply {
            setTextColor(Color.parseColor("#F8FAFC"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 15f)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        channelNameText = TextView(context).apply {
            setTextColor(Color.parseColor("#E2E8F0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
        }
        channelInfoCol.addView(channelNumberText)
        channelInfoCol.addView(channelNameText)
        channelCell.addView(channelInfoCol)

        val stepButtonsCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            gravity = Gravity.CENTER
            layoutParams = LinearLayout.LayoutParams(
                dp(26),
                LinearLayout.LayoutParams.MATCH_PARENT
            )
        }
        stepButtonsCol.addView(buildStepButton("\u25B2", "Previous channel") {
            resetAutoHide()
            onChannelStep(-1)
        })
        stepButtonsCol.addView(buildStepButton("\u25BC", "Next channel") {
            resetAutoHide()
            onChannelStep(1)
        })
        channelCell.addView(stepButtonsCol)

        row.addView(channelCell)
        row.addView(buildVerticalDivider(Color.parseColor("#3DFFFFFF")))

        timelineScrollView = HorizontalScrollView(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.MATCH_PARENT,
                1f
            )
            isHorizontalScrollBarEnabled = false
            overScrollMode = View.OVER_SCROLL_NEVER
            isFillViewport = true
            setBackgroundColor(Color.parseColor("#D10F172A"))
        }

        timelineTrack = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = FrameLayout.LayoutParams(
                FrameLayout.LayoutParams.WRAP_CONTENT,
                FrameLayout.LayoutParams.MATCH_PARENT
            )
        }
        timelineScrollView.addView(timelineTrack)
        row.addView(timelineScrollView)

        wrapper.addView(row)
        return wrapper
    }

    private fun buildStepButton(symbol: String, description: String, onClick: () -> Unit): TextView {
        return TextView(context).apply {
            text = symbol
            contentDescription = description
            gravity = Gravity.CENTER
            setTextColor(Color.parseColor("#B3FFFFFF"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
            isClickable = true
            isFocusable = true
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                0,
                1f
            )
            setOnClickListener { onClick() }
        }
    }

    private fun buildFooterRow(): LinearLayout {
        val wrapper = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        wrapper.addView(buildHorizontalDivider(Color.parseColor("#2EFFFFFF")))

        val row = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
            setBackgroundColor(Color.parseColor("#DC080E1A"))
            setPadding(dp(12), dp(8), dp(12), dp(9))
        }

        val shortcutsRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        val (minus12Group, minus12Label) = buildShortcutChip(Color.parseColor("#EF4444"), "-12h") {
            jumpHours(-12)
        }
        shortcutMinus12Text = minus12Label
        shortcutsRow.addView(minus12Group)

        val (plus12Group, plus12Label) = buildShortcutChip(Color.parseColor("#22C55E"), "+12h") {
            jumpHours(12)
        }
        shortcutPlus12Text = plus12Label
        (plus12Group.layoutParams as LinearLayout.LayoutParams).marginStart = dp(10)
        shortcutsRow.addView(plus12Group)

        val (nowGroup, nowLabel) = buildShortcutChip(Color.parseColor("#F59E0B"), "Agora") {
            jumpToNow()
        }
        shortcutNowGroup = nowGroup
        shortcutNowText = nowLabel
        (nowGroup.layoutParams as LinearLayout.LayoutParams).marginStart = dp(10)
        nowGroup.visibility = View.GONE
        shortcutsRow.addView(nowGroup)

        row.addView(shortcutsRow)

        val synopsisCol = LinearLayout(context).apply {
            orientation = LinearLayout.VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                0,
                LinearLayout.LayoutParams.WRAP_CONTENT,
                1f
            ).apply {
                marginStart = dp(16)
            }
        }

        val metaRow = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
        }

        footerTimeText = TextView(context).apply {
            setTextColor(Color.parseColor("#F8FAFC"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
        }
        metaRow.addView(footerTimeText)

        footerCategoryPill = TextView(context).apply {
            setTextColor(Color.parseColor("#BAE6FD"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 10f)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
            setPadding(dp(6), dp(1), dp(6), dp(1))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.RECTANGLE
                cornerRadius = dp(9).toFloat()
                setColor(Color.parseColor("#2638BDF8"))
                setStroke(dp(1), Color.parseColor("#5938BDF8"))
            }
            visibility = View.GONE
        }
        metaRow.addView(footerCategoryPill)

        footerStatusText = TextView(context).apply {
            setTextColor(Color.parseColor("#FBBF24"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            maxLines = 1
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                marginStart = dp(8)
            }
            visibility = View.GONE
        }
        metaRow.addView(footerStatusText)

        synopsisCol.addView(metaRow)

        footerSynopsisText = TextView(context).apply {
            setTextColor(Color.parseColor("#CBD5E1"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 12f)
            maxLines = 2
            ellipsize = TextUtils.TruncateAt.END
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            ).apply {
                topMargin = dp(2)
            }
        }
        synopsisCol.addView(footerSynopsisText)

        row.addView(synopsisCol)
        wrapper.addView(row)
        return wrapper
    }

    private fun buildShortcutChip(
        dotColor: Int,
        initialText: String,
        onClick: () -> Unit
    ): Pair<LinearLayout, TextView> {
        val group = LinearLayout(context).apply {
            orientation = LinearLayout.HORIZONTAL
            gravity = Gravity.CENTER_VERTICAL
            isClickable = true
            isFocusable = true
            setPadding(dp(4), dp(3), dp(4), dp(3))
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.WRAP_CONTENT,
                LinearLayout.LayoutParams.WRAP_CONTENT
            )
            setOnClickListener { onClick() }
        }
        val dot = View(context).apply {
            layoutParams = LinearLayout.LayoutParams(dp(9), dp(9)).apply {
                marginEnd = dp(5)
            }
            background = GradientDrawable().apply {
                shape = GradientDrawable.OVAL
                setColor(dotColor)
            }
        }
        val label = TextView(context).apply {
            text = initialText
            setTextColor(Color.parseColor("#E2E8F0"))
            setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
            setTypeface(null, Typeface.BOLD)
            maxLines = 1
        }
        group.addView(dot)
        group.addView(label)
        return group to label
    }

    fun updateData(json: String) {
        val parsed = parsePayload(json)
        val channelChanged = parsed.channelId != lastChannelId
        lastChannelId = parsed.channelId
        payload = parsed

        focusedIndex = if (parsed.programs.isEmpty()) {
            -1
        } else if (channelChanged || parsed.resetFocus || focusedIndex !in parsed.programs.indices) {
            resolveDefaultFocusIndex(parsed)
        } else {
            focusedIndex
        }

        if (isVisible()) {
            render()
        }
    }

    fun show(autoHideMs: Long = DEFAULT_AUTO_HIDE_MS) {
        ensureViews()
        lastAutoHideMs = if (autoHideMs > 0L) autoHideMs else DEFAULT_AUTO_HIDE_MS
        render()
        container.visibility = View.VISIBLE
        container.bringToFront()
        scheduleAutoHide(lastAutoHideMs)
    }

    fun hide() {
        mainHandler.removeCallbacks(hideRunnable)
        container.visibility = View.GONE
    }

    fun toggleOrWake(autoHideMs: Long = DEFAULT_AUTO_HIDE_MS) {
        if (isVisible()) {
            hide()
        } else {
            show(autoHideMs)
        }
    }

    fun isVisible(): Boolean = container.visibility == View.VISIBLE

    fun stepProgram(delta: Int): Boolean {
        val programs = payload.programs
        if (programs.isEmpty()) {
            show(lastAutoHideMs)
            return false
        }
        val base = if (focusedIndex in programs.indices) focusedIndex else resolveDefaultFocusIndex(payload)
        val next = (base + delta).coerceIn(0, programs.lastIndex)
        val changed = next != focusedIndex || !isVisible()
        focusedIndex = next
        show(lastAutoHideMs)
        return changed
    }

    fun jumpHours(hours: Int): Boolean {
        val programs = payload.programs
        if (programs.isEmpty()) {
            show(lastAutoHideMs)
            return false
        }
        val anchorMs = programs.getOrNull(focusedIndex)?.startMs
            ?: effectiveNowMs()
        val targetMs = anchorMs + (hours * 3_600_000L)

        var bestIdx = programs.indexOfFirst { targetMs >= it.startMs && targetMs < it.stopMs }
        if (bestIdx < 0) {
            bestIdx = programs.indices.minByOrNull { idx ->
                abs(programs[idx].startMs - targetMs)
            } ?: 0
        }
        focusedIndex = bestIdx
        show(lastAutoHideMs)
        return true
    }

    fun jumpToNow(): Boolean {
        val programs = payload.programs
        if (programs.isEmpty()) {
            show(lastAutoHideMs)
            return false
        }
        focusedIndex = resolveDefaultFocusIndex(payload)
        show(lastAutoHideMs)
        return true
    }

    fun clear() {
        mainHandler.removeCallbacks(hideRunnable)
        container.visibility = View.GONE
        payload = OverlayPayload()
        lastChannelId = ""
        focusedIndex = -1
        focusedProgramView = null
        if (viewsBuilt) {
            timelineTrack.removeAllViews()
            rulerLabelsRow.removeAllViews()
            nowTickView.visibility = View.GONE
            container.removeAllViews()
            viewsBuilt = false
        }
    }

    private fun resetAutoHide() {
        if (isVisible()) {
            scheduleAutoHide(lastAutoHideMs)
        }
    }

    private fun scheduleAutoHide(autoHideMs: Long) {
        mainHandler.removeCallbacks(hideRunnable)
        if (autoHideMs > 0L) {
            mainHandler.postDelayed(hideRunnable, autoHideMs)
        }
    }

    private fun render() {
        ensureViews()
        val data = payload
        val nowMs = effectiveNowMs()
        val programs = data.programs
        val focusedProgram = programs.getOrNull(focusedIndex)

        // Anchor ruler to focused program's start half-hour (or current half-hour when empty)
        val rawAnchor = focusedProgram?.startMs?.takeIf { it > 0L } ?: nowMs
        rulerAnchorMs = (rawAnchor / HALF_HOUR_MS) * HALF_HOUR_MS
        rulerWindowMs = RULER_WINDOW_MS

        // Row 1: Ruler date + 30-min markers + now tick
        val displayDate = focusedProgram?.dateLabel?.takeIf { it.isNotBlank() }
            ?: dateFormatter.format(Date(rawAnchor)).replaceFirstChar { it.uppercase(Locale.getDefault()) }
        rulerDateText.text = displayDate

        rulerLabelsRow.removeAllViews()
        for (slot in 0 until RULER_SLOT_COUNT) {
            val slotMs = rulerAnchorMs + (slot * HALF_HOUR_MS)
            val tickLabel = TextView(context).apply {
                text = timeFormatter.format(Date(slotMs))
                setTextColor(Color.parseColor("#CBD5E1"))
                setTextSize(TypedValue.COMPLEX_UNIT_SP, 11f)
                gravity = Gravity.CENTER_VERTICAL or Gravity.START
                setPadding(dp(6), 0, dp(4), 0)
                layoutParams = LinearLayout.LayoutParams(
                    0,
                    LinearLayout.LayoutParams.MATCH_PARENT,
                    1f
                )
            }
            rulerLabelsRow.addView(tickLabel)
        }
        positionNowTick()

        // Row 2: Channel cell + Horizontal program track
        channelNumberText.text = data.channelNumber.ifBlank { "\u2022" }
        channelNameText.text = data.channelName.ifBlank { "Live TV" }

        timelineTrack.removeAllViews()
        focusedProgramView = null

        if (programs.isEmpty()) {
            val emptyBar = FrameLayout(context).apply {
                layoutParams = LinearLayout.LayoutParams(
                    dp(460),
                    LinearLayout.LayoutParams.MATCH_PARENT
                )
                background = buildFocusedRubyDrawable()
                setPadding(dp(14), 0, dp(14), 0)
            }
            emptyBar.addView(
                View(context).apply {
                    layoutParams = FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        dp(1),
                        Gravity.TOP
                    )
                    setBackgroundColor(Color.parseColor("#66FFFFFF"))
                }
            )
            emptyBar.addView(
                TextView(context).apply {
                    text = data.noEpgLabel
                    setTextColor(Color.WHITE)
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, 13f)
                    setTypeface(null, Typeface.BOLD)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.WRAP_CONTENT,
                        Gravity.CENTER_VERTICAL
                    )
                }
            )
            timelineTrack.addView(emptyBar)
        } else {
            programs.forEachIndexed { idx, program ->
                val isFocused = idx == focusedIndex
                val isLive = program.startMs > 0L && program.stopMs > program.startMs &&
                    nowMs >= program.startMs && nowMs < program.stopMs
                val durationMin = if (program.stopMs > program.startMs) {
                    ((program.stopMs - program.startMs) / 60_000L).toInt().coerceAtLeast(15)
                } else {
                    60
                }
                val computedWidthDp = (durationMin * 2.8f).roundToInt().coerceIn(
                    if (isFocused) 240 else 150,
                    420
                )

                val bar = FrameLayout(context).apply {
                    layoutParams = LinearLayout.LayoutParams(
                        dp(computedWidthDp),
                        LinearLayout.LayoutParams.MATCH_PARENT
                    )
                    background = if (isFocused) buildFocusedRubyDrawable() else buildUnfocusedBarDrawable()
                    isClickable = true
                    isFocusable = false
                    setOnClickListener {
                        focusedIndex = idx
                        show(lastAutoHideMs)
                    }
                }

                if (isFocused) {
                    bar.addView(
                        View(context).apply {
                            layoutParams = FrameLayout.LayoutParams(
                                FrameLayout.LayoutParams.MATCH_PARENT,
                                dp(1),
                                Gravity.TOP
                            )
                            setBackgroundColor(Color.parseColor("#66FFFFFF"))
                        }
                    )
                }

                val contentRow = LinearLayout(context).apply {
                    orientation = LinearLayout.HORIZONTAL
                    gravity = Gravity.CENTER_VERTICAL
                    setPadding(dp(10), 0, dp(10), if (isLive) 3 else 0)
                    layoutParams = FrameLayout.LayoutParams(
                        FrameLayout.LayoutParams.MATCH_PARENT,
                        FrameLayout.LayoutParams.MATCH_PARENT
                    )
                }

                val isOngoing = (program.startMs > 0L && program.startMs < rulerAnchorMs) ||
                    (isLive && program.startMs < nowMs)
                if (isOngoing) {
                    val chevron = TextView(context).apply {
                        text = "\u2039"
                        setTextColor(if (isFocused) Color.WHITE else Color.parseColor("#FBBF24"))
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 17f)
                        setTypeface(null, Typeface.BOLD)
                        setPadding(0, 0, dp(5), dp(1))
                    }
                    contentRow.addView(chevron)
                }

                val titleView = TextView(context).apply {
                    text = program.title.ifBlank { data.noEpgLabel }
                    setTextColor(if (isFocused) Color.WHITE else Color.parseColor("#CBD5E1"))
                    setTextSize(TypedValue.COMPLEX_UNIT_SP, if (isFocused) 14f else 13f)
                    setTypeface(null, if (isFocused) Typeface.BOLD else Typeface.NORMAL)
                    maxLines = 1
                    ellipsize = TextUtils.TruncateAt.END
                    layoutParams = LinearLayout.LayoutParams(
                        0,
                        LinearLayout.LayoutParams.WRAP_CONTENT,
                        1f
                    )
                }
                contentRow.addView(titleView)

                if (data.qualityBadge.isNotBlank() && (isFocused || isLive)) {
                    val badge = TextView(context).apply {
                        text = data.qualityBadge.uppercase(Locale.getDefault())
                        setTextColor(Color.WHITE)
                        setTextSize(TypedValue.COMPLEX_UNIT_SP, 9.5f)
                        setTypeface(null, Typeface.BOLD)
                        setPadding(dp(5), dp(1), dp(5), dp(1))
                        layoutParams = LinearLayout.LayoutParams(
                            LinearLayout.LayoutParams.WRAP_CONTENT,
                            LinearLayout.LayoutParams.WRAP_CONTENT
                        ).apply {
                            marginStart = dp(6)
                        }
                        background = GradientDrawable().apply {
                            shape = GradientDrawable.RECTANGLE
                            cornerRadius = dp(3).toFloat()
                            setColor(Color.parseColor("#2E000000"))
                            setStroke(dp(1), Color.parseColor("#E6FFFFFF"))
                        }
                    }
                    contentRow.addView(badge)
                }

                bar.addView(contentRow)

                // Hairline right border on unfocused bars
                if (!isFocused) {
                    bar.addView(
                        View(context).apply {
                            layoutParams = FrameLayout.LayoutParams(
                                dp(1),
                                FrameLayout.LayoutParams.MATCH_PARENT,
                                Gravity.END
                            )
                            setBackgroundColor(Color.parseColor("#2EFFFFFF"))
                        }
                    )
                }

                // Bottom 3px live progress bar when nowMs is inside [startMs, stopMs)
                if (isLive) {
                    val progressTrack = FrameLayout(context).apply {
                        layoutParams = FrameLayout.LayoutParams(
                            FrameLayout.LayoutParams.MATCH_PARENT,
                            3,
                            Gravity.BOTTOM
                        )
                        setBackgroundColor(Color.parseColor("#40FFFFFF"))
                    }
                    val fraction = ((nowMs - program.startMs).toFloat() /
                        (program.stopMs - program.startMs).toFloat()).coerceIn(0f, 1f)
                    val progressFill = View(context).apply {
                        layoutParams = FrameLayout.LayoutParams(0, FrameLayout.LayoutParams.MATCH_PARENT)
                        setBackgroundColor(
                            if (isFocused) Color.WHITE else Color.parseColor("#F59E0B")
                        )
                    }
                    progressTrack.addView(progressFill)
                    progressTrack.post {
                        val widthPx = (progressTrack.width * fraction).roundToInt()
                        val lp = progressFill.layoutParams
                        if (lp.width != widthPx) {
                            lp.width = widthPx
                            progressFill.layoutParams = lp
                        }
                    }
                    bar.addView(progressTrack)
                }

                if (isFocused) {
                    focusedProgramView = bar
                }
                timelineTrack.addView(bar)
            }
        }

        scrollToFocusedProgram()

        // Row 3: Footer shortcuts + synopsis
        shortcutMinus12Text.text = data.minus12Label
        shortcutPlus12Text.text = data.plus12Label
        shortcutNowText.text = data.nowLabel
        val showNowShortcut = data.currentIndex in programs.indices && focusedIndex != data.currentIndex
        shortcutNowGroup.visibility = if (showNowShortcut) View.VISIBLE else View.GONE

        if (focusedProgram == null) {
            footerTimeText.text = data.channelName.ifBlank { "" }
            footerCategoryPill.visibility = View.GONE
            footerStatusText.visibility = View.GONE
            footerSynopsisText.text = data.noEpgLabel.ifBlank { data.navHint }
        } else {
            val startText = focusedProgram.formattedStart.ifBlank {
                if (focusedProgram.startMs > 0L) timeFormatter.format(Date(focusedProgram.startMs)) else ""
            }
            val stopText = focusedProgram.formattedStop.ifBlank {
                if (focusedProgram.stopMs > 0L) timeFormatter.format(Date(focusedProgram.stopMs)) else ""
            }
            footerTimeText.text = if (startText.isNotEmpty() && stopText.isNotEmpty()) {
                "$startText \u2013 $stopText"
            } else {
                startText.ifEmpty { stopText }
            }

            if (focusedProgram.category.isNotBlank()) {
                footerCategoryPill.text = focusedProgram.category
                footerCategoryPill.visibility = View.VISIBLE
            } else {
                footerCategoryPill.visibility = View.GONE
            }

            val status = when {
                focusedProgram.stopMs > 0L && nowMs >= focusedProgram.stopMs -> {
                    footerStatusText.setTextColor(Color.parseColor("#94A3B8"))
                    data.endedLabel
                }
                focusedProgram.startMs > 0L && focusedProgram.stopMs > focusedProgram.startMs &&
                    nowMs >= focusedProgram.startMs && nowMs < focusedProgram.stopMs -> {
                    val remainingMin = ((focusedProgram.stopMs - nowMs) / 60_000L).toInt().coerceAtLeast(1)
                    footerStatusText.setTextColor(Color.parseColor("#FBBF24"))
                    "$remainingMin min restantes"
                }
                focusedProgram.startMs > 0L && focusedProgram.stopMs > focusedProgram.startMs -> {
                    val durationMin = ((focusedProgram.stopMs - focusedProgram.startMs) / 60_000L).toInt().coerceAtLeast(1)
                    footerStatusText.setTextColor(Color.parseColor("#94A3B8"))
                    "$durationMin min"
                }
                else -> ""
            }
            if (status.isNotBlank()) {
                footerStatusText.text = status
                footerStatusText.visibility = View.VISIBLE
            } else {
                footerStatusText.visibility = View.GONE
            }

            footerSynopsisText.text = focusedProgram.desc.ifBlank {
                data.navHint.ifBlank { data.noEpgLabel }
            }
        }
    }

    private fun positionNowTick() {
        val nowMs = effectiveNowMs()
        val endMs = rulerAnchorMs + rulerWindowMs
        val trackWidth = rulerTicksFrame.width
        if (trackWidth <= 0 || nowMs < rulerAnchorMs || nowMs > endMs || rulerWindowMs <= 0L) {
            nowTickView.visibility = View.GONE
            return
        }
        val fraction = (nowMs - rulerAnchorMs).toFloat() / rulerWindowMs.toFloat()
        val lp = nowTickView.layoutParams as FrameLayout.LayoutParams
        val maxLeft = (trackWidth - dp(4)).coerceAtLeast(0)
        lp.leftMargin = (trackWidth * fraction).roundToInt().coerceIn(0, maxLeft)
        nowTickView.layoutParams = lp
        nowTickView.visibility = View.VISIBLE
    }

    private fun scrollToFocusedProgram() {
        val target = focusedProgramView ?: return
        timelineScrollView.post {
            val viewWidth = timelineScrollView.width
            if (viewWidth <= 0) return@post
            val scrollX = (target.left - ((viewWidth - target.width) / 2)).coerceAtLeast(0)
            timelineScrollView.smoothScrollTo(scrollX, 0)
        }
    }

    private fun buildFocusedRubyDrawable(): GradientDrawable {
        return GradientDrawable(
            GradientDrawable.Orientation.TOP_BOTTOM,
            intArrayOf(
                Color.parseColor("#D91E3E"),
                Color.parseColor("#A91530"),
                Color.parseColor("#7F0E22")
            )
        ).apply {
            shape = GradientDrawable.RECTANGLE
            setStroke(dp(1), Color.parseColor("#80FF8FA3"))
        }
    }

    private fun buildUnfocusedBarDrawable(): GradientDrawable {
        return GradientDrawable().apply {
            shape = GradientDrawable.RECTANGLE
            setColor(Color.parseColor("#D10F172A"))
        }
    }

    private fun buildVerticalDivider(color: Int): View {
        return View(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                dp(1),
                LinearLayout.LayoutParams.MATCH_PARENT
            )
            setBackgroundColor(color)
        }
    }

    private fun buildHorizontalDivider(color: Int): View {
        return View(context).apply {
            layoutParams = LinearLayout.LayoutParams(
                LinearLayout.LayoutParams.MATCH_PARENT,
                dp(1)
            )
            setBackgroundColor(color)
        }
    }

    private fun resolveDefaultFocusIndex(data: OverlayPayload): Int {
        if (data.programs.isEmpty()) return -1
        if (data.currentIndex in data.programs.indices) return data.currentIndex
        val nowMs = if (data.nowMs > 0L) data.nowMs else System.currentTimeMillis()
        val liveIdx = data.programs.indexOfFirst { it.startMs > 0L && nowMs >= it.startMs && nowMs < it.stopMs }
        return if (liveIdx >= 0) liveIdx else 0
    }

    private fun effectiveNowMs(): Long {
        return if (payload.nowMs > 0L) payload.nowMs else System.currentTimeMillis()
    }

    private fun parsePayload(json: String): OverlayPayload {
        val raw = json.trim()
        if (raw.isEmpty()) return OverlayPayload()
        return runCatching {
            val obj = JSONObject(raw)
            val programsArr = obj.optJSONArray("programs")
                ?: obj.optJSONArray("programmes")
                ?: JSONArray()
            val programs = buildList {
                for (i in 0 until programsArr.length()) {
                    val item = programsArr.optJSONObject(i) ?: continue
                    add(
                        EpgProgram(
                            title = item.optString("title", "").trim(),
                            desc = item.optString("desc", "").trim(),
                            category = item.optString("category", "").trim(),
                            startMs = item.optLong("startMs", 0L),
                            stopMs = item.optLong("stopMs", 0L),
                            formattedStart = item.optString("formattedStart", "").trim(),
                            formattedStop = item.optString("formattedStop", "").trim(),
                            dateLabel = item.optString("dateLabel", "").trim()
                        )
                    )
                }
            }
            val rawChannelNumber = when {
                obj.isNull("channelNumber") -> ""
                else -> obj.optString("channelNumber", "").trim()
            }
            OverlayPayload(
                channelId = obj.optString("channelId", "").trim(),
                channelNumber = rawChannelNumber,
                channelName = obj.optString("channelName", "").trim(),
                qualityBadge = obj.optString("qualityBadge", "").trim(),
                nowMs = obj.optLong("nowMs", 0L),
                currentIndex = obj.optInt("currentIndex", -1),
                noEpgLabel = obj.optString("noEpgLabel", "Sem informações de programação")
                    .ifBlank { "Sem informações de programação" },
                endedLabel = obj.optString("endedLabel", "Encerrado")
                    .ifBlank { "Encerrado" },
                nowLabel = obj.optString("nowLabel", "Agora")
                    .ifBlank { "Agora" },
                navHint = obj.optString("navHint", "").trim(),
                minus12Label = obj.optString("minus12Label", "-12h")
                    .ifBlank { "-12h" },
                plus12Label = obj.optString("plus12Label", "+12h")
                    .ifBlank { "+12h" },
                resetFocus = obj.optBoolean("resetFocus", false),
                programs = programs
            )
        }.getOrElse { OverlayPayload() }
    }

    private fun dp(value: Int): Int {
        return TypedValue.applyDimension(
            TypedValue.COMPLEX_UNIT_DIP,
            value.toFloat(),
            context.resources.displayMetrics
        ).roundToInt()
    }

    companion object {
        private const val DEFAULT_AUTO_HIDE_MS = 5500L
        private const val HALF_HOUR_MS = 30L * 60L * 1000L
        private const val RULER_SLOT_COUNT = 4
        private const val RULER_WINDOW_MS = RULER_SLOT_COUNT * HALF_HOUR_MS
        private const val CHANNEL_CELL_WIDTH_DP = 168
    }
}
