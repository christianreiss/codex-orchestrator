package io.uggs.orchestrator.feature.pairing

import android.Manifest
import android.content.pm.PackageManager
import android.os.Build
import androidx.activity.compose.BackHandler
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.animation.AnimatedContent
import androidx.compose.animation.AnimatedVisibility
import androidx.compose.animation.core.tween
import androidx.compose.animation.fadeIn
import androidx.compose.animation.fadeOut
import androidx.compose.animation.slideInHorizontally
import androidx.compose.animation.slideOutHorizontally
import androidx.compose.animation.togetherWith
import androidx.compose.foundation.Image
import androidx.compose.foundation.background
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Box
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.ColumnScope
import androidx.compose.foundation.layout.FlowRow
import androidx.compose.foundation.layout.Row
import androidx.compose.foundation.layout.Spacer
import androidx.compose.foundation.layout.WindowInsets
import androidx.compose.foundation.layout.fillMaxSize
import androidx.compose.foundation.layout.fillMaxWidth
import androidx.compose.foundation.layout.heightIn
import androidx.compose.foundation.layout.imePadding
import androidx.compose.foundation.layout.padding
import androidx.compose.foundation.layout.safeDrawing
import androidx.compose.foundation.layout.size
import androidx.compose.foundation.layout.width
import androidx.compose.foundation.layout.widthIn
import androidx.compose.foundation.layout.windowInsetsPadding
import androidx.compose.foundation.rememberScrollState
import androidx.compose.foundation.shape.RoundedCornerShape
import androidx.compose.foundation.text.KeyboardActions
import androidx.compose.foundation.text.KeyboardOptions
import androidx.compose.foundation.verticalScroll
import androidx.compose.material3.Button
import androidx.compose.material3.CircularProgressIndicator
import androidx.compose.material3.HorizontalDivider
import androidx.compose.material3.Icon
import androidx.compose.material3.IconButton
import androidx.compose.material3.MaterialTheme
import androidx.compose.material3.OutlinedButton
import androidx.compose.material3.OutlinedTextField
import androidx.compose.material3.Surface
import androidx.compose.material3.Text
import androidx.compose.material3.TextButton
import androidx.compose.runtime.Composable
import androidx.compose.runtime.LaunchedEffect
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.text.input.VisualTransformation
import androidx.compose.ui.text.input.TransformedText
import androidx.compose.ui.text.input.OffsetMapping
import androidx.compose.ui.text.AnnotatedString
import androidx.compose.ui.Alignment
import androidx.compose.ui.Modifier
import androidx.compose.ui.graphics.ColorFilter
import androidx.compose.ui.platform.LocalClipboard
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.painterResource
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.semantics.heading
import androidx.compose.ui.semantics.semantics
import androidx.compose.ui.text.input.ImeAction
import androidx.compose.ui.text.input.KeyboardCapitalization
import androidx.compose.ui.text.style.TextAlign
import androidx.compose.ui.unit.dp
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.collectAsStateWithLifecycle
import androidx.lifecycle.viewmodel.compose.viewModel
import com.journeyapps.barcodescanner.ScanContract
import com.journeyapps.barcodescanner.ScanOptions
import io.uggs.orchestrator.R
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.app.SessionEnd
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.colors
import io.uggs.orchestrator.ui.components.outlinedButtonBorder
import io.uggs.orchestrator.ui.theme.AppShape
import io.uggs.orchestrator.ui.theme.Motion
import io.uggs.orchestrator.ui.theme.Size
import io.uggs.orchestrator.ui.theme.Space
import io.uggs.orchestrator.ui.theme.monospace
import kotlinx.coroutines.launch

/**
 * The pairing flow (full screen): Welcome → (Scan | Enter code) → Confirm → Notifications → the
 * app. [onFinished] runs after the notification step; the shell then shows the Inbox.
 */
