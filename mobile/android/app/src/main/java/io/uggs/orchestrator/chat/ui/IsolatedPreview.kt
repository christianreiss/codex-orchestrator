package io.uggs.orchestrator.chat.ui

import android.annotation.SuppressLint
import android.content.Context
import android.graphics.Color
import android.net.Uri
import android.os.Message
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.GeolocationPermissions
import android.webkit.JsPromptResult
import android.webkit.JsResult
import android.webkit.PermissionRequest
import android.webkit.RenderProcessGoneDetail
import android.webkit.ValueCallback
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.compose.runtime.Composable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.key
import androidx.compose.runtime.mutableIntStateOf
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.setValue
import androidx.compose.ui.Modifier
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.testTag
import androidx.compose.ui.res.stringResource
import androidx.compose.ui.viewinterop.AndroidView
import androidx.lifecycle.compose.LifecycleResumeEffect
import androidx.webkit.WebViewCompat
import androidx.webkit.WebViewFeature
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.network.ServedPage
import io.uggs.orchestrator.ui.components.AppIcons
import io.uggs.orchestrator.ui.components.EmptyState
import io.uggs.orchestrator.ui.components.StateAction
import io.uggs.orchestrator.ui.components.StatusTone
import java.io.ByteArrayInputStream

/*
 * The preview of a page, an app or a drawing that a model wrote. That is code of a stranger: it gets a browser of its own that
 * reaches nothing. The app fetches the page itself and hands it in under an address that no name server knows; every other
 * request ends here, with an empty 403. The server's Content-Security-Policy goes with the page, so it runs under an opaque
 * origin, without storage, forms, popups and connections. Neither guard relies on the other.
 */

/** `.invalid` never resolves (RFC 2606). */
internal const val PREVIEW_ORIGIN = "https://preview.invalid/"

/** The policy the server sends with a preview; a page that comes without it is not shown. */
internal fun isolates(policy: String): Boolean = policy.split(';').map { it.trim() }.let { rules -> rules.any { it == "sandbox" || it.startsWith("sandbox ") } && "default-src 'none'" in rules }

@Composable
internal fun IsolatedPreview(page: ServedPage, modifier: Modifier = Modifier) {
    var round by remember(page) { mutableIntStateOf(0) }
    var ended by remember(page) { mutableStateOf(false) }
    val context = LocalContext.current
    key(page, round) {
        // No WebView on this device, or one that is being updated right now: that is a sentence, not a crash.
        val view = remember { runCatching { isolatedView(context, page) { ended = true } }.getOrNull() }
        if (view == null || ended) {
            EmptyState(stringResource(if (view == null) R.string.ichat_f_preview_none else R.string.ichat_f_preview_ended), modifier, icon = AppIcons.Info, tone = StatusTone.Neutral,
                primary = StateAction(stringResource(R.string.ichat_f_preview_again)) { ended = false; round++ })
        } else {
            AndroidView({ view }, modifier.testTag("document-preview"), onRelease = { it.end() })
            LifecycleResumeEffect(view) { view.onResume(); onPauseOrDispose { view.onPause() } }
        }
    }
}

/** A browser that shows [page] and nothing else. [onGone]: its process ended, for example because the page took all memory. */
@SuppressLint("SetJavaScriptEnabled")
internal fun isolatedView(context: Context, page: ServedPage, onGone: () -> Unit = {}): WebView = WebView(context).apply {
    settings.apply {
        javaScriptEnabled = true
        javaScriptCanOpenWindowsAutomatically = false
        setSupportMultipleWindows(false)
        blockNetworkLoads = true
        allowFileAccess = false
        allowContentAccess = false
        @Suppress("DEPRECATION") run { allowFileAccessFromFileURLs = false; allowUniversalAccessFromFileURLs = false; databaseEnabled = false }
        domStorageEnabled = false
        setGeolocationEnabled(false)
        mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
        cacheMode = WebSettings.LOAD_NO_CACHE
        mediaPlaybackRequiresUserGesture = true
        // A wide drawing can be looked at closely with two fingers; nothing else changes the size of a page.
        builtInZoomControls = true
        displayZoomControls = false
    }
    CookieManager.getInstance().let { it.setAcceptCookie(false); it.setAcceptThirdPartyCookies(this, false) }
    // A page must not ask the password manager for anything.
    importantForAutofill = View.IMPORTANT_FOR_AUTOFILL_NO_EXCLUDE_DESCENDANTS
    setBackgroundColor(Color.WHITE)
    webViewClient = OnlyThisPage(page, onGone)
    webChromeClient = NoRequests
    if (WebViewFeature.isFeatureSupported(WebViewFeature.DOCUMENT_START_SCRIPT)) WebViewCompat.addDocumentStartJavaScript(this, NO_PEERS, setOf("*"))
    loadUrl(PREVIEW_ORIGIN)
}

