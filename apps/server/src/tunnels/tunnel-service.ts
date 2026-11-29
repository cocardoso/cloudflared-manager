import { networkInterfaces } from 'node:os';
import type { AccountRef, LogLine, MetricsSnapshot, ReplicaStatus, RoutesUpdate, TunnelDetail, TunnelList, TunnelSummary, UnavailableAccount, UpdateTunnel } from '@tm/shared';
import type { AccountDirectory, AccountInfo } from '../cloudflare/account-directory';
import type { CfApi } from '../cloudflare/api';
import type { CfTunnel, CfZone } from '../cloudflare/types';
import { AppError } from '../errors';
import type { EventRepo } from '../events/event-repo';
import type { ServiceBackend, TunnelEnv } from '../services/backend';
import type { DnsRepo, ManagedDns } from './dns-repo';
import { aggregateState, replicasOf, type Replica } from './replicas';
import { configToRoutes, diffHostnames, routesToConfig, tunnelTarget } from './ingress';
import type { TunnelRepo, TunnelRow } from './tunnel-repo';
import { readyConnections } from '../watchdog/probes';
import { findZoneForHostname } from './zones';

interface Deps {
  api: (accountId: string) => CfApi;
  accounts: AccountDirectory;
  backend: ServiceBackend;
  tunnels: TunnelRepo;
  dns: DnsRepo;
  events: EventRepo;
  /** Called with the account of each tunnel created here. */
  onAccountUsed?: (accountId: string) => void;
  /** Last known name of an account, for accounts the token no longer reaches. */
  accountName?: (accountId: string) => string | undefined;
  /** IPs assigned on this host; egress IPs must be among them. */
  localAddresses?: () => string[];
  readyConnections?: (metricsPort: number) => Promise<number>;
  /** The tunnel's sampled traffic, for the load shown in listings. */
  metricsOf?: (id: string) => MetricsSnapshot;
}

const LOAD_POINTS = 15;
const lastRate = (points: { requests: number }[] | undefined) => points?.at(-1)?.requests ?? null;

const hostAddresses = () => Object.values(networkInterfaces()).flat().map((i) => i!.address);

const ignore = (...codes: string[]) => (e: unknown) => {
  if (e instanceof AppError && codes.includes(e.code)) return;
  throw e;
};

const isCode = (e: unknown, code: string) => e instanceof AppError && e.code === code;
const ref = (a: AccountInfo): AccountRef => ({ id: a.id, name: a.name });

const ADDRESS_TYPES = new Set(['A', 'AAAA', 'CNAME']);

/** Answers from an account that simply does not own the tunnel id; anything else (rate limit, outage) is a real error. */
const NOT_IN_ACCOUNT = ['TUNNEL_NOT_FOUND', 'CF_PERMISSION_MISSING', 'CF_API_ERROR'];
const ROUTE_COUNT_TTL_MS = 60_000;
const UNREACHABLE = '(account not reachable)';

/** Time a tunnel the user just started gets to connect before the watchdog judges it. */
const START_GRACE_MS = 60_000;

const WATCHDOG_RESET = { watchdogState: 'healthy', restartAttempts: 0, degradedSince: null, nextRestartAt: null } as const;

/**
 * Orchestrates Cloudflare (source of truth for tunnels, routes and DNS) with the local service backend,
 * across every account the token reaches.
 */
export class TunnelService {
  /** Account of tunnels seen in a listing or lookup, so unmanaged ones need no scan. */
  private known = new Map<string, string>();
  /** Route counts shown in the list, so each poll does not re-read every tunnel's configuration. */
  private counts = new Map<string, { count: number; at: number }>();

  constructor(private d: Deps) {}

  /** The local row's account, a remembered one, or a scan of every account. */
  private async accountOf(id: string): Promise<AccountInfo> {
    const row = this.d.tunnels.get(id);
    const hint = row?.accountId ?? this.known.get(id);
    if (hint) return this.d.accounts.getAny(hint);
    for (const a of await this.d.accounts.list()) {
      try {
        await this.d.api(a.id).getTunnel(id);
      } catch (e) {
        // Another account's tunnel id answers as not found, forbidden or invalid: keep looking.
        if (e instanceof AppError && NOT_IN_ACCOUNT.includes(e.code)) continue;
        throw e;
      }
      this.known.set(id, a.id);
      if (row) this.d.tunnels.update(id, { accountId: a.id });
      return a;
    }
    throw new AppError('TUNNEL_NOT_FOUND', 'Tunnel not found in any account', 404);
  }

