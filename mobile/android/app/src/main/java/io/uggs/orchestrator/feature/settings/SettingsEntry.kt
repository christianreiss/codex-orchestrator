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
import androidx.compose.foundation.clickable
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.PaddingValues
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.lazy.LazyColumn
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.selection.selectable
import androidx.compose.foundation.selection.selectableGroup
import androidx.compose.foundation.selection.toggleable
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.RadioButton
import androidx.compose.material3.SegmentedButton
import androidx.compose.material3.SegmentedButtonDefaults
import androidx.compose.material3.SingleChoiceSegmentedButtonRow
import androidx.compose.material3.SnackbarHost
import androidx.compose.material3.SnackbarHostState
import androidx.compose.material3.Surface
import androidx.compose.material3.Switch
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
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
import androidx.compose.ui.graphics.vector.ImageVector
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalDensity
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.clearAndSetSemantics
import androidx.compose.ui.semantics.Role
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.style.TextOverflow
import androidx.compose.ui.unit.dp
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.data.dictation.DictationAvailability
import io.uggs.orchestrator.navigation.AppNavigator
import io.uggs.orchestrator.push.PushState
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.AppScaffold
import io.uggs.orchestrator.ui.components.AppSheet
import io.uggs.orchestrator.ui.components.ConfirmDialog
import io.uggs.orchestrator.ui.components.Layout
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.defaultIcon
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.contentWidth
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Appearance
import io.uggs.orchestrator.ui.theme.MaxWidth
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import io.uggs.orchestrator.ui.theme.sectionHeader
import java.text.DateFormat
import java.time.Instant
import java.util.Date

