import type { LocalState } from '@tm/shared';
import type { TunnelRow } from './tunnel-repo';

/** One cloudflared process of a tunnel; `key` names its unit and env file. */
export interface Replica { key: string; bindAddress: string | null; metricsPort: number }

/** Without egress IPs a tunnel runs one replica through the default route, as before egress IPs existed. */
export function replicasOf(row: Pick<TunnelRow, 'id' | 'metricsPort' | 'egressIps'>): Replica[] {
  if (!row.egressIps.length) return [{ key: row.id, bindAddress: null, metricsPort: row.metricsPort }];
  // shortcut: port offset 1000·i collides past 1000 tunnels, store ports if that ever matters.
  return row.egressIps.map((ip, i) => ({ key: i ? `${row.id}-r${i}` : row.id, bindAddress: ip, metricsPort: row.metricsPort + 1000 * i }));
}

const PRIORITY: LocalState[] = ['failed', 'not-installed', 'activating', 'inactive', 'active'];

/** The tunnel's state is its replicas' most significant one. */
export const aggregateState = (states: LocalState[]): LocalState => PRIORITY.find((p) => states.includes(p)) ?? 'inactive';