  private async replicaStatus(row: TunnelRow, m: MetricsSnapshot | undefined): Promise<ReplicaStatus[]> {
    return Promise.all(replicasOf(row).map(async (r) => {
      const st = await this.d.backend.status(r.key);
      const connections = st.state === 'active' ? await (this.d.readyConnections ?? readyConnections)(r.metricsPort) : 0;
      const points = r.bindAddress ? m?.links.find((l) => l.egressIp === r.bindAddress)?.points : m?.points;
      return { bindAddress: r.bindAddress, state: st.state, activeSince: st.activeSince, connections, requestsPerMin: lastRate(points) };
    }));
  }

  private async summarize(t: CfTunnel, row: TunnelRow | null, routeCount: number, account: AccountRef): Promise<TunnelSummary> {
    const m = row ? this.d.metricsOf?.(t.id) : undefined;
    const replicas = row ? await this.replicaStatus(row, m) : [];
    // The tunnel's state is its replicas' most significant one; activeSince is the first replica's.
    const local = row
      ? { state: aggregateState(replicas.map((r) => r.state)), activeSince: replicas[0]!.activeSince }
      : await this.d.backend.status(t.id);
    const load = row ? { requestsPerMin: lastRate(m?.points), recent: (m?.points ?? []).slice(-LOAD_POINTS).map((p) => p.requests) } : null;
    return {
      id: t.id,
      name: t.name,
      account,
      createdAt: t.created_at,
      remote: t.config_src === 'cloudflare',
      managedHere: !!row && this.d.backend.isInstalled(t.id),
      edgeStatus: t.status,
      connections: (t.connections ?? []).map((c) => ({
        coloName: c.colo_name, openedAt: c.opened_at, originIp: c.origin_ip, clientVersion: c.client_version,
      })),
      local: local.state,
      activeSince: local.state === 'active' ? local.activeSince : null,
      watchdog: !row || !row.keepAlive ? 'disabled' : row.watchdogState,
      routeCount,
      settings: row
        ? { keepAlive: row.keepAlive, toleranceMinutes: row.toleranceMinutes, logLevel: row.logLevel, protocol: row.protocol, metricsPort: row.metricsPort, egressIps: row.egressIps }
        : null,
      replicas,
      load,
    };
  }

  /** Placeholder for a tunnel still installed here but deleted in the Cloudflare dashboard. */
  private ghost(row: TunnelRow, name = '(deleted in Cloudflare)'): CfTunnel {
    return { id: row.id, name, created_at: '', deleted_at: null, status: 'down', config_src: 'cloudflare', connections: [] };
  }

  async list(): Promise<TunnelList> {
    const [active, all] = await Promise.all([this.d.accounts.list(), this.d.accounts.listAll()]);
    const rows = new Map(this.d.tunnels.list().map((r) => [r.id, r]));
    // Inactive accounts are still read for the tunnels that run on this host, so those never disappear.
    const withRows = new Set([...rows.values()].map((r) => r.accountId));
    const accounts = all.filter((a) => active.includes(a) || withRows.has(a.id));
    const unavailable = new Map<string, UnavailableAccount>();
    const listed = await Promise.all(
      accounts.map(async (a) => {
        try {
          const remote = await this.d.api(a.id).listTunnels();
          return { a, remote: active.includes(a) ? remote : remote.filter((t) => rows.has(t.id)) };
        } catch (e) {
          // One account the token cannot read must not hide the others.
          if (!(e instanceof AppError)) throw e;
          unavailable.set(a.id, { id: a.id, name: a.name, code: e.code });
          return { a, remote: [] };
        }
      }),
    );
    const out = (
      await Promise.all(
        listed.flatMap(({ a, remote }) =>
          remote.map(async (t) => {
            this.known.set(t.id, a.id);
            const row = rows.get(t.id) ?? null;
            rows.delete(t.id);
            if (row && row.accountId !== a.id) this.d.tunnels.update(t.id, { accountId: a.id });
            const count = row && t.config_src === 'cloudflare' ? await this.routeCount(a.id, t.id) : 0;
            return this.summarize(t, row, count, ref(a));
          }),
        ),
      )
    );
    for (const row of rows.values()) {
      const a = accounts.find((x) => x.id === row.accountId);
      if (a && unavailable.has(a.id)) continue; // unknown right now, not deleted
      if (!a && row.accountId) {
        // The token no longer reaches this tunnel's account: keep it visible so it can still be stopped or removed.
        const lost = this.lostAccount(row.accountId);
        unavailable.set(row.accountId, { ...lost, code: 'ACCOUNT_NOT_FOUND' });
        out.push(await this.summarize(this.ghost(row, UNREACHABLE), row, 0, lost));
        continue;
      }
      out.push(await this.summarize(this.ghost(row), row, 0, a ? ref(a) : { id: '', name: '' }));
    }
    return {
      tunnels: out.sort((a, b) => Number(b.managedHere) - Number(a.managedHere) || a.name.localeCompare(b.name)),
      unavailableAccounts: [...unavailable.values()],
    };
  }