/** Settings (a screen, not a sheet). Opened from the avatar of every top-level app bar. */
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

    AppScaffold(stringResource(R.string.settings_title), modifier.testTag("screen-settings"), onBack = nav::back, showSettings = false, snackbarHost = { SnackbarHost(snackbar) }, contentMaxWidth = MaxWidth.Form) { padding ->
        val gutter = Layout.gutter
        LazyColumn(Modifier.fillMaxSize(), contentPadding = PaddingValues(start = gutter, end = gutter, top = Space.s2, bottom = padding.calculateBottomPadding() + Space.s6)) {
            item { ServerSection(state) }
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
            item { FeedbackSection(state.feedbackBlocked) { feedbackOpen = true } }
            item { AboutSection(context) { licencesOpen = true } }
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

@Composable
private fun Section(title: String, modifier: Modifier = Modifier, content: @Composable () -> Unit) {
    Column(modifier.contentWidth(MaxWidth.Form).padding(top = Space.s4)) {
        Text(title, Modifier.padding(start = Space.s4, bottom = Space.s2).semantics { heading() }, style = MaterialTheme.typography.sectionHeader, color = MaterialTheme.colorScheme.onSurfaceVariant)
        Surface(shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) { Column { content() } }
    }
}

@Composable
private fun SettingRow(
    title: String,
    modifier: Modifier = Modifier,
    icon: ImageVector? = null,
    supporting: String? = null,
    onClick: (() -> Unit)? = null,
    trailing: (@Composable () -> Unit)? = null,
    below: (@Composable () -> Unit)? = null,
) {
    Column((if (onClick != null) modifier.clickable(role = Role.Button, onClick = onClick) else modifier).fillMaxWidth().heightIn(min = 56.dp).padding(horizontal = Space.s4, vertical = Space.s3)) {
        Row(verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s4)) {
            if (icon != null) Icon(icon, null, Modifier.size(Size.Icon), tint = MaterialTheme.colorScheme.onSurfaceVariant)
            Column(Modifier.weight(1f), verticalArrangement = Arrangement.spacedBy(2.dp)) {
                Text(title, style = MaterialTheme.typography.bodyLarge)
                if (supporting != null) Text(supporting, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
            trailing?.invoke()
        }
        below?.invoke()
    }
}

@Composable
private fun RowDivider() = HorizontalDivider(Modifier.padding(start = Space.s4 + Size.Icon + Space.s4), color = MaterialTheme.colorScheme.outlineVariant)

@Composable
private fun formatDate(raw: String?): String? {
    val instant = raw?.let { runCatching { Instant.parse(it) }.getOrNull() } ?: return null
    return remember(instant) { DateFormat.getDateInstance(DateFormat.MEDIUM).format(Date(instant.toEpochMilli())) }
}

@Composable
private fun ServerSection(state: SettingsUiState) {
    Section(stringResource(R.string.settings_section_server)) {
        SettingRow(state.server, Modifier.testTag("settings-server"), icon = AppIcons.Hosts, supporting = state.userName?.let { stringResource(R.string.settings_signed_in_as, it) })
        RowDivider()
        SettingRow(
            state.deviceName ?: stringResource(R.string.settings_this_device), icon = AppIcons.Device,
            supporting = formatDate(state.deviceExpiresAt)?.let { stringResource(R.string.settings_device_expires, it) },
        )
        if (state.serverVersion != null) {
            RowDivider()
            // The value under its label: beside it, the unbreakable version squeezed the label mid-word at large text.
            SettingRow(stringResource(R.string.settings_server_version), icon = AppIcons.About, supporting = state.serverVersion)
        }
        if (state.permissions.isNotEmpty()) {
            RowDivider()
            SettingRow(stringResource(R.string.settings_permissions), icon = AppIcons.Shield, below = {
                // A plain list: chip-shaped tokens read as filters that do something on tap.
                Column(Modifier.padding(start = Size.Icon + Space.s4, top = Space.s1), verticalArrangement = Arrangement.spacedBy(Space.half)) {
                    state.permissions.forEach { permission ->
                        // The bullet is decoration, with a hanging indent; the item is read as its words.
                        Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                            Text("•", Modifier.clearAndSetSemantics {}, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                            Text(permissionText(permission), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        }
                    }
                }
            })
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
        val busy = state.notificationsAction == io.uggs.orchestrator.feature.settings.ActionState.Running
        SettingRow(
            stringResource(R.string.settings_notifications_master),
            Modifier.testTag("settings-notifications").toggleable(state.notificationsOn, enabled = !busy, role = Role.Switch, onValueChange = onToggle),
            icon = if (state.notificationsOn) AppIcons.Notifications else AppIcons.NotificationsOff,
            supporting = stringResource(if (state.notificationsOn) R.string.settings_notifications_on else R.string.settings_notifications_off),
            trailing = { Switch(state.notificationsOn, onCheckedChange = null, enabled = !busy) },
        )
        RowDivider()
        val (tone, word) = when {
            !health.allowed -> StatusTone.Error to stringResource(R.string.settings_notifications_blocked)
            health.blockedChannels > 0 -> StatusTone.Warning to stringResource(R.string.settings_notifications_some_off)
            state.push == PushState.Failed -> StatusTone.Warning to stringResource(R.string.settings_push_failed)
            state.push == PushState.Registering -> StatusTone.Neutral to stringResource(R.string.settings_push_registering)
            else -> StatusTone.Ok to stringResource(R.string.settings_notifications_healthy)
        }
        SettingRow(
            stringResource(R.string.settings_notifications_phone), Modifier.testTag("settings-notification-health"),
            icon = AppIcons.Device,
            below = {
                Column(Modifier.padding(start = Size.Icon + Space.s4, top = Space.s1), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
                    StatusWord(word, tone, maxLines = Int.MAX_VALUE)
                    if (!health.allowed) Button(onAllow, Modifier.heightIn(min = Size.TouchMin).testTag("settings-allow-notifications")) { Text(stringResource(R.string.settings_notifications_allow)) }
                }
            },
        )
        RowDivider()
        SettingRow(stringResource(R.string.settings_channels), Modifier.testTag("settings-channels"), icon = AppIcons.OpenExternal, supporting = stringResource(R.string.settings_channels_body), onClick = onChannels)
    }
}

@Composable
private fun AppearanceSection(current: Appearance, onChange: (Appearance) -> Unit) {
    Section(stringResource(R.string.settings_section_appearance)) {
        SettingRow(stringResource(R.string.settings_theme), icon = AppIcons.Appearance, below = {
            val options = listOf(
                Triple(Appearance.System, R.string.settings_theme_system, AppIcons.SystemMode),
                Triple(Appearance.Light, R.string.settings_theme_light, AppIcons.LightMode),
                Triple(Appearance.Dark, R.string.settings_theme_dark, AppIcons.DarkMode),
            )
            // Three segments truncate at large font sizes ("Syst…"); there the choice is a radio list instead.
            if (LocalDensity.current.fontScale >= LARGE_FONT_SCALE) {
                Column(Modifier.fillMaxWidth().padding(top = Space.s2).selectableGroup().testTag("settings-theme")) {
                    options.forEach { (value, label, _) ->
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("theme-${value.name.lowercase()}")
                                .selectable(current == value, role = Role.RadioButton) { onChange(value) },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
                        ) {
                            RadioButton(current == value, onClick = null)
                            Text(stringResource(label), style = MaterialTheme.typography.bodyLarge)
                        }
                    }
                }
            } else SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().padding(top = Space.s3).testTag("settings-theme")) {
                options.forEachIndexed { index, (value, label, icon) ->
                    SegmentedButton(
                        selected = current == value,
                        onClick = { onChange(value) },
                        shape = SegmentedButtonDefaults.itemShape(index, options.size),
                        modifier = Modifier.heightIn(min = Size.TouchMin).testTag("theme-${value.name.lowercase()}"),
                        icon = { SegmentedButtonDefaults.Icon(current == value) { Icon(icon, null, Modifier.size(SegmentedButtonDefaults.IconSize)) } },
                    ) { Text(stringResource(label), maxLines = 1, overflow = TextOverflow.Ellipsis) }
                }
            }
        })
    }
}

@Composable
private fun DictationSection(availability: DictationAvailability, testing: Boolean, onTest: () -> Unit) {
    Section(stringResource(R.string.settings_section_dictation)) {
        val (tone, word) = when (availability) {
            DictationAvailability.Available -> StatusTone.Ok to stringResource(R.string.settings_dictation_available)
            DictationAvailability.HomeNetworkOnly -> StatusTone.Info to stringResource(R.string.settings_dictation_home_only)
            DictationAvailability.Busy -> StatusTone.Warning to stringResource(R.string.settings_dictation_busy)
            DictationAvailability.NotConfigured -> StatusTone.Neutral to stringResource(R.string.settings_dictation_not_configured)
            DictationAvailability.Unknown -> StatusTone.Neutral to stringResource(R.string.settings_dictation_unknown)
        }
        SettingRow(
            stringResource(R.string.settings_dictation), Modifier.testTag("settings-dictation"),
            icon = if (availability == DictationAvailability.HomeNetworkOnly) AppIcons.MicOff else AppIcons.Mic,
            supporting = stringResource(R.string.settings_dictation_body),
            below = {
                Row(Modifier.padding(start = Size.Icon + Space.s4, top = Space.s2), verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
                    Box(Modifier.weight(1f)) { StatusWord(word, tone, Modifier.testTag("settings-dictation-status"),
                        icon = if (availability == DictationAvailability.HomeNetworkOnly) AppIcons.HomeNetwork else tone.defaultIcon(), maxLines = Int.MAX_VALUE) }
                    OutlinedButton(onTest, Modifier.heightIn(min = Size.TouchMin).testTag("settings-dictation-test"), enabled = !testing && availability != DictationAvailability.NotConfigured, border = outlinedButtonBorder(!testing && availability != DictationAvailability.NotConfigured)) {
                        if (testing) { CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp); Spacer(Modifier.size(Space.s2)) }
                        Text(stringResource(R.string.settings_dictation_test))
                    }
                }
            },
        )
    }
}

@Composable
private fun FeedbackSection(blocked: FeedbackBlock?, onOpen: () -> Unit) {
    Section(stringResource(R.string.settings_section_feedback)) {
        SettingRow(
            stringResource(R.string.settings_feedback), Modifier.testTag("settings-feedback"), icon = AppIcons.Feedback,
            supporting = when (blocked) {
                null -> stringResource(R.string.settings_feedback_body)
                FeedbackBlock.NoPermission -> stringResource(R.string.settings_feedback_no_permission)
                FeedbackBlock.ServerTooOld -> stringResource(R.string.settings_feedback_server_old)
            },
            onClick = if (blocked == null) onOpen else null,
            trailing = if (blocked == null) ({ Icon(AppIcons.Chevron, null, tint = MaterialTheme.colorScheme.onSurfaceVariant) }) else null,
        )
    }
}

private fun versionName(context: Context): String = runCatching {
    context.packageManager.getPackageInfo(context.packageName, 0).versionName
}.getOrNull().orEmpty()

@Composable
private fun AboutSection(context: Context, onLicences: () -> Unit) {
    Section(stringResource(R.string.settings_section_about)) {
        SettingRow(stringResource(R.string.app_name), icon = AppIcons.About, supporting = stringResource(R.string.settings_version, versionName(context)))
        RowDivider()
        SettingRow(stringResource(R.string.settings_licences), Modifier.testTag("settings-licences"), icon = AppIcons.Copy, supporting = stringResource(R.string.settings_licences_body), onClick = onLicences,
            trailing = { Icon(AppIcons.Chevron, null, tint = MaterialTheme.colorScheme.onSurfaceVariant) })
    }
}

@Composable
private fun SignOutSection(onSignOut: () -> Unit) {
    Column(Modifier.contentWidth(MaxWidth.Form).padding(top = Space.s6)) {
        val error = StatusTone.Error.colors()
        Surface(shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
            SettingRow(stringResource(R.string.settings_sign_out), Modifier.testTag("settings-sign-out"), icon = AppIcons.SignOut, supporting = stringResource(R.string.settings_sign_out_hint), onClick = onSignOut,
                trailing = { Icon(AppIcons.Chevron, null, tint = error.foreground) })
        }
    }
}

@Composable
private fun FeedbackSheet(sending: Boolean, onDismiss: () -> Unit, onSend: (FeedbackType, String, String) -> Unit) {
    var type by rememberSaveable { mutableIntStateOf(0) }
    var title by rememberSaveable { mutableStateOf("") }
    var body by rememberSaveable { mutableStateOf("") }
    AppSheet(onDismiss, Modifier.testTag("feedback-sheet")) {
        Column(Modifier.padding(horizontal = Space.s6).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(Space.s4)) {
            Text(stringResource(R.string.settings_feedback), Modifier.semantics { heading() }, style = MaterialTheme.typography.titleLarge)
            val types = FeedbackType.entries
            val typeLabel: @Composable (FeedbackType) -> String = { value ->
                stringResource(when (value) { FeedbackType.Bug -> R.string.feedback_type_bug; FeedbackType.Idea -> R.string.feedback_type_idea; FeedbackType.Other -> R.string.feedback_type_other })
            }
            // As the theme picker: three segments clip at large text ("Sonstig"), so the choice becomes a radio list (AN7).
            if (LocalDensity.current.fontScale >= LARGE_FONT_SCALE) {
                Column(Modifier.fillMaxWidth().selectableGroup().testTag("feedback-type")) {
                    types.forEachIndexed { index, value ->
                        Row(
                            Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).selectable(type == index, role = Role.RadioButton) { type = index },
                            verticalAlignment = Alignment.CenterVertically, horizontalArrangement = Arrangement.spacedBy(Space.s3),
                        ) {
                            RadioButton(type == index, onClick = null)
                            Text(typeLabel(value), style = MaterialTheme.typography.bodyLarge)
                        }
                    }
                }
            } else SingleChoiceSegmentedButtonRow(Modifier.fillMaxWidth().testTag("feedback-type")) {
                types.forEachIndexed { index, value ->
                    SegmentedButton(type == index, { type = index }, SegmentedButtonDefaults.itemShape(index, types.size), Modifier.heightIn(min = Size.TouchMin)) {
                        Text(typeLabel(value), maxLines = 1)
                    }
                }
            }
            OutlinedTextField(title, { title = it.take(255) }, Modifier.fillMaxWidth().testTag("feedback-title"), label = { Text(stringResource(R.string.feedback_title)) }, singleLine = true, enabled = !sending)
            OutlinedTextField(body, { body = it.take(20_000) }, Modifier.fillMaxWidth().heightIn(min = 140.dp).testTag("feedback-body"), label = { Text(stringResource(R.string.feedback_body)) }, minLines = 4, enabled = !sending)
            Text(stringResource(R.string.feedback_privacy), style = MaterialTheme.typography.bodySmall, color = MaterialTheme.colorScheme.onSurfaceVariant)
            Row(horizontalArrangement = Arrangement.spacedBy(Space.s2)) {
                Spacer(Modifier.weight(1f))
                TextButton(onDismiss, Modifier.heightIn(min = Size.TouchMin), enabled = !sending) { Text(stringResource(R.string.action_cancel)) }
                Button({ onSend(FeedbackType.entries[type], title, body) }, Modifier.heightIn(min = Size.TouchMin).testTag("feedback-send"), enabled = !sending && title.isNotBlank() && body.isNotBlank()) {
                    if (sending) { CircularProgressIndicator(Modifier.size(16.dp), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary); Spacer(Modifier.size(Space.s2)) }
                    Text(stringResource(R.string.feedback_send))
                }
            }
        }
    }
}

@Composable
private fun LicencesSheet(onDismiss: () -> Unit) {
    val context = LocalContext.current
    val licences = remember {
        listOf(
            Triple("Inter", "SIL Open Font License 1.1", "licenses/inter-OFL.txt"),
            Triple("Lobe Icons", "MIT License", "third-party/lobe-icons-LICENSE.txt"),
        ).map { (name, kind, path) -> Triple(name, kind, runCatching { context.assets.open(path).bufferedReader().use { it.readText() } }.getOrDefault("")) }
    }
    var open by rememberSaveable { mutableIntStateOf(-1) }
    AppSheet(onDismiss, Modifier.testTag("licences-sheet")) {
        Column(Modifier.padding(horizontal = Space.s6).verticalScroll(rememberScrollState()), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            Text(stringResource(R.string.settings_licences), Modifier.semantics { heading() }.padding(bottom = Space.s2), style = MaterialTheme.typography.titleLarge)
            licences.forEachIndexed { index, (name, kind, text) ->
                Surface(shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainer, onClick = { open = if (open == index) -1 else index }) {
                    Column(Modifier.fillMaxWidth().padding(Space.s4)) {
                        Text(name, style = MaterialTheme.typography.titleMedium)
                        Text(kind, style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                        if (open == index) Text(text, Modifier.padding(top = Space.s3), style = MaterialTheme.typography.bodySmall.monospace)
                    }
                }
            }
        }
    }
}

/** From this font scale on, choices that would truncate in a segmented row are shown as a radio list. */
private const val LARGE_FONT_SCALE = 1.5f
