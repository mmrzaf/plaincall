# Deploying PlainCall

This guide sets up PlainCall and LiveKit with Docker Compose behind an existing Traefik.

## How the pieces connect

```
Internet
  |
  +-- call.example.com  -- Traefik (443/tcp, TLS) -- plaincall:8080
  |
  +-- rtc.example.com   -- Traefik (443/tcp, TLS) -- livekit:7880   signalling
  |
  +-- server address :7882/udp ---------------------- livekit:7882   media
  |
  +-- server address :7881/tcp ---------------------- livekit:7881   media fallback
  |
  +-- optional :443/udp and :5349/tcp --------------- livekit        TURN relay
```

Media never passes through Traefik. It goes straight to the server's own ports.

## What you need

- A Linux server with Docker and the Compose plugin.
- Traefik already running, with a `websecure` entry point, working certificates, and an external Docker network named `proxy`.
- Two DNS names pointing at the server, for example `call.example.com` and `rtc.example.com`.
- The server's public IP address, set as `PLAINCALL_SERVER_PUBLIC_IP`. LiveKit advertises it to browsers, and PlainCall never asks an outside service for it.
- These ports open in the server's firewall:
  - `443/tcp` for Traefik, if not already open.
  - `7881/tcp` and `7882/udp` for LiveKit media.

Confirm the Traefik network exists before you start: `docker network inspect proxy`.

The RTC name carries WebSocket signalling for media, so it must reach the server directly. If your DNS provider offers a CDN or proxy, turn it off for the RTC name (DNS-only). The main name can be proxied.

## Set up

```sh
cd deploy
cp .env.example .env
../scripts/generate-secrets.sh alice   # prints a LiveKit key, secret and a member key
```

Edit `.env`: paste the generated values, set `PLAINCALL_DOMAIN` and `PLAINCALL_RTC_DOMAIN`, then start everything.

```sh
docker compose up -d
docker compose ps
curl https://call.example.com/healthz   # ok
```

Open `https://call.example.com`, choose a room name, open the "I have a host key" section and enter your key. Anyone else opening the same room link and entering a name is admitted while you are in the room.

## Members and keys

`PLAINCALL_KEYS` holds one entry per person, as `label:secret` separated by commas:

```
PLAINCALL_KEYS=alice:3f9c1e...,bob:a81d77...
```

To add someone, generate a secret with `openssl rand -hex 16` and add an entry. To revoke someone, delete their entry. Apply changes with:

```sh
docker compose up -d
```

Logs record which label joined a room or performed an action, never the secret.

## Branding

PlainCall can carry your name, colour and logo. Every setting is optional and goes in `.env`:

| Variable | What it does |
| --- | --- |
| `PLAINCALL_BRAND_NAME` | Name in page titles, the start page and the join page header, up to 40 characters. Default `PlainCall`. |
| `PLAINCALL_BRAND_NOTICE` | One line of plain text on the start and join pages, up to 300 characters, such as who the calls are for or where to get help. |
| `PLAINCALL_BRAND_ACCENT` | Accent colour as `#rrggbb`, for buttons, focus rings and highlights. It must reach 3:1 contrast against the dark panels so focus stays visible. Button text turns black or white to stay readable, and accent-coloured text is lightened where it needs to be. |
| `PLAINCALL_BRAND_LOGO` | Path to a logo (up to 256 KB), shown on the start page and in the join page header. |
| `PLAINCALL_BRAND_FAVICON` | Path to a favicon (up to 128 KB). |

Images may be PNG, JPEG, GIF, WebP, ICO or SVG. The type is read from the file's content, not its name. SVG files with scripts, event handlers or `foreignObject` are refused. With the Compose file, put the images in `deploy/brand/` next to `compose.yml` (or the directory named by `PLAINCALL_BRAND_DIR`) and refer to them as `/run/brand/logo.svg`. The container reads them as an unprivileged user, so keep them world-readable.

PlainCall checks everything at startup and refuses to start with a clear message when a setting is wrong. Images are read once, so run `docker compose up -d --force-recreate plaincall` after changing them.

## Logs

```sh
docker compose logs -f plaincall
docker compose logs -f livekit
```

PlainCall writes one JSON line per request and per moderation action. They contain room names, client addresses and the label of the key that was used. They never contain keys, access tokens, display names or media. Room names are part of every page address, so proxy and CDN access logs contain them too.

## Monitoring

