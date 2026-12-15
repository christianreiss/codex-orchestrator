import { randomUUID } from 'node:crypto';
import type { OwnerMutationContext } from '../../control-plane/state/runtime.js';
import type { StateRow } from '../../control-plane/state/catalog.js';
import type { Keyring } from '../../security/keyring.js';
import { agentWorkDependencies } from '../../db/schema.js';
import { stageUpdate } from '../../control-plane/state/rows.js';
import { stageCoordinationNotice } from '../../control-plane/state/coordination-notices.js';
import { stageSupervisorAttention } from './notices.js';
import type { SupervisorRemind } from './reminders.js';
import { hasHandoffResult, refusedResultAction, refusedWorkResult, SUPERVISOR } from './policy.js';
import { isEngine } from '../../util/engine.js';

function insertDependency(ctx: OwnerMutationContext, row: StateRow<'agentWorkDependencies'>) {
  ctx.draft.upsert('agentWorkDependencies', row);
  ctx.write(async (tx) => tx.insert(agentWorkDependencies).values(row));
}

/**
 * Marks the SUPERVISOR result notice for one work message, so `agent_processed`
 * can withdraw it while it is still queued (feedback b42fd40d). Inert for
 * coordination mail: nothing coalesces or batches by this key.
 */
export const workResultNoticeKey = (messageId: string) => `supervisor-result:${messageId}`;

/**
 * The waiter has processed the durable result of this work itself, so neither
 * supervisor path may notify it again: both skip a `notified` edge.
 */
export function stageProcessedWorkEdge(
  ctx: OwnerMutationContext,
  waiterAddressId: string,
  message: Pick<StateRow<'agentBusMessages'>, 'id' | 'targetAddressId' | 'acceptedAt' | 'createdAt'>,
  now: string,
) {
  const edges = ctx.draft.table('agentWorkDependencies');
  const own = edges.by('messageId', message.id).filter((edge) => edge.waiterAddressId === waiterAddressId);
  for (const edge of own)
    if (edge.status !== 'notified')
      stageUpdate(ctx, 'agentWorkDependencies', edge.id, { status: 'notified', updatedAt: now });
  if (!own.length)
    insertDependency(ctx, {
      id: edges.get(message.id) ? randomUUID() : message.id,
      waiterAddressId,
      dependencyAddressId: message.targetAddressId,
      messageId: message.id,
      workflowTaskId: null,
      status: 'notified',
      reminderAt: null,
      createdAt: message.acceptedAt ?? message.createdAt,
      updatedAt: now,
    });
}

/** Work can be accepted and finished between scans, before an accepted-work edge exists. */
export function stageExplicitResultNotice(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  work: StateRow<'agentWorkStates'>,
  message: StateRow<'agentBusMessages'>,
  session: StateRow<'agentSessions'> | undefined,
  now: string,
) {
  const edges = ctx.draft.table('agentWorkDependencies');
  const notified = edges.by('messageId', message.id).some(
    (edge) => edge.waiterAddressId === work.addressId && edge.status === 'notified',
  );
  if (!notified) {
    if (!session) return;
    const notice = stageCoordinationNotice(
      ctx,
      keyring,
      session,
      `SUPERVISOR/1: Work ${message.id} has a durable result (${message.taskResultStatus}). Read the original result, notify your dependents and update agent_work_state. Do not repeat completed work.`,
      { deliveryClass: 'coordination', coalesceKey: workResultNoticeKey(message.id) },
    );
    if (!notice) return;
    const requester = message.senderAddressId === work.addressId;
    insertDependency(ctx, {
      id: requester && !edges.get(message.id) ? message.id : randomUUID(),
      waiterAddressId: work.addressId,
      dependencyAddressId: requester ? message.targetAddressId : message.senderAddressId,
      messageId: message.id,
      workflowTaskId: null,
      status: 'notified',
      reminderAt: null,
      createdAt: message.acceptedAt ?? message.createdAt,
      updatedAt: now,
    });
  }
  if (!work.reminderAt)
    stageUpdate(ctx, 'agentWorkStates', work.addressId, { reminderAt: now, version: work.version + 1 });
}

