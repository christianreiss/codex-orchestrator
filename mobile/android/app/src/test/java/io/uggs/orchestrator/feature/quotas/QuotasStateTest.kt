package io.uggs.orchestrator.feature.quotas

import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.AppJson
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.AccountsData
import io.uggs.orchestrator.data.LoadStatus
import io.uggs.orchestrator.data.Resource
import io.uggs.orchestrator.navigation.NavBadge
import io.uggs.orchestrator.ui.components.StatusTone
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test

/** The Quotas phase and tab badge (PLAN §1.4 Quotas, §1.2, §4.2 AN3). */
class QuotasStateTest {
    private val me = Me(capabilities = listOf("admin.read", "auth.read_metadata"), companionApi = 2, accountsProtocol = 1)
    private val oldServer = Me(capabilities = listOf("admin.read", "auth.read_metadata"), companionApi = 2)
    private fun snapshot(json: String) = AppJson.decodeFromString(AccountsSnapshot.serializer(), json)
    private val claude = snapshot("""{"attention":{"level":"critical","count":1},"engines":[{"engine":"claude","pool":{"code":"logins_attention","count":1},
        "accounts":[{"id":4,"name":"alpha","login":{"code":"rejected","sign_in":true}}]}]}""")

    @Test fun missingAccountsProtocolNeedsAServerUpdateAndNeverShowsData() {
        assertEquals(QuotasPhase.ServerUpdateNeeded, quotasPhase(oldServer, Resource(AccountsData(claude, true), 1L)))
        assertEquals(QuotasPhase.ServerUpdateNeeded, quotasPhase(me.copy(accountsProtocol = 0), Resource()))
        // A server that answers 404 on /accounts reads the same.
        assertEquals(QuotasPhase.ServerUpdateNeeded, quotasPhase(me, Resource(AccountsData(AccountsSnapshot(), false), 1L)))
        assertEquals(NavBadge.None, quotasNavBadge(oldServer, AccountsData(claude, true)))
    }

    @Test fun phasesFollowTheResource() {
        assertEquals(QuotasPhase.Loading, quotasPhase(me, Resource(status = LoadStatus.Loading)))
        assertEquals(QuotasPhase.Loading, quotasPhase(null, Resource()))
        assertEquals(QuotasPhase.Failed(AppError.Timeout), quotasPhase(me, Resource(status = LoadStatus.Failed(AppError.Timeout))))
        assertEquals(QuotasPhase.Empty, quotasPhase(me, Resource(AccountsData(AccountsSnapshot(), true), 1L)))
        // A failed refresh keeps the data on screen.
        assertTrue(quotasPhase(me, Resource(AccountsData(claude, true), 1L, LoadStatus.Failed(AppError.Timeout))) is QuotasPhase.Content)
    }

    @Test fun signInNeededTurnsTheBadgeRedAndNearQuotaAmber() {
        assertEquals(NavBadge.Dot(StatusTone.Error), quotasNavBadge(me, AccountsData(claude, true)))
        val near = snapshot("""{"attention":{"level":"warning","count":1},"engines":[{"engine":"claude","pool":{"code":"pool_near_quota"},"accounts":[{"id":1,"login":{"code":"ok"}}]}]}""")
        assertEquals(NavBadge.Dot(StatusTone.Warning), quotasNavBadge(me, AccountsData(near, true)))
        val fine = snapshot("""{"attention":{"level":"none","count":0},"engines":[{"engine":"claude","pool":{"code":"ok"},"accounts":[{"id":1,"login":{"code":"ok"}}]}]}""")
        assertEquals(NavBadge.None, quotasNavBadge(me, AccountsData(fine, true)))
        assertEquals(NavBadge.None, quotasNavBadge(me, null))
    }
}
