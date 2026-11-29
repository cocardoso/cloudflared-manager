# Egress Replicas (Dual WAN) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let one tunnel run as N replicas on this host, each bound to its own egress IP, so a router with policy routes per source IP sends each replica through a different internet link.

**Architecture:** A per-tunnel `egressIps` list (DB column) derives the replicas (`replicasOf`). Replica 0 keeps the tunnel id as its unit/env key; replica *i* uses `<id>-r<i>`. Backends stay keyed by a string and only widen their key validation; `TunnelService`, the watchdog, logs and metrics loop over replicas. `TUNNEL_EDGE_BIND_ADDRESS` in each env file does the binding.

**Tech Stack:** TypeScript, Fastify, node:sqlite, zod 4, vitest, React + Kumo, react-i18next, systemd/sudoers.

**Spec:** `docs/superpowers/specs/2026-11-28-egress-replicas-design.md`

## Global Constraints

- Code, comments, commit messages and Markdown in this repo are in English; UI strings go in all six bundles (`en`, `pt-BR`, `es`, `fr`, `it`, `de`).
- Commits carry no `Co-Authored-By: Claude` line and no Claude Code footer.
- Max 4 egress IPs per tunnel; replica keys `<uuid>` and `<uuid>-r1`..`<uuid>-r3` only.
- Metrics port of replica *i* = `row.metricsPort + 1000 * i`.
- Empty `egressIps` must behave exactly like today (one unit keyed by the tunnel id, no `TUNNEL_EDGE_BIND_ADDRESS` line).
- Sudoers stays anchored regexes (`^...$`); `sudoers.test.ts` must keep passing.
- Run `pnpm test && pnpm typecheck` from the repo root before each commit.

## Review Focus

1. Shrinking the list (2 IPs → 0) must uninstall `<id>-r1` and rewrite `<id>.env` without the bind line — test in Task 4.
2. An IP not assigned on the host (typo, Docker bridge) must be refused before anything is written — test in Task 4.
3. Deleting a tunnel with replicas must remove every replica's unit/env, not only `<id>` — test in Task 4.
4. A tunnel stopped by the user (all replicas inactive) must not be restarted by the watchdog — test in Task 6.
5. One replica restarting (counter reset) must not produce a metrics spike for the summed series — test in Task 7.

---

### Task 1: Shared schemas, types and error code

**Files:**
- Modify: `packages/shared/src/schemas.ts`, `packages/shared/src/types.ts`, `packages/shared/src/errors.ts`
- Modify: `apps/web/src/i18n/{en,pt-BR,es,fr,it,de}.json` (`errors.EGRESS_IP_NOT_LOCAL`)
- Test: `packages/shared/src/schemas.test.ts`

**Interfaces:**
- Produces: `MAX_EGRESS_IPS = 4`; `egressIpsSchema` (array of `z.union([z.ipv4(), z.ipv6()])`, `.max(4)`, refine unique, message `'duplicate IP'`); `replicaKeySchema` (regex `^<uuid>(-r[1-3])?$`, lowercase hex like `uuidSchema`); `updateTunnelSchema.egressIps?: string[]`; `TunnelSettings.egressIps: string[]`; error code `'EGRESS_IP_NOT_LOCAL'`.

- [ ] **Step 1: Write the failing tests**

```ts
it('accepts up to 4 unique IPs', () => {
  expect(egressIpsSchema.parse(['10.1.1.31', '10.1.1.15'])).toEqual(['10.1.1.31', '10.1.1.15']);
  expect(egressIpsSchema.safeParse(['10.1.1.31', '10.1.1.31']).success).toBe(false);
  expect(egressIpsSchema.safeParse(['1.1.1.1', '1.1.1.2', '1.1.1.3', '1.1.1.4', '1.1.1.5']).success).toBe(false);
  expect(egressIpsSchema.safeParse(['10.1.1.300']).success).toBe(false);
  expect(egressIpsSchema.parse([])).toEqual([]);
});
it('accepts replica keys r1..r3 only', () => {
  const id = '6ff42ae2-765d-4adf-8112-31c55c1551ef';
  for (const k of [id, `${id}-r1`, `${id}-r3`]) expect(replicaKeySchema.safeParse(k).success).toBe(true);
  for (const k of [`${id}-r0`, `${id}-r4`, `${id}-r1x`, `${id}/../x`]) expect(replicaKeySchema.safeParse(k).success).toBe(false);
});
```

