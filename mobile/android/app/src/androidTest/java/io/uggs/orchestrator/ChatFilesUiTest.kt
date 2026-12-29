package io.uggs.orchestrator

import android.app.Activity
import android.app.Instrumentation
import android.content.Intent
import android.content.IntentFilter
import android.graphics.Bitmap
import android.view.View
import android.view.ViewGroup
import android.webkit.WebView
import androidx.activity.ComponentActivity
import androidx.activity.compose.setContent
import androidx.compose.runtime.Composable
import androidx.compose.ui.test.assertIsDisplayed
import androidx.compose.ui.test.assertTextContains
import androidx.compose.ui.test.hasText
import androidx.compose.ui.test.junit4.v2.createEmptyComposeRule
import androidx.compose.ui.test.onAllNodesWithTag
import androidx.compose.ui.test.onFirst
import androidx.compose.ui.test.onNodeWithTag
import androidx.compose.ui.test.onNodeWithText
import androidx.compose.ui.test.performClick
import androidx.compose.ui.test.performTextReplacement
import androidx.core.view.children
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.ui.ChatActions
import io.uggs.orchestrator.chat.ui.ChatDocumentEntry
import io.uggs.orchestrator.chat.ui.ChatFileEntry
import io.uggs.orchestrator.chat.ui.ConversationFilesSheet
import io.uggs.orchestrator.harness.CompanionTestServer
import io.uggs.orchestrator.harness.screenshot
import io.uggs.orchestrator.harness.waitForTag
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.theme.OrchestratorTheme
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonPrimitive
import kotlinx.serialization.json.int
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import okhttp3.mockwebserver.MockResponse
import okio.Buffer
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.runner.RunWith
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference

/** Files and documents of Iris Chat: looking at them, changing a document, taking them along. */
@RunWith(AndroidJUnit4::class)
class ChatFilesUiTest {
    @get:Rule(order = 0) val server = CompanionTestServer()
    @get:Rule(order = 1) val compose = createEmptyComposeRule()
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val context get() = instrumentation.targetContext
    private lateinit var scenario: ActivityScenario<ComponentActivity>
    private val left = AtomicInteger()
    private val navigator = object : AppNavigator by AppNavigator.None { override fun back() { left.incrementAndGet() } }

    @Before fun setup() {
        server.seedPairing()
        server.on("GET", "/chat/conversations/c1") { """{"conversation":{"id":"c1","title":"Launch"},"messages":[],"run":null,"documents":[{"id":"d1","title":"Launch plan","kind":"markdown","version":2}]}""" }
        scenario = ActivityScenario.launch(ComponentActivity::class.java)
    }
    @After fun close() = scenario.close()

    private fun show(content: @Composable (SessionGraph) -> Unit) {
        val session = checkNotNull(server.graph.session.value)
        scenario.onActivity { it.setContent { OrchestratorTheme { content(session) } } }
    }
    private fun document(version: Int, content: String, kind: String = "markdown", trusted: Boolean = true) =
        """{"id":"d1","title":"Launch plan","kind":"$kind","version":$version,"content":${JsonPrimitive(content)},"trusted":$trusted,"versions":[${(1..version).joinToString(",") {
            """{"version":$it,"by":"${if (it % 2 == 0) "user" else "assistant"}","created_at":"2026-12-29T10:0$it:00Z"}""" }}]}"""
    private fun text(id: Int) = context.getString(id)
    private fun waitForText(text: String) = compose.waitUntil(15_000) { compose.onAllNodes(hasText(text, substring = true)).fetchSemanticsNodes().isNotEmpty() }
    /** Where [element] of the page on show stands in the window. */
    private fun topOfPage(element: String): Float {
        fun find(view: View): WebView? = view as? WebView ?: (view as? ViewGroup)?.children?.firstNotNullOfOrNull(::find)
        val answer = AtomicReference<String>()
        var at = 0
        compose.waitUntil(10_000) {
            scenario.onActivity { activity -> find(activity.window.decorView)?.let { web -> at = IntArray(2).also(web::getLocationInWindow)[1]; web.evaluateJavascript("document.querySelector('$element')?.getBoundingClientRect().top") { answer.set(it) } } }
            answer.get()?.toFloatOrNull() != null
        }
        println("page at $at, $element at ${answer.get()}")
        return at + answer.get().toFloat() * context.resources.displayMetrics.density
    }
    private fun back() = scenario.onActivity { it.onBackPressedDispatcher.onBackPressed() }

