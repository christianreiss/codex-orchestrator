package io.uggs.orchestrator.feature.start

import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.ime
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.ExperimentalLayoutApi
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.DropdownMenuItem
import androidx.compose.material3.ExperimentalMaterial3Api
import androidx.compose.material3.ExposedDropdownMenuAnchorType
import androidx.compose.material3.ExposedDropdownMenuBox
import androidx.compose.material3.ExposedDropdownMenuDefaults
import androidx.compose.material3.FilterChip
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.InputChip
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.LiveRegionMode
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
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
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.Engine
import io.uggs.orchestrator.ui.components.EngineLogo
import io.uggs.orchestrator.ui.components.InlineError
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.rememberHaptics
import io.uggs.orchestrator.ui.theme.tabular
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.util.UUID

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
    var task by rememberSaveable { mutableStateOf("") }
    var plan by rememberSaveable { mutableStateOf(false) }
    var another by rememberSaveable { mutableStateOf(false) }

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
    if (!planOffered && plan) plan = false

    val open = pending
    val showForm = open.isEmpty() || another
    val contactTitle = stringResource(R.string.start_contact_title)
    val onStarted: (String?) -> Unit = { id -> onDismiss(); id?.let(nav::openConversation) }

    val scroll = rememberScrollState()
    // A refused start swaps the form for the pending card and back, which leaves the sheet at its top while the
    // reason sits just above Start. Keyed on the scroll range and the keyboard too: the form grows by the error
    // card and changes with the keyboard. Move to the end of the form so the reason shows (FR-15).
    val imeBottom = WindowInsets.ime.getBottom(LocalDensity.current)
    LaunchedEffect(form.error, scroll.maxValue, imeBottom) { if (form.error != null) { delay(150); scroll.animateScrollTo(scroll.maxValue) } }
    AppSheet(onDismiss, Modifier.testTag("sheet-start")) {
        // The sheet scrolls above the soft keyboard: Start stays reachable while the task is being typed.
        Column(Modifier.fillMaxWidth().imePadding().verticalScroll(scroll).padding(horizontal = Layout.gutter), verticalArrangement = Arrangement.spacedBy(Space.s4)) {
            Text(stringResource(R.string.start_title), Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)

            open.forEach { start -> PendingCard(start, online, onCheck = { form.checkAgain(start.clientMessageId, onStarted) }, onDiscard = { form.discard(start.clientMessageId) }) }
            if (!showForm) {
                OutlinedButton({ another = true }, Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("start-another"), border = outlinedButtonBorder()) { Text(stringResource(R.string.start_another)) }
                return@Column
            }

            val cards = form.cards
            when {
                cards == null && form.loadError != null -> InlineError(stringResource(R.string.start_load_failed, hostsErrorText(form.loadError!!)), Modifier.testTag("start-load-error"), onRetry = { form.load() })
                cards == null -> Row(Modifier.fillMaxWidth().heightIn(min = 120.dp).testTag("start-loading"), horizontalArrangement = Arrangement.Center, verticalAlignment = Alignment.CenterVertically) {
                    CircularProgressIndicator(Modifier.size(Size.Icon), strokeWidth = 2.dp)
                    Text(stringResource(R.string.start_loading), Modifier.padding(start = Space.s3), style = MaterialTheme.typography.bodyLarge)
                }
                startable.isEmpty() -> Column(Modifier.fillMaxWidth().testTag("start-no-host"), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    Text(stringResource(R.string.start_host_none_title), style = MaterialTheme.typography.titleMedium)
                    Text(stringResource(R.string.start_host_none_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    TextButton({ onDismiss(); nav.openHosts() }, Modifier.heightIn(min = Size.TouchMin)) { Text(stringResource(R.string.start_open_hosts)) }
                }
                else -> {
                    // The default cards carry no slot totals; the fleet view (when loaded) does.
                    // After a busy refusal the figure is stale: the picker shows the host without it until the next change.
                    val busy = form.error?.let(::startError) == StartError.Busy
                    val capacity = if (busy) emptyMap() else fleetHosts.data?.snapshot?.hosts.orEmpty().associateBy { it.hostId }
                    HostPicker(startable, selected, capacity, enabled = !form.sending, showSlots = !busy) { picked ->
                        if (picked.hostId != hostId) { hostId = picked.hostId; engine = null; cwd = ""; form.clearError() }
                    }
                    if (selected != null) {
                        EnginePicker(engines, engine, enabled = !form.sending, hint = engine?.let { engineHint(it, accounts.data?.snapshot?.engines?.firstOrNull { e -> e.engine == it }?.pool?.code) }) {
                            engine = it; form.clearError()
                        }
                        FolderField(cwd, selected.defaultCwd, prefs.forHost(selected.hostId).folders, enabled = !form.sending, onChange = { cwd = it; form.clearError() },
                            onForget = { form.forget(selected.hostId, it) })
                    }
                    TaskField(task, enabled = !form.sending) { task = it.take(START_TASK_MAX_CHARS); form.clearError() }
                    if (planOffered) PlanSwitch(plan, enabled = !form.sending, needsTask = planStartProblem(plan, task) != null) { plan = it; form.clearError() }

                    form.error?.let { StartErrorCard(it) }
                    if (!online) Text(stringResource(R.string.start_offline), Modifier.testTag("start-offline"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    val ready = selected != null && engine != null && cwdProblem(cwd) == null && planStartProblem(plan, task) == null
                    Button(
                        {
                            val h = selected ?: return@Button
                            val e = engine ?: return@Button
                            haptics.confirm()
                            form.start(h, e, task, startTitle(task, contactTitle), cwd, plan, onStarted)
                        },
                        Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("start-confirm"),
                        enabled = ready && online && !form.sending,
                    ) {
                        if (form.sending) CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                        else Text(stringResource(R.string.start_confirm))
                    }
                }
            }
        }
    }
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun PendingCard(start: PendingStart, online: Boolean, onCheck: () -> Unit, onDiscard: () -> Unit) {
    val colors = (if (start.sending) StatusTone.Info else StatusTone.Warning).colors()
    val name = start.hostName ?: stringResource(R.string.start_unknown_host)
    Surface(Modifier.fillMaxWidth().testTag("pending-start:${start.clientMessageId}"), shape = AppShape.Card, color = colors.container, contentColor = colors.onContainer) {
        Column(Modifier.padding(Space.s3), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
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
                    Button(onCheck, Modifier.heightIn(min = Size.TouchMin).testTag("check-again:${start.clientMessageId}"), enabled = online) { Text(stringResource(R.string.start_check_again)) }
                    TextButton(onDiscard, Modifier.heightIn(min = Size.TouchMin).testTag("discard-start:${start.clientMessageId}")) { Text(stringResource(R.string.start_discard), color = colors.onContainer) }
                }
            }
        }
    }
}

@OptIn(ExperimentalMaterial3Api::class)
@Composable
private fun HostPicker(hosts: List<Host>, selected: Host?, capacity: Map<Long, Host>, enabled: Boolean, showSlots: Boolean = true, onPick: (Host) -> Unit) {
    var expanded by remember { mutableStateOf(false) }
    ExposedDropdownMenuBox(expanded = expanded && enabled, onExpandedChange = { if (enabled) expanded = it }) {
        OutlinedTextField(
            value = selected?.let { hostLine(it, capacity[it.hostId], showSlots) }.orEmpty(), onValueChange = {}, readOnly = true, enabled = enabled, singleLine = true,
            label = { Text(stringResource(R.string.start_host)) },
            trailingIcon = { ExposedDropdownMenuDefaults.TrailingIcon(expanded) },
            modifier = Modifier.fillMaxWidth().menuAnchor(ExposedDropdownMenuAnchorType.PrimaryNotEditable, enabled).testTag("start-host"),
        )
        ExposedDropdownMenu(expanded = expanded && enabled, onDismissRequest = { expanded = false }) {
            hosts.forEach { host ->
                DropdownMenuItem(
                    text = {
                        Column {
                            Text(hostLine(host, capacity[host.hostId], showSlots), style = MaterialTheme.typography.bodyLarge, maxLines = 2, overflow = TextOverflow.Ellipsis)
                            host.fqdn?.takeIf { it != host.displayShortName }?.let { Text(it, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant) }
                        }
                    },
                    onClick = { expanded = false; onPick(host) },
                    leadingIcon = if (host.hostId == selected?.hostId) ({ Icon(AppIcons.Check, null, Modifier.size(Size.IconSmall)) }) else null,
                    modifier = Modifier.heightIn(min = Size.TouchMin).testTag("start-host-option:${host.hostId}"),
                    contentPadding = ExposedDropdownMenuDefaults.ItemContentPadding,
                )
            }
        }
    }
}

@Composable
private fun hostLine(host: Host, fleet: Host?, showSlots: Boolean): String {
    val slots = if (showSlots) hostSlots(fleet ?: host) else null
    return if (slots != null) host.displayShortName + " · " + stringResource(R.string.start_host_slots, slots.free, slots.total) else host.displayShortName
}

@OptIn(ExperimentalLayoutApi::class)
@Composable
private fun EnginePicker(engines: List<String>, selected: String?, enabled: Boolean, hint: String?, onPick: (String) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(Space.s2)) {
        Text(stringResource(R.string.start_engine), style = MaterialTheme.typography.labelLarge, color = MaterialTheme.colorScheme.onSurfaceVariant)
        FlowRow(Modifier.selectableGroup(), horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            engines.forEach { wire ->
                val engine = Engine.of(wire)
                val on = wire == selected
                FilterChip(
                    selected = on, onClick = { onPick(wire) }, enabled = enabled,
                    label = { Text(engine.label.ifEmpty { wire }) },
                    // Selected like the approval durations: a check mark, here beside the logo.
                    leadingIcon = {
                        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s1)) {
                            if (on) Icon(AppIcons.Check, null, Modifier.size(Size.IconSmall))
                            EngineLogo(engine, size = Size.IconSmall, tint = MaterialTheme.colorScheme.onSurface)
                        }
                    },
                    modifier = Modifier.heightIn(min = Size.TouchMin).testTag("start-engine:$wire").semantics { role = Role.RadioButton },
                )
            }
        }
        if (hint != null) Text(hint, Modifier.testTag("start-engine-hint"), style = MaterialTheme.typography.bodySmall, color = StatusTone.Warning.colors().foreground)
    }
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
        OutlinedTextField(
            value = value, onValueChange = onChange, enabled = enabled, singleLine = true,
            label = { Text(stringResource(R.string.start_folder)) },
            isError = problem != null,
            // The rule stays visible at rest: an empty folder means the host's default.
            supportingText = {
                Text(when (problem) {
                    CwdProblem.NotAbsolute -> stringResource(R.string.start_folder_not_absolute)
                    null -> defaultCwd?.let { stringResource(R.string.start_folder_default, it) } ?: stringResource(R.string.start_folder_host_default)
                    else -> stringResource(R.string.start_folder_invalid)
                }, Modifier.testTag("start-cwd-hint"))
            },
            textStyle = MaterialTheme.typography.bodyLarge.monospace,
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false, keyboardType = KeyboardType.Uri),
            modifier = Modifier.fillMaxWidth().testTag("start-cwd"),
        )
        if (recent.isNotEmpty()) {
            Text(stringResource(R.string.start_folder_recent), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            FlowRow(horizontalArrangement = Arrangement.spacedBy(Space.s2), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                recent.forEachIndexed { index, folder ->
                    InputChip(
                        selected = folder == value.trim().trimEnd('/').ifEmpty { value }, onClick = { onChange(folder) }, enabled = enabled,
                        label = { Text(folder, style = MaterialTheme.typography.labelLarge.monospace, maxLines = 1, overflow = TextOverflow.Ellipsis) },
                        trailingIcon = {
                            IconButton({ onForget(folder) }, Modifier.size(Size.TouchMin).testTag("forget-folder:$index"), enabled = enabled) {
                                Icon(AppIcons.Close, stringResource(R.string.start_folder_forget, folder), Modifier.size(Size.IconSmall))
                            }
                        },
                        modifier = Modifier.heightIn(min = Size.TouchMin).testTag("recent-folder:$index"),
                    )
                }
            }
        }
    }
}

