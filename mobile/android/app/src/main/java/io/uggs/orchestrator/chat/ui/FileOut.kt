package io.uggs.orchestrator.chat.ui

import android.content.ClipData
import android.content.Context
import android.content.Intent
import android.provider.DocumentsContract
import android.webkit.MimeTypeMap
import androidx.activity.compose.rememberLauncherForActivityResult
import androidx.activity.result.contract.ActivityResultContracts
import androidx.compose.runtime.Composable
import androidx.compose.runtime.Stable
import androidx.compose.runtime.getValue
import androidx.compose.runtime.mutableStateOf
import androidx.compose.runtime.remember
import androidx.compose.runtime.rememberCoroutineScope
import androidx.compose.runtime.rememberUpdatedState
import androidx.compose.runtime.saveable.rememberSaveable
import androidx.compose.runtime.setValue
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.core.content.FileProvider
import io.uggs.orchestrator.R
import io.uggs.orchestrator.chat.data.OutFile
import io.uggs.orchestrator.core.network.ApiResult
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.delay
import kotlinx.coroutines.launch
import kotlinx.coroutines.withContext
import java.io.File

/** Where a file goes: into another app that shows it, to the share sheet, or to a place the user picks, Downloads first. */
internal enum class Way { Open, Share, Save }

/** Takes one file at a time out of the app: fetches it, says so when that takes a moment, and hands it over. */
@Stable
internal class FileOut(private val scope: CoroutineScope, private val context: Context, private val say: (String) -> Unit, private val pick: (OutFile) -> Unit) {
    var busy by mutableStateOf(false); private set

    fun send(way: Way, fetch: suspend () -> ApiResult<OutFile>) {
        if (busy) return
        busy = true
        scope.launch {
            // What is there at once needs no announcement.
            val waiting = launch { delay(SAY_AFTER_MS); say(context.getString(R.string.ichat_f_fetching)) }
            val got = try { fetch() } finally { waiting.cancel(); busy = false }
            when (got) {
                is ApiResult.Err -> say(context.getString(R.string.ichat_f_not_fetched, errorText(got.error, context.resources)))
                is ApiResult.Ok -> if (runCatching { if (way == Way.Save) pick(got.value) else hand(way, got.value) }.isFailure) say(context.getString(R.string.ichat_f_no_app))
            }
        }
    }
    private fun hand(way: Way, out: OutFile) {
        val uri = FileProvider.getUriForFile(context, context.packageName + ".files", out.file, out.name)
        val type = typeOf(out)
        val intent = if (way == Way.Open) Intent(Intent.ACTION_VIEW).setDataAndType(uri, type) else Intent(Intent.ACTION_SEND).setType(type).putExtra(Intent.EXTRA_STREAM, uri).putExtra(Intent.EXTRA_TITLE, out.name)
        intent.clipData = ClipData.newRawUri(out.name, uri)
        context.startActivity(Intent.createChooser(intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION), out.name))
    }
    /** An unknown type opens in nothing; the ending of the name often says more. */
    private fun typeOf(out: OutFile): String = if (out.mediaType != BYTES) out.mediaType else MimeTypeMap.getSingleton().getMimeTypeFromExtension(out.name.substringAfterLast('.', "").lowercase()) ?: BYTES

    private companion object { const val SAY_AFTER_MS = 400L }
}
private const val BYTES = "application/octet-stream"

/** [say] shows a sentence, for example in a snackbar. */
@Composable
internal fun rememberFileOut(say: (String) -> Unit): FileOut {
    val context = LocalContext.current
    val resources = LocalResources.current
    val scope = rememberCoroutineScope()
    val tell by rememberUpdatedState(say)
    // The file that waits for its place, also while the system's picker has pushed the app out of memory.
    var leaving by rememberSaveable { mutableStateOf<String?>(null) }
    // Bytes without a type keep the name as it is; for a text the picker would add an ending of its own.
    val place = rememberLauncherForActivityResult(ActivityResultContracts.CreateDocument(BYTES)) { target ->
        val file = leaving?.let(::File)
        leaving = null
        if (target != null) scope.launch {
            val saved = withContext(Dispatchers.IO) {
                runCatching { file!!.inputStream().use { input -> context.contentResolver.openOutputStream(target, "wt")!!.use { input.copyTo(it) } } }.isSuccess
                    .also { if (!it) runCatching { DocumentsContract.deleteDocument(context.contentResolver, target) } }
            }
            tell(resources.getString(if (saved) R.string.ichat_f_saved else R.string.ichat_f_not_saved))
        }
    }
    return remember(context, scope) { FileOut(scope, context, { tell(it) }) { out -> leaving = out.file.path; place.launch(out.name) } }
}