- [ ] **Step 2: Run** `pnpm --filter @tm/shared test` → FAIL (`egressIpsSchema` not exported).
- [ ] **Step 3: Implement** the exports above; add `'EGRESS_IP_NOT_LOCAL'` to `ERROR_CODES`; add `egressIps: string[]` to `TunnelSettings`; add the error translation to the six bundles, en: `"These IPs are not assigned on this host: {{ips}}. Add them to the host's network first."` (keep `{{ips}}` in every bundle).
- [ ] **Step 4: Run** `pnpm test && pnpm typecheck` → PASS (set `egressIps: []` in `TunnelService.summarize` so the server still typechecks; Task 4 fills it from the row).
- [ ] **Step 5: Commit** `feat(shared): egress IP list and replica key schemas`

### Task 2: Env file bind address, replica keys in backends and sudoers

**Files:**
- Modify: `apps/server/src/services/backend.ts` (`TunnelEnv`), `apps/server/src/services/env-file.ts`, `deploy/sudoers`
- Test: `apps/server/src/services/services.test.ts`, `apps/server/src/services/sudoers.test.ts`, `apps/server/src/services/process-backend.test.ts`

**Interfaces:**
- Consumes: `replicaKeySchema` (Task 1).
- Produces: `TunnelEnv.edgeBindAddress: string | null`; `envFilePath(etcDir, key)` accepts replica keys; `renderEnvFile` emits `TUNNEL_EDGE_BIND_ADDRESS=<ip>` only when set; `parseEnvFile` returns `edgeBindAddress: null` when absent.

- [ ] **Step 1: Write the failing tests**
  - `services.test.ts`: `renderEnvFile({ ..., edgeBindAddress: '10.1.1.31' })` contains the line `TUNNEL_EDGE_BIND_ADDRESS=10.1.1.31`; with `null` it contains no `TUNNEL_EDGE_BIND_ADDRESS`; `parseEnvFile(renderEnvFile(env))` round-trips both; `envFilePath(dir, `${ID}-r2`)` ends with `${ID}-r2.env`; `envFilePath(dir, `${ID}-r4`)` throws `VALIDATION_ERROR`.
  - `sudoers.test.ts`: in "allows exactly the commands the backend runs", repeat install/start/stop/restart/logs/uninstall/follow for `${ID}-r1`; in "rejects argument smuggling" add `systemctl enable cloudflared@${ID}-r9.service` and `systemctl enable cloudflared@${ID}-r1.service.x` → false.
  - `process-backend.test.ts`: `startAll()` with `<id>.env` and `<id>-r1.env` in the dir starts both keys.
- [ ] **Step 2: Run** `pnpm --filter @tm/server test -- services sudoers process-backend` → FAIL.
- [ ] **Step 3: Implement**: `envFilePath` validates with `replicaKeySchema`; env line as above; in `deploy/sudoers` replace each `[0-9a-f]{12}\.service` with `[0-9a-f]{12}(-r[1-3])?\.service` (5 places); fix every existing `TunnelEnv` literal in tests with `edgeBindAddress: null`. Systemd template and `ProcessBackend` need no change.
- [ ] **Step 4: Run** the same command → PASS; run `visudo -cf deploy/sudoers` inside the Debian test container if available, else note it for Task 9.
- [ ] **Step 5: Commit** `feat(server): bind address in env files and replica unit keys`

### Task 3: Replica derivation and storage

**Files:**
- Create: `apps/server/src/tunnels/replicas.ts`, `apps/server/src/tunnels/replicas.test.ts`
- Modify: `apps/server/src/db/database.ts` (migration 5), `apps/server/src/tunnels/tunnel-repo.ts`

