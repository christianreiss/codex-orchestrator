package io.uggs.orchestrator

import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.OrchestratorApp
import io.uggs.orchestrator.core.store.StoredConnection
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.push.NotificationPresenter
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.buildJsonObject
import org.junit.Assert
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File

/** Sign-out removes what the pairing left on the phone, and nothing of the old session writes it back. */
@RunWith(AndroidJUnit4::class)
class SignOutTest {
    @get:Rule val server = CompanionTestServer()
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private val graph get() = OrchestratorApp.from(context).graph

    private fun waitUntil(timeoutMs: Long = 10_000, condition: () -> Boolean) {
        val end = System.currentTimeMillis() + timeoutMs
        while (!condition()) {
            Assert.assertTrue("timed out", System.currentTimeMillis() < end)
            Thread.sleep(50)
        }
    }

    @Test fun signOutRemovesDictationClipsRecordingsAndThePushJournal() {
        server.seedPairing()
        val connection = graph.session.value!!.connection
        val clip = File(context.cacheDir, "${AppGraph.DICTATION_CLIPS}/00000000-0000-0000-0000-000000000001.m4a")
            .apply { parentFile!!.mkdirs(); writeText("voice") }
        val recording = File(context.cacheDir, "${AppGraph.DICTATION_RECORDING_PREFIX}00000000-0000-0000-0000-000000000002.m4a")
            .apply { writeText("voice") }
        val journal = NotificationPresenter.journal(context)
        journal.trackOp(connection.unreadScope, "op-1", "A conversation title")
        graph.signOut()
        // The wipe runs after the sign-out returns.
        waitUntil { !clip.exists() && !recording.exists() && journal.trackedOps(connection.unreadScope).isEmpty() }
    }

    @Test fun aLateFirebaseChangeOfASignedOutSessionDoesNotPairAgain() {
        server.seedPairing()
        val connection = graph.session.value!!.connection
        val firebase = buildJsonObject { put("project_id", JsonPrimitive("p7")) }
        Assert.assertTrue("the current pairing saves a changed block", graph.saveFirebase(connection, firebase))
        graph.signOut()
        Assert.assertFalse(graph.saveFirebase(connection, firebase))
        Assert.assertTrue(graph.connectionStore.load() !is StoredConnection.Paired)
    }
}