  private lostAccount(id: string): AccountRef {
    return { id, name: this.d.accountName?.(id) ?? id };
  }

  private async routeCount(accountId: string, id: string) {
    const hit = this.counts.get(id);
    if (hit && Date.now() - hit.at <= ROUTE_COUNT_TTL_MS) return hit.count;
    const count = configToRoutes((await this.d.api(accountId).getConfig(id)).config).length;
    this.counts.set(id, { count, at: Date.now() });
    return count;
  }

  async get(id: string): Promise<TunnelDetail> {
    const row = this.d.tunnels.get(id);
    const ghost = async (account: AccountRef, name?: string) =>
      ({ ...(await this.summarize(this.ghost(row!, name), row, 0, account)), routes: [], configVersion: 0 });
    let account: AccountInfo;
    try {
      account = await this.accountOf(id);
    } catch (e) {
      if (row && isCode(e, 'TUNNEL_NOT_FOUND')) return ghost({ id: '', name: '' });
      if (row?.accountId && isCode(e, 'ACCOUNT_NOT_FOUND')) return ghost(this.lostAccount(row.accountId), UNREACHABLE);
      throw e;
    }
    const api = this.d.api(account.id);
    let t: CfTunnel;
    try {
      t = await api.getTunnel(id);
    } catch (e) {
      if (row && isCode(e, 'TUNNEL_NOT_FOUND')) return ghost(ref(account));
      throw e;
    }
    const { version, config } = t.config_src === 'cloudflare' ? await api.getConfig(id) : { version: 0, config: { ingress: [] } };
    const routes = configToRoutes(config);
    return { ...(await this.summarize(t, row, routes.length, ref(account))), routes, configVersion: version };
  }

  private envFor(row: TunnelRow, token: string, r: Replica): TunnelEnv {
    return { token, metricsPort: r.metricsPort, logLevel: row.logLevel, protocol: row.protocol, edgeBindAddress: r.bindAddress };
  }

  /** Replica units actually installed, including ones a failed change left behind. */
  private installedKeys(id: string) {
    return [id, `${id}-r1`, `${id}-r2`, `${id}-r3`].filter((k) => this.d.backend.isInstalled(k));
  }

  private async eachReplica(row: TunnelRow, fn: (key: string) => Promise<void>) {
    for (const r of replicasOf(row)) await fn(r.key);
  }

  private async installAndStart(id: string, accountId: string) {
    const token = await this.d.api(accountId).getTunnelToken(id);
    const row = this.d.tunnels.get(id) ?? this.d.tunnels.insert(id, this.d.tunnels.nextMetricsPort(), accountId);
    for (const r of replicasOf(row)) await this.d.backend.install(r.key, this.envFor(row, token, r));
    await this.eachReplica(row, (k) => this.d.backend.start(k));
    this.grace(id);
  }

  /** Without an account id, only a token that reaches a single account decides by itself. */
  private async accountForCreate(accountId?: string) {
    if (accountId) return this.d.accounts.get(accountId);
    const all = await this.d.accounts.list();
    if (all.length === 1) return all[0]!;
    throw new AppError('ACCOUNT_SELECTION_REQUIRED', 'Choose the account for this tunnel', 400);
  }

  async create(name: string, accountId?: string): Promise<TunnelSummary> {
    const account = await this.accountForCreate(accountId);
    const api = this.d.api(account.id);
    const t = await api.createTunnel(name);
    this.known.set(t.id, account.id);
    await this.installAndStart(t.id, account.id);
    this.d.onAccountUsed?.(account.id);
    this.d.events.add(t.id, 'created', `Tunnel "${name}" created`, name);
    return this.summarize(await api.getTunnel(t.id), this.d.tunnels.get(t.id), 0, ref(account));
  }