internal fun WebView.end() {
    stopLoading()
    (parent as? ViewGroup)?.removeView(this)
    destroy()
}

/** Answers the one address of the page; asks nobody for anything else and goes nowhere. */
private class OnlyThisPage(page: ServedPage, private val onGone: () -> Unit) : WebViewClient() {
    private val bytes = withoutPeers(page.bytes)
    private val headers = mapOf(
        "Content-Security-Policy" to page.policy, "X-Content-Type-Options" to "nosniff", "Referrer-Policy" to "no-referrer", "X-DNS-Prefetch-Control" to "off", "Cache-Control" to "no-store",
    )

    /** Called beside the main thread, for every request of the page. */
    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse =
        if (request.isForMainFrame && request.method == "GET" && request.url == HOME) WebResourceResponse("text/html", "utf-8", 200, "OK", headers, ByteArrayInputStream(bytes))
        else WebResourceResponse("text/plain", "utf-8", 403, "Forbidden", emptyMap(), ByteArrayInputStream(ByteArray(0)))

    override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest): Boolean = true

    /** Without this the whole app would end with the page. */
    override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean { view.end(); onGone(); return true }

    private companion object { val HOME: Uri = Uri.parse(PREVIEW_ORIGIN) }
}

/** Whatever the page asks the app for, the answer is no. */
private object NoRequests : WebChromeClient() {
    override fun onPermissionRequest(request: PermissionRequest) = request.deny()
    override fun onGeolocationPermissionsShowPrompt(origin: String, callback: GeolocationPermissions.Callback) = callback.invoke(origin, false, false)
    override fun onCreateWindow(view: WebView, isDialog: Boolean, isUserGesture: Boolean, resultMsg: Message): Boolean = false
    override fun onShowFileChooser(view: WebView, chosen: ValueCallback<Array<Uri>>, params: FileChooserParams): Boolean { chosen.onReceiveValue(null); return true }
    override fun onJsAlert(view: WebView, url: String, message: String?, result: JsResult): Boolean { result.cancel(); return true }
    override fun onJsConfirm(view: WebView, url: String, message: String?, result: JsResult): Boolean { result.cancel(); return true }
    override fun onJsPrompt(view: WebView, url: String, message: String?, defaultValue: String?, result: JsPromptResult): Boolean { result.cancel(); return true }
    override fun onJsBeforeUnload(view: WebView, url: String, message: String?, result: JsResult): Boolean { result.confirm(); return true }
}

/**
 * A Content-Security-Policy does not cover WebRTC, and it is no request that could be answered here: a page could send UDP to
 * any address with it. So every frame loses it before its first script runs, also one that the page makes inside itself. A
 * WebView too old for that (before 2020) gets the script with the page, which covers the page alone.
 *
 * The script stands before everything else, so no page can get ahead of it. The doctype moves in front of it, because a page
 * whose doctype comes late is drawn by the rules of the nineties.
 */
internal fun withoutPeers(page: ByteArray): ByteArray {
    val html = page.decodeToString().removePrefix("\uFEFF")
    val modern = DOCTYPE.containsMatchIn(html.take(2_000))
    return ((if (modern) "<!doctype html>" else "") + "<script>$NO_PEERS</script>" + html).encodeToByteArray()
}
private val DOCTYPE = Regex("<!doctype\\s+html", RegexOption.IGNORE_CASE)
private const val NO_PEERS = "for(const n of['RTCPeerConnection','webkitRTCPeerConnection'])Object.defineProperty(window,n,{value:undefined,configurable:false,writable:false})"