@Composable
fun PairingEntry(graph: AppGraph, notice: SessionEnd?, onFinished: () -> Unit, modifier: Modifier = Modifier) {
    val vm = rememberPairingViewModel(graph)
    val state by vm.ui.collectAsStateWithLifecycle()
    val scanPrompt = stringResource(R.string.pair_scan_prompt)
    val scanner = rememberLauncherForActivityResult(ScanContract()) { result -> result.contents?.let(vm::scanned) }
    val launchScan = { scanner.launch(ScanOptions().setDesiredBarcodeFormats(ScanOptions.QR_CODE).setPrompt(scanPrompt).setBeepEnabled(false).setOrientationLocked(false)) }

    BackHandler(enabled = state.step == PairingStep.EnterCode || (state.step == PairingStep.Confirm && !state.connecting)) { vm.back() }

    Surface(modifier.fillMaxSize(), color = MaterialTheme.colorScheme.surface) {
        AnimatedContent(
            state.step,
            transitionSpec = {
                val forward = targetState.ordinal > initialState.ordinal
                (slideInHorizontally(tween(Motion.SHARED_AXIS_MS, easing = Motion.EmphasizedDecelerate)) { w -> if (forward) w / 8 else -w / 8 } + fadeIn(tween(Motion.SHARED_AXIS_MS))) togetherWith
                    (slideOutHorizontally(tween(Motion.SHARED_AXIS_MS)) { w -> if (forward) -w / 8 else w / 8 } + fadeOut(tween(Motion.FADE_THROUGH_MS)))
            },
            label = "pairing-step",
        ) { step ->
            when (step) {
                PairingStep.Welcome -> WelcomeStep(
                    notice = notice,
                    codeError = state.codeError,
                    onScan = launchScan,
                    onEnterCode = vm::enterCode,
                )
                PairingStep.EnterCode -> EnterCodeStep(state, vm::pastedTextChanged, vm::submitPasted, vm::back)
                PairingStep.Confirm -> ConfirmStep(state, vm::deviceNameChanged, vm::connect, vm::trustInstalledCertificatesAndConnect, vm::back, onScanNew = launchScan, onEnterNew = vm::enterNewCode)
                PairingStep.Notifications -> NotificationsStep(onDone = { vm.finish(); onFinished() })
            }
        }
    }
}

/**
 * The pairing flow's view model (activity-scoped). The shell reads [PairingUiState.paired] from the same
 * instance to keep the flow on screen through the notification step after the session has opened.
 */
@Composable
fun rememberPairingViewModel(graph: AppGraph): PairingViewModel {
    val context = LocalContext.current
    val defaultName = remember { defaultDeviceName(context) }
    return viewModel(key = "pairing") { PairingViewModel(graph, defaultName) }
}

private fun defaultDeviceName(context: android.content.Context): String {
    val set = runCatching { android.provider.Settings.Global.getString(context.contentResolver, "device_name") }.getOrNull()
    val tablet = context.resources.configuration.smallestScreenWidthDp >= 600
    return friendlyDeviceName(set, Build.MANUFACTURER.orEmpty(), Build.MODEL.orEmpty(), tablet).take(PairingViewModel.MAX_NAME)
}

/**
 * The name the console's device list shows (FR-16): what the owner called the device in system settings, else the
 * model when it reads as a name ("Pixel 8"), else "<Maker> phone" or "<Maker> tablet" instead of a raw model code
 * ("sdk_gphone64_x86_64", "SM-S928B").
 */
fun friendlyDeviceName(deviceName: String?, manufacturer: String, model: String, tablet: Boolean): String {
    deviceName?.trim()?.takeIf { it.isNotEmpty() }?.let { return it }
    val maker = manufacturer.trim().replaceFirstChar { it.uppercase() }
    val code = model.trim()
    // A code has no space and mixes digits with capitals, dashes or underscores ("SM-S928B", "sdk_gphone64_x86_64").
    val looksLikeCode = code.isNotEmpty() && !code.contains(' ') && (code.contains('_') || code.contains('-') || code.count(Char::isDigit) >= 3 || code.all { !it.isLowerCase() })
    val kind = if (tablet) "tablet" else "phone"
    return when {
        code.isEmpty() -> "${maker.ifEmpty { "Android" }} $kind"
        looksLikeCode -> if (maker.isEmpty()) "Android $kind" else "$maker $kind"
        code.startsWith(maker, ignoreCase = true) -> code
        else -> "$maker $code".trim()
    }
}

