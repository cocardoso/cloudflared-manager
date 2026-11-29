import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase } from '../db/database';
import { EventRepo } from '../events/event-repo';
import { FakeBackend } from '../services/fake-backend';
import { TunnelRepo } from '../tunnels/tunnel-repo';
import { Watchdog } from './watchdog';

const ID = '6ff42ae2-765d-4adf-8112-31c55c1551ef';

async function setup() {
  let now = 0;
  let ready: boolean | ((port: number) => boolean) = true;
  let internet = true;
  const linkDown = new Set<string>();
  const db = openDatabase(':memory:');
  const tunnels = new TunnelRepo(db);
  const events = new EventRepo(db, () => now);
  const backend = new FakeBackend(mkdtempSync(join(tmpdir(), 'tm-')));
  tunnels.insert(ID, 20241, 'a'.repeat(32));
  await backend.install(ID, { token: 't', metricsPort: 20241, logLevel: 'info', protocol: 'auto', edgeBindAddress: null });
  await backend.start(ID);
  const wd = new Watchdog({ tunnels, backend, events, probeReady: async (port) => (typeof ready === 'function' ? ready(port) : ready), probeInternet: async (ip?: string) => internet && !(ip && linkDown.has(ip)), now: () => now });
  const set = (o: { now?: number; ready?: boolean | ((port: number) => boolean); internet?: boolean }) => {
    now = o.now ?? now;
    ready = o.ready ?? ready;
    internet = o.internet ?? internet;
  };
  return { wd, tunnels, backend, events, set, linkDown };
}

describe('Watchdog.tick', () => {
  it('restarts unhealthy tunnel after tolerance and records events', async () => {
    const e = await setup();
    e.set({ ready: false });
    await e.wd.tick();
    e.set({ now: 120_000 });
    await e.wd.tick();
    expect(e.backend.calls).toContain(`restart ${ID}`);
    expect(e.tunnels.get(ID)!.watchdogState).toBe('restarting');
    expect(e.events.list({ tunnelId: ID }).map((x) => x.type)).toEqual(['watchdog-restart', 'watchdog-degraded']);
  });
  it('gives a tunnel just started by the user time to connect', async () => {
    const e = await setup();
    e.set({ now: 1_000_000, ready: false });
    e.tunnels.update(ID, { graceUntil: 1_060_000 });
    await e.wd.tick();
    expect(e.tunnels.get(ID)!.watchdogState).toBe('healthy');
    expect(e.events.list({ tunnelId: ID })).toEqual([]);
    // Still not ready once the grace period is over: the usual path applies.
    e.set({ now: 1_060_001 });
    await e.wd.tick();
    expect(e.tunnels.get(ID)!.watchdogState).toBe('degraded');
  });
  it('treats a failed unit as unhealthy', async () => {
    const e = await setup();
    e.backend.setState(ID, 'failed');
    await e.wd.tick();
    expect(e.tunnels.get(ID)!.watchdogState).toBe('degraded');
  });
  it('skips tunnels stopped by the user', async () => {
    const e = await setup();
    await e.backend.stop(ID);
    e.set({ ready: false });
    await e.wd.tick();
    expect(e.tunnels.get(ID)!.watchdogState).toBe('healthy');
  });
  it('skips when keepAlive disabled', async () => {
    const e = await setup();
    e.tunnels.update(ID, { keepAlive: false });
    e.set({ ready: false });
    await e.wd.tick();
    e.set({ now: 1e7 });
    await e.wd.tick();
    expect(e.backend.calls).not.toContain(`restart ${ID}`);
  });
  it('never restarts while offline', async () => {
    const e = await setup();
    e.set({ ready: false, internet: false });
    for (let t = 0; t < 3_600_000; t += 30_000) {
      e.set({ now: t });
      await e.wd.tick();
    }
    expect(e.backend.calls).not.toContain(`restart ${ID}`);
    expect(e.events.list({ tunnelId: ID }).map((x) => x.type)).toEqual(['no-connectivity']);
  });
  it('does not undo a manual reset that happens during a tick', async () => {
    const e = await setup();
    e.tunnels.update(ID, { watchdogState: 'restarting', restartAttempts: 2, degradedSince: 0, nextRestartAt: 0 });
    // The user clicks Restart while the watchdog is probing this tunnel.
    const wd = new Watchdog({
      tunnels: e.tunnels, backend: e.backend, events: e.events, probeInternet: async () => true, now: () => 1_000,
      probeReady: async () => {
        e.tunnels.update(ID, { watchdogState: 'healthy', restartAttempts: 0, degradedSince: null, nextRestartAt: null });
        return false;
      },
    });
    await wd.tick();
    expect(e.backend.calls).not.toContain(`restart ${ID}`);
    expect(e.tunnels.get(ID)).toMatchObject({ watchdogState: 'degraded', restartAttempts: 0 });
  });
  it('prunes events older than 30 days', async () => {
    const e = await setup();
    e.events.add(ID, 'started', 'old');
    e.set({ now: 31 * 24 * 3600e3 });
    await e.wd.tick();
    expect(e.events.list({ tunnelId: ID }).find((x) => x.message === 'old')).toBeUndefined();
  });
});

