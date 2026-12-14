package io.uggs.orchestrator.feature.pairing

import androidx.compose.runtime.Immutable
import androidx.lifecycle.ViewModel
import androidx.lifecycle.viewModelScope
import io.uggs.orchestrator.app.AppGraph
import io.uggs.orchestrator.core.network.ApiResult
import io.uggs.orchestrator.core.network.AppError
import kotlinx.coroutines.flow.MutableStateFlow
import kotlinx.coroutines.flow.StateFlow
import kotlinx.coroutines.flow.asStateFlow
import kotlinx.coroutines.flow.update
import kotlinx.coroutines.launch

/** The pairing flow's steps (Pairing, full screen, no dialogs). Scanning is the system ZXing activity. */
enum class PairingStep { Welcome, EnterCode, Confirm, Notifications }

/** Why "Connect" failed, worded by the screen. */
enum class PairError { Expired, Offline, Untrusted, Refused, Failed }

@Immutable
data class PairingUiState(
    val step: PairingStep = PairingStep.Welcome,
    val code: PairingCode? = null,
    val pastedText: String = "",
    val codeError: PairingCodeError? = null,
    val deviceName: String = "",
    val connecting: Boolean = false,
    val error: PairError? = null,
    /** The user confirmed that certificates installed on the phone may vouch for this server (one pairing only). */
    val trustUserCa: Boolean = false,
    /** The authority at the top of the server's chain, once inspected after an untrusted-certificate failure. */
    val issuer: String? = null,
    /** The pairing went through: the flow continues with the notification step, then the app. */
    val paired: Boolean = false,
)

class PairingViewModel(private val graph: AppGraph, defaultDeviceName: String) : ViewModel() {
    private val state = MutableStateFlow(PairingUiState(deviceName = defaultDeviceName))
    val ui: StateFlow<PairingUiState> = state.asStateFlow()

    /** A scanned QR text: straight to Confirm, or back to Welcome with the reason. */
    fun scanned(raw: String) {
        val code = PairingCode.parseOrNull(raw)
        if (code != null) state.update { it.copy(step = PairingStep.Confirm, code = code, codeError = null, error = null, trustUserCa = false, issuer = null) }
        else state.update { it.copy(codeError = reason(raw)) }
    }

    fun enterCode() = state.update { it.copy(step = PairingStep.EnterCode, codeError = null) }
    fun pastedTextChanged(text: String) = state.update { it.copy(pastedText = text.take(PairingCode.MAX_LENGTH), codeError = null) }

    fun submitPasted() {
        val raw = state.value.pastedText
        val code = PairingCode.parseOrNull(raw)
        if (code != null) state.update { it.copy(step = PairingStep.Confirm, code = code, codeError = null, error = null, trustUserCa = false, issuer = null) }
        else state.update { it.copy(codeError = reason(raw)) }
    }

    /** The code was refused (expired, used, revoked): leave Confirm for a fresh one, typed or scanned. */
    fun enterNewCode() = state.update { it.copy(step = PairingStep.EnterCode, code = null, pastedText = "", codeError = null, error = null, trustUserCa = false, issuer = null) }

    fun deviceNameChanged(name: String) = state.update { it.copy(deviceName = name.take(MAX_NAME), error = null) }

    fun back() = state.update {
        when (it.step) {
            PairingStep.EnterCode -> it.copy(step = PairingStep.Welcome, codeError = null)
            PairingStep.Confirm -> if (it.connecting) it else it.copy(step = if (it.pastedText.isNotBlank()) PairingStep.EnterCode else PairingStep.Welcome, error = null, trustUserCa = false, issuer = null)
            else -> it
        }
    }

    /**
     * The user read the warning and agreed: connect again, with the certificates installed on the phone
     * counted as trusted for this server. Only this pairing keeps the choice.
     */
    fun trustInstalledCertificatesAndConnect() {
        if (state.value.connecting || state.value.error != PairError.Untrusted) return
        state.update { it.copy(trustUserCa = true) }
        connect()
    }

    fun connect() {
        val current = state.value
        val code = current.code ?: return
        val name = current.deviceName.trim()
        if (current.connecting || name.isEmpty()) return
        state.update { it.copy(connecting = true, error = null) }
        viewModelScope.launch {
            when (val result = graph.pairing.pair(code.server, code.token, name, current.trustUserCa)) {
                is ApiResult.Ok -> {
                    graph.preferences.setDeviceName(result.value.deviceId, name)
                    // The flow is marked paired before the session opens, so the shell keeps showing it
                    // (notification step) instead of flashing the app for a frame.
                    state.update { it.copy(connecting = false, paired = true, step = PairingStep.Notifications) }
                    graph.open(result.value)
                }
                is ApiResult.Err -> {
                    val error = classify(result.error)
                    state.update { it.copy(connecting = false, error = error, issuer = null) }
                    // Name the authority next to the offer; the inspection never sends a request.
                    if (error == PairError.Untrusted) graph.inspectTrust(code.server)?.issuer?.takeIf { it.isNotBlank() }?.let { issuer ->
                        state.update { if (it.code == code && it.error == PairError.Untrusted) it.copy(issuer = issuer) else it }
                    }
                }
            }
        }
    }

    /** The notification step is done: the flow starts from Welcome next time (sign-out, revoke). */
    fun finish() = state.update { PairingUiState(deviceName = it.deviceName) }

    private fun reason(raw: String): PairingCodeError =
        (runCatching { PairingCode.parse(raw) }.exceptionOrNull() as? PairingCodeException)?.reason ?: PairingCodeError.NotACode

    companion object {
        const val MAX_NAME = 100

        fun classify(error: AppError): PairError = when {
            error.errorCode == "pairing_invalid" -> PairError.Expired
            error is AppError.Offline || error is AppError.Timeout -> PairError.Offline
            error is AppError.Tls -> PairError.Untrusted
            error is AppError.Rejected || error is AppError.Unauthorized || error is AppError.Forbidden || error is AppError.NotFound -> PairError.Refused
            else -> PairError.Failed
        }
    }
}
