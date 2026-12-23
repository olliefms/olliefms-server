# Running the server in macOS containers

For whoever runs an olliefms server on a Mac with Apple's
[`container`](https://github.com/apple/container) instead of Docker. It suits a
trial, development or a small office. Why it is set up this way:
[design/macos-containers.md](../design/macos-containers.md).

You need a Mac with Apple silicon and macOS 26 or later, `container`, and
[`opossum`](https://github.com/suruseas/opossum), which reads compose files for
it. Tested with container 1.7.1 and 1.8.0 and opossum 1.1.0 and 1.2.0.

## Start

Once on each Mac, let the containers find each other by name. It asks for your
Mac password:

```bash
sudo container system dns create opossum
```

Then:

```bash
container system start
cp .env.example .env
# Set AUTH_SECRET in .env, e.g. to the output of: openssl rand -base64 32
opossum -f compose.macos.yml up
# Create the first owner. It asks for a password twice.
opossum -f compose.macos.yml exec -it server olliefms create-owner --username ops
```

The server answers at `http://localhost:3000`, on this Mac only. `up` returns
once the containers run; `opossum -f compose.macos.yml logs server` shows when
the server listens.

Where the README says `docker compose exec`, write
`opossum -f compose.macos.yml exec`. There is no `-T`. Add `-it` for a command
that asks something, and `-i` for one that reads standard input:

```bash
opossum -f compose.macos.yml exec -i server olliefms create-owner --username ops \
  --password-file - < owner-password.txt
```

## Settings

| Setting in `.env` | What it does |
| --- | --- |
| `OLLIEFMS_PORT` | The port on the Mac, 3000 unless set. Change `PUBLIC_BASE_URL` with it. |
| `DATABASE_WAIT_SECONDS` | How long the server waits at startup for the database, 60 unless set. |

Pick another port if a different program on this Mac has ever used 3000 in the
browser. A web app can leave a copy of itself in the browser for its address,
and that copy then answers instead of this server, even when the other program
is not running.

## Stop, restart, upgrade

| When | Do |
| --- | --- |
| Stop it, keeping the data | `opossum -f compose.macos.yml stop` |
| Start it again, after a restart of the Mac too | `opossum -f compose.macos.yml up` |
| Install a new version of the server | `git pull`, `opossum -f compose.macos.yml stop`, then `opossum -f compose.macos.yml up --build` |
| Before `brew upgrade` changes `container` | `opossum -f compose.macos.yml stop`, then `container system stop` |
| After it | `container system start`, then `opossum -f compose.macos.yml up` |

Nothing starts by itself after a restart of the Mac. Upgrading `container` while
the server runs stops every container on the Mac. The data is kept.

**`opossum -f compose.macos.yml down -v` deletes the database and the
documents.** Without `-v` it keeps both.

## Serving other machines

The port is open to this Mac only. If everyone who needs it is on your Tailscale
network, `tailscale serve` is the shortest way:
[Serving the server over Tailscale](tailscale.md).

Otherwise run a reverse proxy on the Mac itself, not in a container, which would
not see who connects. It holds the https certificate and passes requests to `127.0.0.1:3000`. Then set in `.env`:

```bash
PUBLIC_BASE_URL=https://fleet.example.com
RP_ID=fleet.example.com
# The Mac's side of the containers' network, looked up at each start
TRUSTED_PROXIES=gateway
# The output of: openssl rand -hex 32
TRUSTED_PROXY_SECRET=
```

Have the proxy send that secret as `X-OllieFMS-Proxy-Secret`, and replace any
`X-Forwarded-For` a client sent, as the shipped `Caddyfile` and
`nginx.conf.example` do. In that Caddyfile, point `reverse_proxy` at
`127.0.0.1:3000` and give the site your host name.

Run `opossum -f compose.macos.yml up` again so that the server takes the new
settings.

Set the secret whenever your proxy can send it, as Caddy and nginx can. The
server sees every request through the published port come from the same address,
the proxy's and any other program's on the Mac. Without the secret, such a
program could name any client address, and so get around the limits per network
or use up another's. `tailscale serve` can't send it;
[its guide](tailscale.md#what-stays-open) says what that leaves open.

## When something is wrong

| What you see | What to do |
| --- | --- |
| `container system start` hangs, or `opossum` says the runtime isn't running | A network that can't be made holds up all the others. We saw this with a network that had a fixed subnet, after an upgrade. Look for one in `container network ls` if it answers; networks made by `compose.macos.yml` have none |
| The server stops answering, and its log or commands say `EAI_AGAIN` | The containers' network was lost. We saw it once, when an image build started. `opossum -f compose.macos.yml stop`, then `up` |
| The server can't find `postgres` from the first start | `container system dns list` must show `opossum`. If not, create it as under [Start](#start) |
| `waiting up to 60 seconds for the database` in the log | Normal after a restart: the database's name can lead to its old address for a moment |
| `heap out of memory` while building | The builder has 2 GB unless changed, which this image fits in. Give it more: `container builder stop`, then `container builder start --memory 4g` |
