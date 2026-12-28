/**
 * Settings of the built-in browser (docs/browser.md).
 *
 * The browser is BrowserOS Neo, either the bundled `browser` container beside
 * the API (`local`) or one the operator runs on a machine of its own
 * (`remote`). Both offer the same two doors: `/mcp` runs an agent's script, and
 * the host API `/v1` serves the screen, takeovers, downloads and private typing.
 *
 * The bundled one answers `/mcp` on the private `browser` network and `/v1` on
 * a Unix socket, with a token the installer wrote to disk. A remote one answers
 * both under one HTTPS address with one bearer token, stored as an `sbox`
 * envelope that never leaves this module in clear except towards the browser.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { X509Certificate } from 'node:crypto';
import type { Env } from '../../env.js';
import type { Keyring } from '../../security/keyring.js';
import { decryptOrNull, encrypt } from '../../security/secret-box.js';
import { ApiError, ValidationError } from '../../http/errors.js';
import type { SettingsService } from '../settings.js';

/** Fleet switch, default off: a new installation has no browser and says nothing about one. */
export const BROWSER_ENABLED_FLAG = 'browser_enabled';
export const BROWSER_SOURCE_KEY = 'browser_source';
export const BROWSER_REMOTE_URL_KEY = 'browser_remote_url';
export const BROWSER_REMOTE_TOKEN_KEY = 'browser_remote_token';
export const BROWSER_REMOTE_CA_KEY = 'browser_remote_ca';

export type BrowserSource = 'local' | 'remote';

/** Where agents' files for upload lie, as the bundled container sees them (docker-compose.yml). */
export const CONTAINER_FILES_DIR = '/run/iris/files';

const LOCAL_URL = 'http://browser:9010';
const LOCAL_SOCKET = '/run/neo/host.sock';
/** Neo's MCP port answers only a loopback `Host`, against DNS rebinding. */
const LOCAL_HOST_HEADER = '127.0.0.1:9010';

export interface BrowserTarget {
  source: BrowserSource;
  /** Base address of `/mcp`. */
  mcpBase: string;
  mcpHeaders: Record<string, string>;
  /** Base address of `/v1`; ignored on the wire when `socketPath` is set. */
  hostBase: string;
  socketPath: string | null;
  token: string;
  ca: string | null;
}

export interface RemoteInput {
  url?: string | null;
  /** Absent keeps the stored token, `null` removes it. */
  token?: string | null;
  ca?: string | null;
}

export function browserUnavailable(message: string, reason: string): ApiError {
  return new ApiError(message, { status: 503, code: 'browser_unavailable', type: 'api_error', extra: { reason } });
}

/** An https address without credentials, query or fragment, and without a trailing slash. */
export function parseRemoteUrl(raw: string): string {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new ValidationError('The browser address is not a valid URL', { param: 'remote_url' });
  }
  if (url.protocol !== 'https:')
    throw new ValidationError('The browser address must start with https://, because it carries a token', { param: 'remote_url' });
  if (url.username || url.password || url.search || url.hash)
    throw new ValidationError('The browser address must not contain a user, a query or a fragment', { param: 'remote_url' });
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function parseCa(raw: string): string {
  const blocks = raw.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/g);
  if (!blocks?.length) throw new ValidationError('The CA certificate must be in PEM format', { param: 'remote_ca' });
  for (const block of blocks) {
    try {
      new X509Certificate(block);
    } catch {
      throw new ValidationError('The CA certificate cannot be read', { param: 'remote_ca' });
    }
  }
  return `${blocks.join('\n')}\n`;
}

/** Neo's own rule for a host token, checked here so a bad one is refused when it is entered. */
function parseToken(raw: string): string {
  const token = raw.trim();
  if (token.length < 32 || !/^[\x21-\x7e]+$/.test(token))
    throw new ValidationError('The token must be at least 32 characters long, without spaces', { param: 'remote_token' });
  return token;
}

export class BrowserConfig {
  constructor(
    private readonly settings: SettingsService,
    private readonly keyring: Keyring,
    private readonly env: Pick<Env, 'DATA_ROOT' | 'BROWSER_LOCAL_URL' | 'BROWSER_HOST_SOCKET'>,
  ) {}

