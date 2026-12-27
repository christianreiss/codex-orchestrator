<script lang="ts">
  import { IconAction } from "#lib/components/page/index.ts";
  import { Input } from "#lib/components/ui/input/index.ts";
  import { Label } from "#lib/components/ui/label/index.ts";
  import { Button } from "#lib/components/ui/button/index.ts";
  import { SimpleSelect } from "#lib/components/ui/select/index.ts";
  import { hookGroups, hooksFromGroups, type HookGroup } from "./hook-model";
  import { HOOK_EVENTS } from "#lib/constants/models.ts";
  import Plus from "@lucide/svelte/icons/plus";
  import Trash2 from "@lucide/svelte/icons/trash-2";

  /**
   * Wire shape, exactly as claude-cli accepts it:
   *
   *   matcher: s().optional().describe('String pattern to match ...'),
   *   hooks:   k(Et()).describe("List of hooks to execute when the matcher matches")
   *
   * This editor used to store `{ matcher, commands: string[] }`, which the CLI
   * has no key for. It matters more than a dropped field: the settings key is
   * declared `hooks: DG().optional()` with NO `.catch(void 0)` (unlike, say,
   * `effortLevel`), so a malformed entry does not degrade to "no hooks" — it
   * fails the parse of the whole settings object. Every fleet hook authored here
   * was inert, and could take the rest of settings.json down with it.
   *
   * The editor still presents one row as "a matcher plus N commands"; the
   * conversion to and from the wire shape happens at the edges below.
   */
  export type HookCommand = { type: "command"; command: string; timeout?: number };
  export type HookEntry = { matcher?: string; hooks: HookCommand[] };
  export type HooksMap = Record<string, HookEntry[]>;

  type Props = { hooks: HooksMap; disabled?: boolean };
  let { hooks = $bindable({}), disabled = false }: Props = $props();
  const toGroups = hookGroups;
  function commit(groups: HookGroup[]) { hooks = hooksFromGroups(groups); }

  function addEvent() {
    const groups = toGroups(hooks);
    const unused = HOOK_EVENTS.find((e) => !groups.some((g) => g.event === e));
    if (!unused) return;
    groups.push({ event: unused, rows: [{ matcher: "", commands: [] }] });
    commit(groups);
  }
  function removeEvent(index: number) {
    const groups = toGroups(hooks);
    groups.splice(index, 1);
    commit(groups);
  }
  function setEvent(index: number, event: string) {
    const groups = toGroups(hooks);
    groups[index].event = event;
    commit(groups);
  }
  function addRow(groupIndex: number) {
    const groups = toGroups(hooks);
    groups[groupIndex].rows.push({ matcher: "", commands: [] });
    commit(groups);
  }
  function removeRow(groupIndex: number, rowIndex: number) {
    const groups = toGroups(hooks);
    groups[groupIndex].rows.splice(rowIndex, 1);
    commit(groups);
  }
  function setMatcher(groupIndex: number, rowIndex: number, matcher: string) {
    const groups = toGroups(hooks);
    groups[groupIndex].rows[rowIndex].matcher = matcher;
    commit(groups);
  }
  function setCommand(groupIndex: number, rowIndex: number, index: number, command: string) {
    const groups = toGroups(hooks);
    groups[groupIndex].rows[rowIndex].commands[index].command = command;
    commit(groups);
  }
  function removeCommand(groupIndex: number, rowIndex: number, index: number) {
    const groups = toGroups(hooks);
    groups[groupIndex].rows[rowIndex].commands.splice(index, 1);
    commit(groups);
  }
  function addCommand(groupIndex: number, rowIndex: number) {
    const groups = toGroups(hooks);
    groups[groupIndex].rows[rowIndex].commands.push({ type: "command", command: "" });
    commit(groups);
  }

  const groups = $derived(toGroups(hooks));
  const uid = $props.id();
  const ADD = "-ml-2.5 text-muted-foreground";
</script>

<div class="space-y-4">
  {#each groups as group, gi (gi)}
    <section class="space-y-3" aria-label={`Hook event ${group.event}`}>
      <div class="flex items-center gap-1">
        <SimpleSelect class="w-56" aria-label="Hook event" value={group.event} options={HOOK_EVENTS.map((event) => ({ value: event, label: event, disabled: event !== group.event && groups.some((g) => g.event === event) }))} {disabled} onValueChange={(event) => setEvent(gi, event)} />
        <IconAction size="sm" side="right" label={`Remove event ${group.event}`} {disabled} onclick={() => removeEvent(gi)}><Trash2 aria-hidden="true" /></IconAction>
      </div>
      <div class="space-y-4 border-l pl-4">
        {#each group.rows as row, ri (ri)}
          <div class="space-y-2">
            <Label for={`${uid}-matcher-${gi}-${ri}`} class="block text-caption font-normal text-muted-foreground">Matcher</Label>
            <div class="flex items-center gap-1">
              <Input id={`${uid}-matcher-${gi}-${ri}`} class="font-mono text-body-sm" value={row.matcher} placeholder="Everything, or e.g. Edit|Write" {disabled} autocomplete="off" spellcheck={false} oninput={(e) => setMatcher(gi, ri, e.currentTarget.value)} />
              <IconAction size="sm" side="left" label={`Remove matcher ${ri + 1}`} {disabled} onclick={() => removeRow(gi, ri)}><Trash2 aria-hidden="true" /></IconAction>
            </div>
            <div class="space-y-2" role="group" aria-label="Commands">
              {#if row.commands.length}<p class="text-caption text-muted-foreground" aria-hidden="true">Runs</p>{/if}
              {#each row.commands as command, ci (ci)}
                <div class="flex items-center gap-1">
                  <Input class="font-mono text-body-sm" value={command.command} aria-label={`Command ${ci + 1}`} placeholder="~/.claude/hooks/check.sh" {disabled} autocomplete="off" spellcheck={false} oninput={(e) => setCommand(gi, ri, ci, e.currentTarget.value)} />
                  <IconAction size="sm" side="left" label={`Remove command ${ci + 1}`} {disabled} onclick={() => removeCommand(gi, ri, ci)}><Trash2 aria-hidden="true" /></IconAction>
                </div>
              {/each}
              <Button type="button" variant="ghost" size="sm" class={ADD} {disabled} onclick={() => addCommand(gi, ri)}><Plus class="h-4 w-4" aria-hidden="true" />Add command</Button>
            </div>
          </div>
        {/each}
        <Button type="button" variant="ghost" size="sm" class={ADD} {disabled} onclick={() => addRow(gi)}><Plus class="h-4 w-4" aria-hidden="true" />Add matcher</Button>
      </div>
    </section>
  {/each}
  <Button type="button" variant="outline" size="sm" disabled={disabled || groups.length >= HOOK_EVENTS.length} onclick={addEvent}><Plus class="h-4 w-4" aria-hidden="true" />Add event</Button>
</div>
