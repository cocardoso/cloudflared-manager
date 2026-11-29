import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FAKE_ACCOUNT, SECOND_ACCOUNT, SECOND_ZONE } from '../../test/fake-cloudflare';
import { makeTunnelEnv } from '../../test/helpers';

let env: Awaited<ReturnType<typeof makeTunnelEnv>>;
beforeEach(async () => {
  env = await makeTunnelEnv();
});
afterEach(() => env.cf.close());

const zone1 = () => env.cf.state.zones[0]!.id;
const zone2 = () => env.cf.state.zones[1]!.id;
const route = (hostname: string, path?: string) => ({ hostname, service: 'http://10.0.0.5:8080', ...(path ? { path } : {}) });
const upd = (version: number, routes: ReturnType<typeof route>[], extra: { overwriteDns?: string[]; keepDns?: string[] } = {}) =>
  ({ version, routes, overwriteDns: extra.overwriteDns ?? [], keepDns: extra.keepDns ?? [] });

describe('create / list', () => {
  it('creates remote tunnel, installs and starts unit', async () => {
    const t = await env.service.create('home');
    expect(t.managedHere).toBe(true);
    expect(t.settings?.metricsPort).toBe(20241);
    expect(env.backend.calls).toEqual([`install ${t.id}`, `start ${t.id}`]);
    expect(env.cf.state.tunnels.get(t.id)!.tunnel.config_src).toBe('cloudflare');
    const second = await env.service.create('lab');
    expect(second.settings?.metricsPort).toBe(20242);
    expect((await env.service.list()).tunnels.map((x) => x.name)).toEqual(['home', 'lab']);
  });
  it('lists unmanaged remote tunnels with managedHere=false', async () => {
    const t = await env.api.createTunnel('elsewhere');
    const [s] = (await env.service.list()).tunnels;
    expect(s).toMatchObject({ id: t.id, managedHere: false, local: 'not-installed', settings: null, watchdog: 'disabled' });
  });
  it('lists tunnels deleted in the dashboard as ghosts', async () => {
    const t = await env.service.create('home');
    env.cf.state.tunnels.get(t.id)!.tunnel.deleted_at = 'x';
    const [s] = (await env.service.list()).tunnels;
    expect(s).toMatchObject({ id: t.id, edgeStatus: 'down', name: '(deleted in Cloudflare)' });
  });
});

describe('deleted tunnels', () => {
  it('treats a tunnel deleted in Cloudflare as not found', async () => {
    const t = await env.api.createTunnel('gone');
    await env.api.deleteTunnel(t.id);
    await expect(env.service.get(t.id)).rejects.toMatchObject({ code: 'TUNNEL_NOT_FOUND', status: 404 });
    await expect(env.service.adopt(t.id)).rejects.toMatchObject({ code: 'TUNNEL_NOT_FOUND' });
  });
});

describe('adopt', () => {
  it('installs existing remote tunnel', async () => {
    const t = await env.api.createTunnel('elsewhere');
    const s = await env.service.adopt(t.id);
    expect(s.managedHere).toBe(true);
    expect(env.backend.calls).toContain(`start ${t.id}`);
  });
  it('refuses local-config tunnels', async () => {
    const id = (await env.api.createTunnel('x')).id;
    env.cf.state.tunnels.get(id)!.tunnel.config_src = 'local';
    await expect(env.service.adopt(id)).rejects.toMatchObject({ code: 'TUNNEL_NOT_REMOTE' });
  });
});

