/**
 * How the pages of the settings index stand, in a few words: "All on", "Stops Codex at 95%", "3 people".
 * Each value comes from one read the page itself uses; what the server has not said has no words.
 */
import type { Config } from "#lib/api/connectors.ts";
import type { ExternalClient } from "#lib/api/externalClients.ts";
import type { AdminUser, ApiSurfacesValue, AutoUpdateValue, QuotaModeValue } from "#lib/api/types.ts";
import type { FleetEngineView } from "#lib/engines/fleet-state.ts";
import { plural } from "#lib/verdict/verdict.ts";

export interface SettingsReads {
  engines: Pick<FleetEngineView, "rows">;
  limits?: QuotaModeValue;
  updates?: AutoUpdateValue;
  users?: AdminUser[];
  apis?: ApiSurfacesValue;
  connectors?: Config;
  clients?: { clients: ExternalClient[] };
  /** Who is signed in. */
  me?: string;
}

const onOff = (on: boolean | undefined, word: string) => (on === undefined ? undefined : on ? word : "Off");

function engineWords(rows: SettingsReads["engines"]["rows"]): string | undefined {
  const on = rows.filter((row) => row.enabled).length;
  if (!rows.length) return undefined;
  return on === rows.length ? "All on" : on ? `${on} of ${rows.length} on` : "All off";
}

/** Only Codex is stopped at the limit; the other engines warn (Usage limits). */
const limitWords = ({ hard_fail, limit_percent }: QuotaModeValue) => (limit_percent ? `${hard_fail ? "Stops Codex" : "Warns"} at ${limit_percent}%` : undefined);

/** The value by the id of its entry in the settings menu. An entry that is missing here has no single value: its row says what is inside. */
export function settingsStatus({ engines, limits, updates, users, apis, connectors, clients, me }: SettingsReads) {
  const people = users?.filter((user) => user.active).length;
  const keys = apis?.surfaces?.reduce((sum, api) => sum + api.key_count, 0);
  return {
    engines: engineWords(engines.rows),
    limits: limits && limitWords(limits),
    "settings-rollout": onOff(updates?.enabled, "Automatic"),
    people: people ? plural(people, "person", "people") : undefined,
    "api-keys": keys === undefined ? undefined : `${keys || "None"} in use`,
    connectors: onOff(connectors?.policy.enabled, "On"),
    "external-clients": clients?.clients && (clients.clients.length ? plural(clients.clients.length, "client", "clients") : "None"),
    account: me,
  } satisfies Record<string, string | undefined>;
}
