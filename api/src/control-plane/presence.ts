import { randomUUID } from 'node:crypto';
import type { OwnerRuntime } from './state/runtime.js';
import { canonicalCommand, type Json } from './commands.js';
import type { StateScope } from './protocol.js';

export interface AttachmentIdentity {
  readonly connectionId: string;
  readonly hostId: number;
  readonly username: string;
  readonly scope: StateScope;
}
export interface LiveAttachment extends AttachmentIdentity {
  readonly id: string;
  readonly attachedAt: string;
}
export interface PresenceChange {
  readonly attachment: LiveAttachment;
  readonly connected: boolean;
  readonly kind: 'attach' | 'detach' | 'metadata';
}

/** Proven transport attachments only. No hydrated timestamp can populate this store. */
export class ConnectionPresence {
  private readonly attachments = new Map<string, LiveAttachment>();
  private readonly metadata = new Map<string, Json>();
  private readonly semantics = new Map<string, string>();
  private readonly sessions = new Map<string, Set<string>>();
  private readonly hosts = new Map<string, Set<string>>();
  private readonly connections = new Map<string, Set<string>>();
  private readonly roles = new Map<string, Set<string>>();
  private readonly listeners = new Set<(change: PresenceChange) => void>();
  private readonly metadataListeners = new Set<(change: PresenceChange) => void>();
  private closed = false;
  constructor(private readonly error: (error: unknown) => void) {}

