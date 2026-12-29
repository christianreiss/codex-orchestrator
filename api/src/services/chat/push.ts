/**
 * Notifications for browsers that asked for them: Web Push (RFC 8030) with
 * VAPID (RFC 8292), the payload encrypted for the one browser (RFC 8291).
 */
import { createCipheriv, createECDH, createHmac, createPrivateKey, randomBytes, randomUUID, sign, type ECDH } from 'node:crypto';
import { eq } from 'drizzle-orm';
import type { FastifyBaseLogger } from 'fastify';
import type { Database } from '../../db/client.js';
import { chatPush } from '../../db/schema.js';
import { mutateOwnerState, type OwnerRuntime } from '../../control-plane/state/runtime.js';
import { stageDelete } from '../../control-plane/state/rows.js';
import { ConflictError, ValidationError } from '../../http/errors.js';
import { sha256Hex } from '../../security/hash.js';
import type { Keyring } from '../../security/keyring.js';
import { SettingsService } from '../settings.js';
import type { PushSubscriptionInput } from './contracts.js';
import { seal, unseal } from './sealed.js';

const KEY = 'chat_push_key', MAX_DEVICES = 20, KEEP_SECONDS = 24 * 3600;
/** Browser vendors' push services; a subscription may name no other server. */
const SERVICES = /^(?:fcm\.googleapis\.com|updates\.push\.services\.mozilla\.com|web\.push\.apple\.com|[a-z0-9-]+\.notify\.windows\.com)$/;
/** Who runs this software. The address of the installation stays unsaid. */
const CONTACT = 'https://github.com/christianreiss/irisfleet';

const b64 = (raw: Buffer | string) => Buffer.from(raw).toString('base64url');
const hmac = (key: Buffer, ...data: Array<Buffer | string>) => data.reduce((mac, piece) => mac.update(piece), createHmac('sha256', key)).digest();

export function encryptPush(text: string, device: { p256dh: string; auth: string }, own: ECDH = fresh(), salt = randomBytes(16)): Buffer {
  const theirs = Buffer.from(device.p256dh, 'base64url'), mine = own.getPublicKey();
  const input = hmac(hmac(Buffer.from(device.auth, 'base64url'), own.computeSecret(theirs)), 'WebPush: info\0', theirs, mine, '\x01');
  const secret = hmac(salt, input), size = Buffer.alloc(4);
  size.writeUInt32BE(4096);
  const cipher = createCipheriv('aes-128-gcm', hmac(secret, 'Content-Encoding: aes128gcm\0\x01').subarray(0, 16), hmac(secret, 'Content-Encoding: nonce\0\x01').subarray(0, 12));
  return Buffer.concat([salt, size, Buffer.from([mine.length]), mine, cipher.update(`${text}\x02`), cipher.final(), cipher.getAuthTag()]);
}
function fresh(): ECDH {
  const pair = createECDH('prime256v1');
  pair.generateKeys();
  return pair;
}
/** The signed statement that lets a push service recognize this server. */
export function vapid(endpoint: string, secret: string, now = Date.now()): string {
  const pair = createECDH('prime256v1');
  pair.setPrivateKey(Buffer.from(secret, 'base64url'));
  const point = pair.getPublicKey();
  const key = createPrivateKey({ format: 'jwk', key: { kty: 'EC', crv: 'P-256', d: b64(pair.getPrivateKey()), x: b64(point.subarray(1, 33)), y: b64(point.subarray(33)) } });
  const claim = `${b64('{"typ":"JWT","alg":"ES256"}')}.${b64(JSON.stringify({ aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + 12 * 3600, sub: CONTACT }))}`;
  return `vapid t=${claim}.${b64(sign('sha256', Buffer.from(claim), { key, dsaEncoding: 'ieee-p1363' }))}, k=${b64(point)}`;
}

/** What a notification is about; the words of it are the reader's. */
export type NoticeEvent = 'answer' | 'research' | 'failed' | 'agent';
export interface Notice {
  title: string;
  body: string;
  event: NoticeEvent;
  conversation_id: string;
}

export class ChatPush {
  private secret: Promise<string> | undefined;
  constructor(
    private readonly db: Database,
    private readonly keyring: Keyring,
    private readonly owner: OwnerRuntime,
    private readonly log: Pick<FastifyBaseLogger, 'warn'>,
    private readonly request: typeof fetch = fetch,
  ) {}

