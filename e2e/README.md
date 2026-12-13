# Browser tests

Playwright tests that drive real browsers through PlainCall against a real LiveKit server. They live apart from `web/` so the app has no test-browser dependency.

## Run

```sh
cd e2e && npm ci && npx playwright install chromium firefox webkit   # once
make e2e                                    # from the repository root
scripts/e2e.sh --project=chromium tests/chat.spec.ts   # a subset
```

`scripts/e2e.sh` builds PlainCall, starts a LiveKit configured like the deployed one and a PlainCall with a fresh member key, runs Playwright with any arguments you give, and stops both. It needs `livekit-server` on `PATH`. Set `LIVEKIT_PORT` (default 7880, media on the next two ports) and `PLAINCALL_PORT` (default 8080) when those are taken, and `SKIP_BUILD=1` to reuse `bin/plaincall`.

LiveKit advertises this machine's LAN address, not loopback, because Firefox will not send media to a loopback address. Set `LIVEKIT_NODE_IP` if the address it picks is wrong.

The failure test starts extra PlainCall instances from `bin/plaincall`; set `PLAINCALL_BIN` to use another binary.

## What runs

- **Chromium** runs every scenario, with fake camera, microphone and screen capture.
- **Firefox** runs the landing, lobby, waiting/admission, media, badges, moderation, lock and removal scenarios (fake media through preferences).
- **WebKit** runs only the landing and the lobby load, because it has no fake media devices.

Each test uses a random `e2e-xxxxxxxx` room. When the run ends, every LiveKit room whose name starts with `e2e-` is deleted through `RoomService/DeleteRoom`. This needs `LIVEKIT_API_URL`, `LIVEKIT_API_KEY` and `LIVEKIT_API_SECRET`; without them nothing is deleted.

The test machine must reach LiveKit's media ports (7881/tcp, 7882/udp) and the node address it advertises. If signalling works but media never flows, check that first.
