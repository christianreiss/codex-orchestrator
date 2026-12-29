package io.uggs.orchestrator.feature.settings

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.os.Build
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.shape.CircleShape
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.RadioButton
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.call.CallSettingsRow
import io.uggs.orchestrator.data.dictation.DictationAvailability
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.push.PushState
import io.uggs.orchestrator.ui.components.AppField
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.FormSheet
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.Panel
import io.uggs.orchestrator.ui.components.PanelRow
import io.uggs.orchestrator.ui.components.PanelTitle
import io.uggs.orchestrator.ui.components.PrimaryButton
import io.uggs.orchestrator.ui.components.RowDivider
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.Segment
import io.uggs.orchestrator.ui.components.SegmentedControl
import io.uggs.orchestrator.ui.components.SheetTitle
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.cappedSp
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.theme.Appearance
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import java.text.DateFormat
import java.time.Instant
import java.util.Date

/** Settings: who is signed in, then what can be set, in groups of rows with their value at the right, as on the console. */
@Composable
fun SettingsEntry(app: AppGraph, session: SessionGraph, nav: AppNavigator, modifier: Modifier = Modifier) {
    val vm: SettingsViewModel = viewModel(key = "settings:" + session.connection.owner) { SettingsViewModel(app, session) }
    val state by vm.ui.collectAsStateWithLifecycle()
    val context = LocalContext.current
    val snackbar = remember { SnackbarHostState() }
    var health by remember { mutableStateOf(notificationHealth(context)) }
    LifecycleResumeEffect(Unit) { health = notificationHealth(context); onPauseOrDispose { } }
    // A refused (or permanently denied) request falls through to the app's notification settings.
    val permission = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        health = notificationHealth(context)
        if (!granted) context.startActivity(appNotificationSettings(context))
    }
    var confirmSignOut by rememberSaveable { mutableStateOf(false) }
    var feedbackOpen by rememberSaveable { mutableStateOf(false) }
    var licencesOpen by rememberSaveable { mutableStateOf(false) }

    val sent = stringResource(R.string.settings_feedback_sent)
    val queued = stringResource(R.string.settings_feedback_queued)
    val failed = stringResource(R.string.settings_feedback_failed)
    val notificationsFailed = stringResource(R.string.settings_notifications_failed)
    LaunchedEffect(vm) {
        vm.effect.collect { effect ->
            val text = when (effect) {
                is SettingsEffect.Feedback -> when (effect.outcome) { FeedbackOutcome.Sent -> sent; FeedbackOutcome.Queued -> queued; FeedbackOutcome.Failed -> failed }
                SettingsEffect.NotificationsFailed -> notificationsFailed
            }
            snackbar.showSnackbar(text)
        }
    }

    AppScaffold(stringResource(R.string.settings_title), modifier.testTag("screen-settings"), snackbarHost = { SnackbarHost(snackbar) }, contentMaxWidth = MaxWidth.Form) { padding ->
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(top = Space.s2, bottom = padding.calculateBottomPadding() + Space.s6)) {
            item { Person(state) }
            item {
                NotificationsSection(
                    state, health,
                    onToggle = vm::setNotifications,
                    onAllow = {
                        if (Build.VERSION.SDK_INT >= 33 && !health.permissionGranted) permission.launch(Manifest.permission.POST_NOTIFICATIONS)
                        else context.startActivity(appNotificationSettings(context))
                    },
                    onChannels = { context.startActivity(appNotificationSettings(context)) },
                )
            }
            item { AppearanceSection(state.appearance, vm::setAppearance) }
            item { DictationSection(state.dictation, state.dictationTesting, vm::testDictation) }
            item { DeviceSection(state) }
            item { HelpSection(context, state, onFeedback = { feedbackOpen = true }, onLicences = { licencesOpen = true }) }
            item { SignOutSection { confirmSignOut = true } }
        }
    }

    if (confirmSignOut) ConfirmDialog(
        title = stringResource(R.string.settings_sign_out_title),
        body = stringResource(R.string.settings_sign_out_body, state.server),
        confirmLabel = stringResource(R.string.settings_sign_out),
        destructive = true,
        onConfirm = { confirmSignOut = false; vm.signOut() },
        onDismiss = { confirmSignOut = false },
    )
    if (feedbackOpen) FeedbackSheet(state.feedbackSending, onDismiss = { feedbackOpen = false }) { type, title, body ->
        vm.sendFeedback(type, title, body) { outcome -> if (outcome != FeedbackOutcome.Failed) feedbackOpen = false }
    }
    if (licencesOpen) LicencesSheet { licencesOpen = false }
}

