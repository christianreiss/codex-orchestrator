/** The fields of the client sheet against the client as it was opened: what somebody else changes meanwhile is neither lost nor put back. */
import type { ExternalClient, ExternalClientInput } from "#lib/api/externalClients.ts";

export type ClientForm = Pick<ExternalClientInput, "name" | "description" | "trust" | "enabled"> & { remote: string; noProject: boolean };

export const clientForm = (client: ExternalClient | null): ClientForm => ({
  name: client?.name ?? "", description: client?.description ?? "", trust: client?.trust ?? "untrusted", enabled: client?.enabled ?? true, remote: "", noProject: false,
});

function changes(form: ClientForm, opened: ClientForm): Partial<ClientForm> {
  return Object.fromEntries(Object.entries(form).filter(([field, value]) => value !== opened[field as keyof ClientForm]));
}

/** What arrives fills the fields nobody touched; what was typed stays. */
export const refreshed = (form: ClientForm, opened: ClientForm, next: ClientForm): ClientForm => ({ ...next, ...changes(form, opened) });

/** What a save sends: all of a new client (`opened` is null), otherwise only what was changed here. */
export function clientInput(form: ClientForm, opened: ClientForm | null): Partial<ExternalClientInput> {
  const { remote, noProject, ...fields } = opened ? changes(form, opened) : form;
  if (fields.name !== undefined) fields.name = fields.name.trim();
  if (fields.description !== undefined) fields.description = fields.description.trim();
  // Left out, the server keeps the project view it has.
  return { ...fields, ...(noProject ? { project_remote: null } : remote?.trim() ? { project_remote: remote.trim() } : {}) };
}
