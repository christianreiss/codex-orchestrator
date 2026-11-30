package io.uggs.orchestrator

import android.Manifest
import android.app.Activity
import android.content.Intent
import androidx.activity.compose.LocalActivityResultRegistryOwner
import androidx.activity.compose.setContent
import androidx.activity.result.ActivityResultRegistry
import androidx.activity.result.ActivityResultRegistryOwner
import androidx.activity.result.contract.ActivityResultContract
import androidx.compose.runtime.CompositionLocalProvider
import androidx.compose.ui.semantics.SemanticsProperties
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.hasTestTag
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onNodeWithContentDescription
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performKeyInput
import androidx.compose.ui.test.pressKey
import androidx.compose.ui.test.performTextReplacement
import androidx.core.app.ActivityOptionsCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.MainActivity
import io.uggs.orchestrator.core.time.Clock
import io.uggs.orchestrator.data.dictation.DictationClient
import io.uggs.orchestrator.data.dictation.DictationClips
import io.uggs.orchestrator.data.dictation.DictationProbe
import io.uggs.orchestrator.data.dictation.DictationRepository
import io.uggs.orchestrator.feature.conversation.AudioRecorder
import io.uggs.orchestrator.feature.conversation.ConversationServices
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.navigation.AppRoot
import io.uggs.orchestrator.navigation.DeepLinks
import okhttp3.OkHttpClient
import okhttp3.mockwebserver.Dispatcher
import okhttp3.mockwebserver.MockResponse
import okhttp3.mockwebserver.MockWebServer
import okhttp3.mockwebserver.RecordedRequest
import okhttp3.tls.HandshakeCertificates
import okhttp3.tls.HeldCertificate
import org.json.JSONObject
import org.junit.After
import org.junit.Assert
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

