package io.uggs.orchestrator.push

import android.content.Context
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.AgentsSnapshot
import io.uggs.orchestrator.core.model.ApprovalsSnapshot
import io.uggs.orchestrator.core.model.Capability
import io.uggs.orchestrator.core.model.Me
import io.uggs.orchestrator.data.AccountsData
import io.uggs.orchestrator.data.Resource
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Job
import kotlinx.coroutines.delay
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.flow.distinctUntilChanged
import kotlinx.coroutines.launch

/**
 * Feeds the [NotificationPresenter] from one pairing's repositories (PLAN §2.6 "snapshot refreshes call
 * reconcile()"): the unread ledger, `/me` (whether replies may notify), and the agents, approvals and
 * accounts snapshots (a question, notice, approval or quota warning the server no longer has goes). Started
 * per session by the app's session lifecycle; it stops with the session's scope.
 */
object NotificationSync {
    /** Starts feeding for [session]; returns the job (cancelled with the session). */
    fun start(context: Context, graph: AppGraph, session: SessionGraph, scope: CoroutineScope = session.scope): Job {
        val app = context.applicationContext
        NotificationChannels.ensure(app)
        return scope.launch {
            val inputs = combine(
                graph.unread.snapshot, session.me.me, session.agents.snapshot, session.approvals.snapshot, session.accounts.accounts,
            ) { _, me, agents, approvals, accounts -> Inputs(me.data, agents, approvals, accounts) }
            inputs.distinctUntilChanged().collectLatest { input ->
                delay(COALESCE_MS)
                input.me?.let { me ->
                    val enabled = me.notifications && me.can(Capability.PORTAL_READ) && me.can(Capability.PORTAL_TRANSCRIPT) && !session.agents.portalDisabled.value
                    NotificationPresenter.journal(app).setRepliesEnabled(session.connection.unreadScope, enabled)
                }
                NotificationPresenter.updateSnapshots(app, snapshots(input))
            }
        }
    }

    private data class Inputs(
        val me: Me?,
        val agents: Resource<AgentsSnapshot>,
        val approvals: Resource<ApprovalsSnapshot>,
        val accounts: Resource<AccountsData>,
    )

    private fun snapshots(input: Inputs): Snapshots {
        val agents = input.agents.data?.let { data -> input.agents.loadedAt?.let { at -> data to at } }
        val approvals = input.approvals.data?.let { data -> input.approvals.loadedAt?.let { at -> Known(data.requests.map { it.id }.toSet(), at) } }
        val quotas = input.accounts.data?.takeIf { it.supported }?.let { data -> input.accounts.loadedAt?.let { at -> Known(quotaWindows(data.snapshot), at) } }
        return Snapshots(
            approvals = approvals,
            prompts = agents?.let { (data, at) ->
                Known(data.agents.flatMap { listOfNotNull(it.pendingPrompt?.id?.takeIf(String::isNotBlank), it.needsOperator?.promptId) }.toSet(), at)
            },
            notices = agents?.let { (data, at) ->
                Known(data.agents.flatMap { a -> a.notices.mapNotNull { it.id } + listOfNotNull(a.attention?.noticeId) }.toSet(), at)
            },
            attention = agents?.let { (data, at) ->
                Known(data.agents.filter { it.needsOperator != null || it.attention != null || it.pendingPrompt != null }.map { it.id }.toSet(), at)
            },
            quotas = quotas,
        )
    }

    /** Per account: the used percent of its short and long window (`slot`), for quota warnings. */
    fun quotaWindows(snapshot: AccountsSnapshot): Map<String, Map<String, Double?>> =
        snapshot.engines.flatMap { it.accounts }.associate { account ->
            account.id.toString() to account.windows.filter { it.slot == "short" || it.slot == "long" }.associate { it.slot!! to it.usedPercent }
        }

    private const val COALESCE_MS = 50L
}
