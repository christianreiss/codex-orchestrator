package io.uggs.orchestrator.feature.overview

import androidx.compose.animation.animateContentSize
import androidx.compose.animation.core.tween
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.runtime.key
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.onClick
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.text.SpanStyle
import androidx.compose.ui.text.buildAnnotatedString
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.time.epochMillis
import io.uggs.orchestrator.domain.NeedsYouItem
import io.uggs.orchestrator.domain.NeedsYouKind
import io.uggs.orchestrator.domain.hostShortName
import io.uggs.orchestrator.feature.approvals.APPROVAL_DEFAULT_MINUTES
import io.uggs.orchestrator.feature.approvals.approvalDurationLong
import io.uggs.orchestrator.feature.inbox.ActionState
import io.uggs.orchestrator.feature.inbox.InboxUiState
import io.uggs.orchestrator.feature.inbox.InboxViewModel
import io.uggs.orchestrator.feature.inbox.LONG_QUESTION
import io.uggs.orchestrator.feature.inbox.agentNameText
import io.uggs.orchestrator.feature.inbox.askOf
import io.uggs.orchestrator.feature.inbox.sendTargetName
import io.uggs.orchestrator.feature.quotas.engineName
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Panel
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.glyphSize
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberAnimationsEnabled
import io.uggs.orchestrator.ui.theme.rememberHaptics

/*
 * What waits for the operator, answered where it stands: one sheet of rows in the console's form. An icon says what kind of
 * thing it is ("!" waits, "x" failed), the title who and what, the text the whole question, the buttons the answers.
 */

/**
 * [items] in the order of urgency. [quiet]: agents whose question somebody else has to answer (this device may not): plain
 * words without a mark, a count or a button.
 */
@Composable
internal fun NeedsPanel(
    items: List<NeedsYouItem>, quiet: List<NeedsYouItem>, state: InboxUiState, actions: Map<String, ActionState>, vm: InboxViewModel, nav: AppNavigator,
    modifier: Modifier = Modifier,
) {
    val rows = items + quiet
    if (rows.isEmpty()) return
    val animate = rememberAnimationsEnabled()
    Panel(modifier.testTag("needs-you").then(if (animate) Modifier.animateContentSize(tween(Motion.SLIDE_MS, easing = Motion.EmphasizedDecelerate)) else Modifier)) {
        rows.forEachIndexed { index, item ->
            key(item.key) {
                if (index > 0) RowDivider()
                NeedsRow(item, quiet = item in quiet, state, actions, vm, nav)
            }
        }
    }
}

@Composable
private fun NeedsRow(item: NeedsYouItem, quiet: Boolean, state: InboxUiState, actions: Map<String, ActionState>, vm: InboxViewModel, nav: AppNavigator) {
    when (item) {
        is NeedsYouItem.Approval -> AccessRow(item, state, actions["approval:${item.request.id}"], vm, nav)
        is NeedsYouItem.Agent -> AgentRow(item, quiet, state, actions[item.key], vm, nav)
        is NeedsYouItem.FailedSend -> {
            WaitingRow(
                AnnotatedString(stringResource(R.string.inbox_failed_title, sendTargetName(state, item))), StatusTone.Error, Modifier.testTag("failed-send:${item.sendId}"),
                text = state.failedTexts[item.sendId]?.let { stringResource(R.string.inbox_failed_text, it) }, onClick = { nav.openConversation(item.conversation) },
            ) {
                Fact(stringResource(if (item.errorCode == "agent_offline") R.string.inbox_failed_offline else R.string.inbox_failed_generic))
                Actions {
                    SecondaryButton({ nav.openConversation(item.conversation) }, Modifier.testTag("edit-send:${item.sendId}")) { Text(stringResource(R.string.inbox_edit)) }
                    QuietButton({ vm.discardSend(item.sendId) }, Modifier.testTag("discard-send:${item.sendId}"), muted = true, flush = true) { Text(stringResource(R.string.inbox_discard)) }
                }
            }
        }
        is NeedsYouItem.UnknownStart -> {
            val id = item.start.clientMessageId
            val checking = actions[item.key] == ActionState.Running
            WaitingRow(
                AnnotatedString(stringResource(R.string.inbox_start_unknown, item.start.hostName ?: stringResource(R.string.inbox_a_host))), StatusTone.Attention, Modifier.testTag(item.key),
                text = stringResource(R.string.inbox_start_unknown_body),
            ) {
                if (actions[item.key] is ActionState.Failed && !checking) Outcome(stringResource(R.string.inbox_start_still_unknown), StatusTone.Warning, Modifier.testTag("start-still-unknown:$id"))
                Actions {
                    SecondaryButton({ vm.checkStart(id) }, Modifier.testTag("check-start:$id"), enabled = !checking) { Text(stringResource(if (checking) R.string.inbox_checking else R.string.inbox_check_again)) }
                    QuietButton({ vm.discardStart(id) }, Modifier.testTag("discard-start:$id"), enabled = !checking, muted = true, flush = true) { Text(stringResource(R.string.inbox_discard)) }
                }
            }
        }
        is NeedsYouItem.SignIn -> {
            val engine = engineName(item.account.engine)
            WaitingRow(
                AnnotatedString(item.account.name?.takeIf { it.isNotBlank() }?.let { stringResource(R.string.inbox_sign_in, engine, it) } ?: stringResource(R.string.inbox_sign_in_unnamed, engine)),
                StatusTone.Error, Modifier.testTag(item.key), text = stringResource(R.string.inbox_sign_in_body), chevron = true,
                onClick = { nav.openQuotas(item.account.engine, item.account.accountId.toString()) },
            )
        }
    }
}