describe('updateRoutes', () => {
  it('adds routes across two zones and creates CNAMEs', async () => {
    const t = await env.service.create('home');
    const d = await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com'), route('git.other.dev')]));
    expect(d.routes).toHaveLength(2);
    expect(d.configVersion).toBe(1);
    expect(env.cf.state.tunnels.get(t.id)!.config.ingress.at(-1)).toEqual({ service: 'http_status:404' });
    expect(env.cf.state.dns.get(zone1())![0]).toMatchObject({ name: 'ha.example.com', content: `${t.id}.cfargotunnel.com`, proxied: true });
    expect(env.cf.state.dns.get(zone2())![0]!.name).toBe('git.other.dev');
    expect(env.dns.byTunnel(t.id)).toHaveLength(2);
  });
  it('rejects stale version', async () => {
    const t = await env.service.create('home');
    await env.api.putConfig(t.id, { ingress: [{ service: 'http_status:404' }] });
    await expect(env.service.updateRoutes(t.id, upd(0, []))).rejects.toMatchObject({ code: 'CONFIG_VERSION_CONFLICT', status: 409 });
  });
  it('rejects hostname outside account zones before writing', async () => {
    const t = await env.service.create('home');
    await expect(env.service.updateRoutes(t.id, upd(0, [route('a.notmine.io')])))
      .rejects.toMatchObject({ code: 'ZONE_NOT_FOUND', details: { hostnames: ['a.notmine.io'] } });
    expect(env.cf.state.tunnels.get(t.id)!.version).toBe(0);
  });
  it('reports DNS conflict without writing, then overwrites when asked', async () => {
    const t = await env.service.create('home');
    env.cf.state.dns.get(zone1())!.push({ id: 'r1', name: 'ha.example.com', type: 'A', content: '1.2.3.4', proxied: false });
    await expect(env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')])))
      .rejects.toMatchObject({ code: 'DNS_CONFLICT', details: { hostnames: ['ha.example.com'] } });
    expect(env.cf.state.tunnels.get(t.id)!.version).toBe(0);
    await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')], { overwriteDns: ['ha.example.com'] }));
    const rec = env.cf.state.dns.get(zone1())!.find((r) => r.name === 'ha.example.com')!;
    expect(rec).toMatchObject({ type: 'CNAME', content: `${t.id}.cfargotunnel.com` });
  });
  it('saves a hostname with the minimum of Cloudflare calls and no re-read afterwards', async () => {
    const t = await env.service.create('home');
    await env.accounts.list();
    env.cf.state.requests.length = 0;
    const d = await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    expect(d).toMatchObject({ configVersion: 1, routeCount: 1, routes: [{ hostname: 'ha.example.com' }], account: { name: 'Home Lab' } });
    const calls = env.cf.state.requests.map((r) => r.replace(t.id, ':id').replace(zone1(), ':zone'));
    expect(calls.sort()).toEqual([
      'GET /accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/cfd_tunnel/:id',
      'GET /accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/cfd_tunnel/:id/configurations',
      'GET /zones/:zone/dns_records',
      'POST /zones/:zone/dns_records',
      'PUT /accounts/aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/cfd_tunnel/:id/configurations',
    ].sort());
  });
  it('reuses CNAME already pointing to this tunnel', async () => {
    const t = await env.service.create('home');
    env.cf.state.dns.get(zone1())!.push({ id: 'r9', name: 'ha.example.com', type: 'CNAME', content: `${t.id}.cfargotunnel.com`, proxied: true });
    await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    expect(env.cf.state.dns.get(zone1())).toHaveLength(1);
    expect(env.dns.byHostname('ha.example.com')?.recordId).toBe('r9');
  });
  it('rolls back ingress when DNS creation fails', async () => {
    const t = await env.service.create('home');
    env.cf.state.failNext(new RegExp(`${zone2()}/dns_records$`), 500, [{ code: 1000, message: 'boom' }], 'POST');
    await expect(env.service.updateRoutes(t.id, upd(0, [route('ha.example.com'), route('git.other.dev')]))).rejects.toBeTruthy();
    expect(env.cf.state.tunnels.get(t.id)!.config.ingress).toEqual([{ service: 'http_status:404' }]);
    expect(env.cf.state.dns.get(zone1())).toHaveLength(0);
    expect(env.cf.state.dns.get(zone2())).toHaveLength(0);
    expect(env.dns.byTunnel(t.id)).toHaveLength(0);
  });
  it('removes CNAME only when no rule uses the host anymore', async () => {
    const t = await env.service.create('home');
    let d = await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com', '^/api'), route('ha.example.com')]));
    d = await env.service.updateRoutes(t.id, upd(d.configVersion, [route('ha.example.com')]));
    expect(env.cf.state.dns.get(zone1())).toHaveLength(1);
    await env.service.updateRoutes(t.id, upd(d.configVersion, []));
    expect(env.cf.state.dns.get(zone1())).toHaveLength(0);
    expect(env.dns.byTunnel(t.id)).toHaveLength(0);
  });
  it('keeps DNS when listed in keepDns', async () => {
    const t = await env.service.create('home');
    const d = await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    await env.service.updateRoutes(t.id, upd(d.configVersion, [], { keepDns: ['ha.example.com'] }));
    expect(env.cf.state.dns.get(zone1())).toHaveLength(1);
  });
  it('never deletes DNS records it did not create', async () => {
    const t = await env.service.create('home');
    env.cf.state.dns.get(zone1())!.push({ id: 'r9', name: 'ha.example.com', type: 'CNAME', content: `${t.id}.cfargotunnel.com`, proxied: true });
    await env.api.putConfig(t.id, { ingress: [{ hostname: 'ha.example.com', service: 'http://x:1' }, { service: 'http_status:404' }] });
    await env.service.updateRoutes(t.id, upd(1, []));
    expect(env.cf.state.dns.get(zone1())).toHaveLength(1);
  });
});

describe('DNS safety', () => {
  it('keeps tracking a CNAME whose deletion failed with a server error', async () => {
    const t = await env.service.create('home');
    const d = await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    env.cf.state.failNext(/dns_records\/[^/]+$/, 500, [{ code: 1000, message: 'boom' }], 'DELETE');
    await env.service.updateRoutes(t.id, upd(d.configVersion, []));
    expect(env.dns.byTunnel(t.id)).toHaveLength(1);
    expect(env.events.list({ tunnelId: t.id })[0]!.message).toContain('failed to remove DNS for ha.example.com');
  });
  it('aborts tunnel deletion when a CNAME cannot be removed, so it can be retried', async () => {
    const t = await env.service.create('home');
    await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    env.cf.state.failNext(/dns_records\/[^/]+$/, 500, [{ code: 1000, message: 'boom' }], 'DELETE');
    await expect(env.service.delete(t.id)).rejects.toMatchObject({ code: 'CF_API_ERROR' });
    expect(env.cf.state.tunnels.get(t.id)!.tunnel.deleted_at).toBeNull();
    expect(env.dns.byTunnel(t.id)).toHaveLength(1);
    await env.service.delete(t.id);
    expect(env.cf.state.dns.get(zone1())).toHaveLength(0);
  });
  it('never overwrites non-address records such as TXT', async () => {
    const t = await env.service.create('home');
    env.cf.state.dns.get(zone1())!.push({ id: 'txt1', name: 'ha.example.com', type: 'TXT', content: 'verify=123', proxied: false });
    await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')], { overwriteDns: ['ha.example.com'] })).catch(() => undefined);
    expect(env.cf.state.dns.get(zone1())!.find((r) => r.id === 'txt1')).toMatchObject({ type: 'TXT', content: 'verify=123' });
  });
});

describe('delete', () => {
  it('removes unit, managed DNS and remote tunnel even with active connections', async () => {
    const t = await env.service.create('home');
    await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    env.cf.state.tunnels.get(t.id)!.tunnel.connections = [
      { colo_name: 'gru01', opened_at: '', origin_ip: '', client_version: '', is_pending_reconnect: false },
    ];
    await env.service.delete(t.id);
    expect(env.backend.calls).toContain(`uninstall ${t.id}`);
    expect(env.cf.state.dns.get(zone1())).toHaveLength(0);
    expect(env.cf.state.tunnels.get(t.id)!.tunnel.deleted_at).not.toBeNull();
    expect(env.tunnels.get(t.id)).toBeNull();
  });
  it('names the deletion event even when older events were pruned', async () => {
    const t = await env.service.create('home');
    env.db.prepare('delete from events').run();
    await env.service.delete(t.id);
    expect(env.events.list({ tunnelId: t.id, limit: 1 })[0]).toMatchObject({ type: 'deleted', tunnelName: 'home' });
  });
  it('keeps the tunnel name on its deletion event', async () => {
    const t = await env.service.create('home');
    await env.service.delete(t.id);
    expect(env.events.list({ tunnelId: t.id, limit: 1 })[0]).toMatchObject({ type: 'deleted', tunnelName: 'home' });
  });
  it('is idempotent when parts are already gone', async () => {
    const t = await env.service.create('home');
    await env.service.updateRoutes(t.id, upd(0, [route('ha.example.com')]));
    env.cf.state.dns.get(zone1())!.length = 0;
    env.cf.state.tunnels.get(t.id)!.tunnel.deleted_at = 'x';
    await expect(env.service.delete(t.id)).resolves.toBeUndefined();
    expect(env.dns.byTunnel(t.id)).toHaveLength(0);
    expect(env.tunnels.get(t.id)).toBeNull();
  });
});

describe('update settings', () => {
  it('renames remotely and rewrites env + restarts when logLevel changes on active tunnel', async () => {
    const t = await env.service.create('home');
    const s = await env.service.update(t.id, { name: 'house', logLevel: 'debug', keepAlive: false });
    expect(s.name).toBe('house');
    expect(s.settings).toMatchObject({ logLevel: 'debug', keepAlive: false });
    expect(s.watchdog).toBe('disabled');
    expect(env.backend.calls.slice(-2)).toEqual([`updateEnv ${t.id}`, `restart ${t.id}`]);
  });
  it('rejects settings for tunnels not managed here', async () => {
    const t = await env.api.createTunnel('elsewhere');
    await expect(env.service.update(t.id, { keepAlive: false })).rejects.toMatchObject({ code: 'TUNNEL_NOT_MANAGED' });
    await expect(env.service.start(t.id)).rejects.toMatchObject({ code: 'TUNNEL_NOT_MANAGED' });
  });
  it('restarts a tunnel still connecting when its protocol changes', async () => {
    const t = await env.service.create('home');
    env.backend.setState(t.id, 'activating');
    await env.service.update(t.id, { protocol: 'http2' });
    expect(env.backend.calls).toContain(`restart ${t.id}`);
  });
  it('gives the watchdog a grace period after a manual start, restart or settings change', async () => {
    const t = await env.service.create('home');
    const graced = () => (env.tunnels.get(t.id)!.graceUntil ?? 0) - Date.now();
    expect(graced()).toBeGreaterThan(50_000);
    env.tunnels.update(t.id, { graceUntil: null });
    await env.service.restart(t.id);
    expect(graced()).toBeGreaterThan(50_000);
    env.tunnels.update(t.id, { graceUntil: null });
    await env.service.start(t.id);
    expect(graced()).toBeGreaterThan(50_000);
    env.tunnels.update(t.id, { graceUntil: null });
    await env.service.update(t.id, { protocol: 'http2' });
    expect(graced()).toBeGreaterThan(50_000);
  });
  it('start resets a failing watchdog', async () => {
    const t = await env.service.create('home');
    env.tunnels.update(t.id, { watchdogState: 'failing', restartAttempts: 5 });
    await env.service.start(t.id);
    expect(env.tunnels.get(t.id)).toMatchObject({ watchdogState: 'healthy', restartAttempts: 0 });
  });
});

describe('several accounts', () => {
  let multi: Awaited<ReturnType<typeof makeTunnelEnv>>;
  beforeEach(async () => {
    multi = await makeTunnelEnv({ second: true });
  });
  afterEach(() => multi.cf.close());
  const home = { id: FAKE_ACCOUNT.id, name: 'Home Lab' };
  const second = { id: SECOND_ACCOUNT.id, name: 'Second Org' };

  it('creates each tunnel in the chosen account and lists them all', async () => {
    const a = await multi.service.create('a', FAKE_ACCOUNT.id);
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    expect(b.account).toEqual(second);
    expect(multi.cf.state.tunnels.get(b.id)!.accountId).toBe(SECOND_ACCOUNT.id);
    expect(multi.tunnels.get(b.id)!.accountId).toBe(SECOND_ACCOUNT.id);
    expect(multi.used).toEqual([FAKE_ACCOUNT.id, SECOND_ACCOUNT.id]);
    const list = await multi.service.list();
    expect(list.unavailableAccounts).toEqual([]);
    expect(list.tunnels.map((t) => [t.name, t.account])).toEqual([['a', home], ['b', second]]);
    expect(a.account).toEqual(home);
  });
  it('requires an account when the token reaches several, and uses the only one otherwise', async () => {
    await expect(multi.service.create('x')).rejects.toMatchObject({ code: 'ACCOUNT_SELECTION_REQUIRED', status: 400 });
    await expect(multi.service.create('x', 'c'.repeat(32))).rejects.toMatchObject({ code: 'ACCOUNT_NOT_FOUND' });
    expect((await env.service.create('solo')).account).toEqual(home);
  });
  it('keeps listing the other accounts when one fails', async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    await multi.service.create('a', FAKE_ACCOUNT.id);
    multi.cf.state.failNext(new RegExp(`/accounts/${SECOND_ACCOUNT.id}/cfd_tunnel$`), 403, [{ code: 10000, message: 'Authentication error' }]);
    const list = await multi.service.list();
    expect(list.unavailableAccounts).toEqual([{ ...second, code: 'CF_PERMISSION_MISSING' }]);
    // The Second Org tunnel is unknown right now, not deleted.
    expect(list.tunnels.map((t) => t.name)).toEqual(['a']);
    expect(list.tunnels.some((t) => t.id === b.id)).toBe(false);
  });
  it("rejects hostnames outside the tunnel's account before writing anything", async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    await expect(multi.service.updateRoutes(b.id, upd(0, [route('ha.example.com')]))).rejects.toMatchObject({
      code: 'ZONE_NOT_FOUND', details: { hostnames: ['ha.example.com'] },
    });
    expect(multi.cf.state.tunnels.get(b.id)!.version).toBe(0);
    expect(multi.cf.state.dns.get(multi.cf.state.zones[0]!.id)).toEqual([]);
    const d = await multi.service.updateRoutes(b.id, upd(0, [route('ha.second.net')]));
    expect(d.routes.map((r) => r.hostname)).toEqual(['ha.second.net']);
    expect(multi.cf.state.dns.get(SECOND_ZONE.id)!.map((r) => r.name)).toEqual(['ha.second.net']);
  });
  it('finds an unmanaged tunnel of another account without a prior list', async () => {
    const t = await multi.api2.createTunnel('elsewhere');
    const fresh = multi.makeService();
    expect((await fresh.get(t.id)).account).toEqual(second);
    await expect(fresh.get('00000000-0000-4000-8000-000000000000')).rejects.toMatchObject({ code: 'TUNNEL_NOT_FOUND' });
    expect((await fresh.adopt(t.id)).managedHere).toBe(true);
    expect(multi.tunnels.get(t.id)!.accountId).toBe(SECOND_ACCOUNT.id);
  });
  it('writes back the account of a row the migration could not attribute', async () => {
    const t = await multi.service.create('b', SECOND_ACCOUNT.id);
    multi.db.prepare('update tunnels set account_id = null').run();
    expect((await multi.makeService().get(t.id)).account).toEqual(second);
    expect(multi.tunnels.get(t.id)!.accountId).toBe(SECOND_ACCOUNT.id);
  });
  it("deletes a tunnel and its DNS in the tunnel's account", async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    await multi.service.updateRoutes(b.id, upd(0, [route('ha.second.net')]));
    await multi.service.delete(b.id);
    expect(multi.cf.state.dns.get(SECOND_ZONE.id)).toEqual([]);
    expect(multi.cf.state.tunnels.get(b.id)!.tunnel.deleted_at).toBeTruthy();
    expect(multi.tunnels.get(b.id)).toBeNull();
  });
});

