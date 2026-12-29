package io.uggs.orchestrator.navigation

import java.net.URI
import java.net.URLDecoder
import java.net.URLEncoder

/** What an `orchestrator://` link opens: a route of the back stack or a shell sheet. */
sealed interface DeepLink {
    data class Route(val route: Any) : DeepLink
    data class Sheet(val sheet: ShellSheet) : DeepLink
}

/**
 * The app's links (registered in the manifest for the `orchestrator` scheme). Notifications (AN5) build
 * them with the functions below and open the app with `ACTION_VIEW`; the shell checks capabilities
 * before it navigates (a link the device may not open shows "Not available").
 *
 * - `orchestrator://chat/{key}`: a conversation (0.x format kept: `key` is the URL-encoded session id or `room:<id>`)
 * - `orchestrator://approval/{id}`: the approval sheet
 * - `orchestrator://quotas[/{engine}[/{account}]]`
 * - `orchestrator://hosts[/{id}]`
 * - `orchestrator://iris[/{conversation}]`: Iris Chat, or one conversation of it
 * - `orchestrator://overview`, `orchestrator://inbox`, `orchestrator://settings`, `orchestrator://search[?q=…]`, `orchestrator://start[?host=…]`
 *
 * Anything else (including 0.x notification identities such as `orchestrator://notification/…`) is null.
 */
object DeepLinks {
    const val SCHEME = "orchestrator"
    val HOSTS = listOf("chat", "iris", "approval", "quotas", "hosts", "overview", "inbox", "settings", "search", "start")

    fun encode(segment: String): String = URLEncoder.encode(segment, "UTF-8").replace("+", "%20")
    fun decode(segment: String): String? =
        runCatching { URLDecoder.decode(segment.replace("+", "%2B"), "UTF-8") }.getOrNull()?.takeIf { it.isNotBlank() }

    fun chat(key: String) = "$SCHEME://chat/${encode(key)}"
    fun iris(conversation: String) = "$SCHEME://iris/${encode(conversation)}"
    fun approval(id: Long) = "$SCHEME://approval/$id"
    fun quotas(engine: String? = null, account: String? = null) =
        "$SCHEME://quotas" + (engine?.let { "/${encode(it)}" + (account?.let { a -> "/${encode(a)}" } ?: "") } ?: "")
    fun hosts(id: String? = null) = "$SCHEME://hosts" + (id?.let { "/${encode(it)}" } ?: "")
    fun search(query: String) = "$SCHEME://search?q=${URLEncoder.encode(query, "UTF-8")}"

    fun parse(uri: String?): DeepLink? {
        if (uri == null || uri.length > MAX_LENGTH) return null
        val parsed = runCatching { URI(uri) }.getOrNull() ?: return null
        if (parsed.scheme != SCHEME) return null
        val segments = parsed.rawPath.orEmpty().split('/').filter { it.isNotEmpty() }
        val query = parseQuery(parsed.rawQuery)
        return when (parsed.host) {
            "chat" -> {
                val key = segments.singleOrNull()?.let(::decode) ?: return null
                if (key.startsWith(ROOM_PREFIX) && key.removePrefix(ROOM_PREFIX).isBlank()) return null
                DeepLink.Route(ConversationRoute(key))
            }
            "iris" -> if (segments.size > 1) null else DeepLink.Route(segments.firstOrNull()?.let { ChatConversationRoute(decode(it) ?: return null) } ?: ChatRoute())
            "approval" -> segments.singleOrNull()?.toLongOrNull()?.takeIf { it > 0 }?.let { DeepLink.Sheet(ShellSheet.Approval(it)) }
            "quotas" -> if (segments.size > 2) null else
                DeepLink.Route(QuotasRoute(segments.getOrNull(0)?.let(::decode), segments.getOrNull(1)?.let(::decode)))
            "hosts" -> if (segments.size > 1) null else DeepLink.Route(HostsRoute(segments.firstOrNull()?.let(::decode)))
            "overview" -> if (segments.isEmpty()) DeepLink.Route(OverviewRoute) else null
            "inbox" -> if (segments.isEmpty()) DeepLink.Route(InboxRoute) else null
            "settings" -> if (segments.isEmpty()) DeepLink.Route(SettingsRoute) else null
            "search" -> if (segments.isEmpty()) DeepLink.Route(SearchRoute(query["q"].orEmpty())) else null
            "start" -> if (segments.isEmpty()) DeepLink.Sheet(ShellSheet.Start(query["host"]?.takeIf { it.isNotBlank() })) else null
            else -> null
        }
    }

    private fun parseQuery(raw: String?): Map<String, String> = raw.orEmpty().split('&').mapNotNull { part ->
        val name = part.substringBefore('=', "").takeIf { it.isNotEmpty() } ?: return@mapNotNull null
        name to (runCatching { URLDecoder.decode(part.substringAfter('=', ""), "UTF-8") }.getOrNull() ?: return@mapNotNull null)
    }.toMap()

    private const val ROOM_PREFIX = "room:"
    private const val MAX_LENGTH = 2048
}
