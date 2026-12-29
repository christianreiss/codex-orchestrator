package io.uggs.orchestrator.chat

import androidx.compose.ui.geometry.Offset
import androidx.compose.ui.geometry.Size
import androidx.lifecycle.ViewModelStore
import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.DocumentRef
import io.uggs.orchestrator.chat.data.ConversationDetail
import io.uggs.orchestrator.chat.data.Conversation
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.Message
import io.uggs.orchestrator.chat.data.Part
import io.uggs.orchestrator.chat.data.Run
import io.uggs.orchestrator.chat.data.RunState
import io.uggs.orchestrator.chat.data.Thread
import io.uggs.orchestrator.chat.ui.ChatFileViewModel
import io.uggs.orchestrator.chat.ui.FileView
import io.uggs.orchestrator.chat.ui.ZOOM_MAX
import io.uggs.orchestrator.chat.ui.Zoom
import io.uggs.orchestrator.chat.ui.by
import io.uggs.orchestrator.chat.ui.columnTexts
import io.uggs.orchestrator.chat.ui.fitted
import io.uggs.orchestrator.chat.ui.isCode
import io.uggs.orchestrator.chat.ui.isolates
import io.uggs.orchestrator.chat.ui.newestVersion
import io.uggs.orchestrator.chat.ui.textBlocks
import io.uggs.orchestrator.chat.ui.withoutPeers
import io.uggs.orchestrator.core.network.getOrThrow
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.ExperimentalCoroutinesApi
import kotlinx.coroutines.asCoroutineDispatcher
import kotlinx.coroutines.flow.first
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.test.resetMain
import kotlinx.coroutines.test.setMain
import kotlinx.coroutines.withTimeout
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.util.concurrent.Executors

