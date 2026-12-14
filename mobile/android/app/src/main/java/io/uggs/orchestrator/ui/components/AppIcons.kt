package io.uggs.orchestrator.ui.components

import androidx.compose.material.icons.Icons
import androidx.compose.material.icons.automirrored.rounded.ArrowBack
import androidx.compose.material.icons.automirrored.rounded.OpenInNew
import androidx.compose.material.icons.automirrored.rounded.Reply
import androidx.compose.material.icons.automirrored.rounded.Send
import androidx.compose.material.icons.automirrored.rounded.Undo
import androidx.compose.material.icons.rounded.Add
import androidx.compose.material.icons.rounded.Bedtime
import androidx.compose.material.icons.rounded.BugReport
import androidx.compose.material.icons.rounded.Check
import androidx.compose.material.icons.rounded.CheckCircle
import androidx.compose.material.icons.rounded.ChevronRight
import androidx.compose.material.icons.rounded.Close
import androidx.compose.material.icons.rounded.CloudOff
import androidx.compose.material.icons.rounded.ContentCopy
import androidx.compose.material.icons.rounded.DarkMode
import androidx.compose.material.icons.rounded.DoneAll
import androidx.compose.material.icons.rounded.Dns
import androidx.compose.material.icons.rounded.ErrorOutline
import androidx.compose.material.icons.rounded.ExpandMore
import androidx.compose.material.icons.rounded.Forum
import androidx.compose.material.icons.rounded.Groups
import androidx.compose.material.icons.rounded.Home
import androidx.compose.material.icons.rounded.Info
import androidx.compose.material.icons.rounded.PriorityHigh
import androidx.compose.material.icons.rounded.Keyboard
import androidx.compose.material.icons.rounded.LightMode
import androidx.compose.material.icons.rounded.Lock
import androidx.compose.material.icons.automirrored.rounded.Logout
import androidx.compose.material.icons.rounded.Mic
import androidx.compose.material.icons.rounded.MicOff
import androidx.compose.material.icons.rounded.MoreVert
import androidx.compose.material.icons.rounded.Notifications
import androidx.compose.material.icons.rounded.NotificationsOff
import androidx.compose.material.icons.rounded.Palette
import androidx.compose.material.icons.rounded.QrCodeScanner
import androidx.compose.material.icons.rounded.Refresh
import androidx.compose.material.icons.rounded.Schedule
import androidx.compose.material.icons.rounded.Search
import androidx.compose.material.icons.rounded.Settings
import androidx.compose.material.icons.rounded.SettingsSuggest
import androidx.compose.material.icons.rounded.Shield
import androidx.compose.material.icons.rounded.Smartphone
import androidx.compose.material.icons.rounded.Speed
import androidx.compose.material.icons.rounded.SystemUpdate
import androidx.compose.material.icons.rounded.Terminal
import androidx.compose.material.icons.rounded.WarningAmber
import androidx.compose.material.icons.rounded.WifiOff
import androidx.compose.material.icons.automirrored.rounded.InsertDriveFile
import androidx.compose.material.icons.rounded.AttachFile
import androidx.compose.material.icons.rounded.KeyboardArrowDown
import androidx.compose.material.icons.rounded.KeyboardArrowUp
import androidx.compose.material.icons.rounded.PhotoCamera
import androidx.compose.material.icons.rounded.PhotoLibrary
import androidx.compose.material.icons.rounded.StopCircle
import androidx.compose.material.icons.rounded.Warning
import androidx.compose.ui.graphics.vector.ImageVector

/** Every icon of the app (Material Symbols Rounded). Screens never import `Icons.*` directly. */
object AppIcons {
    // Destinations and global actions.
    val Inbox: ImageVector = Icons.Rounded.Forum
    val Quotas: ImageVector = Icons.Rounded.Speed
    val Hosts: ImageVector = Icons.Rounded.Dns
    val Settings: ImageVector = Icons.Rounded.Settings
    val Search: ImageVector = Icons.Rounded.Search
    val Room: ImageVector = Icons.Rounded.Groups
    val Add: ImageVector = Icons.Rounded.Add
    val Back: ImageVector = Icons.AutoMirrored.Rounded.ArrowBack
    val More: ImageVector = Icons.Rounded.MoreVert
    val Close: ImageVector = Icons.Rounded.Close
    val Refresh: ImageVector = Icons.Rounded.Refresh
    val Expand: ImageVector = Icons.Rounded.ExpandMore
    val Chevron: ImageVector = Icons.Rounded.ChevronRight
    val Copy: ImageVector = Icons.Rounded.ContentCopy
    val OpenExternal: ImageVector = Icons.AutoMirrored.Rounded.OpenInNew

