import net from 'node:net';
import type { Engine } from '../util/engine.js';
import { ENGINE_CLAUDE, ENGINE_CODEX, ENGINE_GROK, ENGINE_KIMI, ENGINE_COMMANDS, ENGINE_LABELS } from '../util/engine.js';
import { PRODUCT_NAME } from '../util/product.js';
import { ARGUMENT_GUARD, installerBody, installerWordmarkRgb, launcherBody } from './wrapper-installer-assets.js';

export function buildWrapperV2InstallerScript(opts: {
  fqdn: string;
  apiKey: string;
  baseUrl: string;
  engine: Engine;
  allowInsecure?: boolean;
  peerEngines?: Engine[];
  /**
   * Set when the address that claimed this installer is refused by the host's
   * IP binding. Only the claimant's own address is embedded, never the bound
   * ones; without it the script is unchanged.
   */
  ipBindingRefusal?: { seenIp: string; family: 'ipv4' | 'ipv6' } | null;
}): string {
  if (!opts.apiKey) throw new Error('Installer host API key missing');
  if (!opts.fqdn) throw new Error('Installer host FQDN missing');
  const refusal = opts.ipBindingRefusal && net.isIP(opts.ipBindingRefusal.seenIp) ? opts.ipBindingRefusal : null;
  const notice = refusal !== null;

  const name = binaryName(opts.engine);
  const peers = (opts.peerEngines ?? []).filter((e) => e !== opts.engine);
  const requestedEngines = [...new Set<Engine>([opts.engine, ...peers])];
  const needsClaude = requestedEngines.includes(ENGINE_CLAUDE);
  const hasCodex = requestedEngines.includes(ENGINE_CODEX);
  const installLabel = requestedEngines
    .map((engine) => ENGINE_LABELS[engine])
    .join(' + ');
  const defaultCurlInsecure = opts.allowInsecure ? '1' : '0';

  return `#!/bin/sh
# ${PRODUCT_NAME} wrapper-v2 installer for ${name}.
# Generated for host ${commentValue(opts.fqdn)}.
set -eu

${ARGUMENT_GUARD}

BASE_URL=${shellQuote(opts.baseUrl.replace(/\/+$/, ''))}
HOST_API_KEY=${shellQuote(opts.apiKey)}
NAME=${shellQuote(name)}
HOST_LABEL=${shellQuote(opts.fqdn)}
INSTALL_LABEL=${shellQuote(installLabel)}
PFSENSE_CODEX_ONLY=${requestedEngines.length === 1 && hasCodex ? '1' : '0'}
NEEDS_CLAUDE=${needsClaude ? '1' : '0'}
HAS_CODEX=${hasCodex ? '1' : '0'}
HAS_CLAUDE=${needsClaude ? '1' : '0'}
HAS_GROK=${requestedEngines.includes(ENGINE_GROK) ? '1' : '0'}
HAS_KIMI=${requestedEngines.includes(ENGINE_KIMI) ? '1' : '0'}
UI_WORDMARK_RGB=${shellQuote(installerWordmarkRgb(requestedEngines))}
CODEX_INSTALL_CURL_INSECURE=\${CODEX_INSTALL_CURL_INSECURE:-${defaultCurlInsecure}}

BIN_DIR=\${BIN_DIR:-/usr/local/bin}
${refusal ? ipBindingNoticeFunction(refusal) : ''}
${installerBody(notice)}`;
}

/**
 * The warning a host gets when the address that claimed its installer is
 * refused by its IP binding: after the header, so it is seen before setup
 * starts, and again under the final result. It names the address the server
 * saw (the host may sit behind NAT or a floating cluster address and cannot
 * see it itself) and both console remedies, as the wrapper's ip_mismatch
 * panel does.
 */
function ipBindingNoticeFunction(refusal: { seenIp: string; family: 'ipv4' | 'ipv6' }): string {
  return `IP_BINDING_SEEN_IP=${shellQuote(refusal.seenIp)}
IP_BINDING_SEEN_FAMILY=${refusal.family === 'ipv4' ? 'IPv4' : 'IPv6'}

# Called after the header and again with the final result.
# shellcheck disable=SC2329
ip_binding_notice() {
  ui_warn "cxx" "IP binding" "${PRODUCT_NAME} saw this installer claimed from $IP_BINDING_SEEN_IP ($IP_BINDING_SEEN_FAMILY), which is not the address bound to this host's registration." "this host's IP binding refused $IP_BINDING_SEEN_IP when this installer was claimed"
  ui_hint "This host's requests stay refused (401 ip_mismatch) until an operator changes its binding in ${PRODUCT_NAME} under Hosts, host $HOST_LABEL:"
  ui_hint "If the host moved, use Release IP binding; the next request binds the new address."
  ui_hint "If its source address changes by design (floating cluster address, NAT pool), allow roaming IPs (Allow IP changes) instead."
}
`;
}

/**
 * What `GET /install/:token` serves: a launcher that carries no credential
 * and consumes nothing. It runs the installer preflight locally and only then
 * claims the single-use installer with `POST <installUrl>`, which emits the
 * full script (host API key included). A missing prerequisite therefore
 * leaves the token usable for a plain re-run of the same command.
 */
export function buildInstallerLauncherScript(opts: {
  fqdn: string;
  engine: Engine;
  installUrl: string;
  enginesList?: Engine[];
  allowInsecure?: boolean;
}): string {
  return `#!/bin/sh
# ${PRODUCT_NAME} installer launcher for ${binaryName(opts.engine)}.
# Generated for host ${commentValue(opts.fqdn)}.
# Carries no credentials: it checks prerequisites, then claims the single-use
# installer with a POST and runs it. A failed check leaves the installer unused.
set -eu

${ARGUMENT_GUARD}

INSTALL_URL=${shellQuote(opts.installUrl)}
PFSENSE_CODEX_ONLY=${opts.engine === ENGINE_CODEX && (opts.enginesList ?? []).every((e) => e === ENGINE_CODEX) ? '1' : '0'}
HAS_CLAUDE=${opts.engine === ENGINE_CLAUDE || (opts.enginesList ?? []).includes(ENGINE_CLAUDE) ? '1' : '0'}
NAME=${shellQuote(binaryName(opts.engine))}
CODEX_INSTALL_CURL_INSECURE=\${CODEX_INSTALL_CURL_INSECURE:-${opts.allowInsecure ? '1' : '0'}}
${launcherBody()}`;
}

function binaryName(engine: Engine): string {
  return ENGINE_COMMANDS[engine];
}

function shellQuote(value: string): string {
  return `'${value.replace(/'/g, "'\\''")}'`;
}

function commentValue(value: string): string {
  return value.replace(/[\r\n]/g, ' ').trim();
}