describe('review fixes', () => {
  let multi: Awaited<ReturnType<typeof makeTunnelEnv>>;
  beforeEach(async () => {
    multi = await makeTunnelEnv({ second: true });
  });
  afterEach(() => multi.cf.close());
  const dropSecondAccount = () => {
    multi.cf.state.accounts = multi.cf.state.accounts.filter((a) => a.id !== SECOND_ACCOUNT.id);
    multi.cf.state.zones = multi.cf.state.zones.filter((z) => z.account.id !== SECOND_ACCOUNT.id);
    multi.accounts.invalidate();
  };

  it('keeps showing, opening and deleting a tunnel whose account the token no longer reaches', async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    dropSecondAccount();
    const list = await multi.service.list();
    // Named by the last name seen for the account.
    expect(list.unavailableAccounts).toEqual([{ id: SECOND_ACCOUNT.id, name: 'Second Org', code: 'ACCOUNT_NOT_FOUND' }]);
    expect(list.tunnels.find((t) => t.id === b.id)).toMatchObject({ managedHere: true, name: '(account not reachable)' });
    expect((await multi.service.get(b.id)).name).toBe('(account not reachable)');
    await multi.service.delete(b.id);
    expect(multi.tunnels.get(b.id)).toBeNull();
    expect(multi.backend.isInstalled(b.id)).toBe(false);
  });
  it('does not mistake a rate-limited account for "not in this account"', async () => {
    const t = await multi.api2.createTunnel('elsewhere');
    multi.cf.state.failNext(new RegExp(`/accounts/${SECOND_ACCOUNT.id}/cfd_tunnel/${t.id}$`), 429, [{ code: 971, message: 'Please wait' }]);
    await expect(multi.makeService().get(t.id)).rejects.toMatchObject({ code: 'CF_RATE_LIMITED' });
  });
  it('still skips accounts that answer forbidden or bad request for a foreign tunnel id', async () => {
    const t = await multi.api2.createTunnel('elsewhere');
    multi.cf.state.failNext(new RegExp(`/accounts/${FAKE_ACCOUNT.id}/cfd_tunnel/${t.id}$`), 400, [{ code: 1001, message: 'Invalid tunnel' }]);
    expect((await multi.makeService().get(t.id)).account.id).toBe(SECOND_ACCOUNT.id);
  });
  it('reuses route counts between polls instead of fetching every config each time', async () => {
    const a = await multi.service.create('a', FAKE_ACCOUNT.id);
    await multi.service.list();
    const configs = () => multi.cf.state.requests.filter((r) => r === `GET /accounts/${FAKE_ACCOUNT.id}/cfd_tunnel/${a.id}/configurations`).length;
    const before = configs();
    await multi.service.list();
    expect(configs()).toBe(before);
    // A route change made here is reflected right away.
    await multi.service.updateRoutes(a.id, upd(0, [route('ha.example.com')]));
    expect((await multi.service.list()).tunnels.find((t) => t.id === a.id)!.routeCount).toBe(1);
  });
});

