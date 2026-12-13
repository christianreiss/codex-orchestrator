package io.uggs.orchestrator.feature.start

import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.domain.CwdProblem
import io.uggs.orchestrator.domain.START_TITLE_MAX_CHARS
import io.uggs.orchestrator.domain.StartError
import io.uggs.orchestrator.domain.cwdProblem
import io.uggs.orchestrator.domain.rememberFolder
import io.uggs.orchestrator.domain.startError
import io.uggs.orchestrator.domain.startTitle
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Test

class StartRulesAn4Test {
    private fun err(status: Int, code: String?): AppError = when (status) {
        403 -> AppError.Forbidden(code)
        404 -> AppError.NotFound(code)
        409 -> AppError.Conflict(code)
        in 500..599 -> AppError.Server(status, code)
        else -> AppError.Rejected(status, code)
    }

    @Test fun everyServerRefusalHasItsOwnWording() {
        assertEquals(StartError.WindowClosed, startError(err(403, "daemon_insecure_window_closed")))
        assertEquals(StartError.EngineOff, startError(err(403, "state_engine_unavailable")))
        assertEquals(StartError.DaemonOff, startError(err(403, "daemon_disabled")))
        assertEquals(StartError.NotAllowed, startError(err(403, "forbidden")))
        assertEquals(StartError.HostGone, startError(err(404, "not_found")))
        assertEquals(StartError.Unreachable, startError(err(409, "daemon_unreachable")))
        assertEquals(StartError.EngineNotReady, startError(err(409, "daemon_engine_unavailable")))
        assertEquals(StartError.Busy, startError(err(409, "daemon_busy")))
        assertEquals(StartError.Conflict, startError(err(409, "conflict")))
        assertEquals(StartError.PlanEngine, startError(err(422, "permission_mode_engine_unsupported")))
        assertEquals(StartError.PlanHost, startError(err(409, "permission_mode_unsupported")))
        assertEquals(StartError.Invalid, startError(err(422, "validation_failed")))
        assertEquals(StartError.ServiceOff, startError(err(503, "agent_portal_disabled")))
        assertEquals(StartError.Other, startError(err(503, "maintenance")))
    }

    @Test fun aFolderMustBeAbsoluteOrEmpty() {
        assertNull(cwdProblem(""))
        assertNull(cwdProblem("  "))
        assertNull(cwdProblem("/srv/app"))
        assertEquals(CwdProblem.NotAbsolute, cwdProblem("srv/app"))
        assertEquals(CwdProblem.NotAbsolute, cwdProblem("~/app"))
        assertEquals(CwdProblem.Invalid, cwdProblem("/a\u0000b"))
        assertEquals(CwdProblem.Invalid, cwdProblem("/" + "a".repeat(1024)))
    }

    @Test fun theTitleIsTheTasksFirstLineOrTheContactTitle() {
        assertEquals("Fix the build", startTitle("\n  Fix the build  \nthen deploy", "Say hello"))
        assertEquals("Say hello", startTitle("   ", "Say hello"))
        assertEquals(START_TITLE_MAX_CHARS, startTitle("x".repeat(500), "Say hello").length)
    }

    @Test fun recentFoldersAreDistinctNewestFirstAndCapped() {
        var recent = emptyList<String>()
        for (folder in listOf("/a", "/b/", "/a", "/c", "/d", "/e", "/f")) recent = rememberFolder(recent, folder)
        assertEquals(listOf("/f", "/e", "/d", "/c", "/a"), recent)
        assertEquals(recent, rememberFolder(recent, ""))
        assertEquals(recent, rememberFolder(recent, "relative"))
        assertEquals(listOf("/"), rememberFolder(emptyList(), "/"))
    }

    @Test fun aLinkResolvesTheHostByIdThenByName() {
        val hosts = listOf(Host(id = 7, fqdn = "web01.example.org"), Host(id = 12, fqdn = "build02.example.org", shortName = "build02"))
        assertEquals(7L, resolveStartHost(hosts, "7")?.hostId)
        assertEquals(12L, resolveStartHost(hosts, "BUILD02")?.hostId)
        assertEquals(7L, resolveStartHost(hosts, "web01.example.org")?.hostId)
        assertEquals(7L, resolveStartHost(hosts, "web01")?.hostId)
        assertNull(resolveStartHost(hosts, "nope"))
        assertNull(resolveStartHost(hosts, null))
    }
}
