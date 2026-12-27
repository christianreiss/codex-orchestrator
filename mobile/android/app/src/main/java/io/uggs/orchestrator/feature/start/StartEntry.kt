package io.uggs.orchestrator.feature.start

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.pluralStringResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.liveRegion
import androidx.compose.ui.semantics.role
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.input.KeyboardType
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.core.live.LinkState
import io.uggs.orchestrator.core.model.Host
import io.uggs.orchestrator.core.model.PoolCode
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.data.PendingStart
import io.uggs.orchestrator.data.StartResult
import io.uggs.orchestrator.domain.CwdProblem
import io.uggs.orchestrator.domain.PlanAvailability
import io.uggs.orchestrator.domain.START_TASK_MAX_CHARS
import io.uggs.orchestrator.domain.StartError
import io.uggs.orchestrator.domain.cwdProblem
import io.uggs.orchestrator.domain.hostSlots
import io.uggs.orchestrator.domain.planAvailability
import io.uggs.orchestrator.domain.planStartProblem
import io.uggs.orchestrator.domain.startError
import io.uggs.orchestrator.domain.startTitle
import io.uggs.orchestrator.feature.hosts.hostsErrorText
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.Disclosure
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.FormSheet
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.OptionChip
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.QuietButton
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.SelectField
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberHaptics
import java.util.UUID
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext

/**
 * The start sheet's server side: the default-view host cards (they carry the ready engines and
 * `permission_modes`, the fleet view does not) and the attempt in flight. A start runs in the session
 * scope: dismissing the sheet never cancels it, and an unknown outcome stays as a "Check again" card.
 */
@Stable
class StartForm(private val session: SessionGraph, private val scope: CoroutineScope) {
    var cards by mutableStateOf<List<Host>?>(null); private set
    var loadError by mutableStateOf<AppError?>(null); private set
    var sending by mutableStateOf(false); private set
    /** The last definitive refusal: shown in the sheet, which keeps its inputs. */
    var error by mutableStateOf<AppError?>(null); private set

    fun load() = scope.launch {
        loadError = null
        when (val result = session.hosts.startCards()) {
            is ApiResult.Ok -> cards = result.value.hosts
            is ApiResult.Err -> loadError = result.error
        }
    }

    fun start(host: Host, engine: String, task: String, title: String, cwd: String, plan: Boolean, onStarted: (String?) -> Unit) {
        if (sending) return
        sending = true
        error = null
        session.scope.launch {
            val result = session.starts.start(host, engine, task, title, cwd, plan)
            sending = false
            settle(result, onStarted)
        }
    }

    fun checkAgain(clientMessageId: String, onStarted: (String?) -> Unit) {
        session.scope.launch { session.starts.checkAgain(clientMessageId)?.let { settle(it, onStarted) } }
    }

    fun discard(clientMessageId: String) { session.scope.launch { session.starts.discard(clientMessageId) } }

    fun forget(hostId: Long, folder: String) { session.scope.launch { session.starts.forgetFolder(hostId, folder) } }

    fun clearError() { error = null }

    private suspend fun settle(result: StartResult, onStarted: (String?) -> Unit) = when (result) {
        is StartResult.Started -> withContext(Dispatchers.Main) { onStarted(result.response.sessionId) }
        is StartResult.Rejected -> error = result.error
        // The repository keeps it as a pending start; the sheet shows it with "Check again".
        is StartResult.Unknown -> Unit
    }
}

/** [host] is "id" or a host name from a link or a host row; unknown values are ignored. */
fun resolveStartHost(hosts: List<Host>, host: String?): Host? {
    if (host.isNullOrBlank()) return null
    host.toLongOrNull()?.let { id -> hosts.firstOrNull { it.hostId == id }?.let { return it } }
    return hosts.firstOrNull { it.fqdn.equals(host, ignoreCase = true) } ?: hosts.firstOrNull { it.displayShortName.equals(host, ignoreCase = true) }
}

