package io.uggs.orchestrator.core.live

import android.content.Context
import android.net.ConnectivityManager
import android.net.Network
import android.net.NetworkCapabilities
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow

/** Whether a validated network is available; drives [LiveConnection]'s offline wait and the outbox retry. */
interface NetworkMonitor {
    val available: StateFlow<Boolean>

    /** Always online (tests, previews). */
    class Fixed(online: Boolean = true) : NetworkMonitor {
        override val available: StateFlow<Boolean> = MutableStateFlow(online)
    }
}

/**
 * [NetworkMonitor] backed by `ConnectivityManager.registerDefaultNetworkCallback` (API 24+). Registered
 * once per process; the default network's `VALIDATED` capability is the signal.
 */
class ConnectivityNetworkMonitor(context: Context) : NetworkMonitor {
    private val manager = context.getSystemService(ConnectivityManager::class.java)
    private val state = MutableStateFlow(currentlyValidated())
    override val available: StateFlow<Boolean> = state.asStateFlow()

    init {
        manager?.registerDefaultNetworkCallback(object : ConnectivityManager.NetworkCallback() {
            override fun onCapabilitiesChanged(network: Network, capabilities: NetworkCapabilities) {
                state.value = capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
            }
            override fun onLost(network: Network) { state.value = false }
            override fun onUnavailable() { state.value = false }
        })
    }

    private fun currentlyValidated(): Boolean {
        val m = manager ?: return true
        val capabilities = m.activeNetwork?.let(m::getNetworkCapabilities) ?: return false
        return capabilities.hasCapability(NetworkCapabilities.NET_CAPABILITY_VALIDATED)
    }
}