/** Notifications as Android sees them: the runtime permission, the app switch and blocked channels. */
data class NotificationHealth(val allowed: Boolean, val permissionGranted: Boolean, val blockedChannels: Int)

fun notificationHealth(context: Context): NotificationHealth {
    val granted = Build.VERSION.SDK_INT < 33 || ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) == PackageManager.PERMISSION_GRANTED
    val enabled = NotificationManagerCompat.from(context).areNotificationsEnabled()
    val blocked = context.getSystemService(NotificationManager::class.java)?.notificationChannels.orEmpty().count { it.importance == NotificationManager.IMPORTANCE_NONE }
    return NotificationHealth(granted && enabled, permissionGranted = granted, blockedChannels = blocked)
}

private fun appNotificationSettings(context: Context): Intent =
    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)

/** A part of the page: its title, then its rows on one panel. */
@Composable
private fun Section(title: String, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Column(modifier.contentWidth(MaxWidth.Form).padding(horizontal = Layout.gutter).padding(top = Space.s4)) {
        PanelTitle(title)
        Panel { content() }
    }
}

/** A row that states a value: its name at the left, the value at the right. At large text the value stands under the name. */
@Composable
private fun ValueRow(title: String, value: String, modifier: Modifier = Modifier, onClick: (() -> Unit)? = null, mark: (@Composable () -> Unit)? = null) {
    val under = Layout.largeText
    PanelRow(title, modifier, supporting = value.takeIf { under }, onClick = onClick, trailing = {
        if (!under) Text(value, Modifier.widthIn(max = VALUE_MAX), textAlign = TextAlign.End, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        mark?.invoke()
    })
}

/** The mark of a row that opens something else. */
@Composable
private fun Opens() = Icon(AppIcons.Chevron, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant)

@Composable
private fun formatDate(raw: String?): String? {
    val instant = raw?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
    return remember(instant) { DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(instant.toEpochMilli())) }
}

/** Who is signed in, and where. */
@Composable
private fun Person(state: SettingsUiState) {
    val name = state.userName
    Row(Modifier.contentWidth(MaxWidth.Form).padding(horizontal = Layout.gutter, vertical = Space.s2).testTag("settings-server"), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
        if (name != null) Box(Modifier.size(PERSON).background(MaterialTheme.colorScheme.primaryContainer, CircleShape).clearAndSetSemantics {}, contentAlignment = Alignment.Center) {
            Text(personInitials(name), style = MaterialTheme.typography.titleMedium, fontSize = cappedSp(17f), color = MaterialTheme.colorScheme.onPrimaryContainer, maxLines = 1)
        }
        Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(Space.half)) {
            Text(name ?: state.server, style = MaterialTheme.typography.titleMedium)
            if (name != null) Text(state.server, style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
        }
    }
}

/** "AO" for Ada Operator, "C" for Chris. */
private fun personInitials(name: String): String = name.split(' ', '-').filter { it.isNotBlank() }.take(2).joinToString("") { it.first().uppercase() }

@Composable
private fun DeviceSection(state: SettingsUiState) {
    val expires = formatDate(state.deviceExpiresAt)
    if (state.deviceName == null && expires == null && state.permissions.isEmpty()) return
    var rights by rememberSaveable { mutableStateOf(false) }
    Section(stringResource(R.string.settings_this_device)) {
        state.deviceName?.let { ValueRow(stringResource(R.string.settings_device_name), it) }
        if (expires != null) {
            if (state.deviceName != null) RowDivider()
            ValueRow(stringResource(R.string.settings_device_expires), expires)
        }
        if (state.permissions.isNotEmpty()) {
            if (state.deviceName != null || expires != null) RowDivider()
            // What this device may do is looked up rarely: one line, the list on a tap.
            ValueRow(stringResource(R.string.settings_permissions), state.permissions.size.toString(), Modifier.testTag("settings-permissions"), onClick = { rights = !rights },
                mark = { Icon(if (rights) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) })
            if (rights) Column(Modifier.padding(start = Space.s4, end = Space.s4, bottom = Space.s4).testTag("settings-permission-list"), verticalArrangement = Arrangement.spacedBy(Space.s1)) {
                state.permissions.forEach { permission ->
                    Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                        Icon(AppIcons.Check, null, Modifier.size(Size.IconInline), tint = MaterialTheme.colorScheme.onSurfaceVariant)
                        Text(permissionText(permission), style = MaterialTheme.typography.bodyMedium)
                    }
                }
            }
        }
    }
}