  async adopt(id: string): Promise<TunnelSummary> {
    const account = await this.accountOf(id);
    const t = await this.d.api(account.id).getTunnel(id);
    if (t.config_src !== 'cloudflare') throw new AppError('TUNNEL_NOT_REMOTE', 'Only remotely-managed tunnels can be adopted', 400);
    await this.installAndStart(id, account.id);
    this.d.events.add(id, 'adopted', `Tunnel "${t.name}" adopted`, t.name);
    return this.get(id);
  }

  private grace(id: string) {
    this.d.tunnels.update(id, { graceUntil: Date.now() + START_GRACE_MS });
  }

  private requireRow(id: string) {
    const row = this.d.tunnels.get(id);
    if (!row) throw new AppError('TUNNEL_NOT_MANAGED', 'Tunnel is not managed by this host', 400);
    return row;
  }

  async update(id: string, patch: UpdateTunnel): Promise<TunnelSummary> {
    const row = this.requireRow(id);
    const egressChanged = !!patch.egressIps && JSON.stringify(patch.egressIps) !== JSON.stringify(row.egressIps);
    if (egressChanged) {
      const local = new Set((this.d.localAddresses ?? hostAddresses)());
      const missing = patch.egressIps!.filter((ip) => !local.has(ip));
      if (missing.length) {
        throw new AppError('EGRESS_IP_NOT_LOCAL', `Not assigned on this host: ${missing.join(', ')}`, 400, { ips: missing });
      }
    }
    const envChanged = egressChanged || (patch.logLevel && patch.logLevel !== row.logLevel) || (patch.protocol && patch.protocol !== row.protocol);
    const api = patch.name || envChanged ? this.d.api((await this.accountOf(id)).id) : null;
    if (patch.name) await api!.renameTunnel(id, patch.name);
    // A tunnel still trying to connect gets the new settings too: they may be what lets it connect.
    const states = await Promise.all(replicasOf(row).map(async (r) => (await this.d.backend.status(r.key)).state));
    const wasRunning = states.some((st) => st === 'active' || st === 'activating');
    // Read before saving: a failure here must leave the stored settings matching what runs.
    const token = envChanged ? await api!.getTunnelToken(id) : null;
    this.d.tunnels.update(id, {
      keepAlive: patch.keepAlive,
      toleranceMinutes: patch.toleranceMinutes,
      logLevel: patch.logLevel,
      protocol: patch.protocol,
      egressIps: egressChanged ? patch.egressIps : undefined,
      ...(patch.keepAlive === true && !row.keepAlive ? WATCHDOG_RESET : {}),
    });
    if (token) {
      const next = this.d.tunnels.get(id)!;
      const keys = new Set(replicasOf(next).map((r) => r.key));
      for (const k of this.installedKeys(id)) if (!keys.has(k)) await this.d.backend.uninstall(k);
      for (const r of replicasOf(next)) {
        if (this.d.backend.isInstalled(r.key)) await this.d.backend.updateEnv(r.key, this.envFor(next, token, r));
        else {
          await this.d.backend.install(r.key, this.envFor(next, token, r));
          // Marks it stopped (Docker) so a boot does not start one replica of a tunnel the user stopped.
          if (!wasRunning) await this.d.backend.stop(r.key);
        }
      }
      if (wasRunning) {
        await this.eachReplica(next, (k) => this.d.backend.restart(k));
        this.grace(id);
      }
    }
    this.d.events.add(id, 'config-changed', 'Tunnel settings updated', patch.name);
    return this.get(id);
  }

  async start(id: string) {
    await this.eachReplica(this.requireRow(id), (k) => this.d.backend.start(k));
    this.d.tunnels.update(id, WATCHDOG_RESET);
    this.grace(id);
    this.d.events.add(id, 'started', 'Tunnel started');
  }

  async stop(id: string) {
    await this.eachReplica(this.requireRow(id), (k) => this.d.backend.stop(k));
    this.d.events.add(id, 'stopped', 'Tunnel stopped');
  }

  async restart(id: string) {
    await this.eachReplica(this.requireRow(id), (k) => this.d.backend.restart(k));
    this.d.tunnels.update(id, WATCHDOG_RESET);
    this.grace(id);
    this.d.events.add(id, 'restarted', 'Tunnel restarted manually');
  }

  /** Replicas of a managed tunnel, with the tag that names each one in merged logs (none when alone). */
  private logSources(id: string) {
    const row = this.d.tunnels.get(id);
    const all = row ? replicasOf(row) : [{ key: id, bindAddress: null }];
    return all.map((r) => ({ key: r.key, tag: all.length > 1 ? `[${r.bindAddress}] ` : '' }));
  }