  attach(identity: AttachmentIdentity): { attachment: LiveAttachment; detach(): void } {
    if (this.closed) throw new Error('Owner presence closed');
    const attachment = Object.freeze({
      ...identity,
      scope: Object.freeze({ ...identity.scope }),
      id: randomUUID(),
      attachedAt: new Date().toISOString(),
    });
    this.attachments.set(attachment.id, attachment);
    this.add(this.hosts, String(attachment.hostId), attachment.id);
    this.add(this.connections, attachment.connectionId, attachment.id);
    this.add(this.roles, this.role(attachment.scope), attachment.id);
    if (this.sessionTopic(attachment) && attachment.scope.session_id) this.add(this.sessions, attachment.scope.session_id, attachment.id);
    this.emit({ attachment, connected: true, kind: 'attach' });
    return { attachment, detach: () => this.detach(attachment) };
  }
  session(sessionId: string, generation: number, topic?: StateScope['topic']): readonly LiveAttachment[] {
    return [...(this.sessions.get(sessionId) ?? [])].flatMap((id) => {
      const value = this.attachments.get(id);
      return value && value.scope.binding_generation === generation && (!topic || value.scope.topic === topic)
        ? [value]
        : [];
    });
  }
  subscribeSessionMembership(listener: (id: string, generation: number) => void): () => void {
    return this.subscribe(({ attachment: { scope }, connected }) => {
      const { session_id: id, binding_generation: generation } = scope;
      if (scope.topic !== 'session' || !id || generation === undefined) return;
      const count = this.session(id, generation, 'session').length;
      if (count === (connected ? 1 : 0)) listener(id, generation);
    });
  }
  /**
   * Whether an attach or detach changed who is connected. A connection that joins an
   * already connected session or daemon, or leaves one that stays connected, did not.
   * Other topics (and every metadata change) are reported as a flip. Session
   * connections count per native instance: a claim's proof is the attachment of
   * its exact instance, so losing that one is a flip even while a connection
   * without an instance id (the portal state feed) stays.
   */
  flipsConnected(change: PresenceChange): boolean {
    if (change.kind === 'metadata') return true;
    const { scope } = change.attachment;
    let remaining: number;
    if (scope.topic === 'session' && scope.session_id && scope.binding_generation !== undefined)
      remaining = this.session(scope.session_id, scope.binding_generation, 'session').filter((other) =>
        other.scope.native_instance_id === scope.native_instance_id).length;
    else if (scope.topic === 'daemon' && scope.native_instance_id)
      remaining = this.all().filter((other) =>
        other.hostId === change.attachment.hostId && other.scope.topic === 'daemon' && other.scope.native_instance_id === scope.native_instance_id).length;
    else return true;
    return remaining === (change.connected ? 1 : 0);
  }
  hasSession(sessionId: string, generation: number): boolean {
    return this.session(sessionId, generation, 'session').length > 0;
  }
  hasReceiver(sessionId: string, generation: number, receiverGeneration: string): boolean {
    return this.session(sessionId, generation, 'receiver').some(
      (value) => value.scope.receiver_generation === receiverGeneration,
    );
  }
  hasRelay(relayId: string): boolean {
    return (this.roles.get('relay:' + relayId)?.size ?? 0) > 0;
  }
  hasProvider(providerSessionId: string): boolean {
    return (this.roles.get('provider:' + providerSessionId)?.size ?? 0) > 0;
  }
  all(): readonly LiveAttachment[] {
    return [...this.attachments.values()];
  }
  hasHost(hostId: number): boolean {
    return this.hosts.has(String(hostId));
  }
  hasDaemon(hostId: number, instanceId: string): boolean {
    return this.all().some(
      (a) => a.hostId === hostId && a.scope.topic === 'daemon' && a.scope.native_instance_id === instanceId,
    );
  }
  details(id: string): Json | undefined {
    const value = this.metadata.get(id);
    return value === undefined ? undefined : structuredClone(value);
  }
  update(id: string, value: Json, semantic: Json = value): void {
    const attachment = this.attachments.get(id);
    if (!attachment) throw new Error('Attachment ended');
    const fingerprint = canonicalCommand(semantic);
    this.metadata.set(id, structuredClone(value));
    if (this.semantics.get(id) === fingerprint) return;
    this.semantics.set(id, fingerprint);
    this.emit({ attachment, connected: true, kind: 'metadata' });
  }
  forConnection(connectionId: string): readonly LiveAttachment[] {
    return [...(this.connections.get(connectionId) ?? [])].flatMap((id) => {
      const value = this.attachments.get(id);
      return value ? [value] : [];
    });
  }
  disconnect(connectionId: string): void {
    for (const attachment of this.forConnection(connectionId)) this.detach(attachment);
  }
  subscribe(listener: (change: PresenceChange) => void, options: { metadata?: boolean } = {}): () => void {
    const listeners = options.metadata ? this.metadataListeners : this.listeners;
    listeners.add(listener);
    return () => listeners.delete(listener);
  }
  close(): void {
    this.closed = true;
    for (const attachment of this.attachments.values()) this.detach(attachment);
    this.listeners.clear();
    this.metadataListeners.clear();
  }
  private add(index: Map<string, Set<string>>, key: string, id: string): void {
    const entries = index.get(key) ?? new Set<string>();
    entries.add(id);
    index.set(key, entries);
  }
  private remove(index: Map<string, Set<string>>, key: string, id: string): void {
    const entries = index.get(key);
    entries?.delete(id);
    if (!entries?.size) index.delete(key);
  }
  private detach(attachment: LiveAttachment): void {
    if (this.attachments.get(attachment.id) !== attachment) return;
    this.attachments.delete(attachment.id);
    this.metadata.delete(attachment.id);
    this.remove(this.hosts, String(attachment.hostId), attachment.id);
    this.semantics.delete(attachment.id);
    this.remove(this.connections, attachment.connectionId, attachment.id);
    this.remove(this.roles, this.role(attachment.scope), attachment.id);
    if (this.sessionTopic(attachment) && attachment.scope.session_id) this.remove(this.sessions, attachment.scope.session_id, attachment.id);
    this.emit({ attachment, connected: false, kind: 'detach' });
  }
  private emit(change: PresenceChange): void {
    const groups = change.kind === 'metadata' ? [this.metadataListeners] : [this.listeners, this.metadataListeners];
    for (const listeners of groups) for (const listener of listeners) {
      try {
        listener(change);
      } catch (error) {
        this.error(error);
      }
    }
  }
  private sessionTopic(attachment: LiveAttachment): boolean {
    return attachment.scope.topic === 'session' || attachment.scope.topic === 'receiver';
  }
  private role(scope: StateScope): string {
    return scope.topic + ':' + (scope.session_id ?? scope.relay_id ?? scope.provider_session_id ?? '');
  }

  size(): number {
    return this.attachments.size;
  }
}

const ownerBindings = new WeakMap<OwnerRuntime, ConnectionPresence>();
export function bindOwnerPresence(runtime: OwnerRuntime, presence: ConnectionPresence): void {
  const prior = ownerBindings.get(runtime);
  if (prior && prior !== presence) throw new Error('Owner presence already bound');
  ownerBindings.set(runtime, presence);
}
export function ownerPresence(runtime: OwnerRuntime): ConnectionPresence {
  runtime.assertOwner();
  const presence = ownerBindings.get(runtime);
  if (!presence) throw new Error('Owner presence is not bound');
  return presence;
}
