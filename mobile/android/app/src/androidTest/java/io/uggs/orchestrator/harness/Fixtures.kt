package io.uggs.orchestrator.harness

import androidx.test.platform.app.InstrumentationRegistry

/** JSON fixture files of the test APK: `androidTest/assets/fixtures/<feature>/<name>.json`. */
object Fixtures {
    fun read(path: String): String =
        InstrumentationRegistry.getInstrumentation().context.assets.open("fixtures/$path").bufferedReader().use { it.readText() }
}