describe('follow-ups', () => {
  let multi: Awaited<ReturnType<typeof makeTunnelEnv>>;
  beforeEach(async () => {
    multi = await makeTunnelEnv({ second: true });
  });
  afterEach(() => multi.cf.close());

  it('accepts a domain added in Cloudflare after the accounts were cached', async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    const zone = { id: `${'x'.repeat(31)}4`, name: 'fresh.net', status: 'active', account: SECOND_ACCOUNT };
    multi.cf.state.zones.push(zone);
    multi.cf.state.dns.set(zone.id, []);
    const d = await multi.service.updateRoutes(b.id, upd(0, [route('app.fresh.net')]));
    expect(d.routes.map((r) => r.hostname)).toEqual(['app.fresh.net']);
  });
  it('names DNS records it could not remove because their zone is out of reach', async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    await multi.service.updateRoutes(b.id, upd(0, [route('ha.second.net')]));
    multi.cf.state.accounts = multi.cf.state.accounts.filter((a) => a.id !== SECOND_ACCOUNT.id);
    multi.cf.state.zones = multi.cf.state.zones.filter((z) => z.account.id !== SECOND_ACCOUNT.id);
    multi.accounts.invalidate();
    await multi.service.delete(b.id);
    expect(multi.events.list({ tunnelId: b.id, limit: 10 }).map((e) => e.message).join(' | ')).toContain('ha.second.net');
  });
});

