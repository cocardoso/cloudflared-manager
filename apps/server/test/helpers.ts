import type { MetricsSnapshot } from '@tm/shared';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AccountDirectory } from '../src/cloudflare/account-directory';
import { CfApi } from '../src/cloudflare/api';
import { CfClient } from '../src/cloudflare/client';
import { openDatabase } from '../src/db/database';
import { EventRepo } from '../src/events/event-repo';
import { FakeBackend } from '../src/services/fake-backend';
import { DnsRepo } from '../src/tunnels/dns-repo';
import { TunnelRepo } from '../src/tunnels/tunnel-repo';
import { TunnelService } from '../src/tunnels/tunnel-service';
import { FAKE_ACCOUNT, SECOND_ACCOUNT, startFakeCloudflare } from './fake-cloudflare';

/** A TunnelService wired to a fake Cloudflare; `second` adds the "Second Org" account to the token. */
export async function makeTunnelEnv(opts: { second?: boolean; isEnabled?: (id: string) => boolean } = {}) {
  const cf = await startFakeCloudflare();
  if (opts.second) cf.state.addSecondAccount();
  const db = openDatabase(':memory:');
  const etcDir = mkdtempSync(join(tmpdir(), 'tm-'));
  const backend = new FakeBackend(etcDir);
  const client = new CfClient({ token: cf.token, baseUrl: cf.baseUrl });
  const names: Record<string, string> = {};
  const accounts = new AccountDirectory(() => client, { onDiscovered: (l) => l.forEach((a) => (names[a.id] = a.name)), isEnabled: opts.isEnabled });
  const apiFor = (accountId: string) => new CfApi(client, accountId);
  const repos = { tunnels: new TunnelRepo(db), dns: new DnsRepo(db), events: new EventRepo(db) };
  const used: string[] = [];
  const probed: number[] = [];
  const metrics: Record<string, MetricsSnapshot> = {};
  const makeService = () => new TunnelService({ api: apiFor, accounts, backend, ...repos, onAccountUsed: (id) => used.push(id), accountName: (id) => names[id],
    localAddresses: () => ['127.0.0.1', '10.1.1.4', '10.1.1.15', '10.1.1.31'],
    readyConnections: async (port: number) => (probed.push(port), 4),
    metricsOf: (id: string) => metrics[id] ?? { points: [], haConnections: null, links: [] } });
  const service = makeService();
  return {
    cf, db, backend, etcDir, accounts, service, makeService, used, probed, metrics, ...repos,
    /** Direct API access to "Home Lab" and "Second Org". */
    api: apiFor(FAKE_ACCOUNT.id),
    api2: apiFor(SECOND_ACCOUNT.id),
  };
}