  async logs(id: string, lines: number): Promise<LogLine[]> {
    const sources = this.logSources(id);
    const per = await Promise.allSettled(
      sources.map(async (s) => (await this.d.backend.logs(s.key, lines)).map((l) => ({ ...l, message: s.tag + l.message }))),
    );
    if (per.every((p) => p.status === 'rejected')) throw (per[0] as PromiseRejectedResult).reason;
    // One unreadable replica must not hide the others' logs.
    const all = per.flatMap((p, i): LogLine[] => p.status === 'fulfilled' ? p.value
      : [{ time: new Date().toISOString(), level: 'error', message: `${sources[i]!.tag}logs unavailable: ${(p.reason as Error).message}` }]);
    return all.sort((a, b) => a.time.localeCompare(b.time)).slice(-lines);
  }

  followLogs(id: string, onLine: (l: LogLine) => void) {
    const offs = this.logSources(id).map((s) => this.d.backend.followLogs(s.key, (l) => onLine({ ...l, message: s.tag + l.message })));
    return () => offs.forEach((off) => off());
  }

  /** Idempotent: tolerates parts that were already removed elsewhere. */
  async delete(id: string) {
    // A tunnel already gone from every account still gets its local parts cleaned up.
    const account = await this.accountOf(id).catch((e) => {
      if (isCode(e, 'TUNNEL_NOT_FOUND') || isCode(e, 'ACCOUNT_NOT_FOUND')) return null;
      throw e;
    });
    const accounts = await this.d.accounts.list();
    // DNS endpoints are zone-scoped, so any account's client can remove a record.
    const api = this.d.api(account?.id ?? accounts[0]?.id ?? '');
    // Read before removal so the deletion event stays named even when older events were pruned.
    const name = account ? (await api.getTunnel(id).catch(() => null))?.name : undefined;
    for (const k of this.installedKeys(id)) await this.d.backend.uninstall(k);
    if (account) await api.cleanupConnections(id).catch(ignore('TUNNEL_NOT_FOUND', 'CF_API_ERROR'));
    const zones = new Set((await this.d.accounts.listAll()).flatMap((a) => a.zones.map((z) => z.id)));
    const leftBehind: string[] = [];
    for (const m of this.d.dns.byTunnel(id)) {
      // Any failure other than "already gone" aborts, leaving the tunnel in place so the delete can be retried.
      if (zones.has(m.zoneId)) await api.deleteDnsRecord(m.zoneId, m.recordId).catch(ignore('DNS_RECORD_NOT_FOUND'));
      else leftBehind.push(m.hostname);
      this.d.dns.delete(m.recordId);
    }
    if (leftBehind.length) {
      this.d.events.add(id, 'config-changed', `DNS records left in Cloudflare (zone not reachable with this token): ${leftBehind.join(', ')}`);
    }
    if (account) await api.deleteTunnel(id).catch(ignore('TUNNEL_NOT_FOUND'));
    this.known.delete(id);
    this.counts.delete(id);
    this.d.tunnels.delete(id);
    this.d.events.add(id, 'deleted', 'Tunnel deleted', name);
  }