describe('inactive accounts', () => {
  let multi: Awaited<ReturnType<typeof makeTunnelEnv>>;
  let enabled: string[] | null;
  beforeEach(async () => {
    enabled = null;
    multi = await makeTunnelEnv({ second: true, isEnabled: (id) => !enabled || enabled.includes(id) });
  });
  afterEach(() => multi.cf.close());

  it('keeps tunnels running here visible and manageable when their account is inactive', async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    await multi.service.updateRoutes(b.id, upd(0, [route('ha.second.net')]));
    enabled = [FAKE_ACCOUNT.id];
    const list = await multi.service.list();
    expect(list.unavailableAccounts).toEqual([]);
    expect(list.tunnels.map((t) => [t.name, t.account.name])).toEqual([['b', 'Second Org']]);
    expect((await multi.service.get(b.id)).routes.map((r) => r.hostname)).toEqual(['ha.second.net']);
    await multi.service.delete(b.id);
    expect(multi.cf.state.tunnels.get(b.id)!.tunnel.deleted_at).toBeTruthy();
    expect(multi.cf.state.dns.get(SECOND_ZONE.id)).toEqual([]);
  });
  it('does not list unmanaged tunnels of inactive accounts', async () => {
    await multi.api2.createTunnel('elsewhere');
    enabled = [FAKE_ACCOUNT.id];
    expect((await multi.service.list()).tunnels).toEqual([]);
  });
  it('treats every account as active when none of the active ones is reachable anymore', async () => {
    enabled = ['c'.repeat(32)];
    expect((await multi.accounts.list()).map((a) => a.name)).toEqual(['Home Lab', 'Second Org']);
  });
  it('answers ZONE_NOT_FOUND even if refreshing the accounts fails', async () => {
    const b = await multi.service.create('b', SECOND_ACCOUNT.id);
    multi.cf.state.failNext(/^\/zones$/, 429, [{ code: 971, message: 'Please wait' }]);
    await expect(multi.service.updateRoutes(b.id, upd(0, [route('typo.nowhere.net')]))).rejects.toMatchObject({ code: 'ZONE_NOT_FOUND' });
  });
});

