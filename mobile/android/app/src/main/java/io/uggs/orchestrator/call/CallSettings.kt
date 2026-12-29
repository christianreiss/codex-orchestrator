package io.uggs.orchestrator.call

import android.Manifest
import android.app.NotificationManager
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.net.Uri
import android.provider.Settings
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.foundation.layout.Arrangement
import androidx.compose.foundation.layout.Column
import androidx.compose.foundation.layout.padding
import androidx.compose.material3.Text
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.core.content.ContextCompat
import androidx.lifecycle.compose.LifecycleResumeEffect
import io.uggs.orchestrator.R
import io.uggs.orchestrator.push.NotificationChannels
import io.uggs.orchestrator.ui.components.PanelRow
import io.uggs.orchestrator.ui.components.SecondaryButton
import io.uggs.orchestrator.ui.components.StatusTone
import io.uggs.orchestrator.ui.components.StatusWord
import io.uggs.orchestrator.ui.theme.Space

/** What still keeps an agent from calling this device; one thing at a time, the most important first. */
enum class CallHealth(val text: Int) {
    Ready(R.string.call_settings_ready),
    NoNotifications(R.string.call_settings_no_notifications),
    ChannelOff(R.string.call_settings_channel),
    NoMicrophone(R.string.call_settings_microphone),
    NoFullScreen(R.string.call_settings_full_screen),
}

fun callHealth(notifications: Boolean, channel: Boolean, microphone: Boolean, fullScreen: Boolean): CallHealth = when {
    !notifications -> CallHealth.NoNotifications
    !channel -> CallHealth.ChannelOff
    !microphone -> CallHealth.NoMicrophone
    !fullScreen -> CallHealth.NoFullScreen
    else -> CallHealth.Ready
}

private fun callHealth(context: Context, notifications: Boolean): CallHealth = callHealth(
    notifications,
    NotificationChannels.allowed(context.getSystemService(NotificationManager::class.java), NotificationChannels.CALLS),
    ContextCompat.checkSelfPermission(context, Manifest.permission.RECORD_AUDIO) == PackageManager.PERMISSION_GRANTED,
    CallNotifications.fullScreenAllowed(context),
)

/** The row of Settings: whether an agent can call, and the one button that settles what is missing. */
@Composable
fun CallSettingsRow(notifications: Boolean) {
    val context = LocalContext.current
    var health by remember(notifications) { mutableStateOf(callHealth(context, notifications)) }
    LifecycleResumeEffect(notifications) { health = callHealth(context, notifications); onPauseOrDispose { } }
    val app = Uri.fromParts("package", context.packageName, null)
    val microphone = rememberLauncherForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
        health = callHealth(context, notifications)
        if (!granted) context.startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, app))
    }
    val word = stringResource(health.text)
    // Notifications have their own row with their own button right above.
    val quiet = health == CallHealth.Ready || health == CallHealth.NoNotifications
    Column(Modifier.testTag("settings-calls")) {
        PanelRow(stringResource(R.string.call_settings_row), supporting = word.takeIf { quiet })
        if (!quiet) Column(Modifier.padding(start = Space.s4, end = Space.s4, bottom = Space.s4), verticalArrangement = Arrangement.spacedBy(Space.s3)) {
            StatusWord(word, StatusTone.Warning, maxLines = Int.MAX_VALUE)
            SecondaryButton({
                when (health) {
                    CallHealth.NoMicrophone -> microphone.launch(Manifest.permission.RECORD_AUDIO)
                    CallHealth.ChannelOff -> context.startActivity(Intent(Settings.ACTION_CHANNEL_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, context.packageName).putExtra(Settings.EXTRA_CHANNEL_ID, NotificationChannels.CALLS))
                    CallHealth.NoFullScreen -> context.startActivity(Intent(FULL_SCREEN_SETTINGS, app))
                    else -> Unit
                }
            }, Modifier.testTag("settings-calls-allow")) { Text(stringResource(R.string.call_settings_allow)) }
        }
    }
}

/** `Settings.ACTION_MANAGE_APP_USE_FULL_SCREEN_INTENT`, from Android 14; on older versions nothing asks for it. */
private const val FULL_SCREEN_SETTINGS = "android.settings.MANAGE_APP_USE_FULL_SCREEN_INTENT"
