package it.toro.app.core.theme

import android.provider.Settings
import androidx.compose.animation.ContentTransform
import androidx.compose.animation.core.FastOutSlowInEasing
import androidx.compose.animation.core.FiniteAnimationSpec
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.runtime.Composable
import androidx.compose.runtime.remember
import androidx.compose.ui.platform.LocalContext

/**
 * Quiet motion: short, without overshoot, and only where something really changes place.
 * Android's animator duration scale applies to all of it.
 */
object ToroMotion {
    fun <T> fastTween(durationMs: Int = 160): FiniteAnimationSpec<T> =
        tween(durationMillis = durationMs, easing = FastOutSlowInEasing)

    /** Siblings, such as the bottom tabs: nothing travels across the screen */
    fun switch(): ContentTransform =
        fadeIn(tween(130, delayMillis = 30)) togetherWith fadeOut(tween(60))

    /** One level deeper, or back out */
    fun push(forward: Boolean): ContentTransform {
        val direction = if (forward) 1 else -1
        return (slideInHorizontally(fastTween(220)) { direction * it / 12 } + fadeIn(tween(150, delayMillis = 30))) togetherWith
            (slideOutHorizontally(fastTween(220)) { -direction * it / 24 } + fadeOut(tween(80)))
    }
}

@Composable
fun rememberReducedMotion(): Boolean {
    val context = LocalContext.current
    return remember(context) {
        runCatching {
            Settings.Global.getFloat(
                context.contentResolver,
                Settings.Global.ANIMATOR_DURATION_SCALE,
                1f
            ) == 0f
        }.getOrDefault(false)
    }
}