export function stageSupervisorDependencies(
  ctx: OwnerMutationContext,
  keyring: Keyring,
  now: Date,
  remind: SupervisorRemind,
  progressAt: (dog: { id: string; lastProgressAt: string; status: string }) => string = (dog) => dog.lastProgressAt,
) {
  const timestamp = now.toISOString();
  // Accepted work creates a durable edge even when an agent forgets to register its wait.
  const addEdge = (
    id: string,
    waiter: string,
    dependency: string,
    messageId: string | null,
    workflowTaskId: string | null,
    createdAt: string,
  ) => {
    if (waiter === dependency || !isEngine(ctx.draft.table('agentBusAddresses').get(waiter)?.engine ?? ''))
      return;
    const existing = ctx.draft.table('agentWorkDependencies').get(id);
    if (existing) {
      if (
        existing.dependencyAddressId !== dependency ||
        (existing.status !== 'waiting' && createdAt > existing.updatedAt)
      )
        stageUpdate(ctx, 'agentWorkDependencies', id, {
          dependencyAddressId: dependency,
          status: 'waiting',
          reminderAt: null,
          createdAt,
          updatedAt: timestamp,
        });
      return;
    }
    const row = {
      id,
      waiterAddressId: waiter,
      dependencyAddressId: dependency,
      messageId,
      workflowTaskId,
      status: 'waiting',
      reminderAt: null,
      createdAt,
      updatedAt: timestamp,
    };
    insertDependency(ctx, row);
  };
  for (const message of ctx.draft.table('agentBusMessages').all()) {
    if (
      message.workKind &&
      message.acceptedAt &&
      !message.taskResultStatus &&
      !message.cancelRequestedAt &&
      !['canceled', 'dead', 'expired'].includes(message.status)
    )
      addEdge(
        message.id,
        message.senderAddressId,
        message.targetAddressId,
        message.id,
        null,
        message.acceptedAt,
      );
  }
  for (const task of ctx.draft.table('workflowRunTasks').all()) {
    const run = ctx.draft.table('workflowRuns').get(task.runId);
    if (
      task.claimOwnerAddressId &&
      run?.coordinatorAddressId &&
      !['completed', 'canceled', 'paused'].includes(run.status) &&
      ['claimed', 'running'].includes(task.status)
    )
      addEdge(task.id, run.coordinatorAddressId, task.claimOwnerAddressId, null, task.id, task.updatedAt);
  }
  for (const edge of ctx.draft.table('agentWorkDependencies').all()) {
    if (!['waiting', 'attention'].includes(edge.status)) continue;
    const request = edge.messageId ? ctx.draft.table('agentBusMessages').get(edge.messageId) : undefined;
    const task = edge.workflowTaskId
      ? ctx.draft.table('workflowRunTasks').get(edge.workflowTaskId)
      : undefined;
    const workflow = task ? ctx.draft.table('workflowRuns').get(task.runId) : undefined;
    if (workflow?.status === 'paused') continue;
    if (workflow?.status === 'canceled') {
      stageUpdate(ctx, 'agentWorkDependencies', edge.id, { status: 'canceled', updatedAt: timestamp });
      continue;
    }
    const result =
      request?.taskResultStatus ??
      (task && ['succeeded', 'failed', 'blocked', 'skipped'].includes(task.status) ? task.status : null);
    const waiter = ctx.draft.table('agentBusAddresses').get(edge.waiterAddressId),
      worker = ctx.draft.table('agentBusAddresses').get(edge.dependencyAddressId);
    const waiterSession = waiter?.currentSessionId
      ? ctx.draft.table('agentSessions').get(waiter.currentSessionId)
      : undefined;
    const workerSession = worker?.currentSessionId
      ? ctx.draft.table('agentSessions').get(worker.currentSessionId)
      : undefined;
    if (request?.cancelRequestedAt || request?.status === 'canceled') {
      stageUpdate(ctx, 'agentWorkDependencies', edge.id, { status: 'canceled', updatedAt: timestamp });
      continue;
    }
    if (hasHandoffResult(result)) {
      if (
        waiterSession &&
        stageCoordinationNotice(
          ctx,
          keyring,
          waiterSession,
          `SUPERVISOR/1: ${edge.messageId ? `Work ${edge.messageId}` : `Workflow task ${edge.workflowTaskId}`} has a durable result (${result}). Read the original result and continue dependent work. Notify your own dependents; keep original receipt IDs.`,
          {
            deliveryClass: 'coordination',
            ...(edge.messageId ? { coalesceKey: workResultNoticeKey(edge.messageId) } : {}),
          },
        )
      )
        stageUpdate(ctx, 'agentWorkDependencies', edge.id, {
          status: 'notified',
          updatedAt: timestamp,
        });
      continue;
    }
    // Work that can no longer take a result is settled by the worker's own outcome message.
    const refused = request ? refusedWorkResult(ctx.draft.table('agentBusMessages'), request) : null;
    if (refused?.reported) {
      stageUpdate(ctx, 'agentWorkDependencies', edge.id, { status: 'notified', updatedAt: timestamp });
      continue;
    }
    if (edge.status === 'attention') continue;
    const workerState = ctx.draft.table('agentWorkStates').get(edge.dependencyAddressId);
    const dog = workerState?.watchdogId
      ? ctx.draft.table('agentWatchdogs').get(workerState.watchdogId)
      : undefined;
    const progress = [edge.createdAt, workerState?.lastProgressAt, dog && progressAt(dog)]
      .filter((v): v is string => !!v)
      .sort((a, b) => Date.parse(a) - Date.parse(b))
      .at(-1)!;
    if (
      !edge.reminderAt &&
      now.getTime() - Date.parse(progress) >= SUPERVISOR.reminderSeconds * 1000 &&
      workerState?.state !== 'waiting_user' &&
      workerSession &&
      !ctx.draft
        .table('agentPrompts')
        .by('sessionId', workerSession.id)
        .some((p) => p.status === 'open')
    ) {
      const work = edge.messageId ?? edge.workflowTaskId;
      remind(
        workerSession,
        `${edge.waiterAddressId}:${work}`,
        refused && request
          ? `agent:${edge.waiterAddressId} still needs the outcome of ${work}, which ${refusedResultAction(request)}`
          : `agent:${edge.waiterAddressId} still needs the result for ${work}`,
        (staged) => {
          if (staged)
            stageUpdate(ctx, 'agentWorkDependencies', edge.id, {
              reminderAt: timestamp,
              updatedAt: timestamp,
            });
        },
      );
    }
    if (
      edge.reminderAt &&
      now.getTime() - Date.parse(edge.reminderAt) >= 300000 &&
      progress <= edge.reminderAt
    ) {
      if (waiterSession)
        stageCoordinationNotice(
          ctx,
          keyring,
          waiterSession,
          `SUPERVISOR/1: The handoff from agent:${edge.dependencyAddressId} for ${edge.messageId ?? edge.workflowTaskId} remains unconfirmed after a reminder. Inspect the existing task; no replacement or model switch was started.`,
          { deliveryClass: 'coordination' },
        );
      stageUpdate(ctx, 'agentWorkDependencies', edge.id, { status: 'attention', updatedAt: timestamp });
      if (waiterSession)
        stageSupervisorAttention(
          ctx,
          keyring,
          {
            sessionId: waiterSession.id,
            target: `agent:${edge.waiterAddressId}`,
            taskKey: edge.id,
            reason: 'handoff_unanswered',
          },
          timestamp,
        );
    }
  }
}
