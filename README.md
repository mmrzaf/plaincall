# PlainCall

Simple, self-hosted video calls. Pick a room name, share the link, talk.

- **No accounts, no database.** Rooms are names in the address, like `call.example.com/standup`.
- **Hosts hold a key.** Type it once and the browser remembers it. A host can open any room, mute people, remove them, lock the room and end the call.
- **Guests need only a name.** They get in only while a host is in the room, so a forgotten link is useless when nobody from your team is around. In a locked room they ask to join, and a host lets them in.
- **Calls work well.** Camera, microphone, screen sharing with audio, chat, raised hands, pinning someone's tile, device switching, active-speaker highlight, keyboard shortcuts, video that adapts to each viewer's screen and connection, a data saver for weak connections, and connection details for when a call goes wrong.

All media goes through [LiveKit](https://livekit.io), a proven open-source media server. PlainCall is a small Go service that serves the web app and hands out LiveKit access tokens, plus a plain TypeScript front end.

## How it works

```
browser ──https──► Traefik ──► plaincall   web app and /api (Go)
   │                               │
   │                               │  access tokens, room management
   └──wss / udp / tcp──► LiveKit ◄─┘
```

**Rooms** exist only while someone is in them. Any name of 3 to 48 letters, digits and hyphens works. The start page can also make a random name such as `kfj-2hd-9xq` for calls that should not be guessable.

**Hosts** are people who present a member key. Keys are set by the operator, one per person, so a single person's access can be removed without affecting anyone else. Hosts can join a room at any time, see who is there, mute or remove people, lock the room, answer requests to join, and end the call for everyone.

**Video adapts on its own.** Cameras go out in three sizes, and each viewer receives the one that fits their tile and their connection. Whoever shares their screen says what it is for, and can switch while sharing: *Text and slides* (the default) keeps every pixel sharp at a modest frame rate, *Video and motion* keeps playback smooth. Shared audio goes out in stereo at music quality, without the voice processing a microphone gets. If you talk while muted, PlainCall tells you so. Each viewer can turn on a **data saver** in Settings: *Smaller video* receives cameras at their smallest size and leaves shared screens sharp, *Audio only* stops all video both ways. The browser remembers both choices.

**Dropped connections come back.** LiveKit resumes short drops on its own. When a drop outlasts that, PlainCall joins again as the same person, with the microphone and camera as they were, and keeps trying for five minutes while the network or the server is away. A guest who was let in comes back in without asking, even into a locked room; a removed guest does not.

**Chat** sits next to People and Settings. Messages go straight between the browsers in the call and are not stored, so someone who joins later does not see earlier messages. Web addresses in them can be clicked.

**Raise hand** puts a hand on your tile and moves you to the top of the People list; a host can lower it. **Keyboard shortcuts:** M mutes, V toggles video, H raises a hand, C and P open chat and people, holding Space talks while muted, and ? lists them.

**Pinning** shows one person large for the viewer who pinned them. It changes nothing for anyone else.

**Closing the tab** during a call with others asks first, for hosts and for whoever is sharing their screen.

**Guests** enter a name. If a host is in the room, they join. If not, they see a waiting screen and join the moment a host arrives. If the room is locked, they ask to join instead: every host sees the request and can let them in or turn them away, and unlocking the room lets everyone waiting in. A chime and the tab's title point out a request to hosts, and tell a guest who had to wait that they are in; Settings can turn the chime off. If every host leaves, guests already in the call stay until they leave or a host ends it.

## Quick start for development

You need Go, Node, and the `livekit-server` binary ([install instructions](https://docs.livekit.io/home/self-hosting/local/)).

```sh
make dev
```

This starts LiveKit, the Go server and the Vite dev server, and prints a host key. Open http://localhost:5173.

## Running it for real

See [docs/DEPLOYMENT.md](docs/DEPLOYMENT.md) for a Docker Compose setup behind Traefik.

To run the binary yourself:

```sh
make build
PLAINCALL_KEYS="alice:$(openssl rand -hex 16)" \
LIVEKIT_URL=wss://rtc.example.com \
LIVEKIT_API_KEY=... LIVEKIT_API_SECRET=... \
./bin/plaincall
```

Browsers only allow camera and microphone access on `https://` pages (and `localhost`), so put PlainCall behind a TLS-terminating proxy.

## Configuration

PlainCall reads environment variables.

| Variable | Required | Meaning |
| --- | --- | --- |
| `PLAINCALL_KEYS` | yes | Member keys as `label:secret`, separated by commas. Secrets need 16 or more characters and no spaces. The label appears in logs. |
| `LIVEKIT_URL` | yes | Public `ws://` or `wss://` address of the LiveKit server, as browsers reach it. |
| `LIVEKIT_API_KEY` | yes | LiveKit API key. |
| `LIVEKIT_API_SECRET` | yes | LiveKit API secret. |
| `LIVEKIT_API_URL` | no | Address this server uses to call LiveKit. Defaults to `LIVEKIT_URL` with `http(s)`. Set it to the internal address, such as `http://livekit:7880`, when both run in one Compose stack. |
| `PLAINCALL_ADDR` | no | Listen address. Default `:8080`. |
| `PLAINCALL_MAX_PARTICIPANTS` | no | People per room, 2 to 500. Default `20`. A full room tells the next person it is full. |
| `PLAINCALL_METRICS_ADDR` | no | A second listen address, such as `:9090`, serving Prometheus metrics at `/metrics`. Off by default. Keep it off the public network. See [Monitoring](docs/DEPLOYMENT.md#monitoring). |
| `PLAINCALL_TRUST_PROXY_HEADERS` | no | `true` when behind a reverse proxy, so rate limits use the last address in `X-Forwarded-For`, the one your own proxy adds. Default `false`. |
| `PLAINCALL_BRAND_NAME`, `_NOTICE`, `_ACCENT`, `_LOGO`, `_FAVICON` | no | Present PlainCall under your own name, colour and images. See [Branding](docs/DEPLOYMENT.md#branding). |

## HTTP API

The web app is the only intended client.

| Endpoint | Body | Result |
| --- | --- | --- |
| `POST /api/join` | `{"room", "name", "key"?, "request"?, "wait"?, "rejoin"?}` | `{"url", "token", "role", "rejoin"}`, or `409 waiting_for_host`, `409 knocking` with `"request"`, `403 denied`, `409 room_full`, `401 invalid_key`. A guest asks again with `"wait": true` (and the `request` id while knocking); the server holds that request for up to 25 seconds until a host arrives or answers. `rejoin` is the proof from an earlier answer, valid for 12 hours, to come back as the same participant after a lost connection; a removed guest gets `403 removed`. |
| `POST /api/rooms/{room}/kick` | `{"identity"}` | Removes a participant. Needs `Authorization: Bearer <key>`. |
| `POST /api/rooms/{room}/mute` | `{"identity"}` or `{"all": true}` | Mutes one person's microphone, or every guest's. Needs a key. People can unmute themselves. |
| `POST /api/rooms/{room}/lock` | `{"locked": true}` | Locks or unlocks the room. Needs a key. |
| `POST /api/rooms/{room}/end` | none | Ends the call for everyone. Needs a key. |
| `GET /api/rooms/{room}/knocks` | | `{"version", "knocks": [{"id", "name", "since"}]}`: who is asking to join. Needs a key. Hosts in the call also get a data message on the `plaincall.knocks` topic whenever it changes. A participant could forge that message, so treat it as a hint to read the list again. |
| `POST /api/rooms/{room}/knocks/{id}` | `{"admit": true}` or `false` | Lets the person in or turns them away. Needs a key. |
| `POST /api/livekit/webhook` | LiveKit event | Receives LiveKit's signed webhooks. Anything not signed with the LiveKit API secret is refused. |
| `GET /healthz` | | `ok` while the process runs. The container health check uses it. |
| `GET /readyz` | | `ok`, or `503 not ready` when LiveKit's API does not answer. |

A participant's role travels inside the signed LiveKit token as the `role` attribute, so it cannot be changed by the browser.

## Things worth knowing

- **Room names are guessable.** Anyone who knows `/standup` can wait there, and will be admitted whenever a host is present. For sensitive calls use a random room and lock it once everyone has arrived.
- **Removing someone disconnects them and refuses the connection they had.** They can still ask to join again like any guest, so lock the room to decide whether they come back.
- **Locks and removals rely on LiveKit's webhooks.** PlainCall checks every new participant against them, which also covers tokens handed out before a lock. If the webhooks do not arrive, PlainCall logs an error a minute after a host joins.
- **A lock lasts as long as the room does.** It is kept in the LiveKit room and is forgotten a couple of minutes after the last person leaves.
- **Keys are passwords.** Anyone with a key is a host everywhere. The browser stores it in local storage, so use the "Forget key" link on shared computers. To revoke someone, remove their entry from `PLAINCALL_KEYS` and restart.
- **Chat is not stored or logged**, and messages pass through the media server like the video does.
- **Muting is a request.** A host can mute someone's microphone, and that person can turn it back on.
- **Wrong keys are rate-limited**: 10 per ten minutes per address. Other API requests are limited to 600 a minute per address, enough for an office behind one address to join at once. An IPv6 `/64` network counts as one address.
- **Calls are encrypted between each browser and the media server, not end to end.** The server operator can technically see media.
- **Screen-share audio** works in Chrome, Edge and other Chromium browsers when sharing a browser tab (and on Windows or ChromeOS, the whole system). Firefox and Safari share video only. Phones cannot share their screens from a browser.

## What PlainCall is not

These are deliberate, to keep it small and private:

- **No recording, transcripts or AI summaries.** Nothing about a call outlives it.
- **No accounts, directory or scheduling.** A room is a name; a host is whoever holds a key.
- **No dial-in, federation or calls to other systems.**
- **One PlainCall per LiveKit.** It keeps room state in memory, derived from LiveKit, so it does not run as several copies behind a load balancer.

[docs/SECURITY.md](docs/SECURITY.md) explains who can see what.

## Repository layout

```
cmd/plaincall/     program entry point and container health check
internal/config/   environment settings and member keys
internal/rtc/      LiveKit access tokens, room management and webhooks
internal/rooms/    what PlainCall remembers about rooms: locks, removals, requests to join
internal/server/   HTTP handlers, security headers, static files
internal/ratelimit small fixed-window rate limiter
internal/metrics   counters and histograms in the Prometheus text format
web/               the browser app (TypeScript, Vite) and its embedding
deploy/            Docker Compose files and LiveKit settings
e2e/               browser tests (Playwright)
docs/              deployment guide, security notes and test notes
```

The front end is plain TypeScript with no framework. Its only runtime dependencies are `livekit-client` and the `lucide` icon set.

## Development

```sh
make check   # formatting, vet, Go tests with race detector, web typecheck, tests and build
make test    # tests only
make e2e     # browser tests against a fresh local LiveKit and server, see e2e/README.md
```

The Go tests use a fake LiveKit. To also test against a real one:

```sh
livekit-server --dev &
LIVEKIT_TEST_URL=http://127.0.0.1:7880 go test ./internal/rtc
```

## License

MIT. See [LICENSE](LICENSE) and [THIRD_PARTY.md](THIRD_PARTY.md).
