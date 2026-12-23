package it.toro.benchmark

import androidx.benchmark.macro.CompilationMode
import androidx.benchmark.macro.FrameTimingMetric
import androidx.benchmark.macro.StartupMode
import androidx.benchmark.macro.StartupTimingMetric
import androidx.benchmark.macro.junit4.MacrobenchmarkRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.StaleObjectException
import androidx.test.uiautomator.UiDevice
import androidx.test.uiautomator.UiObject2
import androidx.test.uiautomator.Until
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ToroMacrobenchmark {
    @get:Rule
    val benchmarkRule = MacrobenchmarkRule()

    // Compose can replace the accessibility node between two gestures, for example
    // when the activity count refreshes. Resolve each target again by its semantics.
    private fun UiDevice.onCurrentNode(find: UiDevice.() -> UiObject2?, action: (UiObject2) -> Unit) {
        repeat(3) { attempt ->
            try {
                val target = find() ?: return
                action(target)
                return
            } catch (stale: StaleObjectException) {
                if (attempt == 2) throw stale
                waitForIdle()
            }
        }
    }

    private fun UiDevice.flingList(id: String, vararg directions: Direction) {
        for (direction in directions) {
            onCurrentNode({ findObject(By.res(id)) ?: findObject(By.scrollable(true)) }) { list ->
                list.setGestureMargin(displayWidth / 5)
                list.fling(direction)
            }
            waitForIdle()
        }
    }

    @Test
    fun coldStartup() = benchmarkRule.measureRepeated(
        packageName = "it.toro.app",
        metrics = listOf(StartupTimingMetric()),
        iterations = 5,
        startupMode = StartupMode.COLD,
        compilationMode = CompilationMode.Partial(),
    ) {
        pressHome()
        startActivityAndWait()
        device.wait(Until.hasObject(By.pkg("it.toro.app")), 5_000)
    }

    @Test
    fun scrollTodayAndOpenSheet() = benchmarkRule.measureRepeated(
        packageName = "it.toro.app",
        metrics = listOf(FrameTimingMetric()),
        iterations = 5,
        startupMode = null,
        compilationMode = CompilationMode.Partial(),
        setupBlock = {
            pressHome()
            startActivityAndWait()
            device.wait(Until.hasObject(By.text("Oggi")), 5_000)
            device.onCurrentNode({ findObject(By.text("Oggi")) }) { it.click() }
            device.wait(Until.hasObject(By.res("todayList")), 5_000)
            device.waitForIdle()
        },
    ) {
        device.flingList("todayList", Direction.DOWN, Direction.UP, Direction.DOWN, Direction.UP)
        device.onCurrentNode({
            findObject(By.text("Rivedi e avvia"))
                ?: findObject(By.text("Rivedi bozza"))
                ?: findObject(By.text("Rivedi"))
        }) { reviewBtn ->
            reviewBtn.click()
            device.waitForIdle()
            device.pressBack()
            device.waitForIdle()
        }
    }

    @Test
    fun scrollChatAndSwitchTabs() = benchmarkRule.measureRepeated(
        packageName = "it.toro.app",
        metrics = listOf(FrameTimingMetric()),
        iterations = 5,
        startupMode = null,
        compilationMode = CompilationMode.Partial(),
        setupBlock = {
            pressHome()
            startActivityAndWait()
            device.wait(Until.hasObject(By.text("Chat")), 5_000)
            device.onCurrentNode({ findObject(By.text("Chat")) }) { it.click() }
            device.wait(Until.hasObject(By.res("chatHistory")), 5_000)
            device.waitForIdle()
        },
    ) {
        device.flingList("chatHistory", Direction.UP, Direction.DOWN, Direction.UP, Direction.DOWN)
        for (tabLabel in listOf("Progetti", "Promemoria", "Oggi", "Chat")) {
            device.onCurrentNode({ findObject(By.text(tabLabel)) }) { it.click() }
            device.waitForIdle()
        }
    }
}