**Interfaces:**
- Produces:
  - `TunnelRow.egressIps: string[]`, `TunnelRepo.update(id, { egressIps })` stores JSON.
  - `interface Replica { key: string; bindAddress: string | null; metricsPort: number }`
  - `replicasOf(row: Pick<TunnelRow, 'id' | 'metricsPort' | 'egressIps'>): Replica[]`
  - `aggregateState(states: LocalState[]): LocalState` — priority `failed` > `not-installed` > `activating` > `inactive` > `active`.

- [ ] **Step 1: Write the failing tests** (`replicas.test.ts`)

```ts
const row = { id: ID, metricsPort: 20241, egressIps: [] as string[] };
expect(replicasOf(row)).toEqual([{ key: ID, bindAddress: null, metricsPort: 20241 }]);
expect(replicasOf({ ...row, egressIps: ['10.1.1.31', '10.1.1.15'] })).toEqual([
  { key: ID, bindAddress: '10.1.1.31', metricsPort: 20241 },
  { key: `${ID}-r1`, bindAddress: '10.1.1.15', metricsPort: 21241 },
]);
expect(aggregateState(['active', 'active'])).toBe('active');
expect(aggregateState(['active', 'activating'])).toBe('activating');
expect(aggregateState(['active', 'inactive'])).toBe('inactive');
expect(aggregateState(['inactive', 'failed'])).toBe('failed');
```
  Plus a repo test: a fresh row has `egressIps: []`; `update(id, { egressIps: ['10.1.1.31'] })` then `get(id).egressIps` equals `['10.1.1.31']`.