/** A host asks for access: allowing it for the usual time or refusing is one tap, any other time is in the sheet the row opens. */
@Composable
private fun AccessRow(item: NeedsYouItem.Approval, state: InboxUiState, action: ActionState?, vm: InboxViewModel, nav: AppNavigator) {
    val request = item.request
    val fqdn = request.fqdn?.takeIf { it.isNotBlank() } ?: stringResource(R.string.inbox_approval_unknown_host)
    val short = hostShortName(request.fqdn) ?: fqdn
    val deciding = action == ActionState.Running
    val enabled = state.linkLive && !deciding
    val haptics = rememberHaptics()
    val expires = epochMillis(request.expiresAt)?.let { at ->
        val minutes = ((at - state.now + 59_999) / 60_000).coerceAtLeast(1)
        stringResource(R.string.inbox_duration_min, minutes.toInt())
    }
    val title = stringResource(R.string.inbox_approval_title, fqdn)
    val mono = MaterialTheme.typography.bodySmall.monospace
    WaitingRow(
        // A host is a name to compare letter by letter: it keeps its fixed-width letters inside the sentence.
        buildAnnotatedString {
            append(title)
            title.indexOf(fqdn).takeIf { it >= 0 && request.fqdn != null }?.let { at -> addStyle(SpanStyle(fontFamily = mono.fontFamily, fontSize = mono.fontSize), at, at + fqdn.length) }
        },
        StatusTone.Attention, Modifier.testTag(item.key), onClick = { nav.openApproval(request.id) }, textTag = "approval-from:${request.id}",
        text = when (val from = request.requestIp?.takeIf { it.isNotBlank() }) {
            null -> expires?.let { stringResource(R.string.inbox_approval_expires, it) }
            else -> if (expires == null) stringResource(R.string.inbox_approval_from, from) else stringResource(R.string.inbox_approval_from_until, from, expires)
        },
    ) {
        Actions {
            PrimaryButton({ haptics.confirm(); vm.decideAccess(request, short, allow = true, minutes = APPROVAL_DEFAULT_MINUTES) }, Modifier.testTag("approval-allow:${request.id}"), enabled = enabled) {
                if (deciding) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                else Text(stringResource(R.string.approval_allow, approvalDurationLong(APPROVAL_DEFAULT_MINUTES)))
            }
            SecondaryButton({ haptics.reject(); vm.decideAccess(request, short, allow = false, minutes = APPROVAL_DEFAULT_MINUTES) }, Modifier.testTag("approval-deny:${request.id}"), enabled = enabled) {
                Text(stringResource(R.string.approval_deny))
            }
            QuietButton({ nav.openApproval(request.id) }, Modifier.testTag("approval-other:${request.id}"), enabled = !deciding, muted = true, flush = true) { Text(stringResource(R.string.inbox_approval_other)) }
        }
        if (!state.linkLive) Fact(stringResource(R.string.inbox_approval_offline), Modifier.testTag("approval-offline:${request.id}"))
        if (action is ActionState.Failed) Outcome(stringResource(R.string.inbox_approval_failed), StatusTone.Error, Modifier.testTag("approval-failed:${request.id}"))
    }
}

