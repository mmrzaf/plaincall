# Security and privacy

This page says what PlainCall protects, from whom, and where its limits are. It describes the Compose setup in [DEPLOYMENT.md](DEPLOYMENT.md).

## Who can see what

| Who | Sees |
| --- | --- |
| **The operator** (whoever runs the server) | Everything that passes through LiveKit, including audio, video and chat, because media is encrypted only between each browser and the media server. PlainCall's logs hold room names, client addresses and the label of the key a host used. They never hold keys, tokens, display names, chat or media. |
| **A host** (holds a member key) | Who is in any room they join, and who is asking to join. They can mute people, remove them, lock the room and end the call, in every room. |
| **A guest** | The names, cameras, microphones, screens and chat of the people in the call while they are in it. Nothing from before they joined. |
| **Anyone with the link** | That the room exists, once a host has opened it. They can wait or ask to join; they get nothing else. |

PlainCall makes no requests to third parties: no analytics, fonts, CDNs or error reporting. The browser talks only to PlainCall and to your LiveKit server.

## Getting into a room

- Room names are not secret. `/standup` is easy to guess; a random room such as `/kfj-2hd-9xq` is not. Use random rooms and the lock for sensitive calls.
- Only a host can open a room. LiveKit runs with `auto_create: false`, so an old token cannot bring an ended room back.
- Guests are let in only while a host is in the room. In a locked room they ask, and a host admits or turns them away.
- Join tokens are valid for one minute. LiveKit gives connected browsers refreshed tokens valid for ten minutes.
- When someone joins, LiveKit tells PlainCall through a signed webhook, and PlainCall disconnects anyone who should not be there: a removed person, or a guest who was not admitted to a locked room. This also covers tokens issued before the lock. A removal is remembered for fifteen minutes, longer than any token the person could still hold.
- PlainCall keeps locks, removals and requests in memory. After a restart it reads rooms back from LiveKit, and a locked room then admits only the people already in it.
- Roles travel inside the token LiveKit checks, as the `role` attribute. Participants cannot change their own attributes, so a guest cannot pose as a host.
- LiveKit names the sender of every chat message and raised hand, so nobody can write as someone else. Hosts read the list of people asking to join from PlainCall itself, never from a message in the call.

## Keys

- A member key is a password for every room. Give each person their own, so one can be revoked by removing it from `PLAINCALL_KEYS` and restarting.
- The browser stores a host's key in local storage so it is typed once. On a shared computer, use "Forget key".
- Ten wrong keys per address in ten minutes lock that address out for the rest of the window. Other API requests are limited to 600 a minute per address. An IPv6 `/64` network counts as one address, since one connection usually gets all of it.

## Coming back after a dropped connection

With each token PlainCall also hands the browser a rejoin proof: a token PlainCall signs itself, with a key derived from the LiveKit API secret. It names the room, the person and their role, lasts twelve hours, and LiveKit does not accept it. When a connection drops for good, the browser presents it to come back as the same person without asking again.

The proof does not bypass anything. A removed person gets `403 removed` for fifteen minutes, and after that asks to join like any guest. A guest's proof never makes them a host. Anyone holding a copy of the proof can come back as that person while the room is open.

## Webhooks

`POST /api/livekit/webhook` accepts only events signed with the LiveKit API secret, and checks the body against the signature. PlainCall checks each new participant against what it knows about the room, reading the room from LiveKit when it knows nothing yet. Handling an event twice does no harm: removing someone who has already gone changes nothing.

## Branding

Logos and favicons are read from files the operator chooses, once at startup. PlainCall checks their type and size, refuses SVG files with scripts, event handlers or embedded content, and serves them with a policy that blocks scripts anyway.

## In the browser

Every page is served with a strict Content-Security-Policy that allows only PlainCall's own files and the configured LiveKit server, and with `frame-ancestors 'none'`, `X-Frame-Options: DENY`, `Cross-Origin-Opener-Policy` and `Cross-Origin-Resource-Policy` set to same-origin, `Referrer-Policy: no-referrer` and a Permissions-Policy that allows only the camera, microphone and screen capture.

The browser keeps a few things in local storage, and sends none of them anywhere except as noted: the name you join with and the host key (sent when joining), your devices and preferences, and the last five rooms you joined, which the start page lists and lets you forget.

## Operations

- `/healthz`, `/readyz` and `/metrics` reveal no room names, people, versions or internal addresses. `/metrics` is served only on `PLAINCALL_METRICS_ADDR`. In the Compose setup that port is not published, but other containers on the `proxy` network can reach it.
- Both containers run read-only with all Linux capabilities dropped and `no-new-privileges`.

## Reporting a problem

Report security problems privately to the maintainer rather than in a public issue.
