package io.uggs.orchestrator.chat.ui

import android.content.res.Resources
import android.text.format.Formatter
import androidx.compose.runtime.Composable
import androidx.compose.ui.platform.LocalContext
import androidx.compose.ui.platform.LocalResources
import androidx.compose.ui.res.stringResource
import io.uggs.orchestrator.R
import io.uggs.orchestrator.core.network.AppError
import io.uggs.orchestrator.ui.components.AppIcons
import java.time.Instant
import java.time.LocalDate
import java.time.ZoneId
import java.time.format.DateTimeFormatter
import java.time.format.FormatStyle
import java.util.Locale

/** The words of Iris Chat for what went wrong, for kinds of files and for times. */
@Composable
internal fun errorText(error: AppError): String = errorText(error, LocalResources.current)
/** The same words where nothing is composed: a snackbar. */
internal fun errorText(error: AppError, words: Resources): String = when {
    error.errorCode == "chat_run_active" -> words.getString(R.string.ichat_error_running)
    error.errorCode == "chat_disabled" -> words.getString(R.string.ichat_reason_disabled)
    error.errorCode == "chat_document_changed" -> words.getString(R.string.ichat_error_document_changed)
    error is AppError.Offline -> words.getString(R.string.ichat_error_offline)
    error is AppError.Timeout -> words.getString(R.string.ichat_error_timeout)
    error is AppError.Tls -> words.getString(R.string.ichat_error_tls)
    error is AppError.Local -> words.getString(R.string.ichat_error_unreadable)
    else -> error.serverMessage?.takeIf { it.isNotBlank() } ?: words.getString(R.string.ichat_error_other)
}

internal fun reasonText(reason: String?): Int = when (reason) {
    "disabled" -> R.string.ichat_reason_disabled
    "no_engine" -> R.string.ichat_reason_no_engine
    "runner_unreachable" -> R.string.ichat_reason_runner
    "no_account" -> R.string.ichat_reason_no_account
    "no_model" -> R.string.ichat_reason_no_model
    else -> R.string.ichat_reason_other
}

internal fun fileKind(kind: String): Int = when (kind) {
    "image" -> R.string.ichat_file_image
    "pdf" -> R.string.ichat_file_pdf
    "text" -> R.string.ichat_file_text
    "table" -> R.string.ichat_file_table
    "office" -> R.string.ichat_file_office
    "archive" -> R.string.ichat_file_archive
    else -> R.string.ichat_file_other
}
internal fun fileIcon(kind: String) = when (kind) {
    "image" -> AppIcons.Image
    "table" -> AppIcons.Spreadsheet
    "archive" -> AppIcons.ArchiveFile
    "pdf", "text", "office" -> AppIcons.File
    else -> AppIcons.AnyFile
}
internal fun documentKind(kind: String): Int = when (kind) {
    "markdown" -> R.string.ichat_doc_text
    "code" -> R.string.ichat_doc_code
    "html" -> R.string.ichat_doc_page
    "svg" -> R.string.ichat_doc_drawing
    "react" -> R.string.ichat_doc_app
    "mermaid" -> R.string.ichat_doc_diagram
    else -> R.string.ichat_file_other
}
@Composable
internal fun fileSize(bytes: Long): String = Formatter.formatShortFileSize(LocalContext.current, bytes)

internal fun parseTime(value: String?): Instant? = value?.let { runCatching { Instant.parse(it) }.getOrNull() ?: runCatching { java.time.OffsetDateTime.parse(it).toInstant() }.getOrNull() }
/** "14:02" today, otherwise with its date. */
internal fun timeText(value: String?, zone: ZoneId = ZoneId.systemDefault(), today: LocalDate = LocalDate.now(zone), locale: Locale = Locale.getDefault()): String {
    val at = parseTime(value)?.atZone(zone) ?: return ""
    val clock = DateTimeFormatter.ofLocalizedTime(FormatStyle.SHORT).withLocale(locale).format(at)
    return if (at.toLocalDate() == today) clock else DateTimeFormatter.ofLocalizedDate(FormatStyle.MEDIUM).withLocale(locale).format(at) + ", " + clock
}
/** "Extra high", "Low": the names of the efforts, which are the provider's own words. */
internal fun effortText(effort: String): String = if (effort == "xhigh") "Extra high" else effort.replaceFirstChar { it.titlecase(Locale.ROOT) }