describe('egress IPs', () => {
  const envText = (key: string) => readFileSync(join(env.etcDir, 'tunnels', `${key}.env`), 'utf8');
  const twoIps = ['10.1.1.31', '10.1.1.15'];

  it('runs one replica bound to each IP and restarts them on a running tunnel', async () => {
    const t = await env.service.create('home');
    env.backend.calls.length = 0;
    const s = await env.service.update(t.id, { egressIps: twoIps });
    expect(env.backend.calls).toEqual(expect.arrayContaining([`updateEnv ${t.id}`, `install ${t.id}-r1`, `restart ${t.id}`, `restart ${t.id}-r1`]));
    expect(envText(t.id)).toContain('TUNNEL_EDGE_BIND_ADDRESS=10.1.1.31');
    expect(envText(`${t.id}-r1`)).toContain('TUNNEL_EDGE_BIND_ADDRESS=10.1.1.15');
    expect(envText(`${t.id}-r1`)).toContain('TUNNEL_METRICS=127.0.0.1:21241');
    expect(s.settings?.egressIps).toEqual(twoIps);
    expect(s.local).toBe('active');
  });
  it('goes back to one unbound replica when the list is emptied', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: twoIps });
    env.backend.calls.length = 0;
    await env.service.update(t.id, { egressIps: [] });
    expect(env.backend.calls).toContain(`uninstall ${t.id}-r1`);
    expect(env.backend.isInstalled(`${t.id}-r1`)).toBe(false);
    expect(envText(t.id)).not.toContain('TUNNEL_EDGE_BIND_ADDRESS');
  });
  it('writes the settings of a stopped tunnel without starting it', async () => {
    const t = await env.service.create('home');
    await env.service.stop(t.id);
    env.backend.calls.length = 0;
    await env.service.update(t.id, { egressIps: twoIps });
    expect(env.backend.calls.filter((c) => /^(start|restart) /.test(c))).toEqual([]);
    expect(env.backend.isInstalled(`${t.id}-r1`)).toBe(true);
  });
  it('refuses IPs not assigned on this host before writing anything', async () => {
    const t = await env.service.create('home');
    env.backend.calls.length = 0;
    await expect(env.service.update(t.id, { egressIps: ['10.1.1.31', '10.9.9.9'] }))
      .rejects.toMatchObject({ code: 'EGRESS_IP_NOT_LOCAL', status: 400, details: { ips: ['10.9.9.9'] } });
    expect(env.backend.calls).toEqual([]);
    expect(env.tunnels.get(t.id)!.egressIps).toEqual([]);
  });
  it('starts, stops, restarts and deletes every replica', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: twoIps });
    env.backend.calls.length = 0;
    await env.service.stop(t.id);
    await env.service.start(t.id);
    await env.service.restart(t.id);
    for (const a of ['stop', 'start', 'restart']) {
      expect(env.backend.calls).toEqual(expect.arrayContaining([`${a} ${t.id}`, `${a} ${t.id}-r1`]));
    }
    await env.service.delete(t.id);
    expect(env.backend.calls).toEqual(expect.arrayContaining([`uninstall ${t.id}`, `uninstall ${t.id}-r1`]));
    expect(env.backend.isInstalled(`${t.id}-r1`)).toBe(false);
  });
  it('keeps the previous IPs when the tunnel token cannot be read', async () => {
    const t = await env.service.create('home');
    env.cf.state.failNext(/\/token$/, 429, [{ code: 971, message: 'Please wait' }]);
    await expect(env.service.update(t.id, { egressIps: twoIps })).rejects.toBeTruthy();
    expect(env.tunnels.get(t.id)!.egressIps).toEqual([]);
    expect(env.backend.isInstalled(`${t.id}-r1`)).toBe(false);
  });
  it('removes replicas left on disk that the list no longer names', async () => {
    const t = await env.service.create('home');
    await env.backend.install(`${t.id}-r2`, { token: 't', metricsPort: 22241, logLevel: 'info', protocol: 'auto', edgeBindAddress: '10.1.1.15' });
    await env.service.update(t.id, { egressIps: ['10.1.1.31'] });
    expect(env.backend.isInstalled(`${t.id}-r2`)).toBe(false);
    await env.backend.install(`${t.id}-r3`, { token: 't', metricsPort: 23241, logLevel: 'info', protocol: 'auto', edgeBindAddress: '10.1.1.15' });
    await env.service.delete(t.id);
    expect(env.backend.isInstalled(`${t.id}-r3`)).toBe(false);
  });
  it('keeps new replicas of a stopped tunnel stopped', async () => {
    const t = await env.service.create('home');
    await env.service.stop(t.id);
    env.backend.calls.length = 0;
    await env.service.update(t.id, { egressIps: twoIps });
    expect(env.backend.calls).toContain(`stop ${t.id}-r1`);
    expect(env.backend.calls.filter((c) => /^(start|restart) /.test(c))).toEqual([]);
  });
  it('restarts the running replicas even when another one has failed', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: twoIps });
    env.backend.setState(`${t.id}-r1`, 'failed');
    env.backend.calls.length = 0;
    await env.service.update(t.id, { egressIps: ['10.1.1.31', '10.1.1.4'] });
    expect(env.backend.calls).toEqual(expect.arrayContaining([`restart ${t.id}`, `restart ${t.id}-r1`]));
  });
  it('reports the most significant replica state', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: twoIps });
    env.backend.setState(`${t.id}-r1`, 'activating');
    expect((await env.service.get(t.id)).local).toBe('activating');
  });
});

