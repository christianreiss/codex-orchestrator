import { AGENT_NAME_COOLDOWN_SECONDS } from '../agent-messaging/names.js';

/** A wake-up's agent counts as gone after the same 24 h an agent name stays reserved. */
export const SCHEDULE_TARGET_GRACE_SECONDS = AGENT_NAME_COOLDOWN_SECONDS;