/** The start sheet, preselecting [host] when given ("Start here" on a host). */
@OptIn(ExperimentalLayoutApi::class)
@Composable
fun StartSheetEntry(session: SessionGraph, host: String?, nav: AppNavigator, onDismiss: () -> Unit) {
    val instance = rememberSaveable { UUID.randomUUID().toString() }
    val scope = rememberCoroutineScope()
    val form = remember(instance) { StartForm(session, scope) }
    val prefs by session.starts.prefs.collectAsStateWithLifecycle()
    val pending by session.starts.pendingStarts.collectAsStateWithLifecycle()
    val accounts by session.accounts.accounts.collectAsStateWithLifecycle()
    val fleetHosts by session.hosts.hosts.collectAsStateWithLifecycle()
    val link by session.live.state.collectAsStateWithLifecycle()
    val haptics = rememberHaptics()
    val online = link is LinkState.Live

    var hostId by rememberSaveable { mutableStateOf<Long?>(null) }
    var engine by rememberSaveable { mutableStateOf<String?>(null) }
    var cwd by rememberSaveable { mutableStateOf("") }
    var task by rememberSaveable { mutableStateOf(session.starts.draft) }
    var plan by rememberSaveable { mutableStateOf(false) }
    var another by rememberSaveable { mutableStateOf(false) }
    var options by rememberSaveable { mutableStateOf(false) }

    LaunchedEffect(form) { form.load() }
    val startable = form.cards?.filter { it.canStart }.orEmpty()
    // First choice: the host asked for, then the last one used, then the first that can start.
    LaunchedEffect(form.cards) {
        if (hostId == null && form.cards != null) {
            val chosen = resolveStartHost(startable, host) ?: prefs.lastHost?.let { id -> startable.firstOrNull { it.hostId == id } } ?: startable.firstOrNull()
            hostId = chosen?.hostId
        }
    }
    val selected = startable.firstOrNull { it.hostId == hostId }
    val engines = selected?.engines.orEmpty()
    LaunchedEffect(selected?.hostId, engines) {
        if (selected != null && (engine == null || engine !in engines)) engine = prefs.forHost(selected.hostId).engine?.takeIf { it in engines } ?: engines.firstOrNull()
    }
    val planOffered = selected != null && engine != null && planAvailability(selected, engine!!) == PlanAvailability.OFFERED
    // Only a chosen host and engine can refuse it: while the hosts are read (also again after a rotation) the choice stays.
    if (selected != null && engine != null && !planOffered && plan) plan = false

    val open = pending
    val contactTitle = stringResource(R.string.start_contact_title)
    val onStarted: (String?) -> Unit = { id -> onDismiss(); id?.let(nav::openConversation) }
    val showForm = open.isEmpty() || another
    val loaded = form.cards
    val missing = loaded.orEmpty().size - startable.size

    val ready = selected != null && engine != null && cwdProblem(cwd) == null && planStartProblem(plan, task) == null
    val footer: @Composable () -> Unit = {
        SecondaryButton(onDismiss, Modifier.testTag("start-cancel")) { Text(stringResource(R.string.action_cancel)) }
        PrimaryButton(
            {
                val h = selected ?: return@PrimaryButton
                val e = engine ?: return@PrimaryButton
                haptics.confirm()
                form.start(h, e, task, startTitle(task, contactTitle), cwd, plan, onStarted)
            },
            Modifier.testTag("start-confirm"),
            enabled = ready && online && !form.sending) {
            if (form.sending) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconInline), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
            Text(stringResource(if (form.sending) R.string.start_sending_short else R.string.start_confirm))
        }
    }

    val scroll = rememberScrollState()
    // A refused start swaps the form for the pending card and back, which leaves the sheet at its top while the
    // reason sits just above the buttons. Keyed on the scroll range and the keyboard too: the form grows by the error
    // card and changes with the keyboard. Move to the end of the form so the reason shows (FR-15).
    val imeBottom = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(form.error, scroll.maxValue, imeBottom) { if (form.error != null) { delay(150); scroll.animateScrollTo(scroll.maxValue) } }
    val offered = showForm && loaded != null && startable.isNotEmpty()
    FormSheet(stringResource(R.string.start_title), onDismiss, Modifier.testTag("sheet-start"), scroll, footer = if (offered) footer else null) {
        open.forEach { start -> PendingCard(start, online, onCheck = { form.checkAgain(start.clientMessageId, onStarted) }, onDiscard = { form.discard(start.clientMessageId) }) }
        when {
            !showForm -> SecondaryButton({ another = true }, Modifier.testTag("start-another")) { Text(stringResource(R.string.start_another)) }
            loaded == null && form.loadError != null -> InlineError(stringResource(R.string.start_load_failed, hostsErrorText(form.loadError!!)), Modifier.testTag("start-load-error"), onRetry = { form.load() })
            loaded == null -> Row(Modifier.fillMaxWidth().heightIn(min = 120.dp).testTag("start-loading"), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                CircularProgressIndicator(Modifier.size(Size.Icon), strokeWidth = 2.dp)
                Text(stringResource(R.string.start_loading), Modifier.padding(start = Space.s3), style = MaterialTheme.typography.bodyLarge)
            }
            startable.isEmpty() -> Column(Modifier.fillMaxWidth().testTag("start-no-host"), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                Text(stringResource(R.string.start_host_none_title), style = MaterialTheme.typography.titleMedium)
                Text(stringResource(R.string.start_host_none_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                SecondaryButton({ onDismiss(); nav.openHosts() }, Modifier.padding(top = Space.s2)) { Text(stringResource(R.string.start_open_hosts)) }
            }
            else -> {
                // The default cards carry no slot totals; the fleet view (when loaded) does.
                // After a busy refusal the figure is stale: the picker shows the host without it until the next change.
                val busy = form.error?.let(::startError) == StartError.Busy
                val capacity = if (busy) emptyMap() else fleetHosts.data?.snapshot?.hosts.orEmpty().associateBy { it.hostId }
                Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    SelectField(
                        stringResource(R.string.start_host), startable, selected, text = { hostLine(it, capacity[it.hostId], !busy) }, enabled = !form.sending,
                        modifier = Modifier.testTag("start-host"), optionTag = { "start-host-option:${it.hostId}" }, note = { host -> host.fqdn?.takeIf { it != host.displayShortName } },
                        onPick = { picked -> if (picked.hostId != hostId) { hostId = picked.hostId; engine = null; cwd = ""; form.clearError() } },
                    )
                    if (missing > 0) Text(pluralStringResource(R.plurals.start_hosts_missing, missing, missing), Modifier.testTag("start-hosts-missing"),
                        style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
                }
                if (selected != null) Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    SelectField(
                        stringResource(R.string.start_engine), engines, engine, text = { Engine.of(it).label.ifEmpty { it } }, enabled = !form.sending,
                        modifier = Modifier.testTag("start-engine"), optionTag = { "start-engine:$it" }, leading = { EngineLogo(Engine.of(it), size = Size.IconSmall, tint = MaterialTheme.colorScheme.onSurface) },
                        onPick = { engine = it; form.clearError() },
                    )
                    engine?.let { e -> engineHint(e, accounts.data?.snapshot?.engines?.firstOrNull { it.engine == e }?.pool?.code) }?.let {
                        Text(it, Modifier.testTag("start-engine-hint"), style = MaterialTheme.typography.bodySmall, color = StatusTone.Warning.colors().foreground)
                    }
                }
                TaskField(task, enabled = !form.sending, needed = planStartProblem(plan, task) != null) { task = it.take(START_TASK_MAX_CHARS); session.starts.draft = task; form.clearError() }
                if (selected != null) {
                    val folder = cwd.trim().ifEmpty { selected.defaultCwd.orEmpty() }
                    val planned = stringResource(R.string.start_plan)
                    // A folder that cannot be used keeps the options open: its reason must be seen.
                    val shown = options || cwdProblem(cwd) != null
                    Column(verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                        Disclosure(stringResource(R.string.start_more), shown, { options = !shown }, Modifier.testTag("start-options"),
                            summary = listOfNotNull(folder.ifEmpty { null }, planned.takeIf { plan }).joinToString(" · ").ifEmpty { null })
                        if (shown) {
                            FolderField(cwd, selected.defaultCwd, prefs.forHost(selected.hostId).folders, enabled = !form.sending, onChange = { cwd = it; form.clearError() },
                                onForget = { form.forget(selected.hostId, it) })
                            if (planOffered) PlanSwitch(plan, enabled = !form.sending) { plan = it; form.clearError() }
                        }
                    }
                }
                form.error?.let { StartErrorCard(it) }
                if (!online) Text(stringResource(R.string.start_offline), Modifier.testTag("start-offline"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PendingCard(start: PendingStart, online: Boolean, onCheck: () -> Unit, onDiscard: () -> Unit) {
    val colors = (if (start.sending) StatusTone.Info else StatusTone.Warning).colors()
    val name = start.hostName ?: stringResource(R.string.start_unknown_host)
    Surface(Modifier.fillMaxWidth().testTag("pending-start:${start.clientMessageId}"), shape = AppShape.Panel, color = colors.container, contentColor = colors.onContainer) {
        Column(Modifier.padding(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                EngineLogo(Engine.of(start.request.engine), size = Size.EngineLogoSmall, tint = colors.onContainer)
                if (start.sending) {
                    Text(stringResource(R.string.start_sending, name), Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
                    CircularProgressIndicator(Modifier.size(Size.IconInline), strokeWidth = 2.dp, color = colors.onContainer)
                } else Text(stringResource(R.string.start_unknown_title), Modifier.weight(1f), style = MaterialTheme.typography.titleSmall)
            }
            if (!start.sending) {
                Text(stringResource(R.string.start_unknown_body, name), style = MaterialTheme.typography.bodyMedium)
                start.request.task?.takeIf { it.isNotBlank() }?.let { Text(it, style = MaterialTheme.typography.bodySmall, maxLines = 2, overflow = TextOverflow.Ellipsis) }
                // Wraps at large text: both labels stay whole.
                FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    PrimaryButton(onCheck, Modifier.testTag("check-again:${start.clientMessageId}"), enabled = online) { Text(stringResource(R.string.start_check_again)) }
                    QuietButton(onDiscard, Modifier.testTag("discard-start:${start.clientMessageId}"), flush = true) { Text(stringResource(R.string.start_discard), color = colors.onContainer) }
                }
            }
        }
    }
}

@Composable
private fun hostLine(host: Host, fleet: Host?, showSlots: Boolean): String {
    val slots = if (showSlots) hostSlots(fleet ?: host) else null
    return if (slots != null) host.displayShortName + " · " + stringResource(R.string.start_host_slots, slots.free, slots.total) else host.displayShortName
}

@Composable
private fun engineHint(engine: String, code: PoolCode?): String? {
    val label = Engine.of(engine).label.ifEmpty { engine }
    return when (code) {
        PoolCode.NearQuota, PoolCode.PoolNearQuota -> stringResource(R.string.start_engine_near_quota, label)
        PoolCode.NoUsable -> stringResource(R.string.start_engine_no_account, label)
        else -> null
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun FolderField(value: String, defaultCwd: String?, recent: List<String>, enabled: Boolean, onChange: (String) -> Unit, onForget: (String) -> Unit) {
    val problem = cwdProblem(value)
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        AppField(
            value, onChange, stringResource(R.string.start_folder), Modifier.fillMaxWidth().testTag("start-cwd"),
            // The rule stays visible at rest: an empty folder means the host's default.
            hint = defaultCwd?.let { stringResource(R.string.start_folder_default, it) } ?: stringResource(R.string.start_folder_host_default),
            error = when (problem) {
                null -> null
                CwdProblem.NotAbsolute -> stringResource(R.string.start_folder_not_absolute)
                else -> stringResource(R.string.start_folder_invalid)
            },
            hintTag = "start-cwd-hint", enabled = enabled, singleLine = true,
            textStyle = MaterialTheme.typography.bodyLarge.monospace,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
        )
        if (recent.isNotEmpty()) {
            Text(stringResource(R.string.start_folder_recent), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                recent.forEachIndexed { index, folder ->
                    OptionChip(
                        folder, selected = folder == value.trim().trimEnd('/').ifEmpty { value }, onClick = { onChange(folder) }, modifier = Modifier.testTag("recent-folder:$index"), enabled = enabled,
                        style = MaterialTheme.typography.labelLarge.monospace,
                        trailing = {
                            IconButton({ onForget(folder) }, Modifier.testTag("forget-folder:$index"), enabled = enabled) {
                                Icon(AppIcons.Close, stringResource(R.string.start_folder_forget, folder), Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                            }
                        },
                    )
                }
            }
        }
    }
}

/** [needed]: a plan was asked for, so there must be something to plan. */
@Composable
private fun TaskField(value: String, enabled: Boolean, needed: Boolean, onChange: (String) -> Unit) {
    val near = value.length > START_TASK_MAX_CHARS * 9 / 10
    AppField(
        value, onChange, stringResource(R.string.start_task), Modifier.fillMaxWidth().testTag("start-task"), placeholder = stringResource(R.string.start_task_placeholder),
        // The rule stays visible at rest: an empty field only says hello. Near the limit the count takes its place.
        hint = if (near) stringResource(R.string.start_task_count, value.length, START_TASK_MAX_CHARS) else if (value.isEmpty()) stringResource(R.string.start_task_hint) else null,
        error = if (needed) stringResource(R.string.start_plan_needs_task) else null,
        hintTag = if (needed) "start-plan-needs-task" else if (near) null else "start-task-hint", enabled = enabled, minLines = 5, maxLines = 10,
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
    )
}

@Composable
private fun PlanSwitch(checked: Boolean, enabled: Boolean, onChange: (Boolean) -> Unit) {
    Row(
        Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = onChange).testTag("start-plan"),
        verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
    ) {
        Column(Modifier.weight(1f)) {
            Text(stringResource(R.string.start_plan), style = MaterialTheme.typography.titleSmall)
            Text(stringResource(R.string.start_plan_body), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
        Switch(checked, onCheckedChange = null, enabled = enabled)
    }
}

@Composable
private fun StartErrorCard(error: AppError) {
    val colors = StatusTone.Error.colors()
    Surface(Modifier.fillMaxWidth().testTag("start-error").semantics { liveRegion = LiveRegionMode.Polite }, shape = AppShape.Control, color = colors.container, contentColor = colors.onContainer) {
        Row(Modifier.padding(Space.s3), horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
            Icon(AppIcons.Error, null, Modifier.size(Size.IconSmall))
            Text(startErrorText(error), style = MaterialTheme.typography.bodyMedium)
        }
    }
}

@Composable
fun startErrorText(error: AppError): String = when (startError(error)) {
    StartError.WindowClosed -> stringResource(R.string.start_error_window_closed)
    StartError.EngineOff -> stringResource(R.string.start_error_engine_off)
    StartError.DaemonOff -> stringResource(R.string.start_error_daemon_off)
    StartError.NotAllowed -> stringResource(R.string.start_error_not_allowed)
    StartError.HostGone -> stringResource(R.string.start_error_host_gone)
    StartError.Unreachable -> stringResource(R.string.start_error_unreachable)
    StartError.EngineNotReady -> stringResource(R.string.start_error_engine_not_ready)
    StartError.Busy -> stringResource(R.string.start_error_busy)
    StartError.PlanEngine -> stringResource(R.string.start_error_plan_engine)
    StartError.PlanHost -> stringResource(R.string.start_error_plan_host)
    StartError.Invalid -> stringResource(R.string.start_error_invalid)
    StartError.Conflict -> stringResource(R.string.start_error_conflict)
    StartError.ServiceOff -> stringResource(R.string.start_error_service_off)
    StartError.Other -> stringResource(R.string.start_error_other, hostsErrorText(error))
}