@Composable
private fun permissionText(permission: Permission): String = stringResource(when (permission) {
    Permission.SeeAgents -> R.string.permission_see_agents
    Permission.ReadConversations -> R.string.permission_read_conversations
    Permission.ManageAgents -> R.string.permission_manage_agents
    Permission.SeeRooms -> R.string.permission_see_rooms
    Permission.ReadRooms -> R.string.permission_read_rooms
    Permission.WriteRooms -> R.string.permission_write_rooms
    Permission.ApproveAccess -> R.string.permission_approve_access
    Permission.SeeHosts -> R.string.permission_see_hosts
    Permission.SeeQuotas -> R.string.permission_see_quotas
    Permission.ManageAccounts -> R.string.permission_manage_accounts
    Permission.ReportProblems -> R.string.permission_report_problems
})

@Composable
private fun NotificationsSection(state: SettingsUiState, health: NotificationHealth, onToggle: (Boolean) -> Unit, onAllow: () -> Unit, onChannels: () -> Unit) {
    Section(stringResource(R.string.settings_section_notifications)) {
        val busy = state.notificationsAction == ActionState.Running
        PanelRow(
            stringResource(R.string.settings_notifications_master),
            Modifier.testTag("settings-notifications").toggleable(state.notificationsOn, enabled = !busy, role = Role.Switch, onValueChange = onToggle),
            supporting = stringResource(if (state.notificationsOn) R.string.settings_notifications_on else R.string.settings_notifications_off),
            trailing = { Switch(state.notificationsOn, onCheckedChange = null, enabled = !busy) },
        )
        RowDivider()
        val (tone, word) = when {
            !health.allowed -> StatusTone.Error to stringResource(R.string.settings_notifications_blocked)
            health.blockedChannels > 0 -> StatusTone.Warning to stringResource(R.string.settings_notifications_some_off)
            state.push == PushState.Failed -> StatusTone.Warning to stringResource(R.string.settings_push_failed)
            state.push == PushState.Registering -> StatusTone.Neutral to stringResource(R.string.settings_push_registering)
            // The normal state is plain words (operator rule C1): no tick, no colour.
            else -> StatusTone.Neutral to stringResource(R.string.settings_notifications_healthy)
        }
        val phone = stringResource(R.string.settings_notifications_phone)
        if (tone == StatusTone.Neutral) ValueRow(phone, word, Modifier.testTag("settings-notification-health"))
        else Column(Modifier.testTag("settings-notification-health")) {
            PanelRow(phone)
            Column(Modifier.padding(start = Space.s4, end = Space.s4, bottom = Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                StatusWord(word, tone, maxLines = Int.MAX_VALUE)
                if (!health.allowed) PrimaryButton(onAllow, Modifier.testTag("settings-allow-notifications")) { Text(stringResource(R.string.settings_notifications_allow)) }
            }
        }
        if (state.calls) {
            RowDivider()
            CallSettingsRow(state.notificationsOn && health.allowed)
        }
        RowDivider()
        PanelRow(stringResource(R.string.settings_channels), Modifier.testTag("settings-channels"), supporting = stringResource(R.string.settings_channels_body), onClick = onChannels,
            trailing = { Icon(AppIcons.OpenExternal, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) })
    }
}

/** One of three choices: side by side, or a list with whole words at large text. */
@Composable
private fun Choice(options: List<Segment>, selected: Int, tag: String, onSelect: (Int) -> Unit) {
    if (LocalDensity.current.fontScale < LARGE_FONT_SCALE) {
        SegmentedControl(options, selected, onSelect, Modifier.testTag(tag), role = Role.RadioButton)
        return
    }
    Column(Modifier.fillMaxWidth().selectableGroup().testTag(tag)) {
        options.forEachIndexed { index, option ->
            Row(
                Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).then(option.tag?.let { Modifier.testTag(it) } ?: Modifier)
                    .selectable(selected == index, role = Role.RadioButton) { onSelect(index) },
                verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
            ) {
                RadioButton(selected == index, onClick = null)
                Text(option.label, style = MaterialTheme.typography.bodyLarge)
            }
        }
    }
}

