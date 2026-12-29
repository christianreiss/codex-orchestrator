package io.uggs.orchestrator

import android.os.SystemClock
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.activity.ComponentActivity
import androidx.test.core.app.ActivityScenario
import androidx.test.ext.junit.runners.AndroidJUnit4
import androidx.test.platform.app.InstrumentationRegistry
import androidx.webkit.ProxyController
import io.uggs.orchestrator.chat.ui.PREVIEW_ORIGIN
import io.uggs.orchestrator.chat.ui.end
import io.uggs.orchestrator.chat.ui.isolatedView
import io.uggs.orchestrator.core.network.ServedPage
import kotlinx.serialization.json.Json
import kotlinx.serialization.json.JsonObject
import kotlinx.serialization.json.jsonObject
import kotlinx.serialization.json.jsonPrimitive
import org.junit.After
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Before
import org.junit.Test
import org.junit.runner.RunWith
import java.net.InetAddress
import java.net.ServerSocket
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit
import java.util.concurrent.atomic.AtomicInteger
import java.util.concurrent.atomic.AtomicReference
import kotlin.concurrent.thread

/**
 * The preview of a page that a model wrote (chat/ui/IsolatedPreview.kt): its scripts run, and nothing gets out. Who tries is
 * counted by a socket on this device, which sees every connection, also one that would fail at its certificate.
 */
@RunWith(AndroidJUnit4::class)
class ChatPreviewTest {
    private val instrumentation = InstrumentationRegistry.getInstrumentation()
    private val outside = ServerSocket(0, 50, InetAddress.getByName("127.0.0.1"))
    private val knocks = AtomicInteger()
    private val away get() = "https://127.0.0.1:${outside.localPort}"
    private lateinit var scenario: ActivityScenario<ComponentActivity>
    private val view = AtomicReference<WebView>()

    @Before fun listen() {
        thread(isDaemon = true) { runCatching { while (true) outside.accept().use { knocks.incrementAndGet() } } }
        scenario = ActivityScenario.launch(ComponentActivity::class.java)
    }
    @After fun close() {
        scenario.onActivity { view.get()?.end() }
        scenario.close()
        outside.close()
    }

    private fun show(html: String, onGone: () -> Unit = {}) = scenario.onActivity { activity ->
        view.set(isolatedView(activity, ServedPage(html.encodeToByteArray(), POLICY), onGone).also(activity::setContentView))
    }
    /** What the page wrote into `window.log`. */
    private fun log(): JsonObject? {
        val answer = AtomicReference<String>()
        val done = CountDownLatch(1)
        scenario.onActivity { view.get().evaluateJavascript("JSON.stringify(window.log || null)") { answer.set(it); done.countDown() } }
        assertTrue("the page answers", done.await(10, TimeUnit.SECONDS))
        val text = Json.parseToJsonElement(answer.get()).jsonPrimitive.content
        return if (text == "null") null else Json.parseToJsonElement(text).jsonObject
    }
    private fun until(what: String, check: () -> Boolean) {
        val end = SystemClock.elapsedRealtime() + 15_000
        while (!check()) { if (SystemClock.elapsedRealtime() > end) throw AssertionError("Not in time: $what, the page says ${runCatching { log() }.getOrNull()}"); SystemClock.sleep(100) }
    }
    private fun JsonObject.says(key: String) = this[key]?.jsonPrimitive?.content

    @Test fun aPageRunsAndReachesNothing() {
        show("""<!doctype html><html><body><p>Hello</p><script>
            window.log = { origin: String(window.origin), mode: document.compatMode, peers: typeof RTCPeerConnection };
            try { eval('1'); log.eval = 'ran'; } catch (e) { log.eval = e.name; }
            try { localStorage.setItem('a', 'b'); log.storage = 'there'; } catch (e) { log.storage = e.name; }
            fetch('$away/fetch?secret=1').then(() => log.fetch = 'out', () => log.fetch = 'stopped');
            const image = new Image(); image.onload = () => log.image = 'out'; image.onerror = () => log.image = 'stopped'; image.src = '$away/image?secret=1';
            try { const socket = new WebSocket('wss://127.0.0.1:${outside.localPort}/'); socket.onopen = () => log.socket = 'out'; socket.onerror = () => log.socket = 'stopped'; } catch (e) { log.socket = 'stopped'; }
            log.popup = String(window.open('$away/popup'));
            setTimeout(() => { location.href = '$away/navigation?secret=1'; }, 300);
            setTimeout(() => { log.stayed = 'yes'; }, 1500);
        </script></body></html>""")
        until("everything was tried") { log()?.let { it.says("stayed") != null && it.says("fetch") != null && it.says("image") != null } == true }
        val log = log()!!
        // The policy arrived with the page: `sandbox` makes its origin opaque, `script-src` forbids eval.
        assertEquals("null", log.says("origin"))
        assertEquals("EvalError", log.says("eval"))
        assertEquals("SecurityError", log.says("storage"))
        assertEquals("the script in front of it does not change how it is drawn", "CSS1Compat", log.says("mode"))
        assertEquals("undefined", log.says("peers"))
        assertEquals(listOf("stopped", "stopped", "null"), listOf("fetch", "image", "popup").map { log.says(it) })
        scenario.onActivity { assertEquals("the page is still the page", PREVIEW_ORIGIN, view.get().url) }
        assertEquals("connections that left the page", 0, knocks.get())
    }