    @Test fun aDocumentIsReadChangedAndSaved() {
        server.on("GET", "/chat/documents/d1") { document(2, PLAN) }
        server.on("PUT", "/chat/documents/d1") { document(3, "# Launch\n\nOn Friday.") }
        show { ChatDocumentEntry(it, "c1", "d1", 2, navigator) }
        waitForText("Tell the team")
        compose.screenshot("chat-document")
        compose.onNodeWithTag("document-source-tab").performClick()
        waitForText("## Steps")
        compose.onNodeWithTag("document-edit").performClick()
        compose.waitForTag("document-editor")
        compose.screenshot("chat-document-edit")
        compose.onNodeWithTag("document-editor").performTextReplacement("# Launch\n\nOn Friday.")
        compose.onNodeWithTag("document-save").performClick()
        waitForText("On Friday.")
        val body = Json.parseToJsonElement(server.requests("PUT", "/chat/documents/d1").single().body).jsonObject
        assertEquals(2, body.getValue("base_version").jsonPrimitive.int)
        assertEquals("# Launch\n\nOn Friday.", body.getValue("content").jsonPrimitive.content)
        compose.waitForTag("document-edit")
        compose.onNodeWithTag("document-versions").performClick()
        compose.waitForTag("document-versions-sheet")
        compose.screenshot("chat-document-versions")
        compose.onNodeWithTag("version-1").performClick()
        compose.waitUntil(10_000) { server.requests("GET", "/chat/documents/d1").any { it.query == "version=1" } }
    }

    @Test fun leavingAChangedTextAsksFirst() {
        server.on("GET", "/chat/documents/d1") { document(2, PLAN) }
        show { ChatDocumentEntry(it, "c1", "d1", 2, navigator) }
        compose.waitForTag("document-edit")
        compose.onNodeWithTag("document-edit").performClick()
        compose.waitForTag("document-editor")
        compose.onNodeWithTag("document-editor").performTextReplacement("Half a thought")
        back()
        compose.onNodeWithText(text(R.string.ichat_f_discard_title)).assertIsDisplayed()
        compose.screenshot("chat-document-discard")
        compose.onNodeWithText(text(R.string.action_cancel)).performClick()
        compose.onNodeWithTag("document-editor").assertTextContains("Half a thought")
        back()
        compose.onNodeWithTag("confirm-dialog-confirm").performClick()
        waitForText("Tell the team")
        assertEquals("the document itself was not left", 0, left.get())
        compose.onNodeWithTag("back").performClick()
        compose.waitUntil(5_000) { left.get() == 1 }
        assertTrue(server.requests("PUT", "/chat/documents/d1").isEmpty())
    }

    @Test fun aTextThatWasOvertakenStays() {
        server.on("GET", "/chat/documents/d1") { document(2, PLAN) }
        server.respond("PUT", "/chat/documents/d1") { CompanionTestServer.error(409, "chat_document_changed") }
        show { ChatDocumentEntry(it, "c1", "d1", 2, navigator) }
        compose.waitForTag("document-edit")
        compose.onNodeWithTag("document-edit").performClick()
        compose.waitForTag("document-editor")
        compose.onNodeWithTag("document-editor").performTextReplacement("Mine")
        compose.onNodeWithTag("document-save").performClick()
        compose.waitForTag("document-overtaken")
        compose.onNodeWithTag("document-editor").assertTextContains("Mine")
        compose.screenshot("chat-document-overtaken")
        server.on("GET", "/chat/documents/d1") { document(3, "Theirs") }
        compose.onNodeWithTag("document-take-newest").performClick()
        waitForText("Theirs")
    }

