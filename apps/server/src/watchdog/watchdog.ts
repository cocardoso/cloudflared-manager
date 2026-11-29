import type { EventType } from '@tm/shared';
import type { EventRepo } from '../events/event-repo';
import type { ServiceBackend } from '../services/backend';
import { aggregateState, replicasOf } from '../tunnels/replicas';
import type { TunnelRepo } from '../tunnels/tunnel-repo';
import { MAX_RESTARTS, step, type WdAction } from './state-machine';

interface Deps {
  tunnels: TunnelRepo;
  backend: ServiceBackend;
  events: EventRepo;
  probeReady: (port: number) => Promise<boolean>;
  /** With an egress IP, tests that IP's own link. */
  probeInternet: (localAddress?: string) => Promise<boolean>;
  now?: () => number;
}

const EVENTS: Partial<Record<WdAction, [EventType, string]>> = {
  'event-degraded': ['watchdog-degraded', 'Tunnel unhealthy'],
  'event-recovered': ['watchdog-recovered', 'Tunnel recovered'],
  'event-failing': ['watchdog-failing', `Gave up after ${MAX_RESTARTS} restarts`],
  'event-no-connectivity': ['no-connectivity', 'No connectivity to Cloudflare; waiting'],
};

export class Watchdog {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  /** Replicas whose egress IP has no internet right now, to report each outage once. */
  private linkDown = new Set<string>();

  constructor(private d: Deps) {}

  private now() {
    return (this.d.now ?? Date.now)();
  }

  async tick() {
    if (this.running) return;
    this.running = true;
    try {
      this.d.events.prune();
      const internet = await this.d.probeInternet();
      for (const row of this.d.tunnels.list()) {
        if (!row.keepAlive || !this.d.backend.isInstalled(row.id)) continue;
        try {
          // The state is per tunnel: a replica that keeps failing with its link up stops restarts of the others until it recovers.
          const replicas = await Promise.all(replicasOf(row).map(async (r) => {
            const st = await this.d.backend.status(r.key);
            return { ...r, state: st.state, healthy: st.state === 'active' && (await this.d.probeReady(r.metricsPort)) };
          }));
          // 'inactive' means stopped on purpose; 'failed' means systemd gave up and is ours to handle.
          if (aggregateState(replicas.map((r) => r.state)) === 'inactive') continue;
          const sick = replicas.filter((r) => !r.healthy);
          // Restarting cannot bring a link back: a replica whose own egress IP is offline just waits for it.
          const down = new Set<string>();
          for (const r of sick) if (r.bindAddress && !(await this.d.probeInternet(r.bindAddress))) down.add(r.key);
          for (const r of replicas) {
            if (down.has(r.key) && !this.linkDown.has(r.key)) {
              this.d.events.add(row.id, 'no-connectivity', `No connectivity through ${r.bindAddress}; waiting`);
              this.linkDown.add(r.key);
            } else if (!down.has(r.key) && this.linkDown.delete(r.key)) {
              this.d.events.add(row.id, 'watchdog-recovered', `Link back through ${r.bindAddress}`);
            }
          }
          const restartable = sick.filter((r) => !down.has(r.key));
          const usable = replicas.length > down.size;
          const healthy = usable && !restartable.length;
          // Re-read after the awaits: a manual start/restart may have reset the state meanwhile.
          const cur = this.d.tunnels.get(row.id);
          if (!cur || !cur.keepAlive) continue;
          // Just (re)started by the user: still connecting is expected, not a failure.
          if (!healthy && cur.graceUntil && this.now() < cur.graceUntil) continue;
          const { next, actions } = step(
            { state: cur.watchdogState, degradedSince: cur.degradedSince, restartAttempts: cur.restartAttempts, nextRestartAt: cur.nextRestartAt },
            { now: this.now(), healthy, internet: internet && usable, toleranceMs: cur.toleranceMinutes * 60_000 },
          );
          this.d.tunnels.update(row.id, {
            watchdogState: next.state, degradedSince: next.degradedSince, restartAttempts: next.restartAttempts, nextRestartAt: next.nextRestartAt,
          });
          for (const a of actions) {
            if (a === 'restart') {
              // A replica removed by a concurrent settings change must not be brought back.
              const current = new Set(replicasOf(cur).map((r) => r.key));
              for (const r of restartable) if (current.has(r.key)) await this.d.backend.restart(r.key);
              const which = replicas.length > 1 ? ` (${restartable.map((r) => r.bindAddress).join(', ')})` : '';
              this.d.events.add(row.id, 'watchdog-restart', `Restart attempt ${next.restartAttempts}/${MAX_RESTARTS}${which}`);
            } else {
              const [type, message] = EVENTS[a]!;
              this.d.events.add(row.id, type, message);
            }
          }
        } catch (e) {
          this.d.events.add(row.id, 'watchdog-degraded', `Watchdog error: ${(e as Error).message}`);
        }
      }
    } finally {
      this.running = false;
    }
  }

  start(intervalMs = 30_000) {
    this.stop();
    this.timer = setInterval(() => void this.tick(), intervalMs);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }
}