  /** Files for the bundled container; it mounts this folder read-only at `CONTAINER_FILES_DIR`. */
  get filesDir(): string {
    return join(this.dir, 'files');
  }
  private get dir(): string {
    return join(this.env.DATA_ROOT ?? '/app/storage', 'browser');
  }

  enabled(): Promise<boolean> {
    return this.settings.getFlag(BROWSER_ENABLED_FLAG, false);
  }

  async source(): Promise<BrowserSource> {
    return (await this.settings.getRaw(BROWSER_SOURCE_KEY)) === 'remote' ? 'remote' : 'local';
  }

  /** What the console may see. The token is only ever reported as set or not. */
  async view() {
    const [enabled, source, url, token, ca] = await Promise.all([
      this.enabled(),
      this.source(),
      this.settings.getRaw(BROWSER_REMOTE_URL_KEY),
      this.settings.getRaw(BROWSER_REMOTE_TOKEN_KEY),
      this.settings.getRaw(BROWSER_REMOTE_CA_KEY),
    ]);
    return { enabled, source, remote_url: url || null, remote_token_set: Boolean(token), remote_ca_set: Boolean(ca) };
  }

  async setEnabled(enabled: boolean): Promise<void> {
    await this.settings.setFlag(BROWSER_ENABLED_FLAG, enabled, { publish: false });
  }

  async setSource(source: BrowserSource): Promise<void> {
    await this.settings.set(BROWSER_SOURCE_KEY, source, { publish: false });
  }

  async setRemote(input: RemoteInput): Promise<void> {
    // Validate everything first: a bad certificate must not leave a new address behind.
    const url = input.url ? parseRemoteUrl(input.url) : input.url;
    const token = input.token ? parseToken(input.token) : input.token;
    const ca = input.ca ? parseCa(input.ca) : input.ca;
    const previous = await this.settings.getRaw(BROWSER_REMOTE_URL_KEY);
    // The stored token belongs to the stored address: never send it to a new one unasked.
    if (url !== undefined && url !== previous && token === undefined && (await this.settings.getRaw(BROWSER_REMOTE_TOKEN_KEY)))
      throw new ValidationError('Enter the token again when you change the address', { param: 'remote_token' });
    const put = async (key: string, value: string | null | undefined) => {
      if (value === undefined) return;
      if (value === null || value === '') await this.settings.delete(key, { publish: false });
      else await this.settings.set(key, value, { publish: false });
    };
    await put(BROWSER_REMOTE_URL_KEY, url);
    await put(BROWSER_REMOTE_TOKEN_KEY, token ? encrypt(token, this.keyring) : token);
    await put(BROWSER_REMOTE_CA_KEY, ca);
  }

  /** The configured browser, or why there is none. */
  async target(): Promise<BrowserTarget> {
    if ((await this.source()) === 'remote') {
      const [url, envelope, ca] = await Promise.all([
        this.settings.getRaw(BROWSER_REMOTE_URL_KEY),
        this.settings.getRaw(BROWSER_REMOTE_TOKEN_KEY),
        this.settings.getRaw(BROWSER_REMOTE_CA_KEY),
      ]);
      if (!url || !envelope) throw browserUnavailable('The browser has no address or token yet. An operator enters both in the console under Browser.', 'not_configured');
      const token = decryptOrNull(envelope, this.keyring);
      if (!token) throw browserUnavailable('The stored browser token cannot be read. An operator enters it again in the console under Browser.', 'token_unreadable');
      return { source: 'remote', mcpBase: url, mcpHeaders: { authorization: `Bearer ${token}` }, hostBase: url, socketPath: null, token, ca: ca || null };
    }
    let token: string;
    try {
      token = (await readFile(join(this.dir, 'host-token'), 'utf8')).trim();
    } catch {
      throw browserUnavailable('The browser is not installed on this server. An operator runs `bin/install.sh browser on` there.', 'not_installed');
    }
    if (!token) throw browserUnavailable('The browser token on this server is empty. An operator runs `bin/install.sh browser on` again.', 'not_installed');
    return {
      source: 'local',
      mcpBase: (this.env.BROWSER_LOCAL_URL || LOCAL_URL).replace(/\/+$/, ''),
      mcpHeaders: { host: LOCAL_HOST_HEADER },
      hostBase: 'http://neo',
      socketPath: this.env.BROWSER_HOST_SOCKET || LOCAL_SOCKET,
      token,
      ca: null,
    };
  }
}
