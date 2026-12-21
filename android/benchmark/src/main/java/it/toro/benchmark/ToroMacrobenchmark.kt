package it.toro.benchmark

import androidx.benchmark.macro.CompilationMode
import androidx.benchmark.macro.FrameTimingMetric
import androidx.benchmark.macro.StartupMode
import androidx.benchmark.macro.StartupTimingMetric
import androidx.benchmark.macro.junit4.MacrobenchmarkRule
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.uiautomator.By
import androidx.test.uiautomator.Direction
import androidx.test.uiautomator.Until
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith

@RunWith(AndroidJUnit4::class)
class ToroMacrobenchmark {
    @get:Rule
    val benchmarkRule = MacrobenchmarkRule()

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
            device.findObject(By.text("Oggi"))?.click()
            device.wait(Until.hasObject(By.res("todayList")), 5_000)
            device.waitForIdle()
        },
    ) {
        val list = device.findObject(By.res("todayList")) ?: device.findObject(By.scrollable(true))
        if (list != null) {
            list.setGestureMargin(device.displayWidth / 5)
            list.fling(Direction.DOWN)
            device.waitForIdle()
            list.fling(Direction.UP)
            device.waitForIdle()
            list.fling(Direction.DOWN)
            device.waitForIdle()
            list.fling(Direction.UP)
            device.waitForIdle()
        }
        val reviewBtn = device.findObject(By.text("Rivedi e avvia"))
            ?: device.findObject(By.text("Rivedi bozza"))
            ?: device.findObject(By.text("Rivedi"))
        if (reviewBtn != null) {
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
            device.findObject(By.text("Chat"))?.click()
            device.wait(Until.hasObject(By.res("chatHistory")), 5_000)
            device.waitForIdle()
        },
    ) {
        val chatList = device.findObject(By.res("chatHistory")) ?: device.findObject(By.scrollable(true))
        if (chatList != null) {
            chatList.setGestureMargin(device.displayWidth / 5)
            chatList.fling(Direction.UP)
            device.waitForIdle()
            chatList.fling(Direction.DOWN)
            device.waitForIdle()
            chatList.fling(Direction.UP)
            device.waitForIdle()
            chatList.fling(Direction.DOWN)
            device.waitForIdle()
        }
        for (tabLabel in listOf("Progetti", "Promemoria", "Oggi", "Chat")) {
            device.findObject(By.text(tabLabel))?.click()
            device.waitForIdle()
        }
    }
}