/** An agent that waits: the whole question, and its answers when there are up to three. Anything longer is answered in its chat. */
@Composable
private fun AgentRow(item: NeedsYouItem.Agent, quiet: Boolean, state: InboxUiState, action: ActionState?, vm: InboxViewModel, nav: AppNavigator) {
    val agent = item.agent
    val haptics = rememberHaptics()
    val answering = agent.id in state.answering || action == ActionState.Running
    val ask = askOf(item, state.canAnswer, limit = 2 * LONG_QUESTION)
    val answers = ask.choices
    val title = stringResource(when {
        item.kind == NeedsYouKind.Question && item.plan -> R.string.overview_plan
        item.kind == NeedsYouKind.Question -> R.string.overview_asks
        item.kind == NeedsYouKind.Blocker -> R.string.overview_blocked
        else -> R.string.overview_attention
    }, agentNameText(agent))
    WaitingRow(
        AnnotatedString(title), when { quiet -> StatusTone.Neutral; isFailure(item) -> StatusTone.Error; else -> StatusTone.Attention }, Modifier.testTag("agent:${agent.id}"),
        text = ask.text, textTag = "needs-text:${agent.id}", chevron = answers.isEmpty(), onClick = { nav.openConversation(agent.id) },
        content = if (answers.isEmpty()) null else ({
            Actions {
                answers.forEach { choice ->
                    SecondaryButton({ haptics.confirm(); vm.answer(agent, choice) }, Modifier.testTag("choice:${agent.id}:${choice.value}"), enabled = !answering) {
                        Text(choice.label, maxLines = 3, overflow = TextOverflow.Ellipsis)
                    }
                }
            }
            if (answering) Fact(stringResource(R.string.inbox_answer_sending))
        }),
    )
}

/** The frame of a waiting row. The whole row opens its owner; the buttons lie above it. */
@Composable
private fun WaitingRow(
    title: AnnotatedString,
    tone: StatusTone,
    modifier: Modifier = Modifier,
    text: String? = null,
    textTag: String? = null,
    chevron: Boolean = false,
    onClick: (() -> Unit)? = null,
    content: (@Composable () -> Unit)? = null,
) {
    val press = if (onClick != null) Modifier.clickable(role = Role.Button, onClick = onClick) else Modifier
    Row(
        modifier.fillMaxWidth().then(press).semantics(mergeDescendants = true) {}.padding(horizontal = Space.s4, vertical = Space.s3 + Space.half),
        horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        val glyph = when (tone) { StatusTone.Error -> AppIcons.Error; StatusTone.Neutral -> AppIcons.Info; else -> AppIcons.Attention }
        Icon(glyph, null, Modifier.size(glyphSize(20.dp)), tint = tone.colors().foreground)
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.s2 + Space.half)) {
            Column(verticalArrangement = Arrangement.spacedBy(Space.half)) {
                Text(title, style = MaterialTheme.typography.titleSmall)
                if (!text.isNullOrBlank()) Text(
                    text, if (textTag != null) Modifier.testTag(textTag) else Modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant,
                    maxLines = 12, overflow = TextOverflow.Ellipsis,
                )
            }
            content?.invoke()
        }
        if (chevron) Icon(AppIcons.Chevron, null, Modifier.align(Alignment.CenterVertically).size(glyphSize(Size.IconInline)), tint = MaterialTheme.colorScheme.onSurfaceVariant)
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun Actions(content: @Composable () -> Unit) {
    FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) { content() }
}

@Composable
private fun Fact(text: String, modifier: Modifier = Modifier) {
    Text(text, modifier, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
}

/** What came of an answer that did not go through, in its row and read out. */
@Composable
private fun Outcome(text: String, tone: StatusTone, modifier: Modifier = Modifier) {
    val color = tone.colors().foreground
    Row(modifier.semantics(mergeDescendants = true) { liveRegion = LiveRegionMode.Polite }, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
        Icon(if (tone == StatusTone.Error) AppIcons.Error else AppIcons.Attention, null, Modifier.padding(top = Space.half).size(Size.IconInline), tint = color)
        Text(text, style = MaterialTheme.typography.bodyMedium, color = color)
    }
}