/**
 * A centred, width-limited, scrollable step body that keeps clear of the system bars and the keyboard.
 * [actions] follow the body and stay pinned above the keyboard once the body overflows, so the step's button
 * is reachable while typing and at large font sizes; a divider shows while the body has more content below.
 */
@Composable
private fun StepColumn(
    modifier: Modifier = Modifier,
    top: (@Composable () -> Unit)? = null,
    actions: (@Composable ColumnScope.() -> Unit)? = null,
    content: @Composable ColumnScope.() -> Unit,
) {
    val scroll = rememberScrollState()
    Column(modifier.fillMaxSize().windowInsetsPadding(WindowInsets.safeDrawing).imePadding()) {
        top?.invoke()
        // With actions the body only takes the room it needs, so the buttons follow the form and are pinned
        // above the keyboard only once the form overflows.
        Box(Modifier.fillMaxWidth().weight(1f, fill = actions == null).verticalScroll(scroll), contentAlignment = Alignment.TopCenter) {
            Column(Modifier.padding(horizontal = Space.s6, vertical = Space.s6).widthIn(max = 480.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s4), content = content)
        }
        if (actions != null) {
            if (scroll.canScrollForward) HorizontalDivider(color = MaterialTheme.colorScheme.outlineVariant)
            Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.TopCenter) {
                Column(Modifier.padding(horizontal = Space.s6, vertical = Space.s3).widthIn(max = 480.dp).fillMaxWidth(), verticalArrangement = Arrangement.spacedBy(Space.s2), content = actions)
            }
        }
    }
}

@Composable
private fun StepTopBar(onBack: () -> Unit, enabled: Boolean = true) {
    Row(Modifier.fillMaxWidth().padding(horizontal = Space.s1, vertical = Space.s1)) {
        IconButton(onBack, enabled = enabled, modifier = Modifier.testTag("back")) { Icon(AppIcons.Back, stringResource(R.string.action_back)) }
    }
}

@Composable
private fun BrandMark(size: androidx.compose.ui.unit.Dp = 88.dp) {
    Surface(Modifier.size(size), shape = RoundedCornerShape(size * 0.28f), color = MaterialTheme.colorScheme.primary) {
        Box(contentAlignment = Alignment.Center) {
            Image(painterResource(R.drawable.ic_companion), null, Modifier.size(size * 0.56f), colorFilter = ColorFilter.tint(MaterialTheme.colorScheme.onPrimary))
        }
    }
}

