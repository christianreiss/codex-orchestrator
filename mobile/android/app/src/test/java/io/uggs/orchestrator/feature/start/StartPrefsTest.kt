package io.uggs.orchestrator.feature.start

import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.store.EncryptedFileStore
import io.uggs.orchestrator.core.time.FakeClock
import io.uggs.orchestrator.data.StartRepository
import io.uggs.orchestrator.support.MockApi
import io.uggs.orchestrator.support.MockApi.Companion.error
import io.uggs.orchestrator.support.testCipher
import kotlinx.coroutines.runBlocking
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

/** The start sheet's device-local memory: last host, engine per host and recent folders (PLAN decision #38). */
class StartPrefsTest {
    @get:Rule val tmp = TemporaryFolder()
    private val api = MockApi()
    @After fun close() = api.close()

    private val web = Host(id = 7, fqdn = "web01.uggs.io", engines = listOf("claude", "codex"))
    private val build = Host(id = 12, fqdn = "build02.uggs.io", engines = listOf("codex"))
    private fun store(name: String, max: Int) = EncryptedFileStore(tmp.root.resolve(name), testCipher(), max)
    private fun repo(owner: String = "owner") = StartRepository(api.client(), store(StartRepository.FILE, StartRepository.MAX_BYTES), owner, FakeClock(),
        store(StartRepository.PREFS_FILE, StartRepository.PREFS_MAX_BYTES))
    private fun started() = MockApi.json(202, """{"status":"ok","data":{"operation_id":"op","session_id":"s"}}""")

    @Test fun aStartRemembersHostEngineAndFolderAcrossRestarts() = runBlocking {
        api.on("POST /daemon-sessions", started(), started(), started())
        val first = repo()
        first.start(web, "codex", "t", "T", "/srv/app/", plan = false)
        first.start(build, "codex", "t", "T", "", plan = false)
        first.start(web, "claude", "t", "T", "/srv/www", plan = false)
        val again = repo()
        val prefs = again.prefs.value
        assertEquals(7L, prefs.lastHost)
        assertEquals("claude", prefs.forHost(7).engine)
        assertEquals(listOf("/srv/www", "/srv/app"), prefs.forHost(7).folders)
        assertEquals("codex", prefs.forHost(12).engine)
        assertTrue(prefs.forHost(12).folders.isEmpty())
    }

    @Test fun aRefusedOrUnknownStartRemembersNothing() = runBlocking {
        api.on("POST /daemon-sessions", error(409, "daemon_busy"), error(502, "bad_gateway"))
        val repo = repo()
        repo.start(web, "claude", "t", "T", "/srv/app", plan = false)
        repo.start(web, "claude", "t", "T", "/srv/app", plan = false)
        assertNull(repo.prefs.value.lastHost)
        assertTrue(repo.prefs.value.hosts.isEmpty())
    }

    @Test fun forgetFolderAndClearForgetEverything() = runBlocking {
        api.on("POST /daemon-sessions", started(), started())
        val repo = repo()
        repo.start(web, "claude", "t", "T", "/a", plan = false)
        repo.start(web, "claude", "t", "T", "/b", plan = false)
        repo.forgetFolder(7, "/a")
        assertEquals(listOf("/b"), repo().prefs.value.forHost(7).folders)
        repo.clear()
        assertNull(repo().prefs.value.lastHost)
    }

    @Test fun anotherOwnersPrefsAreIgnored() = runBlocking {
        api.on("POST /daemon-sessions", started())
        repo("alice").start(web, "claude", "t", "T", "/a", plan = false)
        assertNull(repo("bob").prefs.value.lastHost)
    }
}
