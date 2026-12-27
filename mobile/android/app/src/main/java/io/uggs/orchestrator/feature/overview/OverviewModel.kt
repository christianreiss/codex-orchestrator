package io.uggs.orchestrator.feature.overview

import androidx.compose.runtime.Immutable
import io.uggs.orchestrator.core.model.AccountsSnapshot
import io.uggs.orchestrator.core.model.HostsSnapshot
import io.uggs.orchestrator.core.model.PaceVerdict
import io.uggs.orchestrator.domain.AgentState
import io.uggs.orchestrator.domain.InboxEntry
import io.uggs.orchestrator.domain.Liveness
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.NeedsYouKind
import io.uggs.orchestrator.domain.hostStatus
import io.uggs.orchestrator.domain.liveness
import io.uggs.orchestrator.domain.loginNeedsYou
import io.uggs.orchestrator.domain.notInstalled
import io.uggs.orchestrator.domain.workingSince
import io.uggs.orchestrator.feature.quotas.EngineUsage

/*
 * What Overview says, as plain values, by the rules of the console's Overview (`dashboard/overview.ts`). How full an engine
 * is comes from `EngineUsage`. No Android types: unit tested on the JVM (`OverviewModelTest`).
 */

// ---- Counts ----

@Immutable
data class HostCounts(val total: Int, val online: Int, val offline: Int, val notInstalled: Int)

fun hostCounts(snapshot: HostsSnapshot): HostCounts {
    val waiting = snapshot.hosts.count(::notInstalled)
    val offline = snapshot.hosts.count { hostStatus(it) == io.uggs.orchestrator.core.model.HostStatusCode.Offline && !notInstalled(it) }
    return HostCounts(snapshot.hosts.size, snapshot.hosts.size - waiting - offline, offline, waiting)
}

/** Agents connected now, by what they do: one that waits for the operator counts as that, whatever else it does. */
@Immutable
data class AgentCounts(val live: Int, val working: Int, val waiting: Int, val ready: Int)

fun agentCounts(rows: List<InboxEntry.AgentRow>): AgentCounts {
    val live = rows.filter { liveness(it.agent) == Liveness.Live }
    val waiting = live.count { it.need != null }
    val working = live.count { it.need == null && it.state == AgentState.Working }
    return AgentCounts(live.size, working, waiting, live.size - waiting - working)
}

/** An account whose sign-in needs the operator is not usable here, even while the server's pool still lists it. */
@Immutable
data class AccountCounts(val total: Int, val usable: Int)

fun accountCounts(snapshot: AccountsSnapshot): AccountCounts {
    val accounts = snapshot.engines.flatMap { it.accounts }
    return AccountCounts(accounts.size, accounts.count { it.usable && !loginNeedsYou(it) })
}

/** Who works right now, the longest running first. Agents that wait for the operator are in Needs you. */
fun workingNow(rows: List<InboxEntry.AgentRow>): List<InboxEntry.AgentRow> =
    rows.filter { it.need == null && it.state == AgentState.Working }.sortedWith(compareBy({ workingSince(it.agent) ?: Long.MAX_VALUE }, { it.key }))

// ---- The sentence under the title ----

/** What the page says first. */
sealed interface OverviewLead {
    /** "3 things need you"; [failed]: a failure is among them. */
    data class Waiting(val count: Int, val failed: Boolean) : OverviewLead
    data object Calm : OverviewLead
    data object Checking : OverviewLead
}

/** Engines whose pace runs too hot, without those that already stand in Needs you for a sign-in: the lead counts an engine once. */
fun hotEngines(engines: List<EngineUsage>, needs: List<NeedsYouItem>): List<String> {
    val signIns = needs.filterIsInstance<NeedsYouItem.SignIn>().map { it.account.engine }.toSet()
    return engines.filter { it.pace?.verdict == PaceVerdict.TooHot && it.engine !in signIns }.map { it.engine }
}

fun overviewLead(needs: List<NeedsYouItem>, hot: Int, checking: Boolean): OverviewLead {
    val count = needs.size + hot
    return when {
        count > 0 -> OverviewLead.Waiting(count, needs.any(::isFailure))
        checking -> OverviewLead.Checking
        else -> OverviewLead.Calm
    }
}

/** Something broke (red, x), as opposed to something that waits for an answer (amber, !). */
fun isFailure(item: NeedsYouItem): Boolean =
    item.kind == NeedsYouKind.SignIn || item.kind == NeedsYouKind.FailedSend || item.kind == NeedsYouKind.Blocker
