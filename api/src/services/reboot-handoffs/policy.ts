import { z } from 'zod';
import { ConflictError } from '../../http/errors.js';
export const active = ['prepared', 'armed'];
export const prepareSchema = z
  .object({
    request_id: z.guid(),
    boot_id: z.guid(),
    reason: z.string().trim().min(1).max(1000),
    continuation: z.string().trim().min(1).max(32768),
  })
  .strict();
export const fail = (message: string) => new ConflictError(message, 'reboot_handoff_conflict');
