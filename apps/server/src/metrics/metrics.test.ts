import { describe, expect, it } from 'vitest';
import { parsePrometheus } from './prometheus';
import { MetricsSampler } from './sampler';

const text = (req: number, err: number) => `# HELP x
cloudflared_tunnel_total_requests ${req}
cloudflared_tunnel_request_errors{a="1"} ${err}
cloudflared_tunnel_ha_connections 4
`;

describe('parsePrometheus', () => {
  it('parses and sums series', () => {
    const m = parsePrometheus('a{x="1"} 1\na{x="2"} 2\nb 3.5\n# c 9');
    expect(m.get('a')).toBe(3);
    expect(m.get('b')).toBe(3.5);
    expect(m.has('#')).toBe(false);
  });
});

describe('MetricsSampler', () => {
  it('computes deltas and handles counter resets', async () => {
    let now = 0;
    let body = text(100, 1);
    const s = new MetricsSampler(async () => body, () => now);
    await s.sample('t', [{ port: 1, egressIp: null }]);
    now = 60_000;
    body = text(160, 3);
    await s.sample('t', [{ port: 1, egressIp: null }]);
    now = 120_000;
    body = text(10, 0);
    await s.sample('t', [{ port: 1, egressIp: null }]);
    const snap = s.snapshot('t');
    expect(snap.points.map((p) => [p.requests, p.errors])).toEqual([[60, 2], [10, 0]]);
    expect(snap.haConnections).toBe(4);
  });
  it('keeps at most 60 points and survives fetch failure', async () => {
    let now = 0;
    const s = new MetricsSampler(async () => (now === 5 * 60_000 ? null : text(now / 1000, 0)), () => now);
    for (let i = 0; i < 70; i++) {
      await s.sample('t', [{ port: 1, egressIp: null }]);
      now += 60_000;
    }
    expect(s.snapshot('t').points.length).toBe(60);
  });
  it('sums the replicas, each with its own counter resets', async () => {
    let now = 0;
    const bodies: Record<number, string | null> = { 1: text(10, 0), 2: text(20, 1) };
    const s = new MetricsSampler(async (port) => bodies[port] ?? null, () => now);
    await s.sample('t', [{ port: 1, egressIp: '10.1.1.31' }, { port: 2, egressIp: '10.1.1.15' }]);
    now = 60_000;
    bodies[1] = text(15, 0);
    bodies[2] = text(3, 0); // replica 2 restarted
    await s.sample('t', [{ port: 1, egressIp: '10.1.1.31' }, { port: 2, egressIp: '10.1.1.15' }]);
    expect(s.snapshot('t')).toMatchObject({ points: [{ t: 60_000, requests: 8, errors: 0 }], haConnections: 8 });
    now = 120_000;
    bodies[2] = null; // replica 2 unreachable: only replica 1 counts
    bodies[1] = text(20, 0);
    await s.sample('t', [{ port: 1, egressIp: '10.1.1.31' }, { port: 2, egressIp: '10.1.1.15' }]);
    expect(s.snapshot('t').points.at(-1)).toEqual({ t: 120_000, requests: 5, errors: 0 });
    expect(s.snapshot('t').haConnections).toBe(4);
    bodies[1] = null;
    await s.sample('t', [{ port: 1, egressIp: '10.1.1.31' }, { port: 2, egressIp: '10.1.1.15' }]);
    expect(s.snapshot('t').haConnections).toBeNull();
  });
  it('keeps one series per egress IP', async () => {
    let now = 0;
    const bodies: Record<number, string> = { 1: text(10, 0), 2: text(20, 1) };
    const s = new MetricsSampler(async (port) => bodies[port] ?? null, () => now);
    const both = [{ port: 1, egressIp: '10.1.1.31' }, { port: 2, egressIp: '10.1.1.15' }];
    await s.sample('t', both);
    now = 60_000;
    bodies[1] = text(15, 0);
    bodies[2] = text(23, 2);
    await s.sample('t', both);
    expect(s.snapshot('t').links).toEqual([
      { egressIp: '10.1.1.31', points: [{ t: 60_000, requests: 5, errors: 0 }] },
      { egressIp: '10.1.1.15', points: [{ t: 60_000, requests: 3, errors: 1 }] },
    ]);
    now = 120_000;
    await s.sample('t', [both[0]!]);
    expect(s.snapshot('t').links.map((l) => l.egressIp)).toEqual(['10.1.1.31']);
  });
  it('has no per-link series without egress IPs', async () => {
    const s = new MetricsSampler(async () => text(1, 0));
    await s.sample('t', [{ port: 1, egressIp: null }]);
    await s.sample('t', [{ port: 1, egressIp: null }]);
    expect(s.snapshot('t').links).toEqual([]);
  });
  it('returns empty snapshot for unknown tunnel', () => {
    expect(new MetricsSampler(async () => null).snapshot('x')).toEqual({ points: [], haConnections: null, links: [] });
  });
});
