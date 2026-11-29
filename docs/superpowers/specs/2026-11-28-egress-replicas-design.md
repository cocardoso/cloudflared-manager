# Egress replicas (dual WAN) — design

## Problem

A host behind a router with two internet links (e.g. NIO and VIVO) wants one tunnel reachable through both
links: Cloudflare should spread traffic over both and keep serving when one link fails. Cloudflare already
supports this with **replicas** (several `cloudflared` processes running the same tunnel token); each
replica must leave through a different link. The router pins a link per **source IP** (policy routes),
and `cloudflared` picks its source IP with `--edge-bind-address` (`TUNNEL_EDGE_BIND_ADDRESS`).

Today the manager runs exactly one process per tunnel, keyed by the tunnel id everywhere (env file, systemd
unit, process map, metrics port, watchdog).

## Decisions

- **Per-tunnel list of egress IPs**, edited in the tunnel's Settings tab. Optional:
  - empty list → one replica, no bind (today's behavior, nothing changes for existing tunnels);
  - N IPs (max 4) → N replicas, replica *i* bound to IP *i*.
- **Replica keys**: replica 0 keeps the tunnel id (`cloudflared@<id>.service`, `<id>.env`) so existing
  installs need no migration of units; replica *i ≥ 1* is `<id>-r<i>` (`cloudflared@<id>-r1.service`,
  `<id>-r1.env`). The systemd template (`%i`) already handles it; sudoers widens to `(-r[1-3])?`.
- **Metrics port** of replica *i* = tunnel metrics port + 1000·*i* (no storage, no allocation).
- **Validation**: IPv4/IPv6, unique, max 4, and each IP must be assigned on this host (`EGRESS_IP_NOT_LOCAL`),
  which also catches Docker bridge networking where host IPs are not visible.
- **Lifecycle**: start/stop/restart/delete act on every replica. Changing the list uninstalls removed
  replicas, writes the env of every remaining one and restarts them if the tunnel was running.
- **Status**: the tunnel's local state aggregates the replicas (`failed` > `not-installed` > `activating` >
  `inactive` > `active`). Per-replica edge health is already visible through the connections' `originIp`.
- **Watchdog**: a tunnel is healthy only if every replica is active and ready; a restart restarts only the
  unhealthy replicas. Watchdog state stays per tunnel (known limit: one replica stuck in `failing` blocks
  restarts of the others until it recovers).
- **Logs**: merged by time across replicas, prefixed with `[<ip>]` when there is more than one.
- **Metrics**: summed across replicas, with counter-reset detection per replica.
- **Backup**: egress IPs are host-specific and are not exported or restored.

## Out of scope

Per-replica UI status, per-replica watchdog state, Cloudflare Load Balancing, configuring host IPs or the
router from the app.
