package io.uggs.orchestrator.navigation

import androidx.annotation.StringRes
import androidx.compose.runtime.Immutable
import androidx.compose.runtime.Stable
import io.uggs.orchestrator.chat.data.FileRef
import io.uggs.orchestrator.ui.components.StatusTone

/**
 * The only way a feature leaves its own screen (features never depend on each other, only on
 * routes). Implemented by the shell over its NavController; every call checks capabilities and shows
 * "Not available for this device" for a route the device may not open.
 */
@Stable
interface AppNavigator {
    fun openOverview()
    fun openInbox()
    /** [key]: agent session id or `room:<id>`. In a two-pane window it replaces the open conversation. */
    fun openConversation(key: String)
    fun openSearch(query: String = "")
    fun openQuotas(engine: String? = null, account: String? = null)
    fun openHosts()
    fun openHost(id: String)
    fun openSettings()
    /** Iris Chat: a new conversation, optionally in [project]. */
    fun openChat(project: String? = null)
    fun openChatConversation(id: String, message: String? = null)
    fun openChatProject(id: String)
    fun openChatTasks()
    fun openChatSettings()
    fun openChatDocument(conversation: String, id: String, version: Int? = null)
    fun openChatFile(file: FileRef)
    /** The approval sheet (Needs you, Hosts › "Access requested", a notification). */
    fun openApproval(id: Long)
    /** The start sheet, preselecting [host] when given ("Start here" on a host). */
    fun startAgent(host: String? = null)
    /** Closes the open sheet, if any. */
    fun closeSheet()
    /** Opens [path] of the paired server's web console in the browser ("Open in console"), e.g. `/admin/accounts`. */
    fun openConsole(path: String)
    fun back()

    /** For previews and tests of a single screen. */
    object None : AppNavigator {
        override fun openOverview() = Unit
        override fun openInbox() = Unit
        override fun openConversation(key: String) = Unit
        override fun openSearch(query: String) = Unit
        override fun openQuotas(engine: String?, account: String?) = Unit
        override fun openHosts() = Unit
        override fun openHost(id: String) = Unit
        override fun openSettings() = Unit
        override fun openChat(project: String?) = Unit
        override fun openChatConversation(id: String, message: String?) = Unit
        override fun openChatProject(id: String) = Unit
        override fun openChatTasks() = Unit
        override fun openChatSettings() = Unit
        override fun openChatDocument(conversation: String, id: String, version: Int?) = Unit
        override fun openChatFile(file: FileRef) = Unit
        override fun openApproval(id: Long) = Unit
        override fun startAgent(host: String?) = Unit
        override fun closeSheet() = Unit
        override fun openConsole(path: String) = Unit
        override fun back() = Unit
    }
}

/**
 * A destination's badge: Agents = how many need you; Accounts = red or amber dot; Hosts = number of hosts that wait for
 * you; Chat = conversations with something new; Settings = blocked notifications. Overview has none: it is the page these numbers lead to. Each feature fills its
 * own provider in its `<Name>Entry.kt`.
 */
@Immutable
sealed interface NavBadge {
    data object None : NavBadge
    data class Count(val count: Int, val tone: StatusTone = StatusTone.Error) : NavBadge
    data class Dot(val tone: StatusTone) : NavBadge
    /** Something about the destination itself: an amber "!"; [says] is the whole sentence for TalkBack. */
    data class Alert(@param:StringRes val says: Int) : NavBadge
}