@Composable
private fun TaskField(value: String, enabled: Boolean, onChange: (String) -> Unit) {
    val near = value.length > START_TASK_MAX_CHARS * 9 / 10
    OutlinedTextField(
        value = value, onValueChange = onChange, enabled = enabled, minLines = 3, maxLines = 8,
        label = { Text(stringResource(R.string.start_task)) },
        // The rule stays visible at rest: an empty task only says hello. Near the limit the count takes its place.
        supportingText = {
            if (near) Text(stringResource(R.string.start_task_count, value.length, START_TASK_MAX_CHARS), style = MaterialTheme.typography.bodySmall.tabular)
            else Text(stringResource(R.string.start_task_hint), Modifier.testTag("start-task-hint"))
        },
        keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Sentences),
        modifier = Modifier.fillMaxWidth().testTag("start-task"),
    )
}

@Composable
private fun PlanSwitch(checked: Boolean, enabled: Boolean, needsTask: Boolean, onChange: (Boolean) -> Unit) {
    Column(verticalArrangement = Arrangement.spacedBy(Space.s1)) {
        Row(
            Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).toggleable(checked, enabled = enabled, role = Role.Switch, onValueChange = onChange).testTag("start-plan"),
            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
        ) {
            Column(Modifier.weight(1f)) {
                Text(stringResource(R.string.start_plan), style = MaterialTheme.typography.bodyLarge)
                Text(stringResource(R.string.start_plan_body), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            Switch(checked, onCheckedChange = null, enabled = enabled)
        }
        if (needsTask) Text(stringResource(R.string.start_plan_needs_task), Modifier.testTag("start-plan-needs-task"), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.error)
    }
}

@Composable
private fun StartErrorCard(error: AppError) {
    val colors = StatusTone.Error.colors()
    Surface(Modifier.fillMaxWidth().testTag("start-error").semantics { liveRegion = LiveRegionMode.Polite }, shape = AppShape.Card, color = colors.container, contentColor = colors.onContainer) {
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
