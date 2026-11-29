import type { MetricsPoint, MetricsSnapshot } from '@tm/shared';
import { parsePrometheus } from './prometheus';

const WINDOW = 60;

interface Series {
  last: Map<number, { req: number; err: number }>; points: MetricsPoint[]; ha: number | null;
  links: Map<number, { egressIp: string; points: MetricsPoint[] }>;
}

/** A replica's metrics port and the egress IP it is bound to, if any. */
export interface MetricsSource { port: number; egressIp: string | null }

const push = (points: MetricsPoint[], p: MetricsPoint) => {
  points.push(p);
  if (points.length > WINDOW) points.splice(0, points.length - WINDOW);
};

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

  async sample(id: string, sources: MetricsSource[]) {
    const s = this.series.get(id) ?? { last: new Map(), points: [], ha: null, links: new Map() };
    this.series.set(id, s);
    // Replicas removed since the last sample stop being drawn.
    for (const port of s.links.keys()) if (!sources.some((x) => x.port === port && x.egressIp)) s.links.delete(port);
    const texts = await Promise.all(sources.map((x) => this.fetchText(x.port)));
    const t = this.now();
    let ha: number | null = null;
    let total: MetricsPoint | null = null;
    texts.forEach((text, i) => {
      const { port, egressIp } = sources[i]!;
      if (!text) return;
      const m = parsePrometheus(text);
      const req = m.get('cloudflared_tunnel_total_requests') ?? 0;
      const err = m.get('cloudflared_tunnel_request_errors') ?? 0;
      ha = (ha ?? 0) + (m.get('cloudflared_tunnel_ha_connections') ?? 0);
      const last = s.last.get(port);
      s.last.set(port, { req, err });
      if (!last) return;
      // A counter going down means cloudflared restarted: the new value is the delta.
      const p = { t, requests: req >= last.req ? req - last.req : req, errors: err >= last.err ? err - last.err : err };
      total ??= { t, requests: 0, errors: 0 };
      total.requests += p.requests;
      total.errors += p.errors;
      if (egressIp) {
        const link = s.links.get(port) ?? { egressIp, points: [] };
        link.egressIp = egressIp;
        s.links.set(port, link);
        push(link.points, p);
      }
    });
    s.ha = ha;
    if (total) push(s.points, total);
  }

  snapshot(id: string): MetricsSnapshot {
    const s = this.series.get(id);
    return { points: s?.points ?? [], haConnections: s?.ha ?? null, links: [...(s?.links.values() ?? [])] };
  }

  forget(id: string) {
    this.series.delete(id);
  }
}
