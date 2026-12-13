import { type Host } from '../../db/schema.js';
import { insecureWindowActive } from '../insecure-window.js';

export function daemonAccess(
  host: Pick<Host, 'status' | 'secure' | 'insecureEnabledUntil'> &
    Partial<Pick<Host, 'insecureSessionRenewalBlocked'>>,
) {
  const allowed =
    host.status === 'active' &&
    (host.secure === 1 || (!host.insecureSessionRenewalBlocked && insecureWindowActive(host)));
  return {
    allowed,
    reason: allowed ? null : host.status !== 'active' ? 'host_access_blocked' : 'insecure_window_closed',
    secure: host.secure === 1,
    enabled_until: host.insecureEnabledUntil ? new Date(host.insecureEnabledUntil).toISOString() : null,
  };
}
