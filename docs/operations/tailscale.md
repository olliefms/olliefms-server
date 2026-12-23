# Serving the server over Tailscale

For whoever runs an olliefms server for people and tablets that are all on one
[Tailscale](https://tailscale.com) network (a tailnet). `tailscale serve` gives
the server an https address that only your tailnet can open (and people you share
the machine with), with a certificate
it renews by itself. You need no domain, open port or proxy of your own.

It fits a small fleet, an office server or a trial. Some things need an address
the public internet can reach, and won't work this way:

- Broker tracking links, opened by people outside your tailnet.
- Agents that run in someone's cloud, such as Claude or ChatGPT on the web. A
  program on a person's own computer in the tailnet works.
- Anything outside that has to call this server.

For those, use a domain and a reverse proxy
([README](../../README.md#self-hosting)). Tailscale Funnel would make the whole
server public. It isn't needed for people, tablets and agents on the tailnet.

## Set it up

1. In Tailscale's admin console, on the DNS page, turn on MagicDNS and HTTPS
   certificates.

   **The names become public.** Every certificate is listed in public
   certificate logs, with the machine's name and your tailnet's name. Rename the
   machine first if its name says something it shouldn't. Nobody outside the
   tailnet can open the address because of it.

2. On the machine that runs the server, with the server's port open to that
   machine only (`127.0.0.1:3000` here):

   ```bash
   tailscale serve --bg http://127.0.0.1:3000
   tailscale serve status
   ```

   `status` shows the address, such as `https://fleet.example.ts.net`. `--bg`
   keeps it on, after a restart too. If something else already uses the
   address, pick another port with `--https=8443`; the port is then part of the
   address.

3. In the server's `.env`:

   ```bash
   # The full address, with the port if it isn't 443
   PUBLIC_BASE_URL=https://fleet.example.ts.net
   # The name alone, never a port
   RP_ID=fleet.example.ts.net
   # See the next section
   TRUSTED_PROXIES=gateway
   ```

   Start the server again so that it takes them. If people already use the
   server at another address, read [Changing the address](changing-address.md)
   first: passkeys belong to the old name.

4. Open the full address on another device in the tailnet and sign in. The short
   name (`fleet`) and the `100.x.y.z` address don't work: the certificate and
   sign-in are for the full name.

To stop: `tailscale serve reset` takes away everything this machine serves.

## Which proxy to trust

`tailscale serve` tells the server which device each request comes from, in
`X-Forwarded-For`. The server believes that only from an address in
`TRUSTED_PROXIES`. Left empty, all your devices share one sign-in limit, so ten
quick attempts on one device make the others wait.

| The server runs | `TRUSTED_PROXIES` |
| --- | --- |
| In a container with a published port ([macOS containers](macos-containers.md), or `docker run -p 127.0.0.1:3000:3000`) | `gateway` |
| Directly on the machine | `127.0.0.1/32,::1/128` |
| From the shipped `docker-compose.yml` | Set already, and it has its own Caddy in front. Turn Caddy off, or the server stays open to your local network and every device counts as one: `docker compose stop proxy`, and from then on start with `docker compose up -d server`. In step 2, use `http://127.0.0.1:13000` |

`gateway` stands for the gateway of the container's network. That is where
requests through a published port come from. The server looks its address up at
each start, since it can change when the network is made again. Don't use it in
a container on the host's own network or outside a container: there the gateway
is your router, and the server can't tell the difference.

### What stays open

`tailscale serve` replaces an `X-Forwarded-For` that a device sends, so no
device in the tailnet can pretend to be another. But it can't send a header of
your choosing, so `TRUSTED_PROXY_SECRET` can't be used with it: leave that
unset. The server then notes at each start that the secret is unset.

What that leaves: **any program on the machine itself can give the server any
device's address.** A container that can reach the machine's own ports can too.
Such a program could:

- get around the limits per network;
- use up another device's limits, or fail sign-ins in its name, so that someone's
  password is refused there for up to 15 minutes at a time. Passkeys keep
  working;
- guess at a username's password about once every two seconds, as fast as many
  devices together could.

It can't sign in without a password. On a machine that runs only programs you
trust, that is a fair trade. On a machine you share with people or programs you
don't trust, use a domain and a reverse proxy that sends the secret instead. A
proxy between `tailscale serve` and the server doesn't help: the same program
could call that proxy.

The server doesn't use the names Tailscale sends of who is connected. People
sign in to OllieFMS as anywhere else.

## The MCP server beside it

[olliefms-mcp](https://github.com/olliefms/olliefms-mcp) lets people connect
their own agents. It belongs at `/mcp` of the same address:

```bash
tailscale serve --bg --set-path=/mcp http://127.0.0.1:3100/mcp
```

The `/mcp` at the end is needed: Tailscale takes the path off before it passes a
request on. With another `--https` port for the server, give the same one here.
The MCP server's own guide has its settings.

## When something is wrong

| What you see | What to do |
| --- | --- |
| `tailscale serve` says HTTPS isn't enabled | Turn on HTTPS certificates on the admin console's DNS page |
| The first visit takes a while or fails once | The certificate is being made. Try again after a minute |
| Sign-in is refused, or a passkey isn't offered | The address in the browser must be `PUBLIC_BASE_URL` exactly, port included, and `RP_ID` its name without the port |
| People on different devices wait for each other's sign-in attempts | `TRUSTED_PROXIES` is empty or names another address, such as `gateway` for a server that isn't in a container. The server's log warns of it |

Tailscale's own guides: [Serve](https://tailscale.com/docs/features/tailscale-serve),
[its command](https://tailscale.com/docs/reference/tailscale-cli/serve),
[certificates](https://tailscale.com/docs/how-to/set-up-https-certificates).
