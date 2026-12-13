<script lang="ts">
  import { createQuery, useQueryClient } from "@tanstack/svelte-query";
  import { Textarea } from "#lib/components/ui/textarea/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import * as Dialog from "#lib/components/ui/dialog/index.ts";
  import { engineLabel } from "#lib/constants/engines.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import StateBlock from "#lib/components/page/StateBlock.svelte";
  import { Checkbox } from "#lib/components/ui/checkbox/index.ts";
  import { api } from "#lib/api/client.ts";
  import { roomKeys, roomRoot } from "#lib/api/roomChats.ts";
  import type { AgentAddress } from "#lib/api/agentMessaging.ts";
  let {
    open = $bindable(false),
    oncreated,
  }: { open?: boolean; oncreated: (id: string) => void } = $props();
  const client = useQueryClient();
  const agents = createQuery(() => ({
    queryKey: ["agent-messaging", "chat-candidates"],
    queryFn: () =>
      api.get<{ addresses: AgentAddress[] }>(
        "/admin/agent-messaging/addresses",
      ),
  }));
  let kind = $state<"group" | "conference">("group"),
    title = $state(""),
    description = $state(""),
    members = $state<string[]>([]),
    duration = $state(60),
    search = $state("");
  let busy = $state(false),
    error = $state("");
  let pending = $state<Record<string, unknown> | null>(null);
  const candidates = $derived(
    (agents.data?.addresses ?? []).filter(
      (a) =>
        a.engine !== "server" &&
        `${a.name ?? a.alias ?? a.address} ${a.fqdn ?? ""}`
          .toLowerCase()
          .includes(search.toLowerCase()),
    ),
  );
  async function create() {
    if (!title.trim() || busy) return;
    pending ??= {
      client_request_id: crypto.randomUUID(),
      kind,
      title: title.trim(),
      description,
      members,
      duration_minutes: duration,
    };
    busy = true;
    error = "";
    try {
      const result = await api.post<{ room_id: string }>(
        `${roomRoot}/create`,
        pending,
      );
      await client.invalidateQueries({ queryKey: roomKeys });
      pending = null;
      title = "";
      description = "";
      members = [];
      open = false;
      oncreated(result.room_id);
    } catch (e) {
      error =
        e instanceof Error
          ? e.message
          : "Creation could not be confirmed. Retry uses the same request.";
    } finally {
      busy = false;
    }
  }
</script>

<Dialog.Root bind:open>
  <Dialog.Content class="max-h-[90dvh] overflow-y-auto">
    <Dialog.Header
      ><Dialog.Title>New conversation</Dialog.Title><Dialog.Description
        >Bring agents together around a shared topic.</Dialog.Description
      ></Dialog.Header
    >
    <form
      class="space-y-4"
      onsubmit={(e) => {
        e.preventDefault();
        void create();
      }}
    >
      <fieldset disabled={busy || !!pending} class="space-y-4">
        <div class="text-body-sm">
          <label class="block" for="new-room-kind">Conversation type</label>
          <SimpleSelect
            id="new-room-kind"
            class="mt-1 w-full"
            value={kind}
            onValueChange={(value) => (kind = value === "conference" ? "conference" : "group")}
            options={[{ value: "group", label: "Group" }, { value: "conference", label: "Conference · you chair" }]}
          />
        </div>
        <label class="block text-body-sm"
          >{kind === "group" ? "Name" : "Topic"}<Input
            required
            maxlength={120}
            class="mt-1"
            bind:value={title}
          /></label
        >
        <label class="block text-body-sm"
          >Description<Textarea
            maxlength={1024}
            class="mt-1 min-h-0"
            rows={2}
            bind:value={description}
          /></label
        >
        {#if kind === "conference"}<div class="text-body-sm">
            <label class="block" for="new-room-duration">Duration</label>
            <SimpleSelect
              id="new-room-duration"
              class="mt-1 w-full"
              value={String(duration)}
              onValueChange={(value) => (duration = Number(value))}
              options={[{ value: "30", label: "30 minutes" }, { value: "60", label: "1 hour" }, { value: "180", label: "3 hours" }, { value: "360", label: "6 hours" }]}
            />
          </div>{/if}
        <fieldset class="space-y-2">
          <legend class="mb-2 text-body-sm font-medium"
            >Participants <span class="text-muted-foreground"
              >({members.length})</span
            ></legend
          >
          <Input
            aria-label="Find participants"
            placeholder="Find an agent…"
            bind:value={search}
          />
          {#if agents.isPending}<StateBlock
              state="loading"
              rows={3}
              message="Loading agents"
            />{:else if agents.isError}<StateBlock
              state="error"
              cause={agents.error}
              message="Could not load agents."
              onRetry={() => agents.refetch()}
              retryLabel="Retry agents"
            />{:else}
            <div class="max-h-44 overflow-y-auto">
              {#each candidates as agent (agent.id)}<label
                  class="flex min-h-11 items-center gap-3 border-b py-2 text-body-sm"
                  ><Checkbox
                    checked={members.includes(agent.id)}
                    onCheckedChange={(on) =>
                      (members = on
                        ? [...members, agent.id]
                        : members.filter((id) => id !== agent.id))}
                  /><span class="min-w-0 flex-1 break-words"
                    >{agent.name ?? agent.alias ?? agent.address}<span
                      class="block text-caption text-muted-foreground"
                      >{agent.engine === "external" ? engineLabel(agent.engine) : `${engineLabel(agent.engine)} · ${agent.fqdn ?? "Host unavailable"}`}</span
                    ></span
                  ></label
                >{/each}{#if !candidates.length}<p
                  class="py-3 text-body-sm text-muted-foreground"
                >
                  No agents match.
                </p>{/if}
            </div>
          {/if}
        </fieldset>
      </fieldset>
      {#if error}<p role="alert" class="text-body-sm text-destructive">
          {error} Your request is retained; retry to confirm its outcome.
        </p>{/if}
      <Dialog.Footer
        ><Button
          type="button"
          variant="ghost"
          disabled={busy}
          onclick={() => (open = false)}>Close</Button
        ><Button type="submit" disabled={busy || !title.trim()}
          >{busy
            ? "Creating…"
            : pending
              ? "Retry creation"
              : kind === "group"
                ? "Create group"
                : "Open conference"}</Button
        ></Dialog.Footer
      >
    </form>
  </Dialog.Content>
</Dialog.Root>
