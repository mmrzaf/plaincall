# PlainCall

Self-hosted video calls: a Go server that serves the web app and issues LiveKit tokens, plus a frameworkless TypeScript client. LiveKit carries all media. README.md explains the product; docs/ hold deployment, testing and security notes.

## Commands

- `make check`: the full gate (gofmt, vet, Go tests with race, web typecheck, unit tests, build). Run it before calling a change done.
- `scripts/e2e.sh [playwright args]`: browser tests against a fresh local LiveKit and server, stopped afterwards. `LIVEKIT_PORT` and `PLAINCALL_PORT` move it off 7880 and 8080. `SKIP_BUILD=1` reuses `bin/plaincall`.
- `make dev`: LiveKit, the server and Vite with hot reload.

## Settled decisions

- **LiveKit is the source of truth** for rooms and participants. PlainCall holds no database. Its in-memory state is derived from LiveKit and rebuilt from it after a restart.
- **The role travels in the signed token's `role` attribute.** Never grant participants `canUpdateOwnMetadata`: they could then forge `role`, and presence checks rely on it.
- **Local LiveKit matches the deployed one.** It runs with `auto_create: false` and advertises the LAN address, because Firefox will not use loopback ICE candidates. Keep `scripts/local-livekit.sh` and `deploy/livekit.yaml` in step.
- **The client stays frameworkless.** It is built from `h()` in `web/src/dom.ts`. Runtime dependencies are livekit-client and lucide only; a new one needs a recorded reason.

## Traps

- **Wrong-key limit.** e2e runs share the server's ten-wrong-keys-per-ten-minutes limit per address. `scripts/e2e.sh` starts a fresh server each run, which resets it.
- **Hidden video stalls.** LiveKit's adaptive stream pauses video whose element has no size, so a `display: none` video never gets its first frame. Hide tile video with opacity.
- **Data messages can lack a sender.** One from someone whose arrival the browser has not heard of yet looks just like one from the server. Send between people with `web/src/messages.ts`, and treat server messages as hints to read the API.
- **Generated output.** `web/dist` is build output embedded by `web/embed.go`. Edit `web/src` instead.

## Standard

This repo follows `~/dev/iso` (the `iso` skill). Commits are Conventional Commits on `develop`.