    @Test fun aPageWithTextFromOutsideStartsOnlyAfterATap() {
        server.on("GET", "/chat/documents/d1") { document(1, "<p>Hello</p>", kind = "html", trusted = false) }
        server.respond("GET", "/chat/documents/d1/view") {
            MockResponse().setHeader("Content-Type", "text/html; charset=utf-8").setHeader("Content-Security-Policy", "sandbox allow-scripts; default-src 'none'; style-src 'unsafe-inline'").setBody("<!doctype html><h1>Hello</h1>")
        }
        show { ChatDocumentEntry(it, "c1", "d1", null, navigator) }
        compose.waitForTag("preview-asks")
        compose.screenshot("chat-preview-asks")
        assertTrue(server.requests("GET", "/chat/documents/d1/view").isEmpty())
        compose.onNodeWithText(text(R.string.ichat_f_show_preview)).performClick()
        compose.waitForTag("document-preview")
        assertEquals("version=1", server.requests("GET", "/chat/documents/d1/view").single().query)
        compose.screenshot("chat-preview")
        assertEquals("the page begins where its place begins", 0f, topOfPage("h1") - compose.onNodeWithTag("document-preview").fetchSemanticsNode().boundsInWindow.top, 40 * context.resources.displayMetrics.density)
        compose.onNodeWithTag("document-source-tab").performClick()
        waitForText("<p>Hello</p>")
    }

    @Test fun aDocumentIsGivenToAnAgent() {
        server.on("GET", "/me") { io.uggs.orchestrator.harness.Fixtures.read("shell/me-operator.json") }
        server.on("GET", "/chat/documents/d1") { document(2, PLAN) }
        server.on("GET", "/chat/agents") { """{"agents":[{"id":"a1","name":"Sabina","engine":"claude","host":"web01.example.org","presence":"listening","task":"Docs","directory":"/srv"}],"hosts":[{"id":7,"name":"db01.example.org","engines":["codex","claude"],"directory":"/root","recent":[]}]}""" }
        server.on("POST", "/chat/documents/d1/handover") { """{"id":"x","kind":"request_work","state":"done"}""" }
        show { ChatDocumentEntry(it, "c1", "d1", 2, navigator) }
        compose.waitForTag("document-menu")
        scenario.onActivity { }
        compose.waitUntil(10_000) { server.graph.session.value?.me?.current != null }
        compose.onNodeWithTag("document-menu").performClick()
        compose.waitForTag("document-give")
        compose.screenshot("chat-document-menu")
        compose.onNodeWithTag("document-give").performClick()
        compose.waitForTag("give-who")
        compose.onNodeWithTag("give-who").performClick()
        compose.waitForTag("give-to-a1")
        compose.onNodeWithTag("give-to-a1").performClick()
        compose.screenshot("chat-document-give")
        compose.onNodeWithTag("give-confirm").performClick()
        compose.waitUntil(10_000) { server.requests("POST", "/chat/documents/d1/handover").isNotEmpty() }
        val body = Json.parseToJsonElement(server.requests("POST", "/chat/documents/d1/handover").single().body).jsonObject
        assertEquals("a1", body.getValue("to").jsonPrimitive.content)
        assertEquals(2, body.getValue("version").jsonPrimitive.int)
    }

    @Test fun aTableShowsItsSheets() {
        server.on("GET", "/chat/files/f1/preview") { """{"type":"table","sheets":[{"name":"Sales","rows":[["Month","Amount"],["January","1200"],["February","900"]],"more":true},{"name":"Costs","rows":[["Item","Price"],["Paper","12"]],"more":false}]}""" }
        show { ChatFileEntry(it, FileRef("f1", "report.xlsx", sizeBytes = 5_000, kind = "table"), navigator) }
        compose.waitForTag("file-table")
        waitForText("February")
        compose.onNodeWithTag("sheet-more").assertIsDisplayed()
        compose.screenshot("chat-file-table")
        compose.onNodeWithTag("sheet-1").performClick()
        waitForText("Paper")
        compose.onNodeWithTag("back").performClick()
        compose.waitUntil(5_000) { left.get() == 1 }
    }