@Composable
private fun AppearanceSection(current: Appearance, onChange: (Appearance) -> Unit) {
    Section(stringResource(R.string.settings_section_appearance)) {
        val options = listOf(Appearance.System, Appearance.Light, Appearance.Dark)
        val choice: @Composable () -> Unit = {
            Choice(
                listOf(
                    Segment(stringResource(R.string.settings_theme_system), "theme-system"),
                    Segment(stringResource(R.string.settings_theme_light), "theme-light"),
                    Segment(stringResource(R.string.settings_theme_dark), "theme-dark"),
                ),
                selected = options.indexOf(current), tag = "settings-theme",
            ) { onChange(options[it]) }
        }
        val title = stringResource(R.string.settings_theme)
        // Beside its name while the three words fit there; below it at larger text.
        if (LocalDensity.current.fontScale < BESIDE_FONT_SCALE) PanelRow(title, trailing = { Box(Modifier.width(CHOICE_WIDTH)) { choice() } })
        else {
            PanelRow(title)
            Box(Modifier.fillMaxWidth().padding(start = Space.s4, end = Space.s4, bottom = Space.s4)) { choice() }
        }
    }
}

/** Dictation: whether it works from here, and the way to find out. */
@Composable
private fun DictationSection(availability: DictationAvailability, testing: Boolean, onTest: () -> Unit) {
    Section(stringResource(R.string.settings_section_dictation), Modifier.testTag("settings-dictation")) {
        val word = stringResource(when (availability) {
            DictationAvailability.Available -> R.string.settings_dictation_available
            DictationAvailability.HomeNetworkOnly -> R.string.settings_dictation_home_only
            DictationAvailability.Busy -> R.string.settings_dictation_busy
            DictationAvailability.NotConfigured -> R.string.settings_dictation_not_configured
            DictationAvailability.Unknown -> R.string.settings_dictation_unknown
        })
        PanelRow(word, Modifier.testTag("settings-dictation-status"), trailing = if (availability == DictationAvailability.NotConfigured) null else ({
            SecondaryButton(onTest, Modifier.testTag("settings-dictation-test"), enabled = !testing) {
                if (testing) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconInline), strokeWidth = 2.dp)
                Text(stringResource(R.string.settings_dictation_test))
            }
        }))
    }
}

private fun versionName(context: Context): String = runCatching {
    context.packageManager.getPackageInfo(context.packageName, 0).versionName
}.getOrNull().orEmpty()

@Composable
private fun HelpSection(context: Context, state: SettingsUiState, onFeedback: () -> Unit, onLicences: () -> Unit) {
    Section(stringResource(R.string.settings_section_help)) {
        val open = state.feedbackBlocked == null
        PanelRow(
            stringResource(R.string.settings_feedback), Modifier.testTag("settings-feedback"),
            supporting = when (state.feedbackBlocked) {
                null -> null
                FeedbackBlock.NoPermission -> stringResource(R.string.settings_feedback_no_permission)
                FeedbackBlock.ServerTooOld -> stringResource(R.string.settings_feedback_server_old)
            },
            onClick = if (open) onFeedback else null,
            trailing = if (open) ({ Opens() }) else null,
        )
        RowDivider()
        PanelRow(stringResource(R.string.settings_licences), Modifier.testTag("settings-licences"), onClick = onLicences, trailing = { Opens() })
        RowDivider()
        ValueRow(stringResource(R.string.settings_app_version), versionName(context))
        state.serverVersion?.let { RowDivider(); ValueRow(stringResource(R.string.settings_server_version), it) }
    }
}

@Composable
private fun SignOutSection(onSignOut: () -> Unit) {
    Panel(Modifier.contentWidth(MaxWidth.Form).padding(horizontal = Layout.gutter).padding(top = Space.s6)) {
        PanelRow(stringResource(R.string.settings_sign_out), Modifier.testTag("settings-sign-out"), titleColor = MaterialTheme.colorScheme.error, onClick = onSignOut)
    }
}

