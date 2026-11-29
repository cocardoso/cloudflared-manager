# Cloudflared Manager

> An independent open-source project, **not affiliated with or supported by Cloudflare, Inc.** See [Disclaimer](#disclaimer).

A web UI to create and run **Cloudflare Tunnels** in your homelab. Deploy it as a **Proxmox LXC** (one command, [community-scripts](https://community-scripts.org/scripts/cloudflared) style) or as a **Docker container**. Configure everything from the browser, close the page, and your tunnels stay connected — nothing runs on your desktop.

- Create, stop, restart, edit and delete tunnels (remotely managed through the Cloudflare API).
- Publish services from your network under **any domain of the tunnel's account** (`app.domain-a.com`, `git.domain-b.dev`…), with automatic CNAME creation and removal and DNS-conflict protection.
- Works with **several Cloudflare accounts** behind one token: choose the active ones, see their tunnels in one list filtered by account, and pick the account when creating a tunnel.
- Per-tunnel **keep-alive**: tunnels recover on their own from crashes, hangs, internet outages and reboots.
- Live logs, event history, edge connections and a traffic chart.
- UI in **English, Portuguese (Brazil), Spanish, French, Italian and German**, light and dark themes, built with the Cloudflare dashboard design system ([Kumo](https://www.npmjs.com/package/@cloudflare/kumo)).

## Screenshots

All data below is made up (documentation domains `example.com`/`.net`/`.org`); regenerate with `pnpm build && pnpm --filter @tm/server exec tsx ../../scripts/screenshots.mts`.

![Tunnels across two Cloudflare accounts](docs/screenshots/dashboard.png)

| Public hostnames | Adding a hostname |
|---|---|
| ![Public hostnames of a tunnel](docs/screenshots/tunnel-routes.png) | ![Add public hostname dialog](docs/screenshots/add-hostname.png) |
| **Tunnel status** | **Settings** |
| ![Tunnel details and edge connections](docs/screenshots/tunnel-status.png) | ![Cloudflare accounts and settings](docs/screenshots/settings.png) |

![Dark theme](docs/screenshots/dashboard-dark.png)

## Choose how to run it

| | Proxmox LXC | Docker |
|---|---|---|
| Install | One command on the Proxmox host | `docker compose up -d` |
| Tunnels run as | systemd units (`cloudflared@<id>.service`) | supervised child processes inside the container |
| Updating cloudflared | From the Settings page (apt) | Pull a newer image |
| Privileges | Unprivileged LXC; the UI runs as `tunnelmgr` with a narrow sudoers policy | Non-root user (uid 10001), no `--privileged` |

### Proxmox LXC

In the Proxmox **host** shell:

```bash
bash -c "$(curl -fsSL https://raw.githubusercontent.com/cocardoso/cloudflared-manager/main/proxmox/ct/cloudflared-manager.sh)"
```

Container defaults (adjustable in the installer menus): Debian 13, 1 vCPU, 1 GB RAM, 4 GB disk, unprivileged, x86-64 and ARM64. When it finishes, the installer prints the UI address: `http://<lxc-ip>:8080`.

**Update:** run the same command **inside the LXC** (or `update`, if the shortcut was installed). It updates the OS, `cloudflared` and the UI; tunnels keep running while the UI restarts.

### Docker

With Compose (see [`docker-compose.yml`](docker-compose.yml)):

```bash
curl -fsSLO https://raw.githubusercontent.com/cocardoso/cloudflared-manager/main/docker-compose.yml
docker compose up -d
```

Or directly:

```bash
docker run -d --name cloudflared-manager --restart unless-stopped \
  -p 8080:8080 -v cloudflared-manager-data:/data \
  ghcr.io/cocardoso/cloudflared-manager:latest
```

The UI is at `http://<docker-host>:8080`. All state (database, encryption key, tunnel credentials) lives in the `/data` volume — back it up and keep it private.

The container runs as uid `10001`. Named volumes (as above) get the right owner automatically; for a bind mount, create the directory first and hand it over: `mkdir -p ./data && sudo chown 10001:10001 ./data`, then use `-v ./data:/data`.

**Networking:** inside the container `127.0.0.1` is the container itself. Point routes at LAN addresses (`http://192.168.1.10:8123`), at another Compose service by name (`http://homeassistant:8123`), or at the Docker host (`http://host.docker.internal:8080` on Docker Desktop, the host's LAN IP on Linux). On Linux you can also use `network_mode: host` (commented out in the compose file) so `127.0.0.1` means the host.

**Update:** `docker compose pull && docker compose up -d`. Tunnels are restarted with the new image and come back automatically; tunnels you stopped stay stopped. `cloudflared` is bundled in the image: a scheduled workflow opens a pull request whenever Cloudflare ships a new version, and the next release carries it.

Images are multi-arch (`linux/amd64`, `linux/arm64`) and tagged `latest`, `<major>.<minor>` and `<version>`.

## First access

1. **Create the admin**. Any password is accepted; a meter shows its strength and 12+ characters mixing letters, numbers and symbols are recommended.
2. **Connect Cloudflare**: click **Create token in Cloudflare**. The dashboard opens with the permissions already filled in; confirm, copy the token and paste it. You only do this once. Permissions used:
   - Account → Cloudflare Tunnel → Edit
   - Zone → DNS → Edit
   - Zone → Zone → Read
   - Account → Account Settings → Read (lets the app see accounts that have no domain yet)
   - Account and zone resources: all

   If the token reaches several accounts, pick the ones the app should work with (all are checked by default); you can change this later in **Settings**, where accounts the token reaches later also show up, unchecked. When you create a tunnel you choose its account, and its public hostnames can only use domains of that same account (Cloudflare only routes a tunnel's traffic for DNS records in the tunnel's own account).

The token is stored encrypted (AES-256-GCM) and is never sent back to the browser. Each tunnel's own token is kept in a `0600` file and passed to `cloudflared` through its environment, never on the command line.

## How keep-alive works

1. `cloudflared` keeps 4 connections to the Cloudflare edge and reconnects by itself when the network drops.
2. The process is supervised: by systemd (`Restart=always`) on Proxmox, by the app itself in Docker (restart 5 s after any exit). Both start tunnels at boot, except the ones you stopped.
3. A **watchdog** checks each tunnel's `/ready` endpoint every 30 s. If a tunnel stays unhealthy longer than its tolerance (default 2 min) — for example a hung process — it restarts it with exponential backoff (30 s → 10 min). After 5 failed attempts it gives up and shows an alert, and it clears on its own when the tunnel recovers. Without internet access it restarts **nothing** and waits for the network to return.

## Dual WAN with egress IPs

With two internet links, one tunnel can leave through both: Cloudflare spreads the traffic over them and keeps serving when one link fails. Each **egress IP** in the tunnel's Settings runs one replica of the tunnel (`cloudflared` with `--edge-bind-address`), so your router can send each replica through a different link. With no egress IPs, the tunnel runs a single replica through the default route, as before.

1. Give the host one extra IP per link, in the same network. On a Proxmox LXC (Debian), add them to `eth0` in `/etc/network/interfaces` and keep Proxmox from rewriting the file:
   ```
   iface eth0 inet static
   	address 10.1.1.4/24
   	address 10.1.1.31/24
   	address 10.1.1.15/24
   	gateway 10.1.1.1
   ```
   then `touch /etc/network/.pve-ignore.interfaces && ifreload -a`. Keep these IPs out of the router's DHCP pool.
2. On the router, add a policy route per IP: source `10.1.1.31` → link A only, source `10.1.1.15` → link B only.
3. Check each path: `curl --interface 10.1.1.31 https://ifconfig.me` and `curl --interface 10.1.1.15 https://ifconfig.me` must print the two different public IPs.
4. In the tunnel's **Settings**, add both IPs as egress IPs and save. The **Status** tab then lists connections from both public IPs, and the dashboard's **Replicas** column shows each link's health (green 4/4, amber partial, red down) next to its requests per minute; the **Load** column shows every tunnel's requests per minute with a sparkline of the last 15 minutes.

What you see on the tunnel's **Status** tab:

- **Replicas**: one row per egress IP with its process state and how many of its 4 edge connections are up — *Connected (4/4)*, *Partial (1–3/4)* or *Not connected*. Right after a link fails, a replica may keep one connection for a while: the router can carry an already open UDP flow over the other link, and QUIC survives the address change. New connections through the failed link are refused, so the count drops to 0 once that flow ends or the replica restarts.
- **Traffic**: one requests line per egress IP plus total errors, with a legend showing each line's value for the last minute. Cloudflare picks the replica for each request, so the split between links is not exactly even.
- **Logs**: each line starts with its replica's egress IP, e.g. `[10.1.1.31]`.

When a replica's own link is down, the watchdog does not restart it — restarting cannot bring a link back. It records a *Link down* event with the IP once and *Link back* when it returns; the tunnel keeps serving through the other links. If every link is down, it behaves as without internet.

The app refuses IPs that are not assigned on the host, and loopback or link-local addresses. In Docker, the container only sees the host's IPs with `network_mode: host`.

## Configuration

Environment variables (the Proxmox unit and the Docker image already set sensible values):

| Variable | Default | Purpose |
|---|---|---|
| `PORT` | `8080` | HTTP port of the UI/API |
| `HOST` | `0.0.0.0` | Listen address |
| `DATA_DIR` | `/var/lib/tunnel-manager` (Docker: `/data`) | SQLite database |
| `ETC_DIR` | `/etc/tunnel-manager` (Docker: `/data/etc`) | Encryption key and per-tunnel env files |
| `SERVICE_BACKEND` | `systemd` (Docker: `process`) | `systemd`, `process` or `fake` (development) |
| `CLOUDFLARED_BIN` | `cloudflared` | Binary used by the `process` backend |
| `COOKIE_SECURE` | `false` | Set `true` when the UI is served over HTTPS |
| `WEB_DIST` | bundled | Directory of the built web UI |
| `CF_API_BASE` | Cloudflare API | Override for testing against a fake API |

## Development

Requirements: Node 22.13+ (production uses Node 24) and pnpm 9.

```bash
pnpm install
pnpm dev:fake-cf                              # fake Cloudflare API at http://127.0.0.1:18787 (token: fake-token-0123456789abcdefghij)
CF_API_BASE=http://127.0.0.1:18787 pnpm dev   # server (simulated backend) + web at http://localhost:5173
```

Omit `CF_API_BASE` to use the real API. The `fake` backend (the `pnpm dev` default) simulates systemd, so it runs on macOS.

| Command | What it does |
|---|---|
| `pnpm test` | Unit tests (server, web, shared) |
| `pnpm typecheck` | TypeScript across all packages |
| `pnpm e2e` | Full browser flow (Playwright) against the fake Cloudflare API |
| `docker build -t cloudflared-manager:dev .` | Builds the Docker image locally |
| `bash scripts/package-release.sh v0.2.0` | Builds the Proxmox release tarball into `release/` |
| `bash scripts/set-repo.sh owner/repo` | Points the scripts, compose file and README at a fork |

### Releasing

`git tag vX.Y.Z && git push --tags` runs the `release` workflow: after the tests pass it publishes the Proxmox tarball as a GitHub Release (downloaded by the installer) and pushes the multi-arch image to `ghcr.io/cocardoso/cloudflared-manager`.

The first time an image is pushed, GitHub creates the package as **private**; make it public once under *Package settings → Change visibility* so anonymous `docker pull` works.

## Layout

```
proxmox/ct/         script that runs on the Proxmox host (creates the LXC)
proxmox/install/    script that runs inside the LXC
deploy/             systemd units and sudoers shipped in the release tarball
Dockerfile          Docker image (process backend)
docker-compose.yml  Compose example
packages/shared/    zod schemas and API types
apps/server/        Fastify: Cloudflare API, service backends, watchdog, SQLite
apps/web/           React + Kumo + i18n (en, pt-BR, es, fr, it, de)
e2e/                Playwright tests
docs/               designs, plans and the manual test checklist
```

## Known limitations

- In an unprivileged LXC or a container, `cloudflared` may log warnings about QUIC UDP buffers and `ping_group_range` (ICMP proxy). They do not affect operation; you can force the `http2` protocol in the tunnel settings.
- Tunnels configured with a local `config.yml` are shown read-only.
- A single admin user.
- With egress IPs, a replica whose own link is down only waits for it (no restarts). The watchdog state is still per tunnel: once a replica with a working link exhausts its restarts, the others are not restarted either until it recovers. Egress IPs are host-specific and are not part of backups.

## License

[MIT](LICENSE) © 2026 Cesar Cardoso.

## Disclaimer

Cloudflared Manager is an independent open-source project. It is **not affiliated with, endorsed, sponsored or supported by Cloudflare, Inc.** Do not contact Cloudflare support about this app; report issues in this repository instead.

Cloudflare, the Cloudflare logo, Cloudflare Tunnel and `cloudflared` are trademarks of Cloudflare, Inc., used here only to describe what the app works with. The UI is built with [Kumo](https://www.npmjs.com/package/@cloudflare/kumo), Cloudflare's open-source design system, under its own license; the `cloudflared` binary is downloaded from Cloudflare and distributed under its license.