  private key(): Promise<string> {
    this.secret ??= (async () => {
      const settings = new SettingsService(this.db), kept = await settings.getRaw(KEY);
      if (kept) return unseal<string>(kept, this.keyring);
      // Without leading zeros lost: the scalar is always 32 bytes.
      const made = b64(Buffer.concat([Buffer.alloc(32), fresh().getPrivateKey()]).subarray(-32));
      await settings.set(KEY, seal(made, this.keyring), { publish: false });
      return made;
    })();
    this.secret.catch(() => (this.secret = undefined));
    return this.secret;
  }
  private devices(userId: number) {
    return this.owner.state.snapshot().table('chatPush').by('userId', userId);
  }
  async state(userId: number): Promise<{ key: string; devices: number }> {
    const pair = createECDH('prime256v1');
    pair.setPrivateKey(Buffer.from(await this.key(), 'base64url'));
    return { key: b64(pair.getPublicKey()), devices: this.devices(userId).length };
  }
  async subscribe(userId: number, subscription: PushSubscriptionInput): Promise<void> {
    const { protocol, hostname, port } = new URL(subscription.endpoint);
    if (protocol !== 'https:' || port || !SERVICES.test(hostname)) throw new ValidationError('This push service is not known', { param: 'endpoint' });
    const endpointSha256 = sha256Hex(subscription.endpoint);
    const row: typeof chatPush.$inferSelect = { id: randomUUID(), userId, endpointSha256, subscriptionEnc: seal(subscription, this.keyring), createdAt: new Date().toISOString() };
    await mutateOwnerState(this.owner, {
      kind: 'chat.push.add',
      payload: { userId },
      prepare: (c) => {
        const devices = c.draft.table('chatPush');
        // A browser that somebody else signs in to belongs to them from then on.
        for (const other of [...devices.all()]) if (other.endpointSha256 === endpointSha256) stageDelete(c, 'chatPush', other.id);
        if (devices.by('userId', userId).length >= MAX_DEVICES) throw new ConflictError(`At most ${MAX_DEVICES} browsers can get notifications`, 'chat_push_full');
        c.draft.upsert('chatPush', row);
        c.write((tx) => tx.insert(chatPush).values(row));
        return null;
      },
    });
  }
  async unsubscribe(userId: number, endpoint: string): Promise<void> {
    const hash = sha256Hex(endpoint);
    await this.drop(this.devices(userId).filter((row) => row.endpointSha256 === hash).map((row) => row.id));
  }
  private async drop(ids: readonly string[]): Promise<void> {
    if (!ids.length) return;
    await mutateOwnerState(this.owner, {
      kind: 'chat.push.drop',
      payload: { count: ids.length },
      prepare: (c) => {
        for (const id of ids) if (c.draft.table('chatPush').has(id)) stageDelete(c, 'chatPush', id);
        return null;
      },
    });
  }
  /** Tells every browser of the user. Never throws: a notification is an extra. */
  async notify(userId: number, notice: Notice): Promise<number> {
    let told = 0;
    try {
      if (!this.devices(userId).length) return 0;
      const secret = await this.key(), rows = await this.db.select().from(chatPush).where(eq(chatPush.userId, userId));
      const gone: string[] = [];
      await Promise.all(rows.map(async (row) => {
        const { endpoint, keys } = unseal<PushSubscriptionInput>(row.subscriptionEnc, this.keyring);
        try {
          const response = await this.request(endpoint, {
            method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000), body: new Uint8Array(encryptPush(JSON.stringify({ ...notice, title: notice.title.slice(0, 200) }), keys)),
            headers: {
              authorization: vapid(endpoint, secret), 'content-encoding': 'aes128gcm', 'content-type': 'application/octet-stream', ttl: String(KEEP_SECONDS), urgency: 'normal',
              // A newer word on the same conversation replaces the older one that waits.
              topic: notice.conversation_id.replaceAll('-', '').slice(0, 32),
            },
          });
          await response.body?.cancel();
          if (response.status === 404 || response.status === 410) gone.push(row.id);
          else if (response.ok) told += 1;
          else this.log.warn({ status: response.status, host: new URL(endpoint).hostname }, 'chat notification refused');
        } catch (error) {
          this.log.warn({ err: error }, 'chat notification failed');
        }
      }));
      await this.drop(gone);
    } catch (error) {
      this.log.warn({ err: error }, 'chat notifications failed');
    }
    return told;
  }
}
