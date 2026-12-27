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
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

/** The phase of the Accounts page and its badge. */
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

    @Test fun theBadgeCountsSignInsAndNearQuotaRaisesNone() {
        assertEquals(NavBadge.Count(1, StatusTone.Attention), quotasNavBadge(me, AccountsData(claude, true)))
        // Nothing to count, but only a person can repair it: a dot.
        val unusable = snapshot("""{"attention":{"level":"critical","count":1},"engines":[{"engine":"grok","pool":{"code":"no_usable"},"accounts":[{"id":2,"state":"paused","login":{"code":"paused"}}]}]}""")
        assertEquals(NavBadge.Dot(StatusTone.Error), quotasNavBadge(me, AccountsData(unusable, true)))
        val near = snapshot("""{"attention":{"level":"warning","count":1},"engines":[{"engine":"claude","pool":{"code":"pool_near_quota"},"accounts":[{"id":1,"login":{"code":"ok"}}]}]}""")
        // Near quota resolves by itself (the pool switches accounts, the window resets): no dot (operator rule C1).
        assertEquals(NavBadge.None, quotasNavBadge(me, AccountsData(near, true)))
        val fine = snapshot("""{"attention":{"level":"none","count":0},"engines":[{"engine":"claude","pool":{"code":"ok"},"accounts":[{"id":1,"login":{"code":"ok"}}]}]}""")
        assertEquals(NavBadge.None, quotasNavBadge(me, AccountsData(fine, true)))
        assertEquals(NavBadge.None, quotasNavBadge(me, null))
    }

    @Test fun accountActionsNeedTheRightTheProtocolAndTheLiveLink() {
        val manager = me.copy(capabilities = me.capabilities + "auth.manage", accountActionsProtocol = 1)
        assertEquals(ManageState.Allowed, accountManageState(manager, online = true))
        assertTrue(QuotasUiState(manage = accountManageState(manager, true)).canManage)
        // Offline: the list stays, the actions go.
        assertEquals(ManageState.Offline, accountManageState(manager, online = false))
        // Without the right the sheet names the permission, even on a server that supports actions.
        assertEquals(ManageState.NoPermission, accountManageState(manager.copy(capabilities = me.capabilities), online = true))
        // A server without the protocol flag is read-only whatever the right says.
        assertEquals(ManageState.NoServerSupport, accountManageState(manager.copy(accountActionsProtocol = 0), online = true))
        assertEquals(ManageState.NoServerSupport, accountManageState(null, online = true))
        // A 403 on an action takes the right away for the rest of the session.
        assertEquals(ManageState.NoPermission, accountManageState(manager, online = true, forbidden = true))
        assertFalse(QuotasUiState(manage = ManageState.NoPermission).canManage)
    }

    @Test fun anAccountIsBusyWhileOneOfItsActionsRuns() {
        val state = QuotasUiState(actions = mapOf("verify:4" to AccountAction.Running, "resume:5" to AccountAction.Failed(AppError.Timeout)))
        assertTrue(state.busy(4))
        assertFalse(state.busy(5))
        assertFalse(state.busy(44))
    }
}