    // Status glyphs (always with a word).
    val Ok: ImageVector = Icons.Rounded.CheckCircle
    /** Needs you: the "!" every surface uses for it (`docs/contracts/status-terms.json` glyphs). */
    val Attention: ImageVector = Icons.Rounded.PriorityHigh
    /** Plain information (a notice, a server setting): never the Needs-you glyph. */
    val Info: ImageVector = Icons.Rounded.Info
    val Warning: ImageVector = Icons.Rounded.WarningAmber
    val Error: ImageVector = Icons.Rounded.ErrorOutline
    val Offline: ImageVector = Icons.Rounded.WifiOff
    /** Reachable at home or over VPN only (dictation); not the Idle moon (AN7 R1-32). */
    val HomeNetwork: ImageVector = Icons.Rounded.Home
    val CloudOff: ImageVector = Icons.Rounded.CloudOff
    val Sleeping: ImageVector = Icons.Rounded.Bedtime
    val Lock: ImageVector = Icons.Rounded.Lock
    val Shield: ImageVector = Icons.Rounded.Shield
    val ServerUpdate: ImageVector = Icons.Rounded.SystemUpdate

    // Delivery glyphs.
    val Clock: ImageVector = Icons.Rounded.Schedule
    val Check: ImageVector = Icons.Rounded.Check
    val DoubleCheck: ImageVector = Icons.Rounded.DoneAll
    val Sending: ImageVector = Icons.AutoMirrored.Rounded.Send
    val Replied: ImageVector = Icons.AutoMirrored.Rounded.Reply
    val Withdrawn: ImageVector = Icons.AutoMirrored.Rounded.Undo

    // Settings and pairing.
    val Notifications: ImageVector = Icons.Rounded.Notifications
    val NotificationsOff: ImageVector = Icons.Rounded.NotificationsOff
    val Appearance: ImageVector = Icons.Rounded.Palette
    val LightMode: ImageVector = Icons.Rounded.LightMode
    val DarkMode: ImageVector = Icons.Rounded.DarkMode
    val SystemMode: ImageVector = Icons.Rounded.SettingsSuggest
    val Mic: ImageVector = Icons.Rounded.Mic
    val MicOff: ImageVector = Icons.Rounded.MicOff
    val Feedback: ImageVector = Icons.Rounded.BugReport
    val About: ImageVector = Icons.Rounded.Info
    val SignOut: ImageVector = Icons.AutoMirrored.Rounded.Logout
    val Device: ImageVector = Icons.Rounded.Smartphone
    val Scan: ImageVector = Icons.Rounded.QrCodeScanner
    val Keyboard: ImageVector = Icons.Rounded.Keyboard
    val Terminal: ImageVector = Icons.Rounded.Terminal

    // Conversation: attachments, stop, inline warnings and disclosure arrows (were the AN2 stopgap `ChatIcons`).
    val Attach: ImageVector = Icons.Rounded.AttachFile
    val Photos: ImageVector = Icons.Rounded.PhotoLibrary
    val Camera: ImageVector = Icons.Rounded.PhotoCamera
    val File: ImageVector = Icons.AutoMirrored.Rounded.InsertDriveFile
    val Stop: ImageVector = Icons.Rounded.StopCircle
    /** The filled triangle for an inline warning beside text (the outlined [Warning] is the status glyph). */
    val WarningFilled: ImageVector = Icons.Rounded.Warning
    /** A small disclosure arrow inside a line of text ([Expand] is the chevron of a section or sheet). */
    val ArrowDown: ImageVector = Icons.Rounded.KeyboardArrowDown
    val ArrowUp: ImageVector = Icons.Rounded.KeyboardArrowUp
}
