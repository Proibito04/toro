package it.toro.app.feature.login

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Bitmap
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.RectF
import android.os.Build
import android.text.InputType
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.ScaleGestureDetector
import android.view.View
import android.view.ViewConfiguration
import android.view.inputmethod.BaseInputConnection
import android.view.inputmethod.EditorInfo
import android.view.inputmethod.InputConnection
import android.view.inputmethod.InputMethodManager
import it.toro.app.data.ViewerInput
import kotlin.math.abs
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Where the page is drawn inside the view. Sizes are in pixels, points of the page go from 0 to 1.
 * [fullHeight] is the height without the keyboard: opening it hides a part of the page and does not
 * shrink it.
 */
internal data class PageLayout(
    val viewWidth: Float,
    val viewHeight: Float,
    val fullHeight: Float,
    val pageWidth: Float,
    val pageHeight: Float,
    val zoom: Float = 1f,
    private val centerX: Float = 0.5f,
    private val centerY: Float = 0.5f,
) {
    /** Screen pixels for each pixel of the page */
    val scale = if (pageWidth <= 0f || pageHeight <= 0f) 0f else min(viewWidth / pageWidth, fullHeight / pageHeight) * zoom
    val width = pageWidth * scale
    val height = pageHeight * scale
    val left = viewWidth / 2 - within(centerX, viewWidth, width) * width
    val top = viewHeight / 2 - within(centerY, viewHeight, height) * height

    /** The point of the page under the finger, or null outside the page */
    fun pointAt(x: Float, y: Float): Pair<Double, Double>? {
        if (scale <= 0f) return null
        val px = (x - left).toDouble() / width
        val py = (y - top).toDouble() / height
        return if (px in 0.0..1.0 && py in 0.0..1.0) px to py else null
    }

    fun centeredOn(x: Float, y: Float) = copy(centerX = x, centerY = y)

    fun panned(dx: Float, dy: Float): PageLayout =
        if (scale <= 0f) this
        else centeredOn((viewWidth / 2 - left - dx) / width, (viewHeight / 2 - top - dy) / height)

    /** Zooms while the point under the fingers stays where it is */
    fun zoomed(factor: Float, x: Float, y: Float): PageLayout {
        if (scale <= 0f) return this
        val next = copy(zoom = (zoom * factor).coerceIn(1f, MAX_ZOOM))
        val px = (x - left) / width
        val py = (y - top) / height
        return next.centeredOn(px - (x - viewWidth / 2) / next.width, py - (y - viewHeight / 2) / next.height)
    }

    private companion object {
        const val MAX_ZOOM = 5f

        /** Keeps the page over the whole view, or in its middle when it is smaller */
        fun within(center: Float, view: Float, page: Float): Float {
            if (page <= view) return 0.5f
            val half = view / 2 / page
            return center.coerceIn(half, 1f - half)
        }
    }
}

/**
 * The page that Toro's browser has open, as pictures. Touches and keys go to [onInput] one by one:
 * there is no text field here, so nothing he writes is shown, kept or offered to autofill.
 */
@SuppressLint("ViewConstructor")
internal class RemotePageView(context: Context, private val onInput: (ViewerInput) -> Unit) : View(context) {
    private enum class Gesture { None, Tap, Scroll, Zoom }

    var page: Bitmap? = null
        set(value) {
            if (field === value) return
            val sameSize = field?.width == value?.width && field?.height == value?.height
            field = value
            if (!sameSize) measurePage()
            invalidate()
        }

    /** How much of this view the keyboard took away, in pixels */
    var keyboardHeight: Int = 0
        set(value) {
            if (field == value) return
            field = value
            measurePage()
        }

    private var layout = PageLayout(0f, 0f, 0f, 0f, 0f)
    private var lastTap = 0.5f to 0.5f
    private var gesture = Gesture.None
    private var startX = 0f
    private var startY = 0f
    private var lastX = 0f
    private var lastY = 0f
    /** Page pixels scrolled and not sent yet */
    private var scrolled = 0f
    private var lastScrollAt = 0L