describe('replica logs', () => {
  const line = (time: string, message: string) => ({ time, level: 'info' as const, message });

  it('merges the replicas by time and names each one', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: ['10.1.1.31', '10.1.1.15'] });
    env.backend.emitLog(t.id, line('2099-01-01T00:00:01.000Z', 'a'));
    env.backend.emitLog(`${t.id}-r1`, line('2099-01-01T00:00:00.000Z', 'b'));
    expect((await env.service.logs(t.id, 2)).map((l) => l.message)).toEqual(['[10.1.1.15] b', '[10.1.1.31] a']);
  });
  it("still shows the other replicas when one replica's logs cannot be read", async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: ['10.1.1.31', '10.1.1.15'] });
    env.backend.emitLog(t.id, line('2099-01-01T00:00:01.000Z', 'a'));
    const logs = env.backend.logs.bind(env.backend);
    env.backend.logs = async (key, n) => (key.endsWith('-r1') ? Promise.reject(new Error('journalctl failed')) : logs(key, n));
    const got = await env.service.logs(t.id, 10);
    expect(got.map((l) => l.message)).toContain('[10.1.1.31] a');
    expect(got).toContainEqual(expect.objectContaining({ level: 'error', message: '[10.1.1.15] logs unavailable: journalctl failed' }));
    env.backend.logs = async () => Promise.reject(new Error('journalctl failed'));
    await expect(env.service.logs(t.id, 10)).rejects.toThrow('journalctl failed');
  });
  it('leaves a single replica unprefixed', async () => {
    const t = await env.service.create('home');
    env.backend.emitLog(t.id, line('2099-01-01T00:00:01.000Z', 'a'));
    expect((await env.service.logs(t.id, 1)).map((l) => l.message)).toEqual(['a']);
  });
  it('follows every replica and unsubscribes them all', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: ['10.1.1.31', '10.1.1.15'] });
    const got: string[] = [];
    const off = env.service.followLogs(t.id, (l) => got.push(l.message));
    env.backend.emitLog(t.id, line('2099-01-01T00:00:00.000Z', 'a'));
    env.backend.emitLog(`${t.id}-r1`, line('2099-01-01T00:00:00.000Z', 'b'));
    off();
    env.backend.emitLog(`${t.id}-r1`, line('2099-01-01T00:00:01.000Z', 'c'));
    expect(got).toEqual(['[10.1.1.31] a', '[10.1.1.15] b']);
  });
});