  /**
   * Replaces the tunnel's public hostnames. Validates everything that can fail before writing,
   * then writes ingress, then DNS; a DNS failure rolls the ingress back.
   */
  async updateRoutes(id: string, input: RoutesUpdate): Promise<TunnelDetail> {
    const account = await this.accountOf(id);
    const api = this.d.api(account.id);
    // Independent reads run together: every Cloudflare round trip adds up while the user waits.
    const [t, before] = await Promise.all([api.getTunnel(id), api.getConfig(id)]);
    if (t.config_src !== 'cloudflare') throw new AppError('TUNNEL_NOT_REMOTE', 'Tunnel uses local configuration', 400);
    if (before.version !== input.version) {
      throw new AppError('CONFIG_VERSION_CONFLICT', 'Configuration changed elsewhere', 409, { currentVersion: before.version });
    }

    // A tunnel only serves hostnames of zones in its own account.
    const match = (zones: CfZone[]) => {
      const zoneOf = new Map<string, CfZone>();
      const missing: string[] = [];
      for (const r of input.routes) {
        const z = findZoneForHostname(r.hostname, zones);
        if (z) zoneOf.set(r.hostname, z);
        else if (!missing.includes(r.hostname)) missing.push(r.hostname);
      }
      return { zoneOf, missing };
    };
    let { zoneOf, missing } = match(account.zones);
    if (missing.length) {
      // The zone may have been added after the accounts were cached; a failed refresh keeps the first answer.
      this.d.accounts.invalidate();
      const fresh = await this.d.accounts.getAny(account.id).catch(() => null);
      if (fresh) ({ zoneOf, missing } = match(fresh.zones));
    }
    if (missing.length) throw new AppError('ZONE_NOT_FOUND', "Hostname does not belong to a zone in this tunnel's account", 400, { hostnames: missing });

    const beforeRoutes = configToRoutes(before.config);
    const { added, removed } = diffHostnames(beforeRoutes, input.routes);
    const target = tunnelTarget(id);

    type Plan = { hostname: string; zoneId: string; action: 'create' | 'reuse' | 'overwrite'; recordId?: string };
    const plans: Plan[] = [];
    const conflicts: string[] = [];
    const lookups = await Promise.all(added.map((hostname) => api.findDnsRecords(zoneOf.get(hostname)!.id, hostname)));
    for (const [i, hostname] of added.entries()) {
      const zoneId = zoneOf.get(hostname)!.id;
      // Only address records can clash with the CNAME; others (TXT, MX…) are never touched.
      const existing = lookups[i]!.filter((r) => ADDRESS_TYPES.has(r.type));
      const rec = existing[0];
      if (!rec) plans.push({ hostname, zoneId, action: 'create' });
      else if (rec.type === 'CNAME' && rec.content === target) plans.push({ hostname, zoneId, action: 'reuse', recordId: rec.id });
      else if (input.overwriteDns.includes(hostname) && existing.length === 1) plans.push({ hostname, zoneId, action: 'overwrite', recordId: rec.id });
      else conflicts.push(hostname);
    }
    if (conflicts.length) throw new AppError('DNS_CONFLICT', 'DNS record already exists for hostname', 409, { hostnames: conflicts });

    const config = routesToConfig(input.routes, before.config);
    const { version } = await api.putConfig(id, config);

    const created: { zoneId: string; recordId: string }[] = [];
    const owned: ManagedDns[] = [];
    const own = (p: Plan, recordId: string) => owned.push({ recordId, zoneId: p.zoneId, hostname: p.hostname, tunnelId: id });
    try {
      for (const p of plans) if (p.action === 'reuse') own(p, p.recordId!);
      // Creates first, together: they can be undone; overwrites cannot.
      const creates = plans.filter((p) => p.action === 'create');
      const results = await Promise.allSettled(creates.map((p) => api.createCname(p.zoneId, p.hostname, target)));
      results.forEach((r, i) => {
        if (r.status !== 'fulfilled') return;
        created.push({ zoneId: creates[i]!.zoneId, recordId: r.value.id });
        own(creates[i]!, r.value.id);
      });
      const failed = results.find((r) => r.status === 'rejected');
      if (failed) throw (failed as PromiseRejectedResult).reason;
      for (const p of plans.filter((x) => x.action === 'overwrite')) {
        await api.updateCname(p.zoneId, p.recordId!, p.hostname, target);
        own(p, p.recordId!);
      }
    } catch (e) {
      await api.putConfig(id, before.config).catch(() => undefined);
      for (const c of created) await api.deleteDnsRecord(c.zoneId, c.recordId).catch(() => undefined);
      throw e;
    }
    for (const m of owned) this.d.dns.upsert(m);
    this.counts.set(id, { count: input.routes.length, at: Date.now() });

    const failures: string[] = [];
    for (const hostname of removed) {
      if (input.keepDns.includes(hostname)) continue;
      const m = this.d.dns.byHostname(hostname);
      if (!m || m.tunnelId !== id) continue;
      try {
        await api.deleteDnsRecord(m.zoneId, m.recordId);
      } catch (e) {
        // A missing record is already the desired state; anything else keeps it tracked for a later retry.
        if (!(e instanceof AppError && e.code === 'DNS_RECORD_NOT_FOUND')) {
          failures.push(hostname);
          continue;
        }
      }
      this.d.dns.delete(m.recordId);
    }

    this.d.events.add(
      id,
      'config-changed',
      `Routes updated (+${added.length} / -${removed.length})${failures.length ? `; failed to remove DNS for ${failures.join(', ')}` : ''}`,
    );
    // Everything the answer needs is known already; reading it back from Cloudflare only adds waiting.
    const routes = configToRoutes(config);
    return { ...(await this.summarize(t, this.d.tunnels.get(id), routes.length, ref(account))), routes, configVersion: version };
  }
}