/** What the page of a file shows, and the rules behind it. */
@OptIn(ExperimentalCoroutinesApi::class)
class ChatFileViewTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockApi()
    private val main = Executors.newSingleThreadExecutor().asCoroutineDispatcher()
    private val store = ViewModelStore()

    @Before fun setup() = Dispatchers.setMain(main)
    @After fun close() { store.clear(); Dispatchers.resetMain(); main.close(); server.close() }

    private fun open(name: String, kind: String): ChatFileViewModel {
        val api = ChatApi(server.client())
        return ChatFileViewModel(ChatFileStore(api, File(tmp.root, "files")), api, FileRef("f1", name, kind = kind)).also { store.put(name, it) }
    }
    private suspend fun ChatFileViewModel.shown(): FileView = withTimeout(5_000) { view.first { it != FileView.Loading } }

    @Test fun aPictureIsFetchedWithoutAskingHow() = runBlocking {
        server.on("GET /chat/files/f1", MockResponse().setBody("png"))
        assertEquals("png", (open("chart.png", "image").shown() as FileView.Picture).file.readText())
        assertTrue(server.calls("GET /chat/files/f1/preview").isEmpty())
    }

    @Test fun pagesAreFetchedOneByOneAndOnce() = runBlocking {
        server.on("GET /chat/files/f1/preview", ok("""{"type":"pages","count":3}""")).on("GET /chat/files/f1/pages/2", MockResponse().setBody("second"))
        val vm = open("offer.pdf", "pdf")
        assertEquals(FileView.Pages(3), vm.shown())
        repeat(2) { assertEquals("second", vm.page(2).getOrThrow().readText()) }
        assertEquals(1, server.calls("GET /chat/files/f1/pages/2").size)
    }

    @Test fun whatCannotBeShownSaysSoAndAFailureCanBeTriedAgain() = runBlocking {
        server.on("GET /chat/files/f1/preview", error(503, "chat_disabled"), ok("""{"type":"none"}"""), ok("""{"type":"text","text":"a\nb","truncated":true}"""))
        val vm = open("backup.tar", "archive")
        assertEquals("chat_disabled", (vm.shown() as FileView.Failed).error.errorCode)
        vm.load()
        assertEquals(FileView.None, withTimeout(5_000) { vm.view.first { it == FileView.None } })
        vm.load()
        assertEquals(FileView.Words(listOf("a\nb"), code = true, truncated = true), withTimeout(5_000) { vm.view.first { it is FileView.Words } })
    }

    @Test fun aTextIsCutIntoPiecesWithoutLosingALine() {
        val lines = (1..500).map { if (it % 7 == 0) "" else "line $it" }
        val blocks = textBlocks(lines.joinToString("\n"))
        assertTrue(blocks.size > 5)
        assertEquals(lines, blocks.flatMap { it.split("\n") })
        assertTrue("one endless line is cut as well", textBlocks("x".repeat(100_000)).all { it.length <= 4_000 })
        assertEquals(listOf(""), textBlocks(""))
        assertEquals(listOf("a\nb"), textBlocks("a\r\nb"))
    }

    @Test fun onlyWhatIsWrittenToBeReadIsSetAsProse() {
        assertEquals(listOf(false, false, false), listOf("notes.txt", "README.MD", "docs/letter.docx").map(::isCode))
        assertEquals(listOf(true, true, true, true), listOf("main.kt", "Makefile", "my.dir/run", "app.log").map(::isCode))
    }

    @Test fun aColumnIsAsWideAsItsLongestLine() {
        assertEquals(listOf("Amount", "second line", "x"), columnTexts(listOf(listOf("Amount", "Note"), listOf("7", "a\nsecond line", "x"), emptyList())))
        assertEquals(emptyList<String>(), columnTexts(emptyList()))
    }

    @Test fun aPictureStaysInItsFrame() {
        val frame = Size(400f, 800f)
        val size = fitted(200, 100, frame)
        assertEquals(Size(400f, 200f), size)
        // The point under the fingers stays there.
        val at = Offset(100f, 20f)
        val close = Zoom().by(5f, at, Offset.Zero, frame, size)
        assertEquals(5f, close.scale)
        assertEquals(Offset(-400f, -80f), close.offset)
        assertEquals("the edge comes no further in than the frame", Offset(800f, -80f), close.by(1f, Offset.Zero, Offset(5_000f, 0f), frame, size).offset)
        assertEquals("what fits stands in the middle", 0f, close.by(0.4f, Offset.Zero, Offset(0f, 90f), frame, size).offset.y)
        assertEquals(Zoom(), close.by(0.01f, at, Offset.Zero, frame, size))
        assertEquals(ZOOM_MAX, close.by(50f, at, Offset.Zero, frame, size).scale)
    }

    @Test fun theNewestVersionIsAlsoTheOneThatWasJustWritten() {
        fun part(version: Int, id: String = "d1") = Part.Document(DocumentRef(id, version = version))
        val answer = Message("m1", status = "running", parts = listOf(part(2)))
        val thread = Thread("c1", ConversationDetail(Conversation("c1"), listOf(answer), Run("r1", "m1"), listOf(DocumentRef("d1", version = 3))))
        assertEquals(3, newestVersion(thread, "d1"))
        assertEquals(4, newestVersion(thread.copy(live = RunState(5, listOf(part(4), part(9, "other")))), "d1"))
        assertEquals(0, newestVersion(Thread("c1"), "d1"))
    }

    @Test fun aPreviewNeedsThePolicyThatIsolatesIt() {
        assertTrue(isolates("sandbox allow-scripts; default-src 'none'; img-src data:"))
        assertTrue(isolates("sandbox; default-src 'none'"))
        assertFalse(isolates(""))
        assertFalse(isolates("default-src 'none'"))
        assertFalse(isolates("sandbox allow-scripts; default-src *"))
        assertFalse(isolates("sandboxed; default-src 'none'"))
    }

    @Test fun aPageLosesItsPeersBeforeItsFirstScript() {
        fun of(html: String) = withoutPeers(html.encodeToByteArray()).decodeToString()
        val page = "\n<!-- by a model --><!DOCTYPE html><html lang=\"de\"><script>go()</script></html>"
        assertTrue(of(page).startsWith("<!doctype html><script>"))
        assertTrue(of(page).endsWith(page))
        assertTrue("a page without a doctype stays one", of("<p>ü</p>").startsWith("<script>"))
        assertTrue(of("\uFEFF<p>ü</p>").endsWith("</script><p>ü</p>"))
    }
}
