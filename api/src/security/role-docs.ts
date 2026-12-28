/**
 * What each console role may do, in words, for the People page.
 *
 * The matrix itself is `ROLE_CAPABILITIES`; this file only adds the English the
 * console shows beside it. Both records are exhaustive by type, so a new
 * capability or role does not compile until it is described, and the page can
 * never show a role matrix that differs from the one the server enforces.
 */

import { CAPABILITIES, ROLE_CAPABILITIES, type Capability } from './capabilities.js';
import { VALID_ACCESS_LEVELS, type AccessLevel } from '../services/admin-auth.js';

export interface RoleDoc {
  id: AccessLevel;
  label: string;
  /** One line: what the role is for. */
  description: string;
  capabilities: readonly Capability[];
}

export interface CapabilityDoc {
  id: Capability;
  /** Group heading on the page. */
  area: string;
  /** What holding the capability lets the account do. */
  label: string;
}

/** Privileged first, then fleet, then the read-only roles. */
const ROLE_ORDER: readonly AccessLevel[] = ['owner', 'admin', 'fleet_operator', 'trusted_user', 'viewer', 'user'];

const ROLE_TEXT: Record<AccessLevel, { label: string; description: string }> = {
  owner: {
    label: 'Owner',
    description: 'Everything an admin may do, and the only role that can create, change or delete owner accounts or wipe the account list.',
  },
  admin: {
    label: 'Admin',
    description: 'Everything on the fleet, including accounts, except changing owner accounts.',
  },
  fleet_operator: {
    label: 'Fleet operator',
    description: 'Keeps the fleet running: hosts, settings, provider sign-ins, merges, transfers and feedback. No accounts, no content or memory edits, no secret values.',
  },
  trusted_user: {
    label: 'Trusted user',
    description: 'Reads the console, opens temporary access for hosts and starts workflow runs.',
  },
  viewer: {
    label: 'Viewer',
    description: 'Reads the console. Changes nothing except their own sign-in.',
  },
  user: {
    label: 'User',
    description: 'The same read-only access as a Viewer.',
  },
};

const AREAS: Record<string, string> = {
  admin: 'Console',
  chatty: 'Chatty',
  account: 'Own account',
  users: 'People',
  hosts: 'Hosts',
  settings: 'Settings',
  security: 'Settings',
  auth: 'Accounts',
  keys: 'API keys',
  content: 'Library',
  memory: 'Memories',
  projects: 'Projects',
  workflows: 'Workflows',
  secrets: 'Secrets',
  agent_portal: 'Agents',
  agent_messaging: 'Messaging and wake-ups',
  git_director: 'Git merges',
  transfers: 'Shared files',
  feedback: 'Feedback',
  external_clients: 'External clients',
  audit: 'Activity',
  plans: 'Plans',
  browser: 'Browser',
};

const CAPABILITY_TEXT: Record<Capability, string> = {
  'admin.read': 'See the overview, manual and usage counters',
  'chatty.use': 'Use Chatty',
  'chatty.manage': 'Change Chatty settings',
  'chat.use': 'Use Iris Chat',
  'account.self_manage': 'Change own password, passkeys and paired devices',
  'users.read': 'See who has an account',
  'users.manage': 'Create, change and delete accounts',
  'hosts.read': 'See hosts',
  'hosts.manage': 'Change host settings and install commands',
  'hosts.security_transition': 'Register or delete hosts, change engines and access mode, set Priority host (VIP)',
  'hosts.activate_insecure': 'Open temporary access and answer access requests',
  'settings.read': 'See settings',
  'settings.manage': 'Change settings',
  'security.manage_authorization': 'Switch role checks between Compatible and Strict',
  'auth.read_metadata': 'See provider accounts and their usage',
  'auth.manage': 'Add, replace and verify provider credentials',
  'auth.login': 'Sign in a provider account from the console',
  'keys.manage': 'Manage API keys and provider keys',
  'content.read': 'Read skills and agent rules',
  'content.manage': 'Edit skills and agent rules',
  'memory.read': 'Read memories',
  'memory.write': 'Edit and delete memories',
  'projects.read': 'Read projects',
  'projects.manage': 'Edit projects, boards and reports',
  'projects.participate': 'Work on board cards and answer questions',
  'workflows.read': 'Read workflows and runs',
  'workflows.manage': 'Create and edit workflows',
  'workflows.run': 'Start and control workflow runs',
  'secrets.read_metadata': 'See secret names',
  'secrets.reveal': 'Read secret values',
  'secrets.manage': 'Create, change and delete secrets',
  'agent_portal.read': 'See agent sessions',
  'agent_portal.reveal_transcript': 'Read agent conversations',
  'agent_portal.manage': 'Message, answer and stop agents',
  'agent_messaging.read': 'See who writes to whom, wake-ups and the advisor',
  'agent_messaging.reveal_content': 'Read message contents',
  'agent_messaging.manage': 'Change messaging and wake-ups, stop sessions',
  'git_director.read': 'See worktrees and merge requests',
  'git_director.manage': 'Decide merges, switch Git merges on or off',
  'transfers.read': 'See shared files',
  'transfers.download': 'Download shared files',
  'transfers.manage': 'Change limits of shared files and delete them',
  'feedback.read': 'Read feedback reports',
  'feedback.manage': 'Triage feedback reports',
  'external_clients.read': 'See external clients',
  'external_clients.manage': 'Create external clients and keys, set their trust',
  'audit.read': 'Read the activity log',
  'plans.read': 'Read plans (the operator’s order only for its requester)',
  'plans.review': 'Accept or reject plan steps, raise complaints, change agent decisions',
  'plans.manage': 'Read every plan’s order, switch plans on, assign coordinators, cancel, force-close and archive plans',
  'browser.control': 'Watch and control the fleet browser with its logins, take tabs over, and choose where it runs',
};

function areaOf(capability: Capability): string {
  const prefix = capability.split('.')[0]!;
  return AREAS[prefix] ?? prefix;
}

/** The role matrix as the People page shows it, in display order. */
export function renderRoleDocs(): { roles: RoleDoc[]; capabilities: CapabilityDoc[] } {
  const missing = VALID_ACCESS_LEVELS.filter((role) => !ROLE_ORDER.includes(role));
  if (missing.length > 0) throw new Error(`add ${missing.join(', ')} to ROLE_ORDER in security/role-docs.ts`);
  return {
    roles: ROLE_ORDER.map((id) => ({
      id,
      label: ROLE_TEXT[id].label,
      description: ROLE_TEXT[id].description,
      capabilities: ROLE_CAPABILITIES[id],
    })),
    capabilities: CAPABILITIES.map((id) => ({ id, area: areaOf(id), label: CAPABILITY_TEXT[id] })),
  };
}
