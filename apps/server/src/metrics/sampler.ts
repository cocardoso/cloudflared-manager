import type { MetricsPoint, MetricsSnapshot } from '@tm/shared';
import { parsePrometheus } from './prometheus';

const WINDOW = 60;

interface Series { last: Map<number, { req: number; err: number }>; points: MetricsPoint[]; ha: number | null }

export const fetchMetricsText = async (port: number) => {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/metrics`, { signal: AbortSignal.timeout(3000) });
    return r.ok ? r.text() : null;
  } catch {
    return null;
  }
};

/** Keeps an in-memory, per-minute window of request/error deltas per tunnel, summed over its replicas' metrics ports. */
export class MetricsSampler {
  private series = new Map<string, Series>();

  constructor(
    private fetchText: (port: number) => Promise<string | null> = fetchMetricsText,
    private now: () => number = Date.now,
  ) {}

  async sample(id: string, ports: number[]) {
    const s = this.series.get(id) ?? { last: new Map(), points: [], ha: null };
    this.series.set(id, s);
    const texts = await Promise.all(ports.map((p) => this.fetchText(p)));
    let ha: number | null = null;
    let point: MetricsPoint | null = null;
    texts.forEach((text, i) => {
      if (!text) return;
      const m = parsePrometheus(text);
      const req = m.get('cloudflared_tunnel_total_requests') ?? 0;
      const err = m.get('cloudflared_tunnel_request_errors') ?? 0;
      ha = (ha ?? 0) + (m.get('cloudflared_tunnel_ha_connections') ?? 0);
      const last = s.last.get(ports[i]!);
      if (last) {
        point ??= { t: this.now(), requests: 0, errors: 0 };
        // A counter going down means cloudflared restarted: the new value is the delta.
        point.requests += req >= last.req ? req - last.req : req;
        point.errors += err >= last.err ? err - last.err : err;
      }
      s.last.set(ports[i]!, { req, err });
    });
    s.ha = ha;
    if (point) {
      s.points.push(point);
      if (s.points.length > WINDOW) s.points.splice(0, s.points.length - WINDOW);
    }
  }

  snapshot(id: string): MetricsSnapshot {
    const s = this.series.get(id);
    return { points: s?.points ?? [], haConnections: s?.ha ?? null };
  }

  forget(id: string) {
    this.series.delete(id);
  }
}
