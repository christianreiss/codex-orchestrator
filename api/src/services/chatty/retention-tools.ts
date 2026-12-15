import { z } from 'zod';
import { define } from './tool-definition.js';
import type { ChattyTool, ToolContext } from './tools.js';
import {
  retentionStatus,
  saveRetentionPolicy,
  previewRetention,
  requestRetentionRun,
  retentionRun,
} from '../server-retention/admin.js';

const retentionSnapshot = async (c: ToolContext) => {
  const status = retentionStatus(c.db);
  // Observation clocks and due flags are not confirmation targets.
  return { policy: status.policy, revision: status.revision, run: status.run };
};

/** Named domain operations; every write needs a confirmed prepared action. */
export function retentionTools(): ChattyTool[] {
  return [
    define(
      'server_retention_read',
      'Read retention policy, status and cleanup obligations.',
      'settings.read',
      {},
      async (c) => retentionStatus(c.db),
    ),
    define(
      'server_retention_policy_set',
      'Replace retention policy using the revision you read.',
      'settings.manage',
      {
        policy: z
          .object({
            audit_days: z.number().int().min(1).max(3650),
            history_hours: z.number().int().min(1).max(87600),
            quota_days: z.number().int().min(1).max(3650),
            // Absent keeps the saved setting; null turns finished-plan deletion off.
            plan_days: z.number().int().min(1).max(3650).nullable().optional(),
            armed: z.boolean(),
          })
          .strict(),
        expected_revision: z.string().regex(/^[0-9a-f]{64}$/),
      },
      (c, a) => saveRetentionPolicy(c.db, { ...a, policy: { plan_days: retentionStatus(c.db).policy.plan_days, ...a.policy } }),
      { confirm: true, snapshot: retentionSnapshot, href: () => '/admin/settings#retention' },
    ),
    define(
      'server_retention_preview',
      'Preview eligible and retained history under the saved policy; no deletion.',
      'settings.read',
      {},
      (c) => previewRetention(c.db),
    ),
    define(
      'server_retention_run',
      'Request an asynchronous guarded cleanup pass. Acceptance does not prove deletion completed; read run status.',
      'settings.manage',
      { client_request_id: z.guid(), expected_revision: z.string().regex(/^[0-9a-f]{64}$/) },
      (c, a) => requestRetentionRun(c.db, a),
      { confirm: true, snapshot: retentionSnapshot, href: () => '/admin/settings#retention' },
    ),
    define(
      'server_retention_run_read',
      'Read a retained run status; a newer run may replace its bounded slot.',
      'settings.read',
      { id: z.guid() },
      async (c, a) => retentionRun(c.db, a.id),
    ),
  ];
}
