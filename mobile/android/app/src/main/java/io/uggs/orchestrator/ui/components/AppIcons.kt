package io.uggs.orchestrator.ui.components

import androidx.compose.ui.graphics.vector.ImageVector

/** Every icon of the app, by meaning: the console's drawings (Lucide). Screens never import an icon set directly. */
object AppIcons {
    // Destinations and global actions.
    val Overview: ImageVector = Lucide.House
    val Agents: ImageVector = Lucide.RadioTower
    val Accounts: ImageVector = Lucide.UserRoundCog
    val Hosts: ImageVector = Lucide.Server
    val Settings: ImageVector = Lucide.Settings
    val Search: ImageVector = Lucide.Search
    val Filter: ImageVector = Lucide.ListFilter
    val Chat: ImageVector = Lucide.MessagesSquare
    val Room: ImageVector = Lucide.Hash
    val People: ImageVector = Lucide.Users
    val Person: ImageVector = Lucide.UserRound
    val Announcement: ImageVector = Lucide.Megaphone
    val Add: ImageVector = Lucide.Plus
    val Back: ImageVector = Lucide.ChevronLeft
    val More: ImageVector = Lucide.Ellipsis
    val Close: ImageVector = Lucide.X
    val Refresh: ImageVector = Lucide.RefreshCw
    val Chevron: ImageVector = Lucide.ChevronRight
    val Copy: ImageVector = Lucide.Copy
    val OpenExternal: ImageVector = Lucide.ExternalLink

    // Status glyphs (always with a word). One shape per tone, as on the console and in the terminal
    // (`docs/contracts/status-terms.json` glyphs): tick = done, "!" = look at this, x = failed.
    val Ok: ImageVector = Lucide.CircleCheck
    val Attention: ImageVector = Lucide.CircleAlert
    val Warning: ImageVector = Lucide.CircleAlert
    val Error: ImageVector = Lucide.CircleX
    /** Plain information (a notice, a server setting): never the Needs-you glyph. */
    val Info: ImageVector = Lucide.Info
    val CloudOff: ImageVector = Lucide.CloudOff
    val Sleeping: ImageVector = Lucide.Moon
    val Lock: ImageVector = Lucide.Lock
    val LockOpen: ImageVector = Lucide.LockOpen
    val ServerUpdate: ImageVector = Lucide.CircleArrowUp

    // Delivery glyphs.
    val Clock: ImageVector = Lucide.Clock
    val Check: ImageVector = Lucide.Check
    val DoubleCheck: ImageVector = Lucide.CheckCheck
    val Sending: ImageVector = Lucide.ArrowUp
    val Replied: ImageVector = Lucide.Reply
    val Withdrawn: ImageVector = Lucide.Undo2

    // Settings and pairing.
    val Notifications: ImageVector = Lucide.Bell
    val NotificationsOff: ImageVector = Lucide.BellOff
    val Mic: ImageVector = Lucide.Mic
    val MicOff: ImageVector = Lucide.MicOff
    val About: ImageVector = Lucide.Info
    val Call: ImageVector = Lucide.Phone
    val HangUp: ImageVector = Lucide.PhoneOff
    val Loudspeaker: ImageVector = Lucide.Volume2
    val Earpiece: ImageVector = Lucide.Ear
    val Scan: ImageVector = Lucide.ScanQrCode
    val Keyboard: ImageVector = Lucide.Keyboard
    val Terminal: ImageVector = Lucide.SquareTerminal

    // Attachments, stop and disclosure arrows.
    val Photos: ImageVector = Lucide.Images
    val Camera: ImageVector = Lucide.Camera
    val File: ImageVector = Lucide.FileText
    val Stop: ImageVector = Lucide.CircleStop
    /** A small disclosure arrow inside a line of text. */
    val ArrowDown: ImageVector = Lucide.ChevronDown
    val ArrowUp: ImageVector = Lucide.ChevronUp
}