/** The composer (PLAN §1.4, §1.5): keyboard, attachments, and dictation against a local speech service. */
@RunWith(AndroidJUnit4::class)
class ComposerUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private val chat = ChatFixture(server)
    private var scenario: ActivityScenario<MainActivity>? = null
    private val context get() = InstrumentationRegistry.getInstrumentation().targetContext
    private fun string(id: Int, vararg args: Any) = context.getString(id, *args)

    // The speech service: GET /upload is the probe, POST /upload takes the clip, the rest is MCP JSON-RPC.
    private val voice = MockWebServer()
    @Volatile private var probeStatus = 405
    @Volatile private var uploadAnswer: MockResponse? = null
    private lateinit var voiceHttp: OkHttpClient

    @Before fun setUp() {
        val cert = HeldCertificate.Builder().commonName("localhost").addSubjectAlternativeName("localhost").build()
        voice.useHttps(HandshakeCertificates.Builder().heldCertificate(cert).build().sslSocketFactory(), false)
        val trust = HandshakeCertificates.Builder().addTrustedCertificate(cert.certificate).build()
        voiceHttp = OkHttpClient.Builder().sslSocketFactory(trust.sslSocketFactory(), trust.trustManager).build()
        voice.dispatcher = object : Dispatcher() {
            override fun dispatch(request: RecordedRequest): MockResponse = when {
                request.method == "GET" -> MockResponse().setResponseCode(probeStatus).setBody("{}")
                request.path == "/upload" -> uploadAnswer ?: MockResponse().setHeader("Content-Type", "application/json").setBody("""{"upload_id":"u1"}""")
                else -> MockResponse().setHeader("Content-Type", "application/json")
                    .setBody("""{"jsonrpc":"2.0","id":1,"result":{"isError":false,"structuredContent":{"job_id":"j","status":"done","text":"Tag the release after the lab run"}}}""")
            }
        }
        voice.start()
        val url = voice.url("/").toString().trimEnd('/')
        val clips = File(context.cacheDir, "test-dictation-clips")
        ConversationServices.dictationOverride = DictationRepository(
            DictationClient(url, voiceHttp, submitWaitSeconds = 1, pollMs = 50, deadlineMs = 10_000), DictationProbe(url, voiceHttp), DictationClips(clips, Clock.System), Clock.System)
        ConversationServices.recorderOverride = { FakeRecorder() }
        InstrumentationRegistry.getInstrumentation().uiAutomation.grantRuntimePermission(context.packageName, Manifest.permission.RECORD_AUDIO)
    }

    @After fun tearDown() {
        scenario?.close()
        ConversationServices.dictationOverride?.pendingClips()?.forEach { ConversationServices.dictationOverride?.discard(it) }
        ConversationServices.dictationOverride = null
        ConversationServices.recorderOverride = null
        voice.shutdown()
    }

    /** Records without a microphone: a short file, a steady level. */
    private class FakeRecorder : AudioRecorder {
        private var target: File? = null
        override fun start(target: File) { target.parentFile?.mkdirs(); target.writeBytes(ByteArray(512) { 1 }); this.target = target }
        override fun level(): Float = 0.45f
        override fun stop(): File? = target.also { target = null }
        override fun cancel() { target?.delete(); target = null }
    }

    private fun open() {
        chat.install()
        server.seedPairing()
        scenario = openConversation(chat.session)
        compose.waitForTag("screen-conversation", 20_000)
        compose.waitForTag("composer", 20_000)
    }

    /** Opens the conversation in an activity whose pickers answer with [file] (no system picker). */
    private fun openWithPicker(file: File) {
        chat.install()
        server.seedPairing()
        scenario = ActivityScenario.launch(MainActivity::class.java)
        val uri = FileProvider.getUriForFile(context, context.packageName + ".files", file)
        val registry = object : ActivityResultRegistry() {
            override fun <I, O> onLaunch(requestCode: Int, contract: ActivityResultContract<I, O>, input: I, options: ActivityOptionsCompat?) {
                dispatchResult(requestCode, Activity.RESULT_OK, Intent().setData(uri).addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION))
            }
        }
        val owner = object : ActivityResultRegistryOwner { override val activityResultRegistry = registry }
        val graph = server.graph
        scenario!!.onActivity { activity ->
            activity.setContent { CompositionLocalProvider(LocalActivityResultRegistryOwner provides owner) { AppRoot(graph, DeepLinks.parse(DeepLinks.chat(chat.session))) {} } }
        }
        compose.waitForTag("screen-conversation", 20_000)
        compose.waitForTag("composer", 20_000)
    }

    private fun keyboardShown(): Boolean {
        var shown = false
        scenario?.onActivity { activity -> shown = ViewCompat.getRootWindowInsets(activity.window.decorView)?.isVisible(WindowInsetsCompat.Type.ime()) == true }
        return shown
    }

    @Test fun composerStaysAboveTheKeyboard() {
        open()
        compose.onNodeWithTag("composer-field").performClick()
        compose.waitUntil(10_000) { keyboardShown() }
        compose.onNodeWithTag("composer-field").performTextReplacement("Draft: the release goes out at 16:00")
        compose.onNodeWithTag("composer-send").assertIsDisplayed()
        compose.onNodeWithTag("composer-field").assertIsDisplayed()
        compose.screenshot("composer-keyboard")
    }

    @Test fun attachmentUploadFailsRetriesAndSendsWithoutCaption() {
        val dir = File(context.cacheDir, "chat-uploads").apply { mkdirs() }
        val file = File(dir, "lab-report.txt").apply { writeText("FreeBSD cron reconcile skipped as expected.\n".repeat(40)) }
        val hold = CountDownLatch(1)
        openWithPicker(file)
        compose.onNodeWithTag("composer-attach").performClick()
        compose.waitForTag("attach-sheet")
        compose.screenshot("composer-attach-sheet")
        // Without routes for the upload id the first attempt fails (the server knows no such upload).
        compose.onNodeWithText(string(R.string.chat_attach_file)).performClick()
        compose.waitForTag("upload-lab-report.txt", 15_000)
        compose.waitUntil(15_000) { compose.showsText(string(R.string.chat_upload_failed)) }
        Assert.assertFalse("a failed upload blocks sending", compose.canSend())
        compose.screenshot("composer-upload-failed")
        val id = server.requests.first { it.path.startsWith("/agents/${chat.session}/attachments/") }.path.substringAfterLast('/')
        val base = "/agents/${chat.session}/attachments"
        server.respond("GET", "$base/$id") { CompanionTestServer.error(404, "not_found") }
        server.on("POST", base) { """{"id":"$id","status":"uploading","uploaded_bytes":0}""" }
        server.respond("POST", "$base/$id/chunks") { hold.await(20, TimeUnit.SECONDS); CompanionTestServer.ok("""{"id":"$id","status":"uploading","uploaded_bytes":${file.length()}}""") }
        server.on("POST", "$base/$id/seal") { """{"id":"$id","status":"ready","uploaded_bytes":${file.length()}}""" }
        compose.onNodeWithContentDescription(string(R.string.chat_upload_retry, "lab-report.txt")).performClick()
        compose.waitUntil(15_000) { compose.showsText(string(R.string.chat_upload_uploading)) }
        compose.screenshot("composer-upload-uploading")
        hold.countDown()
        compose.waitUntil(15_000) { compose.showsText(string(R.string.chat_upload_ready)) }
        compose.screenshot("composer-upload-ready")
        compose.waitForTag("composer-send")
        compose.onNodeWithTag("composer-send").performClick()
        compose.waitUntil(15_000) { server.requests("POST", "/agents/${chat.session}/messages").isNotEmpty() }
        val body = JSONObject(chat.lastBody("POST", "/agents/${chat.session}/messages"))
        Assert.assertEquals(id, body.getJSONObject("metadata").getJSONArray("attachments").getString(0))
        compose.waitUntil(10_000) { !compose.hasTag("attachment-previews") }
    }

    @Test fun dictationOffNetworkDisablesMicWithReason() {
        probeStatus = 403
        open()
        compose.onNodeWithTag("composer-mic").performClick()
        compose.waitUntil(15_000) { compose.showsText(string(R.string.chat_dictation_off_network)) }
        Assert.assertFalse("nothing is recorded off the home network", compose.hasTag("dictation-recording"))
        // The snackbar sits above the composer: the field it points to stays uncovered (DESIGN ACC-3).
        val snackbar = compose.onNodeWithTag("conversation-snackbar").fetchSemanticsNode().boundsInWindow
        val composerTop = compose.onNodeWithTag("composer").fetchSemanticsNode().boundsInWindow.top
        Assert.assertTrue("the snackbar ends at ${snackbar.bottom}, the composer starts at $composerTop", snackbar.height > 0 && snackbar.bottom <= composerTop + 1)
        compose.onNodeWithTag("composer-field").assertIsDisplayed()
        compose.waitUntil(10_000) {
            compose.onAllNodes(hasTestTag("composer-mic")).fetchSemanticsNodes().any {
                it.config.getOrElseNullable(SemanticsProperties.StateDescription) { null } == string(R.string.chat_dictate_off_network)
            }
        }
        compose.screenshot("dictation-off-network")
    }

    @Test fun dictationRecordsAndInsertsIntoTheDraft() {
        val transcribing = CountDownLatch(1)
        uploadAnswer = null
        open()
        // The mic takes the send button's place while the field is empty (§1.4 `[mic ↔ send]`).
        compose.onNodeWithTag("composer-mic").performClick()
        compose.waitForTag("dictation-recording", 15_000)
        compose.screenshot("dictation-recording")
        voice.dispatcher.let { inner ->
            voice.dispatcher = object : Dispatcher() {
                override fun dispatch(request: RecordedRequest): MockResponse {
                    if (request.method == "POST" && request.path == "/upload") transcribing.await(20, TimeUnit.SECONDS)
                    return inner.dispatch(request)
                }
            }
        }
        compose.onNodeWithTag("dictation-stop").performClick()
        compose.waitForTag("dictation-transcribing", 15_000)
        compose.screenshot("dictation-transcribing")
        transcribing.countDown()
        compose.waitUntil(20_000) {
            compose.onAllNodes(hasTestTag("composer-field") and hasText("Tag the release after the lab run", substring = true)).fetchSemanticsNodes().isNotEmpty()
        }
        Assert.assertFalse("text is inserted, never attached", compose.hasTag("attachment-previews"))
    }

    @Test fun dictationFailureKeepsClipForRetry() {
        uploadAnswer = MockResponse().setResponseCode(503).setBody("starting")
        open()
        compose.onNodeWithTag("composer-mic").performClick()
        compose.waitForTag("dictation-recording", 15_000)
        compose.onNodeWithTag("dictation-stop").performClick()
        compose.waitForTag("dictation-clip", 20_000)
        compose.onNodeWithText(string(R.string.chat_clip_not_transcribed)).assertExists()
        compose.screenshot("dictation-clip-kept")
        Assert.assertEquals(1, ConversationServices.dictationOverride!!.pendingClips().size)
        uploadAnswer = null
        probeStatus = 405
        compose.onNodeWithTag("clip-retry").performClick()
        compose.waitUntil(20_000) {
            compose.onAllNodes(hasTestTag("composer-field") and hasText("Tag the release after the lab run", substring = true)).fetchSemanticsNodes().isNotEmpty()
        }
        compose.waitUntil(10_000) { !compose.hasTag("dictation-clip") }
        Assert.assertTrue("a transcribed clip is deleted", ConversationServices.dictationOverride!!.pendingClips().isEmpty())
    }

    @Test fun cancellingARecordingKeepsNothing() {
        open()
        compose.onNodeWithTag("composer-mic").performClick()
        compose.waitForTag("dictation-recording", 15_000)
        compose.onNodeWithTag("dictation-cancel").performClick()
        compose.waitUntil(10_000) { !compose.hasTag("dictation-recording") }
        Assert.assertTrue(ConversationServices.dictationOverride!!.pendingClips().isEmpty())
        Assert.assertTrue(voice.requestCount <= 1)
    }

    @Test fun hardwareEnterSendsAndShiftEnterAddsALine() {
        open()
        compose.onNodeWithTag("composer-field").performTextReplacement("Line one")
        compose.onNodeWithTag("composer-field").performKeyInput {
            keyDown(androidx.compose.ui.input.key.Key.ShiftLeft); pressKey(androidx.compose.ui.input.key.Key.Enter); keyUp(androidx.compose.ui.input.key.Key.ShiftLeft)
        }
        Assert.assertTrue("Shift+Enter keeps the draft", server.requests("POST", "/agents/${chat.session}/messages").isEmpty())
        compose.onNodeWithTag("composer-field").performKeyInput { pressKey(androidx.compose.ui.input.key.Key.Enter) }
        compose.waitUntil(10_000) { server.requests("POST", "/agents/${chat.session}/messages").isNotEmpty() }
        val content = JSONObject(chat.lastBody("POST", "/agents/${chat.session}/messages")).getString("content")
        Assert.assertTrue("\"$content\"", content.startsWith("Line one"))
    }
}
