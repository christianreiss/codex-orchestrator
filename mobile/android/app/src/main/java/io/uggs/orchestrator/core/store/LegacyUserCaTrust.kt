package io.uggs.orchestrator.core.store

import java.net.URI
import java.util.Locale

/**
 * The one-time upgrade of pairings made while the network security config still trusted user-installed
 * certificate authorities for two named hosts (exact names, no subdomains). Such a pairing already had that
 * trust; on the first start after the update it keeps it as its confirmed choice ([Connection.trustUserCa]).
 * Pairings to any other host, and every pairing made after the update, need the explicit confirmation.
 *
 * The two host names are kept as SHA-256 digests, so the app does not name any installation's hosts.
 */
object LegacyUserCaTrust {
    /** `app-flags` key: set once the upgrade ran (also on a device without a pairing). */
    const val DONE_FLAG = "legacy_user_ca_trust_migrated"

    /** SHA-256 of the lower-case host names the removed per-domain configuration listed. */
    val HOST_DIGESTS = setOf(
        "b449e421ff01cc74c043521e09cd96a5ce26f9b67b45eeff6a6fe36f05973597",
        "539a36a6238240c8b3bccf029478dc13d435bf0556644b59004423cc576dd9a1",
    )

    fun isLegacyHost(host: String): Boolean = Connection.sha256(host) in HOST_DIGESTS

    /** Runs the upgrade unless [flags] say it ran; true when it ran now. */
    fun migrate(store: ConnectionStore, flags: KeyValueStore, legacyHost: (String) -> Boolean = ::isLegacyHost): Boolean {
        if (flags.getBoolean(DONE_FLAG, false)) return false
        // The pairings first, the flag last: a failed write leaves the upgrade for the next start.
        store.grantUserCaTrust { connection -> hostOf(connection.server)?.let(legacyHost) == true }
        check(flags.edit { putBoolean(DONE_FLAG, true) }) { "upgrade flag not saved" }
        return true
    }

    /** The lower-case host of an https [server] address, without a trailing dot; null for anything else. */
    fun hostOf(server: String): String? = runCatching { URI(server) }.getOrNull()
        ?.takeIf { it.scheme.equals("https", ignoreCase = true) }
        ?.host?.lowercase(Locale.ROOT)?.trimEnd('.')?.takeIf { it.isNotEmpty() }
}
