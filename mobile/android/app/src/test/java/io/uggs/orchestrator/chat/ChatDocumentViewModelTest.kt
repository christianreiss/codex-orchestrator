package io.uggs.orchestrator.chat

import androidx.compose.foundation.text.input.setTextAndPlaceCursorAtEnd
import androidx.lifecycle.ViewModelStore
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatRepository
import io.uggs.orchestrator.chat.ui.ChatDocumentViewModel
import io.uggs.orchestrator.chat.ui.DocumentEffect
import io.uggs.orchestrator.chat.ui.DocumentFrame
import io.uggs.orchestrator.chat.ui.DocumentUi
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.store.BlobWriter
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.json
import io.uggs.orchestrator.support.MockApi.Companion.ok
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.JsonPrimitive
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotNull
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.Executors

/** A document beside its conversation: which version is on show, changing it, its preview and the way into the project. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatDocumentViewModelTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockApi()
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val chat by lazy { ChatRepository(scope, ChatApi(server.client()), BlobWriter(EncryptedFileStore(File(tmp.root, "chat.bin"), testCipher(), 1_000_000)), "owner", { 0L }) }
    private val store = ViewModelStore()

    @Before fun setup() { Dispatchers.setMain(main); conversation(2) }
    @After fun close() { store.clear(); scope.cancel(); Dispatchers.resetMain(); main.close(); server.close() }

    private fun conversation(version: Int, project: String? = null) = server.on("GET /chat/conversations/c1", ok(
        """{"conversation":{"id":"c1","project_id":${project?.let { "\"$it\"" }}},"messages":[],"run":null,"documents":[{"id":"d1","title":"Plan","kind":"markdown","version":$version}]}""",
    ))
    private fun document(version: Int, newest: Int = version, kind: String = "markdown", trusted: Boolean = true, content: String = "text $version"): MockResponse = ok(
        """{"id":"d1","title":"Plan","kind":"$kind","version":$version,"content":${AppJson.encodeToString(JsonPrimitive.serializer(), JsonPrimitive(content))},"trusted":$trusted,
            "versions":[${(1..newest).joinToString(",") { """{"version":$it,"by":"${if (it % 2 == 0) "user" else "assistant"}","created_at":"2026-12-29T10:00:00Z"}""" }}]}""",
    )
    private var opened = 0
    private fun open(version: Int?) = ChatDocumentViewModel(chat, "c1", "d1", version).also { store.put("vm-${opened++}", it) }
    private suspend fun ChatDocumentViewModel.until(check: (DocumentUi) -> Boolean): DocumentUi = withTimeout(5_000) { ui.first(check) }
    private fun gets() = server.calls("GET /chat/documents/d1").map { it.path!!.substringAfter("/documents/d1") }

    @Test fun whoOpenedTheNewestVersionFollowsWhatComesAfterIt() = runBlocking {
        server.on("GET /chat/documents/d1?version=2", document(2)).on("GET /chat/documents/d1", document(3))
        val vm = open(2)
        assertEquals("text 2", vm.until { it.document != null }.document!!.content)
        assertFalse(vm.ui.value.old)
        conversation(3)
        chat.load("c1")
        val now = vm.until { it.document?.version == 3 }
        assertEquals("text 3", now.document!!.content)
        assertEquals(listOf("?version=2", ""), gets())
    }

    @Test fun anOlderVersionStaysWhereItIs() = runBlocking {
        server.on("GET /chat/documents/d1?version=1", document(1, newest = 2)).on("GET /chat/documents/d1", document(3))
        val vm = open(1)
        assertTrue(vm.until { it.document != null }.old)
        conversation(3)
        chat.load("c1")
        vm.until { it.latest == 3 }
        delay(100)
        assertEquals(1, vm.ui.value.document!!.version)
        vm.choose(3)
        assertFalse(vm.until { it.document?.version == 3 }.old)
    }

    @Test fun aNewVersionWaitsWhileSomebodyEdits() = runBlocking {
        server.on("GET /chat/documents/d1?version=2", document(2)).on("GET /chat/documents/d1", document(3))
        val vm = open(2)
        vm.until { it.document != null }
        vm.edit()
        conversation(3)
        chat.load("c1")
        vm.until { it.latest == 3 }
        delay(100)
        assertEquals("text 2", vm.ui.value.document!!.content)
        vm.stopEditing()
        assertEquals("text 3", vm.until { it.document?.version == 3 }.document!!.content)
    }

    @Test fun aSavedTextIsTheNewVersion() = runBlocking {
        server.on("GET /chat/documents/d1?version=2", document(2)).on("PUT /chat/documents/d1", document(3, content = "mine"))
        val vm = open(2)
        vm.until { it.document != null }
        vm.edit()
        assertFalse(vm.ui.value.editing!!.dirty)
        vm.ui.value.editing!!.typed.setTextAndPlaceCursorAtEnd("mine")
        assertTrue(vm.ui.value.editing!!.dirty)
        vm.save()
        val now = vm.until { it.document?.version == 3 }
        assertNull(now.editing)
        assertEquals(parseObject("""{"base_version":2,"content":"mine"}"""), parseObject(server.calls("PUT /chat/documents/d1").single().body.readUtf8()))
    }

    @Test fun aTextThatWasOvertakenIsKept() = runBlocking {
        server.on("GET /chat/documents/d1?version=2", document(2)).on("GET /chat/documents/d1", document(3))
            .on("PUT /chat/documents/d1", error(409, "chat_document_changed"), error(409, "chat_document_full"))
        val vm = open(2)
        vm.until { it.document != null }
        vm.edit()
        vm.ui.value.editing!!.typed.setTextAndPlaceCursorAtEnd("mine")
        vm.save()
        val overtaken = vm.until { it.overtaken }
        assertEquals("mine", overtaken.editing!!.typed.text.toString())
        assertNull(overtaken.notSaved)
        // Every other refusal is no overtaking.
        vm.save()
        assertEquals("chat_document_full", vm.until { it.notSaved != null }.notSaved!!.errorCode)
        vm.takeNewest()
        val newest = vm.until { it.document?.version == 3 }
        assertNull(newest.editing)
        assertFalse(newest.overtaken)
    }

    @Test fun anOlderVersionBecomesTheNewestAgain() = runBlocking {
        server.on("GET /chat/documents/d1?version=1", document(1, newest = 3)).on("GET /chat/documents/d1", document(3)).on("PUT /chat/documents/d1", document(4, content = "text 1"))
        val vm = open(1)
        vm.until { it.document != null }
        vm.restore()
        assertFalse(vm.until { it.document?.version == 4 }.old)
        assertEquals(parseObject("""{"base_version":3,"content":"text 1"}"""), parseObject(server.calls("PUT /chat/documents/d1").single().body.readUtf8()))
    }

    @Test fun textThatWasLeftWithoutAQuestionIsStillThere() = runBlocking {
        server.on("GET /chat/documents/d1", document(2))
        val vm = open(null)
        vm.until { it.document != null }
        vm.edit()
        vm.ui.value.editing!!.typed.setTextAndPlaceCursorAtEnd("half a thought")
        store.clear()
        val again = open(null)
        assertEquals("half a thought", again.until { it.document != null }.editing!!.typed.text.toString())
        again.stopEditing()
        store.clear()
        assertNull("what was discarded does not come back", open(null).until { it.document != null }.editing)
    }

    @Test fun aPageWithTextFromOutsideStartsOnlyAfterATap() = runBlocking {
        server.on("GET /chat/documents/d1", document(2, kind = "html", trusted = false)).on("GET /chat/documents/d1/view", page(POLICY))
        val vm = open(null)
        assertEquals(DocumentFrame.Asks, vm.until { it.frame != null }.frame)
        assertTrue(server.calls("GET /chat/documents/d1/view").isEmpty())
        vm.startPreview()
        val ready = vm.until { it.frame is DocumentFrame.Ready }.frame as DocumentFrame.Ready
        assertEquals(POLICY, ready.page.policy)
        assertEquals("?version=2", server.calls("GET /chat/documents/d1/view").single().path!!.substringAfter("/view"))
    }

    @Test fun aPageWithoutItsPolicyIsNotShown() = runBlocking {
        server.on("GET /chat/documents/d1", document(2, kind = "react")).on("GET /chat/documents/d1/view", page(null), page("default-src *"), page(POLICY))
        val vm = open(null)
        assertTrue(vm.until { it.frame is DocumentFrame.Failed }.document!!.trusted)
        vm.startPreview()
        vm.until { it.frame is DocumentFrame.Failed && server.calls("GET /chat/documents/d1/view").size == 2 }
        vm.startPreview()
        assertNotNull(vm.until { it.frame is DocumentFrame.Ready })
    }

    @Test fun aTakenNameIsAskedAboutBeforeItIsReplaced() = runBlocking {
        conversation(2, project = "p1")
        server.on("GET /chat/documents/d1", document(2)).on("GET /chat/projects", ok("""{"projects":[{"id":"p0","name":"Other"},{"id":"p1","name":"Iris","writable":true}]}"""))
            .on("POST /chat/documents/d1/project", json(409, """{"status":"error","code":"chat_project_file_exists","file":{"id":"f9","name":"Plan.md"}}"""), ok("""{"name":"Plan.md","project_id":"p1","project":"Iris"}"""))
        val vm = open(null)
        assertEquals("Iris", vm.until { it.project != null && it.document != null }.project!!.name)
        vm.keep()
        assertEquals("f9", vm.until { it.taken != null }.taken!!.id)
        vm.keep("f9")
        val kept = withTimeout(5_000) { vm.effect.first() } as DocumentEffect.Kept
        assertEquals("Plan.md" to "Iris", kept.document.name to kept.document.project)
        assertNull(vm.until { !it.keeping }.taken)
    }

    @Test fun aProjectThatOthersOwnIsNotOffered() = runBlocking {
        conversation(2, project = "p1")
        server.on("GET /chat/documents/d1", document(2)).on("GET /chat/projects", ok("""{"projects":[{"id":"p1","name":"Iris","writable":false}]}"""))
        val vm = open(null)
        vm.until { it.document != null }
        withTimeout(5_000) { while (server.calls("GET /chat/projects").isEmpty()) delay(20) }
        delay(100)
        assertNull(vm.ui.value.project)
    }

    private fun page(policy: String?) = MockResponse().setBody("<p>hello</p>").setHeader("Content-Type", "text/html").apply { policy?.let { setHeader("Content-Security-Policy", it) } }
    private companion object { const val POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline'" }
}