@Composable
private fun FeedbackSheet(sending: Boolean, onDismiss: () -> Unit, onSend: (FeedbackType, String, String) -> Unit) {
    var type by rememberSaveable { mutableIntStateOf(0) }
    var title by rememberSaveable { mutableStateOf("") }
    var body by rememberSaveable { mutableStateOf("") }
    FormSheet(stringResource(R.string.settings_feedback), onDismiss, Modifier.testTag("feedback-sheet"), footer = {
        SecondaryButton(onDismiss, enabled = !sending) { Text(stringResource(R.string.action_cancel)) }
        PrimaryButton({ onSend(FeedbackType.entries[type], title, body) }, Modifier.testTag("feedback-send"), enabled = !sending && title.isNotBlank() && body.isNotBlank()) {
            if (sending) CircularProgressIndicator(Modifier.padding(end = Space.s2).size(Size.IconInline), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
            Text(stringResource(R.string.feedback_send))
        }
    }) {
        val typeLabel: @Composable (FeedbackType) -> String = { value ->
            stringResource(when (value) { FeedbackType.Bug -> R.string.feedback_type_bug; FeedbackType.Idea -> R.string.feedback_type_idea; FeedbackType.Other -> R.string.feedback_type_other })
        }
        Choice(FeedbackType.entries.map { Segment(typeLabel(it)) }, type, "feedback-type") { type = it }
        AppField(title, { title = it.take(255) }, stringResource(R.string.feedback_title), Modifier.fillMaxWidth().testTag("feedback-title"), singleLine = true, enabled = !sending)
        AppField(body, { body = it.take(20_000) }, stringResource(R.string.feedback_body), Modifier.fillMaxWidth().testTag("feedback-body"), hint = stringResource(R.string.feedback_privacy), minLines = 4, enabled = !sending)
    }
}

@Composable
private fun LicencesSheet(onDismiss: () -> Unit) {
    val context = LocalContext.current
    val licences = remember {
        listOf(
            Triple("Hanken Grotesk", "SIL Open Font License 1.1", "licenses/hanken-grotesk-OFL.txt"),
            Triple("JetBrains Mono", "SIL Open Font License 1.1", "licenses/jetbrains-mono-OFL.txt"),
            Triple("Lucide", "ISC License", "licenses/lucide-ISC.txt"),
            Triple("Lobe Icons", "MIT License", "third-party/lobe-icons-LICENSE.txt"),
            Triple("Simple Icons", "CC0 1.0 Universal", "third-party/simple-icons-CC0.txt"),
        ).map { (name, kind, path) -> Triple(name, kind, runCatching { context.assets.open(path).bufferedReader().use { it.readText() } }.getOrDefault("")) }
    }
    var open by rememberSaveable { mutableIntStateOf(-1) }
    AppSheet(onDismiss, Modifier.testTag("licences-sheet")) {
        SheetTitle(stringResource(R.string.settings_licences), onDismiss)
        Column(Modifier.padding(horizontal = Space.s2).padding(top = Space.s3).verticalScroll(rememberScrollState())) {
            licences.forEachIndexed { index, (name, kind, text) ->
                if (index > 0) RowDivider(Modifier.padding(horizontal = Space.s4))
                PanelRow(name, supporting = kind, onClick = { open = if (open == index) -1 else index },
                    trailing = { Icon(if (open == index) AppIcons.ArrowUp else AppIcons.ArrowDown, null, Modifier.size(Size.IconSmall), tint = MaterialTheme.colorScheme.onSurfaceVariant) })
                if (open == index) Text(text, Modifier.padding(start = Space.s4, end = Space.s4, bottom = Space.s4), style = MaterialTheme.typography.bodySmall.monospace)
            }
        }
    }
}

/** The widest a value gets beside its name before it wraps. */
private val VALUE_MAX = 190.dp

/** The initials of who is signed in. */
private val PERSON = 52.dp

/** The three words of the theme beside their name, on the narrowest phone too. */
private val CHOICE_WIDTH = 228.dp
private const val BESIDE_FONT_SCALE = 1.15f

/** From this font scale on, choices that would truncate in a segmented row are shown as a radio list. */
private const val LARGE_FONT_SCALE = 1.5f
