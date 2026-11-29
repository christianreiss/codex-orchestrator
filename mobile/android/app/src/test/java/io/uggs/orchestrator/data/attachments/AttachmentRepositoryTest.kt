package io.uggs.orchestrator.data.attachments

import io.uggs.orchestrator.core.model.parseObject
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.MockApi.Companion.ok
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.cancel
import kotlinx.coroutines.delay
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeout
import kotlinx.serialization.json.jsonPrimitive
import kotlinx.serialization.json.long
import okhttp3.mockwebserver.MockResponse
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.util.Base64

/** Chunked, resumable uploads against the server's limits, and checksum-verified downloads (0.x `ChatUploads`). */
class AttachmentRepositoryTest {
    @get:Rule val tmp = TemporaryFolder()
    private val api = MockApi()
    private val scope = CoroutineScope(SupervisorJob() + Dispatchers.IO)
    private val repo by lazy { AttachmentRepository(api.client(), scope, tmp.newFolder("downloads")) }

    @After fun close() { scope.cancel(); api.close() }

    private fun file(bytes: Int) = tmp.newFile().apply { writeBytes(ByteArray(bytes) { (it % 251).toByte() }) }
    private fun info(id: String, uploaded: Long, size: Long, status: String = "uploading", sha: String? = null) =
        ok("""{"id":"$id","size_bytes":$size,"uploaded_bytes":$uploaded,"status":"$status"${sha?.let { ",\"sha256\":\"$it\"" } ?: ""}}""")
    private suspend fun until(block: () -> Boolean) = withTimeout(5_000) { while (!block()) delay(20) }