`GET /healthz` answers `ok` while the process runs; the container health check uses it. `GET /readyz` answers `ok` only when LiveKit's API answers too, and `503 not ready` otherwise. Use it after a deploy, or in an uptime monitor. It checks LiveKit at most once every five seconds, and logs the reason when it fails.

Set `PLAINCALL_METRICS_ADDR=:9090` in `.env` to serve Prometheus metrics at `http://plaincall:9090/metrics`. The port is not published and Traefik does not route it, but every container on the `internal` and `proxy` networks can reach it, so scrape it from there and do not publish it: the numbers describe how the installation is used. Each scrape also checks LiveKit, at most once every five seconds. They are:

| Metric | Labels | Meaning |
| --- | --- | --- |
| `plaincall_http_requests_total` | `route`, `status` | Requests answered. `route` is the route pattern, such as `POST /api/join`, never a room name. |
| `plaincall_http_request_duration_seconds` | `route` | Time to answer. Waiting guests' join requests are held for up to 25 seconds and count in full. |
| `plaincall_join_tokens_issued_total` | `role` | People let into calls, as `member` or `guest`. |
| `plaincall_livekit_requests_total` | `method`, `outcome` | Calls to LiveKit's API: `ok`, `not_found` or `error`. |
| `plaincall_livekit_request_duration_seconds` | `method` | Time LiveKit's API takes to answer. |
| `plaincall_livekit_up` | | `1` when the last readiness check reached LiveKit, `0` when it did not. |

Rising `401` and `403` counts on `POST /api/join` mean wrong keys or refused guests; `429` means the rate limit; `error` outcomes from LiveKit mean PlainCall cannot manage rooms. LiveKit can export its own metrics too, with `prometheus_port` in `livekit.yaml`.

## Sizing

Capacity is set by the server's network bandwidth and CPU, not by PlainCall. Each participant sends one video stream and receives everyone else's, so traffic grows quickly with room size. LiveKit lowers quality automatically when links are constrained.

`PLAINCALL_MAX_PARTICIPANTS` in `.env` caps a room (20 by default). PlainCall gives every room this limit when a host starts it, and tells the next person that the room is full. Change it and run `docker compose up -d` to apply it to rooms started afterwards.

Each person receives a stream from everyone else, so the server's outbound traffic grows roughly with the square of the room size. As a rough guide with everyone's camera on in a gallery, and no screen share:

| People | Server outbound |
| --- | --- |
| 8 | about 20 Mbps |
| 12 | about 50 Mbps |
| 20 | about 150 Mbps |

A screen share adds about 3 Mbps for every viewer at the moment the slide changes. If the server's uplink is smaller than these numbers, lower the limit, or ask people to start with cameras off. Measure your own uplink before raising the limit.

## Optional: TURN for restrictive networks

Some corporate or mobile networks block the UDP and TCP ports media uses. LiveKit's built-in TURN relay lets those people connect over `443` and `5349`.

1. Add a DNS name such as `turn.example.com` pointing at the server.
2. Put a certificate for it in `deploy/turn-certs/` as `tls.crt` and `tls.key`.
3. In `livekit.yaml`, uncomment the `turn` section and set `domain`.
4. Start with the extra ports and certificate mount:

```sh
docker compose -f compose.yml -f compose.turn.yml up -d
```

Port `443/udp` must be free on the host. TURN over TLS uses `5349/tcp` because Traefik already holds `443/tcp` on a single-address server. To cover the strictest firewalls, give TURN its own public address or put it behind a layer-4 load balancer and advertise `443/tcp`.

## Webhooks and room creation

`livekit.yaml` makes LiveKit send its webhooks to `http://plaincall:8080/api/livekit/webhook`, signed with the API key in `LIVEKIT_WEBHOOK_API_KEY` (Compose sets it to `LIVEKIT_API_KEY`). PlainCall uses them to admit waiting guests the moment a host arrives and to disconnect anyone a lock or a removal refuses. It also sets `room.auto_create: false`, so only a host can open a room.

If you run LiveKit some other way, keep both settings. Without webhooks, guests are still admitted, up to 25 seconds late, but locks and removals do not hold against tokens issued earlier, and PlainCall logs `no webhooks from LiveKit` a minute after a host joins.

PlainCall keeps what it knows about locks and removals in memory, and LiveKit stays the record. Run one PlainCall for each LiveKit. After a restart, PlainCall reads each room back from LiveKit when someone next joins it; a locked room then admits only the people already in it.

