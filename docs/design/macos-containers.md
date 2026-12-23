# Running on a Mac without Docker: decisions

A record of what was chosen for running the server in Apple's `container`
(2026-12-22) and why. The code is `compose.macos.yml`, `src/db/wait.ts` and the
`build:image` script; the guide is
[operations/macos-containers.md](../operations/macos-containers.md).

## Decisions

- **MC1. A second compose file, not one that fits both.** The shipped file's
  proxy needs the host's network, which these containers do not have. A file
  with that service left out is shorter than one full of conditions.
- **MC2. No proxy in it.** A proxy in a container would see the Mac as every
  client, so the limits per network would put everybody in one bucket. The port
  is open to the Mac only, and a proxy for other machines runs on the Mac.
- **MC3. No pinned subnet.** The Docker file pins one so that it can trust
  exactly the gateway. Here a network with a fixed subnet could not be made
  again after `container` was upgraded under it, and it held up every other
  container on the Mac. So `TRUSTED_PROXIES=gateway` has the server look the
  gateway up at each start (it was a whole range before, which let every other
  container in). The proxy sends `TRUSTED_PROXY_SECRET` where it can;
  `tailscale serve` can't, and its guide states the risk
  ([tailscale.md](../operations/tailscale.md#what-stays-open)).
- **MC4. The server waits for its database.** `depends_on` is not enough: after
  a restart the database's name led to its old address for some seconds, and
  the server gave up. It now tries for `DATABASE_WAIT_SECONDS`, on every
  platform, so an orchestrator without start order works too. It waits only for
  what waiting can cure. A wrong password or a missing database still fails at
  once, and a stop signal during the wait is obeyed.
- **MC5. No `restart:`.** It did not bring the server back in our tests, and a
  setting that only looks like it works is worse than none.
- **MC6. The image is built without checking types.** The check took the build
  to about 1.5 GB, over what the default 2 GB builder could give it. The output
  is the same and CI checks the types of every change. `npm run build` still
  checks them.
- **MC7. The sign-in pages look like the app.** They take the app's colours, in
  light and dark, so that being sent to the server to sign in does not look like
  leaving. The instance's name and logo stay the only branding.

## Where this is better than the best existing product

Samsara, Motive, Fleetio, Alvys and McLeod's hosted TMS keep a carrier's data on
their servers. Here a carrier can try the whole system, with its own data, on a
Mac in the office, with no account with us and no Docker.