    @Test fun anUploadIsCreatedWithItsDigestSentInChunksAndSealed() = runBlocking {
        val data = file(150_000)
        // The id is random: answer every attachment route of this conversation by prefix through the fallback.
        api.server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            var uploaded = 0L
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
                api.requests += request
                val path = request.path!!.removePrefix("/companion/v1")
                return when {
                    path == "/agent-chat/limits" -> ok("""{"max_chunk_bytes":65536}""")
                    request.method == "GET" -> error(404, "not_found")
                    path == "/agents/s1/attachments" -> info("x", 0, 150_000)
                    path.endsWith("/chunks") -> {
                        val body = parseObject(request.body.readUtf8())!!
                        assertEquals(uploaded, body["offset"]!!.jsonPrimitive.long)
                        uploaded += Base64.getDecoder().decode(body["content_b64"]!!.jsonPrimitive.content).size
                        info("x", uploaded, 150_000)
                    }
                    path.endsWith("/seal") -> info("x", 150_000, 150_000, "ready")
                    else -> error(404, "not_found")
                }
            }
        }
        assertNull(repo.add("s1", data, "log.txt", "text/plain"))
        until { repo.uploads("s1").single().state == UploadState.Ready }
        val create = api.calls("POST /agents/s1/attachments").single()
        val body = parseObject(create.body.readUtf8())!!
        assertEquals(AttachmentRepository.sha256(data), body["sha256"]!!.jsonPrimitive.content)
        assertEquals(body["id"]!!.jsonPrimitive.content, create.getHeader("Idempotency-Key"))
        assertEquals(3, api.requests.count { it.path!!.endsWith("/chunks") }) // 64 KiB + 64 KiB + rest
        assertEquals(1, api.requests.count { it.path!!.endsWith("/seal") })
        assertEquals(listOf(repo.uploads("s1").single().id), repo.readyIds("s1"))
    }

    @Test fun aRetryResumesFromTheServersOffsetWithoutCreatingAgain() = runBlocking {
        val data = file(1_000)
        api.server.dispatcher = object : okhttp3.mockwebserver.Dispatcher() {
            var failChunk = true
            override fun dispatch(request: okhttp3.mockwebserver.RecordedRequest): MockResponse {
                api.requests += request
                val path = request.path!!.removePrefix("/companion/v1")
                val gets = api.requests.count { it.method == "GET" && it.path!!.contains("/attachments/") }
                return when {
                    path == "/agent-chat/limits" -> error(404, "not_found")
                    request.method == "GET" -> if (gets == 1) error(404, "not_found") else info("x", 400, 1_000)
                    path == "/rooms/r1/attachments" -> info("x", 0, 1_000)
                    path.endsWith("/chunks") -> if (failChunk) { failChunk = false; MockResponse().setResponseCode(503) } else {
                        assertEquals(400L, parseObject(request.body.readUtf8())!!["offset"]!!.jsonPrimitive.long); info("x", 1_000, 1_000)
                    }
                    path.endsWith("/seal") -> info("x", 1_000, 1_000, "ready")
                    else -> error(404, "not_found")
                }
            }
        }
        assertNull(repo.add("room:r1", data, "a.bin", "application/octet-stream"))
        until { repo.uploads("room:r1").single().state == UploadState.Failed }
        assertNull(repo.readyIds("room:r1"))
        repo.retry("room:r1", repo.uploads("room:r1").single().id)
        until { repo.uploads("room:r1").single().state == UploadState.Ready }
        assertEquals(1, api.requests.count { it.method == "POST" && it.path!!.endsWith("/rooms/r1/attachments") })
    }

    @Test fun filesBeyondTheLimitsAreRefusedAndDeleted() = runBlocking {
        api.on("GET /agent-chat/limits", ok("""{"max_file_bytes":100,"max_total_bytes":150,"max_attachments":2}"""))
        api.on("POST /agents/s1/attachments", error(503, "busy"))
        val big = file(101)
        assertEquals(AttachRefusal.TooLarge, repo.add("s1", big, "big", "x/y"))
        assertFalse(big.exists())
        assertNull(repo.add("s1", file(80), "a", "x/y"))
        assertEquals(AttachRefusal.TotalTooLarge, repo.add("s1", file(80), "b", "x/y"))
        assertNull(repo.add("s1", file(10), "c", "x/y"))
        assertEquals(AttachRefusal.TooMany, repo.add("s1", file(1), "d", "x/y"))
        assertEquals(AttachRefusal.Empty, repo.add("s2", file(0), "e", "x/y"))
    }

    @Test fun removeDiscardsTheServerCopyAndTheLocalFile() = runBlocking {
        api.on("GET /agent-chat/limits", ok("{}"))
        api.on("POST /agents/s1/attachments", error(422, "validation_failed"))
        val data = file(10)
        repo.add("s1", data, "a", "x/y")
        val id = repo.uploads("s1").single().id
        repo.remove("s1", id)
        until { api.calls("DELETE /agents/s1/attachments/$id").isNotEmpty() && !data.exists() }
        assertTrue(repo.uploads("s1").isEmpty())
    }

    @Test fun aDownloadIsVerifiedAgainstTheServersDigest() = runBlocking {
        api.on("GET /agent-chat/limits", ok("{}"))
        val payload = "hello".toByteArray()
        val good = AttachmentRepository.sha256(tmp.newFile().apply { writeBytes(payload) })
        api.on("GET /agents/s1/attachments/a1", info("a1", 5, 5, "linked", good))
        api.on("GET /agents/s1/attachments/a1/content", MockResponse().setBody(okio.Buffer().write(payload)))
        val file = (repo.download("s1", "a1") as ApiResult.Ok).value
        assertEquals("hello", file.readText())
        api.on("GET /agents/s1/attachments/a2", info("a2", 5, 5, "linked", "0".repeat(64)))
        api.on("GET /agents/s1/attachments/a2/content", MockResponse().setBody(okio.Buffer().write(payload)))
        assertTrue(repo.download("s1", "a2") is ApiResult.Err)
        assertFalse(java.io.File(file.parentFile, "a2").exists())
    }
}