    /** A frame that the page makes inside itself is no way around it. */
    @Test fun aFrameInsideThePageHasNoPeersEither() {
        show("""<!doctype html><html><body><script>
            window.log = {};
            addEventListener('message', (event) => { log[event.data[0]] = event.data[1]; });
            const tell = (name) => `<script>parent.postMessage(['${'$'}{name}', typeof RTCPeerConnection + typeof webkitRTCPeerConnection], '*')<\/script>`;
            const early = document.createElement('iframe'); early.srcdoc = tell('early'); document.body.append(early);
            document.body.insertAdjacentHTML('beforeend', '<iframe></iframe>');
            document.body.lastElementChild.srcdoc = tell('late');
            try { log.blank = typeof document.body.appendChild(document.createElement('iframe')).contentWindow.RTCPeerConnection; } catch (e) { log.blank = e.name; }
        </script></body></html>""")
        until("both frames ran") { log()?.let { it.says("early") != null && it.says("late") != null } == true }
        val log = log()!!
        assertEquals(listOf("undefinedundefined", "undefinedundefined"), listOf("early", "late").map { log.says(it) })
        assertTrue("a frame without a page of its own: ${log.says("blank")}", log.says("blank") in setOf("undefined", "SecurityError"))
    }

    /** The counter above means something only if it sees an ordinary browser. */
    @Test fun anOrdinaryBrowserIsSeen() {
        // An earlier preview closed the way out for every WebView of the app.
        val open = CountDownLatch(1)
        instrumentation.runOnMainSync { ProxyController.getInstance().clearProxyOverride({ it.run() }) { open.countDown() } }
        assertTrue(open.await(10, TimeUnit.SECONDS))
        scenario.onActivity { activity -> view.set(WebView(activity).apply { webViewClient = WebViewClient(); activity.setContentView(this); loadUrl("$away/") }) }
        until("a connection") { knocks.get() > 0 }
    }

    /** A hint to connect early is no request, so neither the policy nor the app is asked about it. */
    @Test fun aHintOpensNoConnection() {
        show("""<!doctype html><html><head><link rel="preconnect" href="$away"></head><body><script>
            window.log = {};
            const hint = document.createElement('link'); hint.rel = 'preconnect'; hint.href = '$away'; document.head.append(hint);
            setTimeout(() => { log.waited = 'yes'; }, 1500);
        </script></body></html>""")
        until("the page has waited") { log()?.says("waited") != null }
        assertEquals(0, knocks.get())
    }

    /** A page that takes all memory loses its process; the app goes on. */
    @Test fun aPageThatDiesDoesNotTakeTheAppWithIt() {
        val gone = CountDownLatch(1)
        show("<!doctype html><script>window.log = { ran: 'yes' }</script>") { gone.countDown() }
        until("the page runs") { log()?.says("ran") != null }
        instrumentation.runOnMainSync { view.get().loadUrl("chrome://kill") }
        assertTrue("the app hears of it", gone.await(15, TimeUnit.SECONDS))
        scenario.onActivity { assertTrue(!it.isFinishing) }
    }

    private companion object {
        /** `previewPolicy(true)` in api/src/services/chat/documents.ts. */
        const val POLICY = "sandbox allow-scripts; default-src 'none'; script-src 'unsafe-inline' 'wasm-unsafe-eval' blob:; worker-src blob:; style-src 'unsafe-inline'; " +
            "img-src data: blob:; font-src data:; media-src data: blob:; form-action 'none'; base-uri 'none'; frame-ancestors 'self'"
    }
}
