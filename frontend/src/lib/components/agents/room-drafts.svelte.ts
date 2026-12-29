/**
 * What the operator writes in rooms: a draft per room and the announcement to All. The page's conversation host
 * holds them, like the direct drafts, so they survive another room, the Graph, and a send that is answered only
 * after something else was opened: it always comes back into the draft it was sent from.
 */
import { SvelteMap } from "svelte/reactivity";
import type { RoomAudience } from "#lib/agents/room-delivery.ts";
import type { RoomSend } from "#lib/api/roomChats.ts";
import type { UploadItem } from "#lib/portal/chat-files.ts";
import { Publication } from "#lib/components/agent-messaging/publication.svelte.ts";
import { RoomRequest } from "./room-request.svelte";

export type RoomMessage = Omit<RoomSend, "client_request_id">;
export type RoomManage = { room_id: string; action: "invite" | "remove" | "close"; address_id?: string };

export class RoomDraft {
  readonly room: string;
  text = $state("");
  uploads = $state.raw<UploadItem[]>([]);
  /** Who should answer; `recipients` counts only for "selected". */
  audience = $state<RoomAudience>("everyone");
  recipients = $state.raw<string[]>([]);
  /** "Deliver during the current turn" as chosen here; kept for the room across sends. */
  immediate = $state<boolean | undefined>(undefined);
  replyTo = $state<string | undefined>(undefined);
  /** Where the reader left the room. */
  scrollTop: number | undefined;
  readonly post = new RoomRequest<RoomMessage>("send");
  readonly manage = new RoomRequest<RoomManage>("manage");

  readonly #owner: () => boolean;

  /** The server delivers the fleet owner's message during the turn unless told otherwise, so that is the owner's default. */
  constructor(room: string, owner: () => boolean = () => false) { this.room = room; this.#owner = owner; }

  get dirty() { return this.text.trim() !== "" || this.uploads.length > 0; }
  /** Somebody is asked during the current turn; a post without requested replies asks nobody. */
  get duringTurn() { return (this.immediate ?? this.#owner()) && this.audience !== "note"; }
  /** The message as it stands now. */
  get message(): RoomMessage {
    return {
      room_id: this.room,
      content: this.text,
      attachments: this.uploads.map((item) => item.id),
      reply_to: this.replyTo,
      recipients: this.audience === "selected" ? this.recipients : [],
      ask_all: this.audience === "everyone",
      delivery_timing: this.duringTurn ? "immediate" : this.#owner() && this.audience !== "note" ? "after_turn" : undefined,
    };
  }

  ask(audience: RoomAudience, recipients: string[] = []) {
    this.audience = audience;
    this.recipients = recipients;
  }

  async send(message: RoomMessage = this.message): Promise<boolean> {
    if (!(await this.post.send(message))) return false;
    // Only what was sent goes; whatever changed meanwhile belongs to the next message.
    const now = this.message;
    if (now.content === message.content) this.text = "";
    this.uploads = this.uploads.filter((item) => !message.attachments.includes(item.id));
    if (now.reply_to === message.reply_to) this.replyTo = undefined;
    if (now.ask_all === message.ask_all && String(now.recipients) === String(message.recipients)) this.ask("everyone");
    return true;
  }
}

export class RoomDrafts {
  readonly #byRoom = new SvelteMap<string, RoomDraft>();
  readonly #owner?: () => boolean;
  /** To All goes a publication, never a room message (AGT-12). */
  readonly announcement = new Publication("group:all");

  /** `owner`: whether the signed-in person is the fleet owner. */
  constructor(owner?: () => boolean) { this.#owner = owner; }

  /** Call it while a component starts or from a handler, not while deriving. */
  open(room: string): RoomDraft {
    let draft = this.#byRoom.get(room);
    if (!draft) this.#byRoom.set(room, (draft = new RoomDraft(room, this.#owner)));
    return draft;
  }
  /** Unsent text or files in any room. */
  get dirty() { return this.announcement.text !== "" || [...this.#byRoom.values()].some((draft) => draft.dirty); }
}
