import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { splitSqlStatements } from '../../src/db/migration-sql.js';

/** The shipped bootstrap snapshot is followed by migrations on fresh installs.
 * Keep that snapshot unchanged and project the task's additive migration into
 * the test fixture, independently of schema.ts. No drift exception is granted. */
export function currentSchemaColumns(): Map<string, Set<string>> {
  const baseline = resolve(import.meta.dirname, '../../src/db/baseline/schema.sql');
  const tables = new Map<string, Set<string>>();
  for (const statement of splitSqlStatements(readFileSync(baseline, 'utf8'))) {
    const table = /^CREATE\s+TABLE\s+`([^`]+)`/i.exec(statement);
    if (!table) continue;
    tables.set(
      table[1]!,
      new Set([...statement.matchAll(/^\s*`([^`]+)`\s+\S/gm)].map((column) => column[1]!)),
    );
  }
  const migration = resolve(
    import.meta.dirname,
    '../../src/db/migrations/0105_agent_message_delivery_timing.sql',
  );
  const additions = splitSqlStatements(readFileSync(migration, 'utf8')).flatMap((statement) =>
    [
      ...statement.matchAll(/ALTER\s+TABLE\s+`?([A-Za-z0-9_$]+)`?\s+ADD\s+COLUMN\s+`?([A-Za-z0-9_$]+)`?/gi),
    ].map((match) => ({ table: match[1]!, column: match[2]! })),
  );
  if (
    additions.length !== 1 ||
    additions[0]!.table !== 'agent_bus_messages' ||
    additions[0]!.column !== 'delivery_timing'
  )
    throw new Error(
      'Migration 0105 must declare the delivery_timing column; cannot project the bootstrap schema',
    );
  for (const { table, column } of additions) {
    const columns = tables.get(table);
    if (!columns) throw new Error(`Migration 0105 extends missing bootstrap table ${table}`);
    columns.add(column);
  }
  // Migration 0106 creates agent_room_agent_reads; project it the same way.
  const roomReads = resolve(import.meta.dirname, '../../src/db/migrations/0106_agent_room_agent_reads.sql');
  const created = splitSqlStatements(readFileSync(roomReads, 'utf8')).flatMap((statement) => {
    const table = /^CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?`?([A-Za-z0-9_$]+)`?/i.exec(statement);
    return table
      ? [{ table: table[1]!, columns: [...statement.matchAll(/^\s+([a-z_][a-z0-9_]*)\s+(?:char|varchar|int)\b/gim)].map((c) => c[1]!) }]
      : [];
  });
  if (
    created.length !== 1 ||
    created[0]!.table !== 'agent_room_agent_reads' ||
    created[0]!.columns.join() !== 'room_id,address_id,read_through,updated_at'
  )
    throw new Error('Migration 0106 must create agent_room_agent_reads; cannot project the bootstrap schema');
  tables.set(created[0]!.table, new Set(created[0]!.columns));
  const pairing = resolve(import.meta.dirname, '../../src/db/migrations/0107_companion_pairing_device.sql');
  const pairingColumns = splitSqlStatements(readFileSync(pairing, 'utf8')).flatMap((statement) =>
    [...statement.matchAll(/ALTER\s+TABLE\s+`?([A-Za-z0-9_$]+)`?\s+ADD\s+COLUMN\s+`?([A-Za-z0-9_$]+)`?/gi)]
      .map((match) => ({ table: match[1]!, column: match[2]! })),
  );
  if (pairingColumns.length !== 1 || pairingColumns[0]!.table !== 'companion_pairings' || pairingColumns[0]!.column !== 'device_id')
    throw new Error('Migration 0107 must declare companion_pairings.device_id; cannot project the bootstrap schema');
  tables.get('companion_pairings')!.add('device_id');
  const shared = resolve(import.meta.dirname, '../../src/db/migrations/0108_companion_shared_reads.sql');
  const sharedSql = readFileSync(shared, 'utf8');
  if (!/CREATE TABLE IF NOT EXISTS companion_reads/i.test(sharedSql) || !/ADD COLUMN read_sync_protocol/i.test(sharedSql))
    throw new Error('Migration 0108 must declare shared reads and device protocol');
  tables.set('companion_reads', new Set(['user_id', 'session_id', 'read_cursor', 'updated_at']));
  tables.get('companion_devices')!.add('read_sync_protocol');
  const supervisor=resolve(import.meta.dirname,'../../src/db/migrations/0111_agent_supervisor.sql');
  const newTables=splitSqlStatements(readFileSync(supervisor,'utf8')).map(statement=>{
    const name=/^CREATE TABLE IF NOT EXISTS ([a-z_]+)/i.exec(statement)?.[1];
    if(!name)throw new Error('Migration 0111 must create the supervisor tables');
    const columns=[...statement.matchAll(/(?:^|,)\s*([a-z_]+)\s+(?:CHAR|VARCHAR|TINYINT|INT)\b/gim)].map(m=>m[1]!);
    if(!columns.length)throw new Error('Migration 0111 columns could not be read');
    tables.set(name,new Set(columns));return name;
  });
  if(newTables.join()!=='agent_work_states,agent_work_dependencies')throw new Error('Migration 0111 supervisor table inventory changed');
  // Migration 0116 adds the open-or-join rendezvous key to conferences.
  const rendezvous = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0116_conference_rendezvous_key.sql'), 'utf8');
  if (!/ADD COLUMN rendezvous_key CHAR\(64\) NULL/i.test(rendezvous))
    throw new Error('Migration 0116 must declare agent_bus_conferences.rendezvous_key; cannot project the bootstrap schema');
  tables.get('agent_bus_conferences')!.add('rendezvous_key');
  // Migration 0117 adds the room change log, per-device room push prefs and the room cursor.
  const roomSync = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0117_companion_room_sync.sql'), 'utf8'),
  );
  const roomTables = roomSync.flatMap((statement) => {
    const name = /^CREATE TABLE IF NOT EXISTS ([a-z_]+)/i.exec(statement)?.[1];
    if (!name) return [];
    tables.set(name, new Set([...statement.matchAll(/^\s+([a-z_]+)\s+(?:bigint|char|varchar)\b/gim)].map((m) => m[1]!)));
    return [name];
  });
  if (
    roomTables.join() !== 'agent_room_changes,companion_room_prefs' ||
    [...tables.get('agent_room_changes')!].join() !== 'seq,room_id,kind,ref_id,created_at' ||
    [...tables.get('companion_room_prefs')!].join() !== 'device_id,room_id,mode,updated_at' ||
    !roomSync.some((statement) => /ADD COLUMN room_change_cursor BIGINT UNSIGNED NOT NULL DEFAULT 0/i.test(statement))
  )
    throw new Error('Migration 0117 room sync inventory changed; cannot project the bootstrap schema');
  tables.get('companion_devices')!.add('room_change_cursor');
  // Migration 0118 pins a native permission mode per host daemon session.
  const permissionMode = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0118_daemon_permission_mode.sql'), 'utf8');
  if (!/ADD COLUMN permission_mode VARCHAR\(16\) NULL/i.test(permissionMode))
    throw new Error('Migration 0118 must declare host_daemon_sessions.permission_mode; cannot project the bootstrap schema');
  tables.get('host_daemon_sessions')!.add('permission_mode');
  // Migration 0119 adds room reactions and pins.
  const annotations = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0119_room_reactions_pins.sql'), 'utf8'),
  ).flatMap((statement) => {
    const name = /^CREATE TABLE IF NOT EXISTS ([a-z_]+)/i.exec(statement)?.[1];
    if (!name) return [];
    tables.set(name, new Set([...statement.matchAll(/^\s+([a-z_]+)\s+(?:char|varchar)\b/gim)].map((m) => m[1]!)));
    return [name];
  });
  if (
    annotations.join() !== 'agent_room_reactions,agent_room_pins' ||
    [...tables.get('agent_room_reactions')!].join() !== 'room_id,event_id,actor,emoji,created_at' ||
    [...tables.get('agent_room_pins')!].join() !== 'room_id,event_id,pinned_by,pinned_at'
  )
    throw new Error('Migration 0119 room annotation inventory changed; cannot project the bootstrap schema');
  // Migration 0124 adds the external clients table.
  const external = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0124_external_clients.sql'), 'utf8'),
  ).flatMap((statement) => {
    const name = /^CREATE TABLE IF NOT EXISTS ([a-z_]+)/i.exec(statement)?.[1];
    if (!name) return [];
    tables.set(name, new Set([...statement.matchAll(/^\s+([a-z_]+)\s+(?:char|varchar|tinyint|int)\b/gim)].map((m) => m[1]!)));
    return [name];
  });
  if (
    external.join() !== 'external_clients' ||
    [...tables.get('external_clients')!].join() !==
      'id,name,name_key,description,trust,enabled,key_hash,key_prefix,bridge_secret,session_id,address_id,last_poll_at,created_by_admin_id,created_at,updated_at,disabled_at'
  )
    throw new Error('Migration 0124 external clients inventory changed; cannot project the bootstrap schema');
  // Migration 0126 adds optional per-host AGENTS instructions.
  const hostAgentsExtra = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0126_hosts_agents_extra.sql'), 'utf8');
  if (!/ADD COLUMN agents_extra TEXT NULL/i.test(hostAgentsExtra))
    throw new Error('Migration 0126 must declare hosts.agents_extra; cannot project the bootstrap schema');
  tables.get('hosts')!.add('agents_extra');
  const connectors = splitSqlStatements(readFileSync(resolve(import.meta.dirname,'../../src/db/migrations/0129_connectors.sql'),'utf8'));
  const connectorCreate=connectors.find(s=>/^CREATE TABLE IF NOT EXISTS connector_records/i.test(s));
  if(!connectorCreate)throw new Error('Migration 0129 must create connector_records');
  tables.set('connector_records',new Set([...connectorCreate.matchAll(/^\s+([a-z_]+)\s+(?:varchar|mediumtext)\b/gim)].map(m=>m[1]!)));
  tables.get('agent_bus_messages')!.add('connector_grant_id');
  // Migration 0149 adds the per-project changelog.
  const changelog = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0149_add_coord_project_changelog.sql'), 'utf8'),
  ).find((s) => /^CREATE TABLE IF NOT EXISTS coord_project_changelog/i.test(s.trim()));
  if (!changelog) throw new Error('Migration 0149 must create coord_project_changelog');
  tables.set(
    'coord_project_changelog',
    new Set([...changelog.matchAll(/^\s+([a-z_]+)\s+(?:BIGINT|VARCHAR|MEDIUMTEXT|JSON|TEXT)\b/gm)].map((m) => m[1]!)),
  );
  // Migration 0150 adds the scope binding columns used by live account switching.
  const scopeSwitch = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0150_provider_scope_switch.sql'), 'utf8');
  const scopeColumns = [...scopeSwitch.matchAll(/ALTER TABLE provider_account_sessions ADD COLUMN ([a-z_]+)/g)].map((m) => m[1]!);
  if (scopeColumns.join() !== 'binding_generation,desired_account_id,desired_reason,desired_at,bound_at')
    throw new Error('Migration 0150 scope switch inventory changed; cannot project the bootstrap schema');
  for (const column of scopeColumns) tables.get('provider_account_sessions')!.add(column);
  // Migration 0152 adds the pause round columns of a scope's leases.
  const scopePause = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0152_provider_scope_pause.sql'), 'utf8');
  const pauseColumns = [...scopePause.matchAll(/ALTER TABLE provider_account_sessions ADD COLUMN ([a-z_]+)/g)].map((m) => m[1]!);
  if (pauseColumns.join() !== 'pause_capable,pause_round,pause_deadline,pause_state,pause_reported_at,pause_ready_at')
    throw new Error('Migration 0152 scope pause inventory changed; cannot project the bootstrap schema');
  for (const column of pauseColumns) tables.get('provider_account_sessions')!.add(column);
  // Migration 0151 adds the server-side provider API keys and the per-key gateway source.
  const providerKeys = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0151_provider_api_keys.sql'), 'utf8'),
  );
  const providerCreate = providerKeys.find((s) => /^CREATE TABLE IF NOT EXISTS provider_api_keys/i.test(s.trim()));
  if (!providerCreate) throw new Error('Migration 0151 must create provider_api_keys');
  const providerColumns = [...providerCreate.matchAll(/^\s+([a-z_]+)\s+(?:bigint|varchar|longtext|char|int)\b/gm)].map((m) => m[1]!);
  if (
    providerColumns.join() !==
      'id,provider,label,key_enc,key_hash,key_hint,base_url,sort_order,state,verification_state,verification_checked_at,verification_reason,last_used_at,last_error_at,last_error_status,last_error_reason,created_by_admin_user_id,created_at,updated_at' ||
    !providerKeys.some((s) => /ALTER TABLE openai_api_keys ADD COLUMN source VARCHAR\(16\) NULL/.test(s))
  )
    throw new Error('Migration 0151 provider key inventory changed; cannot project the bootstrap schema');
  tables.set('provider_api_keys', new Set(providerColumns));
  tables.get('openai_api_keys')!.add('source');
  // Migration 0153 adds the per-gateway-key fallback source.
  const keyFallback = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0153_gateway_key_fallback.sql'), 'utf8');
  if (!/ALTER TABLE openai_api_keys ADD COLUMN fallback VARCHAR\(16\) NULL/.test(keyFallback))
    throw new Error('Migration 0153 gateway key fallback inventory changed; cannot project the bootstrap schema');
  tables.get('openai_api_keys')!.add('fallback');
  // Migration 0154 adds why a scope was last bound (account drain).
  const boundReason = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0154_provider_scope_bound_reason.sql'), 'utf8');
  if (!/ALTER TABLE provider_account_sessions ADD COLUMN bound_reason VARCHAR\(16\) NULL/.test(boundReason))
    throw new Error('Migration 0154 scope bound reason inventory changed; cannot project the bootstrap schema');
  tables.get('provider_account_sessions')!.add('bound_reason');
  // Migration 0155 adds the per-lease switch capability.
  const scopeModes = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0155_provider_session_switch_modes.sql'), 'utf8');
  const modeColumns = [...scopeModes.matchAll(/ALTER TABLE provider_account_sessions ADD COLUMN ([a-z_]+)/g)].map((m) => m[1]!);
  if (modeColumns.join() !== 'switch_modes')
    throw new Error('Migration 0155 switch mode inventory changed; cannot project the bootstrap schema');
  for (const column of modeColumns) tables.get('provider_account_sessions')!.add(column);
  // Migration 0158 adds the quota-stop record and the watchdog's link to it.
  const quotaStops = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0158_agent_quota_stops.sql'), 'utf8'),
  );
  const stopCreate = quotaStops.find((s) => /^CREATE TABLE IF NOT EXISTS agent_quota_stops/i.test(s.trim()));
  if (!stopCreate) throw new Error('Migration 0158 must create agent_quota_stops');
  const stopColumns = [...stopCreate.matchAll(/^\s+([a-z_]+)\s+(?:bigint|varchar|char|int)\b/gm)].map((m) => m[1]!);
  if (
    stopColumns.join() !==
      'id,open_key,state,version,address_id,session_id,native_session_id,host_id,engine,username,cwd,account_id,quota_window,reset_at,proof,stopped_at,watchdog_id,schedule_id,resume_mode,resume_request_id,resolved_at,resolved_by,last_error,created_at,updated_at' ||
    !quotaStops.some((s) => /ALTER TABLE agent_watchdogs ADD COLUMN quota_stop_id CHAR\(36\) NULL/.test(s))
  )
    throw new Error('Migration 0158 quota stop inventory changed; cannot project the bootstrap schema');
  tables.set('agent_quota_stops', new Set(stopColumns));
  tables.get('agent_watchdogs')!.add('quota_stop_id');
  // Migration 0161 records the provider lease an agent session was bound with.
  const sessionLease = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0161_agent_session_provider_lease.sql'), 'utf8');
  if (!/ALTER TABLE agent_sessions ADD COLUMN provider_session_id VARCHAR\(64\) NULL/.test(sessionLease))
    throw new Error('Migration 0161 agent session lease inventory changed; cannot project the bootstrap schema');
  tables.get('agent_sessions')!.add('provider_session_id');
  // Migration 0163 keeps the provider's e-mail beside a custom account label.
  const accountEmail = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0163_provider_account_email.sql'), 'utf8');
  if (!/ALTER TABLE provider_accounts ADD COLUMN provider_email VARCHAR\(254\) NULL/.test(accountEmail))
    throw new Error('Migration 0163 provider account e-mail inventory changed; cannot project the bootstrap schema');
  tables.get('provider_accounts')!.add('provider_email');
  // Migration 0164 records native adoption per lease and the scope's previous account.
  const adoption = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0164_provider_session_adoption.sql'), 'utf8');
  const adoptionColumns = [...adoption.matchAll(/ALTER TABLE provider_account_sessions ADD COLUMN ([a-z_]+)/g)].map((m) => m[1]!);
  if (adoptionColumns.join() !== 'adopted_generation,adopted_at,previous_account_id')
    throw new Error('Migration 0164 provider session adoption inventory changed; cannot project the bootstrap schema');
  for (const column of adoptionColumns) tables.get('provider_account_sessions')!.add(column);
  // Migration 0165 records the companion device's push payload protocol.
  const pushProtocol = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0165_companion_device_push_protocol.sql'), 'utf8');
  if (!/ALTER TABLE companion_devices ADD COLUMN push_protocol TINYINT NOT NULL DEFAULT 1/.test(pushProtocol))
    throw new Error('Migration 0165 companion push protocol inventory changed; cannot project the bootstrap schema');
  tables.get('companion_devices')!.add('push_protocol');
  // Migration 0166 records per-message delivery receipts and the terminal reason.
  const receipts = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0166_agent_message_receipts.sql'), 'utf8');
  const receiptColumns = ['read_at VARCHAR(100) NULL', 'processing_at VARCHAR(100) NULL', 'replied_at VARCHAR(100) NULL', 'terminal_reason VARCHAR(32) NULL'];
  if (!receiptColumns.every((column) => receipts.includes(`ALTER TABLE agent_messages ADD COLUMN ${column}`)))
    throw new Error('Migration 0166 agent message receipt inventory changed; cannot project the bootstrap schema');
  for (const column of receiptColumns) tables.get('agent_messages')!.add(column.split(' ')[0]!);
  const memorySearch = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0172_shared_memory_search_materialization.sql'), 'utf8');
  const pendingColumn = /ALTER TABLE shared_memories ADD COLUMN (chunk_index_pending) TINYINT UNSIGNED NOT NULL DEFAULT 0/.exec(memorySearch);
  if (!pendingColumn) throw new Error('shared memory chunk index migration does not add its pending flag');
  tables.get('shared_memories')!.add(pendingColumn[1]!);
  const hostRecovery = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0173_host_transport_recovery.sql'), 'utf8');
  const guardColumn = /ALTER TABLE hosts ADD COLUMN (transport_prune_guard) VARCHAR\(100\) NULL/.exec(hostRecovery);
  if (!guardColumn) throw new Error('Migration 0173 must add the nullable host transport recovery guard');
  tables.get('hosts')!.add(guardColumn[1]!);
  // Migration 0175 adds the provider billing orgs (Admin API spend against a credit budget).
  const billing = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0175_provider_billing_orgs.sql'), 'utf8'),
  );
  const billingCreate = billing.find((s) => /^CREATE TABLE IF NOT EXISTS provider_billing_orgs/i.test(s.trim()));
  if (!billingCreate) throw new Error('Migration 0175 must create provider_billing_orgs');
  const billingColumns = [...billingCreate.matchAll(/^\s+([a-z_]+)\s+(?:bigint|varchar|longtext|char|int|text)\b/gm)].map((m) => m[1]!);
  if (
    billingColumns.join() !==
    'id,provider,label,admin_key_enc,admin_key_hash,admin_key_hint,budget_cents,cycle_day,verification_state,verification_checked_at,verification_reason,period_start,period_end,spent_micros,daily_json,checked_at,next_due_at,error_reason,created_by_admin_user_id,created_at,updated_at'
  )
    throw new Error('Migration 0175 provider billing inventory changed; cannot project the bootstrap schema');
  tables.set('provider_billing_orgs', new Set(billingColumns));
  // Migration 0176 adds the forwarded-message snapshot columns.
  const forward = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0176_agent_message_forward.sql'), 'utf8');
  const forwardColumns = [...forward.matchAll(/ALTER TABLE agent_bus_messages ADD COLUMN ([a-z_]+) /g)].map((m) => m[1]!);
  if (forwardColumns.join() !== 'forwarded_message_id,forwarded_enc')
    throw new Error('Migration 0176 forward inventory changed; cannot project the bootstrap schema');
  for (const column of forwardColumns) tables.get('agent_bus_messages')!.add(column);
  // Migration 0177 gives each provider key its monthly credit and drops the 0175 billing orgs.
  const credit = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0177_provider_key_credit.sql'), 'utf8');
  const creditColumns = [...credit.matchAll(/'ALTER TABLE provider_api_keys ADD COLUMN ([a-z_]+) /g)].map((m) => m[1]!);
  if (
    creditColumns.join() !==
      'credit_cents,credit_reset_day,credit_period_start,credit_spent_micros,credit_unmetered,credit_unpriced_model,credit_exhausted_at,credit_adjusted_at' ||
    !/^DROP TABLE IF EXISTS provider_billing_orgs;/m.test(credit)
  )
    throw new Error('Migration 0177 provider key credit inventory changed; cannot project the bootstrap schema');
  for (const column of creditColumns) tables.get('provider_api_keys')!.add(column);
  tables.delete('provider_billing_orgs');
  // Migration 0178 gives each provider account its quota reserve.
  const reserve = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0178_provider_account_reserve.sql'), 'utf8');
  if (!/'ALTER TABLE provider_accounts ADD COLUMN reserve_percent TINYINT UNSIGNED NOT NULL DEFAULT 0'/.test(reserve))
    throw new Error('Migration 0178 provider account reserve inventory changed; cannot project the bootstrap schema');
  tables.get('provider_accounts')!.add('reserve_percent');
  // Migration 0179 gives an external client an optional project view.
  const projectView = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0179_external_client_project_view.sql'), 'utf8');
  if (!/'ALTER TABLE external_clients ADD COLUMN project_repository_key CHAR\(64\) NULL'/.test(projectView))
    throw new Error('Migration 0179 external client project view inventory changed; cannot project the bootstrap schema');
  tables.get('external_clients')!.add('project_repository_key');
  // Migration 0180 gives a gateway key its provider key pin.
  const keyPin = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0180_gateway_provider_key_pin.sql'), 'utf8');
  if (!/'ALTER TABLE openai_api_keys ADD COLUMN provider_key_id BIGINT UNSIGNED NULL'/.test(keyPin))
    throw new Error('Migration 0180 gateway provider key pin inventory changed; cannot project the bootstrap schema');
  tables.get('openai_api_keys')!.add('provider_key_id');
  // Migration 0181 adds credit calibration (metered-from, estimate at refusal) and renewal.
  const calibration = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0181_provider_key_credit_calibration.sql'), 'utf8');
  const calibrationColumns = [...calibration.matchAll(/'ALTER TABLE provider_api_keys ADD COLUMN ([a-z_]+) /g)].map((m) => m[1]!);
  if (calibrationColumns.join() !== 'credit_metered_from,credit_refused_spent_micros,credit_renewed_at')
    throw new Error('Migration 0181 provider key credit calibration inventory changed; cannot project the bootstrap schema');
  for (const column of calibrationColumns) tables.get('provider_api_keys')!.add(column);
  // Migration 0182 marks a host daemon session as a standing agent.
  const standing = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0182_standing_daemon_agents.sql'), 'utf8');
  if (!/'ALTER TABLE host_daemon_sessions ADD COLUMN standing_name VARCHAR\(96\) NULL'/.test(standing))
    throw new Error('Migration 0182 standing daemon agents inventory changed; cannot project the bootstrap schema');
  tables.get('host_daemon_sessions')!.add('standing_name');
  // Migration 0183 gives a host an optional secret scope.
  const secretScope = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0183_host_secret_scope.sql'), 'utf8');
  if (!/'ALTER TABLE hosts ADD COLUMN secret_scope JSON NULL'/.test(secretScope))
    throw new Error('Migration 0183 host secret scope inventory changed; cannot project the bootstrap schema');
  tables.get('hosts')!.add('secret_scope');
  // Migration 0184 drops the retired agent role tables (created by the baseline and 0081).
  const roles = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0184_drop_agent_roles.sql'), 'utf8');
  const droppedRoles = [...roles.matchAll(/^DROP TABLE IF EXISTS ([a-z_]+);/gm)].map((m) => m[1]!).sort();
  if (
    droppedRoles.join() !==
    'agent_role_assignments,agent_role_blobs,agent_role_proposal_events,agent_role_proposals,agent_role_version_files,agent_role_versions,agent_roles'
  )
    throw new Error('Migration 0184 agent role drop inventory changed; cannot project the bootstrap schema');
  for (const table of droppedRoles) tables.delete(table);
  // Migration 0185 drops the encrypted gateway key copy.
  const keyCopy = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0185_drop_gateway_key_copy.sql'), 'utf8');
  if (!/'ALTER TABLE openai_api_keys DROP COLUMN key_enc'/.test(keyCopy))
    throw new Error('Migration 0185 gateway key copy inventory changed; cannot project the bootstrap schema');
  tables.get('openai_api_keys')!.delete('key_enc');
  // Migration 0197 drops the schema the previous release stopped reading.
  const retired = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0197_drop_retired_schema.sql'), 'utf8');
  const retiredTables = [...retired.matchAll(/^DROP TABLE IF EXISTS ([a-z_]+);/gm)].map((m) => m[1]!);
  const retiredColumns = [...retired.matchAll(/^CALL drop_retired_column\('([a-z_]+)', '([a-z_]+)'\);/gm)].map((m) => [m[1]!, m[2]!] as const);
  if (retiredTables.join() !== 'shared_memory_chunks,dashboard_graph_quota_snapshots' || retiredColumns.length !== 13)
    throw new Error('Migration 0197 retired schema inventory changed; cannot project the bootstrap schema');
  for (const table of retiredTables) tables.delete(table);
  for (const [table, column] of retiredColumns) tables.get(table)!.delete(column);
  // Migration 0198 drops the Chatty summary column kept for one release.
  const chattySummary = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0198_drop_chatty_summary.sql'), 'utf8');
  if (!/^CALL drop_retired_column\('chatty_sessions', 'summary_enc'\);/m.test(chattySummary))
    throw new Error('Migration 0198 Chatty summary inventory changed; cannot project the bootstrap schema');
  tables.get('chatty_sessions')!.delete('summary_enc');
  // Migration 0200 creates the fifteen board tables.
  const board = splitSqlStatements(
    readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0200_add_board_tables.sql'), 'utf8'),
  );
  const boardTables: string[] = [];
  for (const statement of board) {
    const name = /^CREATE TABLE IF NOT EXISTS (board_[a-z_]+)/i.exec(statement.trim())?.[1];
    if (!name) continue;
    const columns = [...statement.matchAll(/^\s+([a-z_0-9]+)\s+(?:CHAR|VARCHAR|BIGINT|INT|TINYINT|DOUBLE|TEXT|MEDIUMTEXT|JSON)\b/gm)].map((m) => m[1]!);
    if (!columns.length) throw new Error(`Migration 0200 columns of ${name} could not be read`);
    tables.set(name, new Set(columns));
    boardTables.push(name);
  }
  if (boardTables.length !== 15) throw new Error('Migration 0200 board table inventory changed; cannot project the bootstrap schema');
  // Migration 0201 adds the board event columns to coord_project_events.
  const boardEvents = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0201_board_event_columns.sql'), 'utf8');
  const eventColumns = [...boardEvents.matchAll(/'ALTER TABLE coord_project_events ADD COLUMN ([a-z_]+) /g)].map((m) => m[1]!);
  if (eventColumns.join() !== 'actor_id,card_id,card_revision')
    throw new Error('Migration 0201 board event column inventory changed; cannot project the bootstrap schema');
  for (const column of eventColumns) tables.get('coord_project_events')!.add(column);
  // Migration 0210 creates the plan tables (card #2).
  const plansSql = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0210_plans.sql'), 'utf8');
  const planTables = splitSqlStatements(plansSql).flatMap((statement) => {
    const name = /^CREATE TABLE IF NOT EXISTS `([a-z_]+)`/i.exec(statement)?.[1];
    if (!name) return [];
    tables.set(name, new Set([...statement.matchAll(/^\s*`([^`]+)`\s+[a-z]/gm)].map((column) => column[1]!)));
    return [name];
  });
  if (planTables.join() !== 'plans,plan_steps,plan_handoffs,plan_complaints,plan_decisions,plan_ledger_entries,plan_checks,plan_journal,plan_revisions')
    throw new Error('Migration 0210 plan table inventory changed; cannot project the bootstrap schema');
  // Migration 0227 creates insecure_agent_grants.
  const grants = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0227_insecure_agent_grants.sql'), 'utf8');
  const grantColumns = [...grants.matchAll(/^\s+([a-z_]+)\s+(?:char|varchar|tinyint|int|bigint)\b/gim)].map((m) => m[1]!);
  if (!/CREATE TABLE IF NOT EXISTS insecure_agent_grants/.test(grants) || grantColumns.length !== 15)
    throw new Error('Migration 0227 insecure agent grants inventory changed; cannot project the bootstrap schema');
  tables.set('insecure_agent_grants', new Set(grantColumns));
  // Migration 0213 adds the operator coordinator assignment (card #2, P5).
  tables.get('plans')!.add('coordinator_assignment');
  // Migration 0228 adds the Git merge request outcome (apart from the decided verdict).
  tables.get('git_merge_requests')!.add('outcome');
  // Migration 0229 adds the per-host launch-picker override.
  const launchPicker = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0229_host_launch_picker.sql'), 'utf8');
  if (!launchPicker.includes("'ALTER TABLE hosts ADD COLUMN launch_picker_override TINYINT NULL'"))
    throw new Error('Migration 0229 must declare hosts.launch_picker_override; cannot project the bootstrap schema');
  tables.get('hosts')!.add('launch_picker_override');
  // Migration 0230 adds Fleet Advisor session detail and creates advisor_turns.
  const advisorDetail = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0230_advisor_session_detail.sql'), 'utf8');
  for (const [table, column] of [['advisor_sessions', 'engine'], ['advisor_sessions', 'model'], ['advisor_sessions', 'effort'], ['host_daemon_sessions', 'effort']] as const) {
    if (!new RegExp(`'ALTER TABLE ${table} ADD COLUMN ${column} VARCHAR\\(\\d+\\) NULL'`).test(advisorDetail))
      throw new Error(`Migration 0230 must declare ${table}.${column}; cannot project the bootstrap schema`);
    tables.get(table)!.add(column);
  }
  const turnTable = /CREATE TABLE IF NOT EXISTS advisor_turns \(([\s\S]*?)\n\) ENGINE/.exec(advisorDetail)?.[1] ?? '';
  const turnColumns = [...turnTable.matchAll(/^\s+([a-z_]+)\s+(?:char|varchar|int|bigint|longtext)\b/gim)].map((m) => m[1]!);
  if (turnColumns.length !== 15)
    throw new Error('Migration 0230 advisor_turns inventory changed; cannot project the bootstrap schema');
  tables.set('advisor_turns', new Set(turnColumns));
  // Migration 0231 adds the Claude CVP flag (Mythos access) and the lease's reported model.
  const mythos = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0231_claude_mythos_access.sql'), 'utf8');
  for (const [table, column, type] of [['provider_accounts', 'cvp_verified', 'TINYINT NOT NULL DEFAULT 0'], ['provider_account_sessions', 'model', 'VARCHAR\\(128\\) NULL']] as const) {
    if (!new RegExp(`'ALTER TABLE ${table} ADD COLUMN ${column} ${type}'`).test(mythos))
      throw new Error(`Migration 0231 must declare ${table}.${column}; cannot project the bootstrap schema`);
    tables.get(table)!.add(column);
  }
  // Migration 0233 creates browser_tasks and adds the host's own browser switch.
  const browser = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0233_browser.sql'), 'utf8');
  if (!browser.includes("'ALTER TABLE hosts ADD COLUMN browser_access TINYINT(1) NOT NULL DEFAULT 1'"))
    throw new Error('Migration 0233 must declare hosts.browser_access; cannot project the bootstrap schema');
  tables.get('hosts')!.add('browser_access');
  const taskTable = /CREATE TABLE IF NOT EXISTS browser_tasks \(([\s\S]*?)\n\) ENGINE/.exec(browser)?.[1] ?? '';
  const taskColumns = [...taskTable.matchAll(/^\s+([a-z_]+)\s+(?:char|varchar|int|bigint)\b/gim)].map((m) => m[1]!);
  if (taskColumns.length !== 13)
    throw new Error('Migration 0233 browser_tasks inventory changed; cannot project the bootstrap schema');
  tables.set('browser_tasks', new Set(taskColumns));
  // Migration 0234 creates the six Iris Chat tables, 0235 four more and three columns, 0236 the documents, 0237 a column, 0238 projects, 0239 tasks and push, 0240 a column.
  for (const [file, count] of [['0234_chat', 6], ['0235_chat_agents', 4], ['0236_chat_documents', 2], ['0237_chat_research', 0], ['0238_chat_projects', 1], ['0239_chat_tasks', 2], ['0240_chat_project_fleet', 0]] as const) {
    const chat = readFileSync(resolve(import.meta.dirname, `../../src/db/migrations/${file}.sql`), 'utf8');
    const chatTables = [...chat.matchAll(/CREATE TABLE IF NOT EXISTS (chat_[a-z_]+) \(([\s\S]*?)\n\) ENGINE/g)];
    if (chatTables.length !== count)
      throw new Error(`Migration ${file} table inventory changed; cannot project the bootstrap schema`);
    for (const [, table, body] of chatTables)
      tables.set(table!, new Set([...body!.matchAll(/^\s+([a-z0-9_]+)\s+(?:char|varchar|int|bigint|longtext|tinyint|json)\b/gim)].map((m) => m[1]!)));
    for (const [, table, column] of chat.matchAll(/'ALTER TABLE (chat_[a-z_]+) ADD COLUMN ([a-z_]+) /g)) tables.get(table!)!.add(column!);
  }
  // Migration 0241 keeps the last refusal of an app key.
  const refusal = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0241_gateway_key_refusal.sql'), 'utf8');
  if (!refusal.includes("'ALTER TABLE openai_api_keys ADD COLUMN last_refusal TEXT NULL'"))
    throw new Error('Migration 0241 must declare openai_api_keys.last_refusal; cannot project the bootstrap schema');
  tables.get('openai_api_keys')!.add('last_refusal');
  // Migration 0242 adds the switch "Fleet admin" to a conversation of Iris Chat.
  const fleetAdmin = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0242_chat_fleet_admin.sql'), 'utf8');
  if (!fleetAdmin.includes("'ALTER TABLE chat_conversations ADD COLUMN fleet_admin TINYINT NOT NULL DEFAULT 0'"))
    throw new Error('Migration 0242 must declare chat_conversations.fleet_admin; cannot project the bootstrap schema');
  tables.get('chat_conversations')!.add('fleet_admin');
  const recaps = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0247_chat_recaps.sql'), 'utf8');
  for (const [table, column, type] of [
    ['chat_conversations', 'memory_off', 'TINYINT NOT NULL DEFAULT 0'], ['chat_conversations', 'recap_enc', 'LONGTEXT NULL'],
    ['chat_conversations', 'recap_until', 'CHAR(36) NULL'], ['chat_user_settings', 'recaps_enabled', 'TINYINT NOT NULL DEFAULT 1'],
  ] as const) {
    if (!recaps.includes(`'ALTER TABLE ${table} ADD COLUMN ${column} ${type}'`))
      throw new Error(`Migration 0247 must declare ${table}.${column}; cannot project the bootstrap schema`);
    tables.get(table)!.add(column);
  }
  // Migration 0243 keeps the app keys agents ask for.
  const keyRequests = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0243_api_key_requests.sql'), 'utf8');
  const requestTable = /CREATE TABLE IF NOT EXISTS api_key_requests \(([\s\S]*?)\n\) ENGINE/.exec(keyRequests);
  if (!requestTable)
    throw new Error('Migration 0243 must create api_key_requests; cannot project the bootstrap schema');
  tables.set('api_key_requests', new Set([...requestTable[1]!.matchAll(/^\s+([a-z0-9_]+)\s+(?:char|varchar|bigint|text)\b/gm)].map((m) => m[1]!)));
  // Migration 0245 names the key a request exchanges.
  const exchange = readFileSync(resolve(import.meta.dirname, '../../src/db/migrations/0245_api_key_replace.sql'), 'utf8');
  if (!exchange.includes("'ALTER TABLE api_key_requests ADD COLUMN replaces_key_id BIGINT UNSIGNED NULL'"))
    throw new Error('Migration 0245 must declare api_key_requests.replaces_key_id; cannot project the bootstrap schema');
  tables.get('api_key_requests')!.add('replaces_key_id');
  return tables;
}