- [ ] **Step 2: Run** `pnpm --filter @tm/server test -- replicas` → FAIL.
- [ ] **Step 3: Implement**: migration 5 (append to `MIGRATIONS`) `alter table tunnels add column egress_ips text not null default '[]';`; map `egress_ips` ↔ `egressIps` (JSON) in `toRow`/`COLS`; `replicasOf` with a comment `shortcut: port offset 1000·i collides past 1000 tunnels, store ports if that ever matters`.
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): derive tunnel replicas from egress IPs`

### Task 4: TunnelService lifecycle over replicas

**Files:**
- Modify: `apps/server/src/tunnels/tunnel-service.ts`, `apps/server/src/http/context.ts` (pass `localAddresses`)
- Test: `apps/server/src/tunnels/tunnel-service.test.ts`, `apps/server/test/helpers.ts`

**Interfaces:**
- Consumes: `replicasOf`, `aggregateState` (Task 3); `TunnelEnv.edgeBindAddress` (Task 2); `updateTunnelSchema.egressIps`, `EGRESS_IP_NOT_LOCAL` (Task 1).
- Produces: `Deps.localAddresses?: () => string[]` (default: every `address` from `os.networkInterfaces()`); `envFor(row, token, replica)`; `summarize` returns `settings.egressIps` and the aggregated `local`; `update(id, { egressIps })` applies the change.

- [ ] **Step 1: Write the failing tests** (helpers: make `localAddresses` return `['10.1.1.4', '10.1.1.15', '10.1.1.31']`)
  - `update egressIps` on a running tunnel `t`: `[ '10.1.1.31', '10.1.1.15' ]` → `backend.calls` contains `updateEnv ${t.id}`, `install ${t.id}-r1`, `restart ${t.id}`, `restart ${t.id}-r1`; `<etc>/tunnels/${t.id}.env` contains `TUNNEL_EDGE_BIND_ADDRESS=10.1.1.31`; `summary.settings.egressIps` equals the list.
  - then `[]` → calls contain `uninstall ${t.id}-r1`; `${t.id}.env` has no `TUNNEL_EDGE_BIND_ADDRESS`.
  - on a stopped tunnel the change writes env files but calls no `restart`/`start`.
  - `['10.9.9.9']` → rejects with `{ code: 'EGRESS_IP_NOT_LOCAL', status: 400 }`, `details.ips` `['10.9.9.9']`, and `backend.calls` gains nothing.
  - `start`/`stop`/`restart` with two replicas act on both keys; `delete` uninstalls both keys.
  - summary `local` is `'activating'` when `backend.setState(`${id}-r1`, 'activating')` and replica 0 is active.
- [ ] **Step 2: Run** `pnpm --filter @tm/server test -- tunnel-service` → FAIL.
- [ ] **Step 3: Implement**:
  - `installAndStart`, `start`, `stop`, `restart`, `delete` loop `replicasOf(row)` (delete reads the row before removing it).
  - `summarize`: `Promise.all` of replica statuses → `aggregateState`; `activeSince` of replica 0; `settings.egressIps`.
  - `update`: validate local addresses before any write; when `egressIps` or `logLevel`/`protocol` changed: `old = replicasOf(row)`, persist, `next = replicasOf(newRow)`, uninstall old keys missing from `next`, `install` keys not installed / `updateEnv` the others, then restart every `next` key if the aggregated old state was `active` or `activating`; one `grace(id)`.
- [ ] **Step 4: Run** → PASS; run full `pnpm test`.
- [ ] **Step 5: Commit** `feat(server): run tunnels as replicas bound to egress IPs`

### Task 5: Merged logs across replicas

**Files:**
- Modify: `apps/server/src/tunnels/tunnel-service.ts`, `apps/server/src/http/routes/tunnels.ts` (both logs routes call the service)
- Test: `apps/server/src/tunnels/tunnel-service.test.ts`

**Interfaces:**
- Produces: `TunnelService.logs(id: string, lines: number): Promise<LogLine[]>`; `TunnelService.followLogs(id: string, onLine: (l: LogLine) => void): () => void`.

- [ ] **Step 1: Write the failing test**: with replicas `['10.1.1.31','10.1.1.15']`, `backend.emitLog(id, {time:'2026-01-01T00:00:01Z', ...message:'a'})` and `emitLog(`${id}-r1`, {time:'2026-01-01T00:00:00Z', ...message:'b'})` → `logs(id, 10)` messages equal `['[10.1.1.15] b', '[10.1.1.31] a']`; with no egress IPs messages have no prefix; `followLogs` receives lines from both keys and the returned function unsubscribes both.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**: fetch `lines` from every replica, sort by `time`, keep the last `lines`; prefix `[${bindAddress}] ` only when there is more than one replica. Unknown/unmanaged id falls back to `backend.logs(id, lines)` as today.
- [ ] **Step 4: Run** → PASS (`http.test.ts` logs tests unchanged).
- [ ] **Step 5: Commit** `feat(server): merge replica logs`

### Task 6: Watchdog per replica

**Files:**
- Modify: `apps/server/src/watchdog/watchdog.ts`
- Test: `apps/server/src/watchdog/watchdog.test.ts`

**Interfaces:**
- Consumes: `replicasOf`, `aggregateState`.
- Changes: `probeReady(port)` is called once per replica port.

- [ ] **Step 1: Write the failing tests**
  - Two replicas, `probeReady` false only for port 21241, past tolerance → `backend.calls` contains `restart ${id}-r1` and not `restart ${id}`; the `watchdog-restart` event message names `10.1.1.15`.
  - Both replicas `inactive` (user stop) → no calls, no events.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**: skip when `aggregateState` is `inactive`; `healthy` = every replica active and ready; on `restart` restart only the replicas that were not healthy (all of them if none could be singled out); comment the known limit from the spec (state is per tunnel).
- [ ] **Step 4: Run** → PASS.
- [ ] **Step 5: Commit** `feat(server): watchdog checks and restarts each replica`

### Task 7: Metrics summed across replicas

**Files:**
- Modify: `apps/server/src/metrics/sampler.ts`, `apps/server/src/main.ts:15`
- Test: `apps/server/src/metrics/metrics.test.ts`

**Interfaces:**
- Changes: `MetricsSampler.sample(id: string, ports: number[])`; `main.ts` passes `replicasOf(t).map((r) => r.metricsPort)`.

- [ ] **Step 1: Write the failing test**: ports 1 and 2 report `req` 10 and 20, then 15 and 3 (port 2 restarted) → the second point has `requests: 5 + 3 = 8`; `haConnections` is the sum of both; one port unreachable → its contribution is skipped, not an error; all unreachable → `haConnections: null`.
- [ ] **Step 2: Run** → FAIL.
- [ ] **Step 3: Implement**: `Series.last` becomes `Map<number, { req: number; err: number }>`; delta per port with the existing reset rule; push one summed point.
- [ ] **Step 4: Run** → PASS; update existing single-port tests to pass `[port]`.
- [ ] **Step 5: Commit** `feat(server): sum metrics across replicas`

### Task 8: Egress IP list in the Settings tab

**Files:**
- Modify: `apps/web/src/components/tunnel/settings-tab.tsx`, `apps/web/src/i18n/{en,pt-BR,es,fr,it,de}.json`
- Test: `apps/web/src/components/tunnel/settings-tab.test.tsx`

**Interfaces:**
- Consumes: `TunnelSettings.egressIps`, `egressIpsSchema`, `MAX_EGRESS_IPS`, `UpdateTunnel.egressIps`.

- [ ] **Step 1: Write the failing tests**
  - Renders one input per IP in `settings.egressIps`; "Add IP" adds an empty row and is disabled at 4 rows; the remove button drops a row.
  - Typing `10.1.1.31` and `10.1.1.15`, then Save → `PATCH` body equals `{ egressIps: ['10.1.1.31', '10.1.1.15'] }`.
  - An invalid or duplicate IP marks the input as error and disables Save; empty rows are ignored on save.
- [ ] **Step 2: Run** `pnpm --filter @tm/web test -- settings-tab` → FAIL.
- [ ] **Step 3: Implement** inside the existing form, below Protocol: label `tunnel.egressIps`, hint `tunnel.egressIpsHint`, rows of `Input` + remove `Button` (`tunnel.removeIp`), `Button` `tunnel.addIp`; `patch.egressIps` only when the trimmed non-empty list differs from `s.egressIps`. Copy (en):
  - `egressIps`: `"Egress IPs"`
  - `egressIpsHint`: `"Leave empty for one connection through the default route. Each IP runs one replica of the tunnel bound to it; point each IP to a different internet link on your router."`
  - `addIp`: `"Add IP"`, `removeIp`: `"Remove"`
- [ ] **Step 4: Run** `pnpm test` → PASS (i18n key parity included).
- [ ] **Step 5: Commit** `feat(web): edit egress IPs in tunnel settings`

### Task 9: Docs and real test on CT 101

**Files:**
- Modify: `README.md` (section "Dual WAN with egress IPs"), `docs/manual-test-checklist.md`

- [ ] **Step 1: Document**: router policy route per source IP; extra IPs on the host (`address` lines in `/etc/network/interfaces` + `/etc/network/.pve-ignore.interfaces` on Proxmox); Docker needs `network_mode: host` (bridge hides host IPs → `EGRESS_IP_NOT_LOCAL`); verification with `curl --interface <ip> https://ifconfig.me`.
- [ ] **Step 2: Add** the checklist item: tunnel with two egress IPs shows connections from both public IPs; unplugging one WAN keeps the hostname reachable.
- [ ] **Step 3: Real test** (user does credentials): build the release tarball, update CT 101 (`10.1.1.4`), create `tm-e2e-dualwan` in INTERCASE-CLOUDHUB with a route on `cloudhub.com.br`, set egress IPs `10.1.1.31` and `10.1.1.15`; expect Status connections with origin IPs `200.217.60.86` (NIO) and `189.99.107.123` (VIVO); user unplugs one WAN, hostname still answers; check `visudo -cf /etc/sudoers.d/tunnel-manager`; then delete the tunnel, route and CNAME and confirm in the Cloudflare dashboard.
- [ ] **Step 4: Commit** `docs: dual WAN with egress IPs`