    @Test fun aTextSaysThatItGoesOn() {
        server.on("GET", "/chat/files/f1/preview") { """{"type":"text","text":"fun main() {\n}","truncated":true}""" }
        show { ChatFileEntry(it, FileRef("f1", "main.kt", "text/plain", 5_000, "text"), navigator) }
        waitForText("fun main() {")
        compose.onNodeWithTag("source-note").assertIsDisplayed()
        compose.screenshot("chat-file-text")
    }

    @Test fun aPageCanBeLookedAtAlone() {
        server.on("GET", "/chat/files/f1/preview") { """{"type":"pages","count":3}""" }
        for (page in 1..3) server.respond("GET", "/chat/files/f1/pages/$page") { png() }
        show { ChatFileEntry(it, FileRef("f1", "offer.pdf", "application/pdf", 90_000, "pdf"), navigator) }
        val first = context.getString(R.string.ichat_f_page, 1, 3)
        compose.waitUntil(15_000) { compose.onAllNodes(androidx.compose.ui.test.hasContentDescription(first) and androidx.compose.ui.test.hasClickAction()).fetchSemanticsNodes().isNotEmpty() }
        compose.screenshot("chat-file-pages")
        compose.onNode(androidx.compose.ui.test.hasContentDescription(first) and androidx.compose.ui.test.hasClickAction()).performClick()
        compose.waitForTag("file-page-alone")
        compose.screenshot("chat-file-page")
        back()
        compose.waitForTag("file-pages")
        assertEquals(0, left.get())
    }

    @Test fun aFileThatCannotBeShownGoesToAnotherApp() {
        server.on("GET", "/chat/files/f1/preview") { """{"type":"none"}""" }
        server.respond("GET", "/chat/files/f1") { MockResponse().setHeader("Content-Type", "application/octet-stream").setBody("bytes") }
        show { ChatFileEntry(it, FileRef("f1", "backup.tar", sizeBytes = 5, kind = "archive"), navigator) }
        compose.waitForTag("file-none")
        compose.screenshot("chat-file-none")
        val chooser: Instrumentation.ActivityMonitor = instrumentation.addMonitor(IntentFilter(Intent.ACTION_CHOOSER), Instrumentation.ActivityResult(Activity.RESULT_CANCELED, null), true)
        try {
            compose.onNodeWithTag("file-share").performClick()
            compose.waitUntil(10_000) { chooser.hits == 1 }
            compose.onNodeWithText(text(R.string.ichat_f_open_with)).performClick()
            compose.waitUntil(10_000) { chooser.hits == 2 }
        } finally { instrumentation.removeMonitor(chooser) }
        assertEquals("fetched once", 1, server.requests("GET", "/chat/files/f1").size)
    }

    @Test fun theSheetOpensDocumentsAndFiles() {
        val opened = mutableListOf<String>()
        val actions = ChatActions({ opened += it.id }, { opened += it.id }, {}, {}, {}, {}, {}, { _, _, _ -> }, {}, {})
        show { ConversationFilesSheet(listOf(DocumentRef("d1", "Launch plan", version = 2)), listOf(FileRef("f1", "report.xlsx", sizeBytes = 5_000, kind = "table"), FileRef("f2", "chart.png", "image/png", 9_000, "image")), actions) { opened += "closed" } }
        compose.waitForTag("chat-files-sheet")
        compose.screenshot("chat-files-sheet")
        compose.onNodeWithTag("files-document").performClick()
        compose.onAllNodesWithTag("files-file").onFirst().performClick()
        compose.waitForIdle()
        assertEquals(listOf("closed", "d1", "closed", "f1"), opened)
    }

    private fun png(): MockResponse {
        val out = Buffer()
        Bitmap.createBitmap(420, 594, Bitmap.Config.ARGB_8888).apply { eraseColor(android.graphics.Color.WHITE) }.compress(Bitmap.CompressFormat.PNG, 100, out.outputStream())
        return MockResponse().setHeader("Content-Type", "image/png").setBody(out)
    }
    private companion object { const val PLAN = "# Launch\n\nWe start **next week**.\n\n## Steps\n\n1. Tell the team\n2. Press the button\n\n```sh\n./launch.sh\n```" }
}