    private val paint = Paint(Paint.FILTER_BITMAP_FLAG)
    private val target = RectF()
    private val slop = ViewConfiguration.get(context).scaledTouchSlop
    private val zoomDetector = ScaleGestureDetector(
        context,
        object : ScaleGestureDetector.SimpleOnScaleGestureListener() {
            override fun onScale(detector: ScaleGestureDetector): Boolean {
                layout = layout.zoomed(detector.scaleFactor, detector.focusX, detector.focusY)
                invalidate()
                return true
            }
        },
    ).apply { isQuickScaleEnabled = false }

    init {
        isClickable = true
        isFocusable = true
        isFocusableInTouchMode = true
        defaultFocusHighlightEnabled = false
        importantForAutofill = IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R) {
            importantForContentCapture = IMPORTANT_FOR_CONTENT_CAPTURE_NO_EXCLUDE_DESCENDANTS
        }
    }

    fun showKeyboard() {
        requestFocus()
        post { context.getSystemService(InputMethodManager::class.java)?.showSoftInput(this, 0) }
    }

    fun hideKeyboard() {
        context.getSystemService(InputMethodManager::class.java)?.hideSoftInputFromWindow(windowToken, 0)
    }

    override fun onSizeChanged(w: Int, h: Int, oldw: Int, oldh: Int) {
        // The keyboard is opening: the field he tapped has to stay visible above it
        if (w == oldw && h < oldh) layout = layout.centeredOn(lastTap.first, lastTap.second)
        measurePage()
    }

    private fun measurePage() {
        layout = layout.copy(
            viewWidth = width.toFloat(),
            viewHeight = height.toFloat(),
            fullHeight = (height + keyboardHeight).toFloat(),
            pageWidth = page?.width?.toFloat() ?: 0f,
            pageHeight = page?.height?.toFloat() ?: 0f,
        )
        invalidate()
    }

    override fun onDraw(canvas: Canvas) {
        val picture = page ?: return
        // The site must never cover the header, which says where he really is
        canvas.clipRect(0, 0, width, height)
        target.set(layout.left, layout.top, layout.left + layout.width, layout.top + layout.height)
        canvas.drawBitmap(picture, null, target, paint)
    }

    // region Touch: one finger taps and scrolls the page, two fingers zoom and move the picture

    override fun onTouchEvent(event: MotionEvent): Boolean {
        zoomDetector.onTouchEvent(event)
        when (event.actionMasked) {
            MotionEvent.ACTION_DOWN -> {
                parent?.requestDisallowInterceptTouchEvent(true)
                gesture = Gesture.Tap
                scrolled = 0f
                startX = event.x
                startY = event.y
                lastY = event.y
            }
            MotionEvent.ACTION_POINTER_DOWN, MotionEvent.ACTION_POINTER_UP -> {
                gesture = Gesture.Zoom
                middle(event).let { (x, y) -> lastX = x; lastY = y }
            }
            MotionEvent.ACTION_MOVE -> onMove(event)
            MotionEvent.ACTION_UP -> {
                if (gesture == Gesture.Tap) {
                    layout.pointAt(event.x, event.y)?.let { (px, py) ->
                        lastTap = px.toFloat() to py.toFloat()
                        performClick()
                        onInput(ViewerInput.Tap(px, py))
                    }
                }
                if (gesture == Gesture.Scroll) sendScroll()
                gesture = Gesture.None
            }
            MotionEvent.ACTION_CANCEL -> gesture = Gesture.None
        }
        return true
    }

    private fun onMove(event: MotionEvent) {
        if (gesture == Gesture.Zoom) {
            val (x, y) = middle(event)
            layout = layout.panned(x - lastX, y - lastY)
            lastX = x
            lastY = y
            invalidate()
            return
        }
        if (gesture == Gesture.Tap && (abs(event.x - startX) > slop || abs(event.y - startY) > slop)) gesture = Gesture.Scroll
        if (gesture != Gesture.Scroll || layout.scale <= 0f) return
        scrolled += (lastY - event.y) / layout.scale
        lastY = event.y
        if (event.eventTime - lastScrollAt >= SCROLL_EVERY_MS) {
            lastScrollAt = event.eventTime
            sendScroll()
        }
    }

    private fun sendScroll() {
        val dy = scrolled.roundToInt().coerceIn(-ViewerInput.MAX_SCROLL, ViewerInput.MAX_SCROLL)
        if (dy == 0) return
        scrolled -= dy
        onInput(ViewerInput.Scroll(dy))
    }

    // A coordinate-free accessibility click can focus the page for keyboard navigation.
    // Only a physical tap with a position can activate a remote control.
    override fun performClick(): Boolean {
        super.performClick()
        requestFocus()
        return true
    }

    /** Between the fingers that stay on the screen */
    private fun middle(event: MotionEvent): Pair<Float, Float> {
        val leaving = if (event.actionMasked == MotionEvent.ACTION_POINTER_UP) event.actionIndex else -1
        val fingers = (0 until event.pointerCount).filter { it != leaving }
        return fingers.map { event.getX(it) }.average().toFloat() to fingers.map { event.getY(it) }.average().toFloat()
    }

    // endregion
    // region Keyboard: every key leaves at once

    override fun onCheckIsTextEditor() = true

    override fun onCreateInputConnection(outAttrs: EditorInfo): InputConnection {
        // As a password, keyboards neither learn it nor hold it back to suggest a word
        outAttrs.inputType = InputType.TYPE_CLASS_TEXT or InputType.TYPE_TEXT_VARIATION_PASSWORD or
            InputType.TYPE_TEXT_FLAG_NO_SUGGESTIONS
        outAttrs.imeOptions = EditorInfo.IME_ACTION_GO or EditorInfo.IME_FLAG_NO_EXTRACT_UI or
            EditorInfo.IME_FLAG_NO_FULLSCREEN or EditorInfo.IME_FLAG_NO_PERSONALIZED_LEARNING
        outAttrs.initialSelStart = 0
        outAttrs.initialSelEnd = 0
        return DirectInput()
    }

    override fun onKeyDown(keyCode: Int, event: KeyEvent): Boolean {
        val key = when (keyCode) {
            KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> ViewerInput.Key.Enter
            KeyEvent.KEYCODE_TAB -> ViewerInput.Key.Tab
            KeyEvent.KEYCODE_DEL -> ViewerInput.Key.Backspace
            KeyEvent.KEYCODE_DPAD_UP -> ViewerInput.Key.ArrowUp
            KeyEvent.KEYCODE_DPAD_DOWN -> ViewerInput.Key.ArrowDown
            else -> null
        }
        if (key != null) {
            onInput(key)
            return true
        }
        val char = event.unicodeChar
        if (char == 0 || char and KeyCharacterMap.COMBINING_ACCENT != 0 || event.isCtrlPressed || event.isMetaPressed) {
            return super.onKeyDown(keyCode, event)
        }
        type(String(Character.toChars(char)))
        return true
    }

    private fun type(text: CharSequence) = ViewerInput.typed(text).forEach(onInput)

    /** Holds only the letters a keyboard is still composing, and forgets them as soon as they are sent */
    private inner class DirectInput : BaseInputConnection(this, true) {
        override fun commitText(text: CharSequence?, newCursorPosition: Int): Boolean =
            super.commitText(text, newCursorPosition).also { sendWritten() }

        override fun finishComposingText(): Boolean = super.finishComposingText().also { sendWritten() }

        /** Straight to the page: through the window a key could end up on another button */
        override fun sendKeyEvent(event: KeyEvent): Boolean = dispatchKeyEvent(event) || super.sendKeyEvent(event)

        override fun deleteSurroundingText(beforeLength: Int, afterLength: Int): Boolean {
            if (!editable.isNullOrEmpty()) return super.deleteSurroundingText(beforeLength, afterLength)
            repeat(beforeLength.coerceIn(0, MAX_BACKSPACES)) { onInput(ViewerInput.Key.Backspace) }
            return true
        }

        override fun deleteSurroundingTextInCodePoints(beforeLength: Int, afterLength: Int): Boolean =
            deleteSurroundingText(beforeLength, afterLength)

        private fun sendWritten() {
            val written = editable ?: return
            if (written.isEmpty()) return
            val text = written.toString()
            written.clear()
            type(text)
        }
    }

    // endregion

    private companion object {
        /** Toro hangs up when too many inputs wait for a slow page */
        const val SCROLL_EVERY_MS = 100L
        const val MAX_BACKSPACES = 16
    }
}
