package io.uggs.orchestrator.chat.ui

import androidx.compose.runtime.Composable
import io.uggs.orchestrator.app.SessionGraph
import io.uggs.orchestrator.navigation.AppNavigator

/** A project: its conversations, instructions, files and memory. */
@Composable
fun ChatProjectEntry(session: SessionGraph, id: String, navigator: AppNavigator) = Unit

/** What the chat asks by itself, and when. */
@Composable
fun ChatTasksEntry(session: SessionGraph, navigator: AppNavigator) = Unit

/** Instructions, memory, first model and voice. */
@Composable
fun ChatSettingsEntry(session: SessionGraph, navigator: AppNavigator) = Unit