## Upgrading

```sh
docker compose pull
docker compose up -d
```

Set `PLAINCALL_IMAGE` (for example `ghcr.io/mmrzaf/plaincall:1.0.0`) and `LIVEKIT_VERSION` in `.env` to control when versions change. Active calls are dropped while containers restart. Guests who are waiting keep waiting, since their browsers ask again. Reload tabs that were open before an upgrade, so everyone in a call runs the same version.

When upgrading from a release before webhooks, take the new `compose.yml` and `livekit.yaml` from `deploy/` as well. `.env` needs no changes.

Upgrade one component at a time, and check a two-person call after each:

```sh
docker compose pull plaincall && docker compose up -d plaincall
docker compose pull livekit && docker compose up -d livekit
```

Run the checks in [TESTING.md](TESTING.md) after a LiveKit upgrade.

## Releases

Pushing a tag such as `v1.0.0` runs every check, then publishes:

- The multi-architecture image `ghcr.io/mmrzaf/plaincall`, tagged with the version, and for final releases also `major.minor` and `latest`.
- A GitHub release with `plaincall_linux_amd64` and `plaincall_linux_arm64` (the web app is inside), the linux/amd64 image as a `.tar.gz` for hosts without registry access (`gunzip -c file | docker load`), and `SHA256SUMS`.

Tags with a suffix, such as `v1.0.0-beta.1`, are marked as pre-releases and do not move `latest`. To publish an existing tag again, run the release workflow by hand and give it the tag.

## Deploying with Gitman

`.gitman.yml` builds the image on the Gitman host for every run on `develop` and `main`, and deploys `v*` tags to `/srv/apps/plaincall`. That directory needs a `.env` made from `deploy/.env.example`. Each deploy rewrites `docker-compose.yml` and `livekit.yaml` there, sets `PLAINCALL_IMAGE` to the image it built, and runs `docker compose up -d`. To use TURN, add `compose.turn.yml` yourself and run Compose with both files by hand.

## Without Traefik

Any reverse proxy that terminates TLS and forwards WebSockets works. Proxy the main name to `plaincall:8080` and the RTC name to `livekit:7880`. Keep `PLAINCALL_TRUST_PROXY_HEADERS=true` only if the proxy sets `X-Forwarded-For` itself. PlainCall trusts the last address in it and nothing before. Waiting guests' requests are held for up to 25 seconds, and PlainCall ends any response after 45, so give the proxy a response timeout of at least 45 seconds.

## Troubleshooting

**Nothing loads.** Check `docker compose ps` and `docker compose logs plaincall`. A configuration mistake makes PlainCall exit with a message naming the variable.

**"The call server is not responding".** PlainCall cannot reach LiveKit. Check `docker compose logs livekit` and that `LIVEKIT_API_URL` is `http://livekit:7880`.

**The container starts but stays unhealthy.** The health check calls `/plaincall healthcheck`, which asks `/healthz` on `PLAINCALL_ADDR`. Read `docker compose logs plaincall`. PlainCall exits at start if a setting is missing or a key is too short.

**Guests see "Waiting for the host" forever.** A host must be in the room. Hosts join by entering a key on the join screen.

**The log says `no webhooks from LiveKit`.** LiveKit cannot reach PlainCall, or signs with another key. Check the `webhook` section of `livekit.yaml`, that `LIVEKIT_WEBHOOK_API_KEY` equals `LIVEKIT_API_KEY`, and `docker compose logs livekit` for delivery errors.

**The call connects but nobody's video or sound arrives.** Media ports are blocked. Confirm `7881/tcp` and `7882/udp` are open in the server firewall and any cloud security group. When UDP is blocked but `7881/tcp` is open, media falls back to TCP with lower quality. If some networks still fail, enable TURN. Also check that the RTC name is DNS-only and resolves to the server's public address.

**The browser cannot use the camera or microphone.** Pages must be served over `https://`. Also check the browser's site permissions.

**Everyone shares one rate limit.** Behind a reverse proxy, set `PLAINCALL_TRUST_PROXY_HEADERS=true` so the client address is read from `X-Forwarded-For`. PlainCall uses the last address there, the one that connected to your proxy. With a CDN in front of the proxy that is the CDN's own address, so everyone who comes through the same CDN server shares a limit, unless your proxy is set up to put the real client address last.