describe('Watchdog with replicas', () => {
  async function withReplicas() {
    const e = await setup();
    e.tunnels.update(ID, { egressIps: ['10.1.1.31', '10.1.1.15'] });
    await e.backend.install(`${ID}-r1`, { token: 't', metricsPort: 21241, logLevel: 'info', protocol: 'auto', edgeBindAddress: '10.1.1.15' });
    await e.backend.start(`${ID}-r1`);
    e.backend.calls.length = 0;
    return e;
  }

  it('restarts only the replica that is not ready', async () => {
    const e = await withReplicas();
    e.set({ ready: (port) => port !== 21241 });
    await e.wd.tick();
    e.set({ now: 120_000 });
    await e.wd.tick();
    expect(e.backend.calls).toEqual([`restart ${ID}-r1`]);
    expect(e.events.list({ tunnelId: ID }).find((x) => x.type === 'watchdog-restart')!.message).toContain('10.1.1.15');
  });
  it('does not restart a replica removed while it was being checked', async () => {
    const e = await withReplicas();
    e.set({ ready: (port) => port !== 21241 });
    await e.wd.tick();
    e.set({
      now: 120_000,
      ready: (port) => {
        if (port === 21241) e.tunnels.update(ID, { egressIps: ['10.1.1.31'] });
        return port !== 21241;
      },
    });
    await e.wd.tick();
    expect(e.backend.calls).not.toContain(`restart ${ID}-r1`);
  });
  it('waits instead of restarting a replica whose own link is down', async () => {
    const e = await withReplicas();
    e.linkDown.add('10.1.1.15');
    e.set({ ready: (port) => port !== 21241 });
    await e.wd.tick();
    e.set({ now: 600_000 });
    await e.wd.tick();
    expect(e.backend.calls).toEqual([]);
    expect(e.tunnels.get(ID)!.watchdogState).toBe('healthy');
    const msgs = e.events.list({ tunnelId: ID }).map((x) => [x.type, x.message]);
    expect(msgs).toEqual([['link-down', 'No connectivity through 10.1.1.15; waiting']]);
  });
  it('restarts that replica again once its link is back', async () => {
    const e = await withReplicas();
    e.linkDown.add('10.1.1.15');
    e.set({ ready: (port) => port !== 21241 });
    await e.wd.tick();
    e.linkDown.clear();
    await e.wd.tick();
    e.set({ now: 120_000 });
    await e.wd.tick();
    expect(e.backend.calls).toEqual([`restart ${ID}-r1`]);
    expect(e.events.list({ tunnelId: ID }).map((x) => [x.type, x.message])).toContainEqual(['link-up', 'Link back through 10.1.1.15']);
  });
  it('treats every link down as no connectivity', async () => {
    const e = await withReplicas();
    e.linkDown.add('10.1.1.15');
    e.linkDown.add('10.1.1.31');
    e.set({ ready: false });
    await e.wd.tick();
    e.set({ now: 600_000 });
    await e.wd.tick();
    expect(e.backend.calls).toEqual([]);
    expect(e.tunnels.get(ID)!.watchdogState).toBe('degraded');
  });
  it('leaves a tunnel the user stopped alone', async () => {
    const e = await withReplicas();
    await e.backend.stop(ID);
    await e.backend.stop(`${ID}-r1`);
    e.backend.calls.length = 0;
    e.set({ ready: false });
    await e.wd.tick();
    e.set({ now: 120_000 });
    await e.wd.tick();
    expect(e.backend.calls).toEqual([]);
    expect(e.events.list({ tunnelId: ID })).toEqual([]);
  });
});