describe('replica status', () => {
  it('reports each replica with its egress IP, state and readiness', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: ['10.1.1.31', '10.1.1.15'] });
    env.backend.setState(`${t.id}-r1`, 'failed');
    env.probed.length = 0;
    const d = await env.service.get(t.id);
    expect(d.replicas).toEqual([
      { bindAddress: '10.1.1.31', state: 'active', activeSince: expect.any(String), connections: 4, requestsPerMin: null },
      { bindAddress: '10.1.1.15', state: 'failed', activeSince: null, connections: 0, requestsPerMin: null },
    ]);
    expect(env.probed).toEqual([20241]);
  });
  it('reports one unbound replica without egress IPs and none for tunnels not managed here', async () => {
    const t = await env.service.create('home');
    expect((await env.service.get(t.id)).replicas).toEqual([{ bindAddress: null, state: 'active', activeSince: expect.any(String), connections: 4, requestsPerMin: null }]);
    const other = await env.api.createTunnel('elsewhere');
    expect((await env.service.get(other.id)).replicas).toEqual([]);
  });
});

describe('dashboard replicas and load', () => {
  const pt = (t: number, requests: number) => ({ t, requests, errors: 0 });
  it('lists each tunnel with its replicas and recent load', async () => {
    const t = await env.service.create('home');
    await env.service.update(t.id, { egressIps: ['10.1.1.31', '10.1.1.15'] });
    env.metrics[t.id] = {
      points: [pt(1, 5), pt(2, 9)], haConnections: 8,
      links: [{ egressIp: '10.1.1.31', points: [pt(1, 3), pt(2, 6)] }, { egressIp: '10.1.1.15', points: [pt(1, 2), pt(2, 3)] }],
    };
    const [s] = (await env.service.list()).tunnels;
    expect(s!.replicas.map((r) => [r.bindAddress, r.connections, r.requestsPerMin])).toEqual([['10.1.1.31', 4, 6], ['10.1.1.15', 4, 3]]);
    expect(s!.load).toEqual({ requestsPerMin: 9, recent: [5, 9] });
  });
  it('gives a single unbound replica the tunnel total and keeps at most 15 points', async () => {
    const t = await env.service.create('home');
    env.metrics[t.id] = { points: Array.from({ length: 20 }, (_, i) => pt(i, i)), haConnections: 4, links: [] };
    const [s] = (await env.service.list()).tunnels;
    expect(s!.replicas[0]!.requestsPerMin).toBe(19);
    expect(s!.load!.recent).toEqual([5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19]);
  });
  it('has no replicas and no load for tunnels not managed here, and no rate before the first sample', async () => {
    await env.api.createTunnel('elsewhere');
    const t = await env.service.create('home');
    const list = (await env.service.list()).tunnels;
    const other = list.find((x) => x.name === 'elsewhere')!;
    expect([other.replicas, other.load]).toEqual([[], null]);
    expect(list.find((x) => x.id === t.id)!.load).toEqual({ requestsPerMin: null, recent: [] });
  });
});
