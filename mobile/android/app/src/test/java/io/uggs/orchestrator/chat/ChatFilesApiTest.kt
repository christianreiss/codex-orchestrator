package io.uggs.orchestrator.chat

import io.uggs.orchestrator.chat.data.ChatApi
import io.uggs.orchestrator.chat.data.ChatDocument
import io.uggs.orchestrator.chat.data.ChatFileStore
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.chat.data.OutFile
import io.uggs.orchestrator.chat.data.Recipient
import io.uggs.orchestrator.chat.data.answerFiles
import io.uggs.orchestrator.chat.data.conversation
import io.uggs.orchestrator.chat.data.document
import io.uggs.orchestrator.chat.data.handOver
import io.uggs.orchestrator.chat.data.keepDocument
import io.uggs.orchestrator.chat.data.original
import io.uggs.orchestrator.chat.data.outName
import io.uggs.orchestrator.chat.data.preview
import io.uggs.orchestrator.chat.data.takenFile
import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.errorOrNull
import io.uggs.orchestrator.core.network.getOrThrow
import io.uggs.orchestrator.core.network.servedName
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.json
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.runBlocking
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNotEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

/** How files and documents of the chat come to the device and leave the app. */
class ChatFilesApiTest {
    @get:Rule val tmp = TemporaryFolder()
    private val server = MockApi()
    private val api by lazy { ChatApi(server.client()) }
    private val files by lazy { ChatFileStore(api, File(tmp.root, "files")) }

    @After fun close() = server.close()

    private fun file(body: String, disposition: String? = null) = MockResponse().setBody(body).apply { disposition?.let { setHeader("Content-Disposition", it) } }
    private fun path() = server.requests.last().path!!.removePrefix("/companion/v1")

    @Test fun anExportLeavesUnderTheNameOfTheServerAndIsMadeAnew() = runBlocking {
        server.on("GET /chat/conversations/c1/export", file("one", "attachment; filename*=UTF-8''Plan%20f%C3%BCr%20Q1.pdf"), file("two"))
        val first = files.conversation(api, "c1", "Plan: für/Q1", "pdf").getOrThrow()
        assertEquals("/chat/conversations/c1/export?format=pdf", path())
        assertEquals(listOf("Plan für Q1.pdf", "application/pdf", "one"), listOf(first.name, first.mediaType, first.file.readText()))
        val second = files.conversation(api, "c1", "Plan: für/Q1", "pdf").getOrThrow()
        assertEquals("without a name from the server, the title", "Plan für Q1.pdf", second.name)
        assertEquals("two", second.file.readText())
        assertNotEquals("the app that got the first may still read it", first.file, second.file)
    }

    @Test fun whatLeftADayAgoIsRemoved() = runBlocking {
        server.on("GET /chat/conversations/c1/files.zip", file("zip"))
        val old: OutFile = files.answerFiles(api, "c1", "m1").getOrThrow()
        assertEquals("/chat/conversations/c1/files.zip?message=m1", path())
        assertTrue(old.file.setLastModified(System.currentTimeMillis() - 25 * 60 * 60 * 1000L))
        val new = files.answerFiles(api, "c1", "m1").getOrThrow()
        assertFalse(old.file.exists())
        assertTrue(new.file.exists())
    }

    @Test fun aRefusedExportSaysWhy() = runBlocking {
        server.on("GET /chat/documents/d1/download", json(409, """{"status":"error","code":"chat_document_export","message":"The document could not be converted"}"""))
        val refused = files.document(api, ChatDocument("d1", "Plan", version = 3), "docx")
        assertEquals("/chat/documents/d1/download?version=3&format=docx", path())
        assertEquals("The document could not be converted", refused.errorOrNull()?.serverMessage)
        assertEquals("nothing half fetched stays", 0, File(files.dir, "out").listFiles().orEmpty().size)
    }

    @Test fun aFileIsFetchedOnceAndLeavesWithoutItsDirectories() = runBlocking {
        server.on("GET /chat/files/f1", file("a,b"))
        val ref = FileRef("f1", "data/2026/sales.csv", "text/csv", 3, "table")
        val out = files.original(ref).getOrThrow()
        files.original(ref).getOrThrow()
        assertEquals("sales.csv" to "text/csv", out.name to out.mediaType)
        assertEquals(1, server.calls("GET /chat/files/f1").size)
    }

    @Test fun aPreviewOfANewKindIsNone() = runBlocking {
        server.on("GET /chat/files/f1/preview", ok("""{"type":"table","sheets":[{"name":"One","rows":[["a","b"],["1"]],"more":true}]}"""), ok("""{"type":"hologram","depth":3}"""))
        val table = api.preview("f1").getOrThrow()
        assertEquals("table", table.type)
        assertEquals(listOf(listOf("a", "b"), listOf("1")), table.sheets.single().rows)
        assertTrue(table.sheets.single().more)
        assertEquals("hologram", api.preview("f1").getOrThrow().type)
    }

    @Test fun aTakenNameComesWithTheFileThatHasIt() = runBlocking {
        server.on("POST /chat/documents/d1/project", json(409, """{"status":"error","code":"chat_project_file_exists","message":"Plan.md is in the project already","file":{"id":"p9","name":"Plan.md"}}"""), ok("""{"name":"Plan.md","project_id":"p1","project":"Iris"}"""))
        val taken = api.keepDocument("d1", 2, null).errorOrNull()?.takenFile()
        assertEquals("p9" to "Plan.md", taken?.id to taken?.name)
        assertEquals("Iris", api.keepDocument("d1", 2, taken!!.id).getOrThrow().project)
        val bodies = server.calls("POST /chat/documents/d1/project").map { it.body.readUtf8() }
        assertEquals(listOf("""{"version":2}""", """{"version":2,"replaces":"p9"}"""), bodies)
        server.on("POST /chat/documents/d1/project", json(409, """{"status":"error","code":"chat_no_project","message":"no"}"""))
        assertNull(api.keepDocument("d1", 2, null).errorOrNull()?.takenFile())
    }

    @Test fun aHandoverNamesEitherAnAgentOrAHost() = runBlocking {
        server.on("POST /chat/documents/d1/handover", ok("""{"id":"x","kind":"request_work","state":"done"}"""))
        assertTrue(api.handOver("d1", 2, "click-1", "Do it", Recipient.Running("a1")) is ApiResult.Ok)
        api.handOver("d1", 2, "click-2", "Do it", Recipient.New(7, "claude", "Plan", null))
        val (running, new) = server.calls("POST /chat/documents/d1/handover")
        assertEquals("click-1", running.getHeader("Idempotency-Key"))
        assertEquals(parseObject("""{"id":"click-1","version":2,"task":"Do it","to":"a1"}"""), parseObject(running.body.readUtf8()))
        assertEquals(parseObject("""{"id":"click-2","version":2,"task":"Do it","start":{"host_id":7,"engine":"claude","title":"Plan"}}"""), parseObject(new.body.readUtf8()))
    }

    @Test fun namesHoldNothingAFileSystemRefuses() {
        assertEquals("a b c", outName("a/b:\u0000c"))
        assertEquals("chat", outName(" ?? "))
        assertEquals(120, outName("x".repeat(400)).length)
        assertEquals("files.zip", servedName("attachment; filename=\"files.zip\""))
        assertEquals("no way out of the directory", "passwd", servedName("attachment; filename*=UTF-8''..%2F..%2Fetc%2Fpasswd"))
        assertNull(servedName("inline"))
        assertNull(servedName(null))
    }
}