@Composable
private fun WelcomeStep(notice: SessionEnd?, codeError: PairingCodeError?, onScan: () -> Unit, onEnterCode: () -> Unit) {
    var helpOpen by rememberSaveable { mutableStateOf(false) }
    StepColumn(Modifier.testTag("pairing-welcome")) {
        Spacer(Modifier.heightIn(min = Space.s7))
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) { BrandMark() }
        Text(stringResource(R.string.pair_welcome_title), Modifier.fillMaxWidth().semantics { heading() }, style = MaterialTheme.typography.headlineMedium, textAlign = TextAlign.Center)
        Text(stringResource(R.string.pair_welcome_body), Modifier.fillMaxWidth(), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        if (notice != null) Notice(
            when (notice) {
                SessionEnd.Revoked -> stringResource(R.string.pair_notice_revoked)
                SessionEnd.Unreadable -> stringResource(R.string.pair_notice_unreadable)
                SessionEnd.RevokeNotDelivered -> stringResource(R.string.pair_notice_revoke_not_delivered)
            },
            StatusTone.Attention,
        )
        if (codeError != null) Notice(codeErrorText(codeError), StatusTone.Error)
        Spacer(Modifier.heightIn(min = Space.s2))
        Button(onScan, Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("pair-scan")) {
            Icon(AppIcons.Scan, null, Modifier.size(Size.IconSmall)); Spacer(Modifier.width(Space.s2)); Text(stringResource(R.string.pair_scan))
        }
        OutlinedButton(onEnterCode, Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("pair-enter-code"), border = outlinedButtonBorder()) {
            Icon(AppIcons.Keyboard, null, Modifier.size(Size.IconSmall)); Spacer(Modifier.width(Space.s2)); Text(stringResource(R.string.pair_enter_code))
        }
        TextButton({ helpOpen = !helpOpen }, Modifier.fillMaxWidth().heightIn(min = Size.TouchMin)) { Text(stringResource(R.string.pair_where)) }
        AnimatedVisibility(helpOpen) {
            Surface(shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
                Text(stringResource(R.string.pair_where_body), Modifier.padding(Space.s4), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
            }
        }
    }
}

@Composable
private fun codeErrorText(error: PairingCodeError): String = when (error) {
    PairingCodeError.NotACode -> stringResource(R.string.pair_code_not_a_code)
    PairingCodeError.Unsupported -> stringResource(R.string.pair_code_unsupported)
    PairingCodeError.UnsafeServer -> stringResource(R.string.pair_code_unsafe_server)
    PairingCodeError.InvalidToken -> stringResource(R.string.pair_code_not_a_code)
}

@Composable
private fun Notice(text: String, tone: StatusTone) {
    val colors = tone.colors()
    Surface(Modifier.fillMaxWidth().testTag("pair-notice"), shape = AppShape.Card, color = colors.container, contentColor = colors.onContainer) {
        Row(Modifier.padding(Space.s4), horizontalArrangement = Arrangement.spacedBy(Space.s3)) {
            Icon(if (tone == StatusTone.Error) AppIcons.Error else AppIcons.Info, null, Modifier.size(Size.Icon))
            Text(text, style = MaterialTheme.typography.bodyMedium)
        }
    }
}

/** Masks the pasted pairing text as bullets, one per character, so the caret still maps 1:1. */
internal object PairingTextMask : VisualTransformation {
    override fun filter(text: AnnotatedString): TransformedText =
        TransformedText(AnnotatedString(text.text.map { if (it == '\n') it else '•' }.joinToString("")), OffsetMapping.Identity)
}

@Composable
private fun EnterCodeStep(state: PairingUiState, onText: (String) -> Unit, onSubmit: () -> Unit, onBack: () -> Unit) {
    val clipboard = LocalClipboard.current
    val scope = rememberCoroutineScope()
    StepColumn(Modifier.testTag("pairing-code"), top = { StepTopBar(onBack) }, content = {
        Text(stringResource(R.string.pair_code_title), Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
        Text(stringResource(R.string.pair_code_body), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        OutlinedTextField(
            state.pastedText, onText,
            Modifier.fillMaxWidth().heightIn(min = 140.dp).testTag("pair-code-field"),
            label = { Text(stringResource(R.string.pair_code_label)) },
            textStyle = MaterialTheme.typography.bodyMedium.monospace,
            // The pairing text carries a one-time sign-in: once pasted it is masked, never shown as raw JSON.
            visualTransformation = if (state.pastedText.isEmpty()) VisualTransformation.None else PairingTextMask,
            isError = state.codeError != null,
            supportingText = state.codeError?.let { { Text(codeErrorText(it)) } },
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.None, autoCorrectEnabled = false),
            minLines = 4,
            maxLines = 8,
        )
    }, actions = {
        // Side by side when they fit; at large font sizes Continue wraps under Paste instead of being squeezed.
        FlowRow(Modifier.fillMaxWidth(), horizontalArrangement = Arrangement.spacedBy(Space.s2, Alignment.End), verticalArrangement = Arrangement.spacedBy(Space.s2)) {
            OutlinedButton({
                scope.launch { clipboard.getClipEntry()?.clipData?.takeIf { it.itemCount > 0 }?.getItemAt(0)?.text?.toString()?.let(onText) }
            }, Modifier.heightIn(min = Size.TouchMin).testTag("pair-paste"), border = outlinedButtonBorder()) {
                Icon(AppIcons.Copy, null, Modifier.size(Size.IconSmall)); Spacer(Modifier.width(Space.s2)); Text(stringResource(R.string.pair_paste))
            }
            Spacer(Modifier.weight(1f))
            Button(onSubmit, Modifier.heightIn(min = Size.TouchMin).testTag("pair-continue"), enabled = state.pastedText.isNotBlank()) { Text(stringResource(R.string.action_continue)) }
        }
    })
}

@Composable
private fun ConfirmStep(state: PairingUiState, onName: (String) -> Unit, onConnect: () -> Unit, onTrustInstalled: () -> Unit, onBack: () -> Unit, onScanNew: () -> Unit, onEnterNew: () -> Unit) {
    val code = state.code ?: return
    // A code the server refused will not work a second time: the way out is a new code, not another Connect.
    val needsNewCode = state.error == PairError.Expired || state.error == PairError.Refused
    StepColumn(Modifier.testTag("pairing-confirm"), top = { StepTopBar(onBack, enabled = !state.connecting) }, content = {
        Text(stringResource(R.string.pair_confirm_title), Modifier.semantics { heading() }, style = MaterialTheme.typography.headlineSmall)
        Surface(Modifier.fillMaxWidth(), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
            Row(Modifier.padding(Space.s4), horizontalArrangement = Arrangement.spacedBy(Space.s3), verticalAlignment = Alignment.CenterVertically) {
                Box(Modifier.size(Size.AvatarRow).background(MaterialTheme.colorScheme.primaryContainer, RoundedCornerShape(12.dp)), contentAlignment = Alignment.Center) {
                    Icon(AppIcons.Hosts, null, tint = MaterialTheme.colorScheme.onPrimaryContainer)
                }
                Column(Modifier.weight(1f)) {
                    Text(stringResource(R.string.pair_confirm_server), style = MaterialTheme.typography.labelMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                    Text(code.host, Modifier.testTag("pair-server"), style = MaterialTheme.typography.titleMedium)
                }
            }
        }
        OutlinedTextField(
            state.deviceName, onName,
            Modifier.fillMaxWidth().testTag("pair-device-name"),
            label = { Text(stringResource(R.string.pair_device_name)) },
            supportingText = { Text(stringResource(R.string.pair_device_name_hint)) },
            singleLine = true,
            enabled = !state.connecting,
            isError = state.deviceName.isBlank(),
            keyboardOptions = KeyboardOptions(capitalization = KeyboardCapitalization.Words, imeAction = ImeAction.Done),
            keyboardActions = KeyboardActions(onDone = { onConnect() }),
        )
        if (state.error != null) Notice(pairErrorText(state.error, code.host), StatusTone.Error)
        if (needsNewCode) Text(stringResource(R.string.pair_new_code_where), Modifier.testTag("pair-new-where"), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
        if (state.error == PairError.Untrusted) Surface(Modifier.fillMaxWidth().testTag("pair-trust-offer"), shape = AppShape.Card, color = MaterialTheme.colorScheme.surfaceContainerLow) {
            Column(Modifier.padding(Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
                Text(stringResource(R.string.pair_trust_body, code.host), style = MaterialTheme.typography.bodyMedium, color = MaterialTheme.colorScheme.onSurfaceVariant)
                state.issuer?.let { TrustIssuer(it) }
                OutlinedButton(onTrustInstalled, Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("pair-trust-installed"), enabled = !state.connecting, border = outlinedButtonBorder(!state.connecting)) {
                    Text(stringResource(R.string.pair_trust_action))
                }
            }
        }
    }, actions = {
        if (needsNewCode) {
            Button(onScanNew, Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("pair-new-scan")) {
                Icon(AppIcons.Scan, null, Modifier.size(Size.IconSmall)); Spacer(Modifier.width(Space.s2)); Text(stringResource(R.string.pair_new_scan))
            }
            OutlinedButton(onEnterNew, Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("pair-new-code"), border = outlinedButtonBorder()) {
                Icon(AppIcons.Keyboard, null, Modifier.size(Size.IconSmall)); Spacer(Modifier.width(Space.s2)); Text(stringResource(R.string.pair_enter_code))
            }
        } else Button(onConnect, Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("pair-connect"), enabled = !state.connecting && state.deviceName.isNotBlank()) {
            if (state.connecting) {
                CircularProgressIndicator(Modifier.size(Size.IconSmall), strokeWidth = 2.dp, color = MaterialTheme.colorScheme.onPrimary)
                Spacer(Modifier.width(Space.s2))
                Text(stringResource(R.string.pair_connecting))
            } else Text(stringResource(R.string.action_connect))
        }
    })
}

/** The authority that signed the server's certificate, beside the offer to trust installed authorities. */
@Composable
fun TrustIssuer(issuer: String, modifier: Modifier = Modifier) {
    Text(stringResource(R.string.pair_trust_issuer, issuer), modifier.testTag("trust-issuer"), style = MaterialTheme.typography.bodyMedium.monospace, color = MaterialTheme.colorScheme.onSurface)
}

@Composable
private fun pairErrorText(error: PairError, host: String): String = when (error) {
    PairError.Expired -> stringResource(R.string.pair_error_expired)
    PairError.Offline -> stringResource(R.string.pair_error_offline, host)
    PairError.Untrusted -> stringResource(R.string.pair_error_untrusted, host)
    PairError.Refused -> stringResource(R.string.pair_error_refused)
    PairError.Failed -> stringResource(R.string.pair_error_failed)
}

@Composable
private fun NotificationsStep(onDone: () -> Unit) {
    val context = LocalContext.current
    val needsAsk = Build.VERSION.SDK_INT >= 33 &&
        ContextCompat.checkSelfPermission(context, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED
    val launcher = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { onDone() }
    LaunchedEffect(needsAsk) { if (!needsAsk) onDone() }
    if (!needsAsk) return
    StepColumn(Modifier.testTag("pairing-notifications")) {
        Spacer(Modifier.heightIn(min = Space.s7))
        val colors = StatusTone.Info.colors()
        Box(Modifier.fillMaxWidth(), contentAlignment = Alignment.Center) {
            Box(Modifier.size(88.dp).background(colors.container, RoundedCornerShape(28.dp)), contentAlignment = Alignment.Center) {
                Icon(AppIcons.Notifications, null, Modifier.size(40.dp), tint = colors.onContainer)
            }
        }
        Text(stringResource(R.string.pair_notifications_title), Modifier.fillMaxWidth().semantics { heading() }, style = MaterialTheme.typography.headlineSmall, textAlign = TextAlign.Center)
        Text(stringResource(R.string.pair_notifications_body), Modifier.fillMaxWidth(), style = MaterialTheme.typography.bodyLarge, color = MaterialTheme.colorScheme.onSurfaceVariant, textAlign = TextAlign.Center)
        Spacer(Modifier.heightIn(min = Space.s2))
        Button({ launcher.launch(Manifest.permission.POST_NOTIFICATIONS) }, Modifier.fillMaxWidth().heightIn(min = 56.dp).testTag("pair-allow-notifications")) {
            Text(stringResource(R.string.pair_notifications_allow))
        }
        TextButton(onDone, Modifier.fillMaxWidth().heightIn(min = Size.TouchMin).testTag("pair-not-now")) { Text(stringResource(R.string.pair_not_now)) }
    }
}
