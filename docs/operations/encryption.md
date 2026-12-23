# Encryption and post-quantum readiness

For whoever runs an olliefms server. A large enough quantum computer would break the
key exchange and signatures most of the internet used until recently. Someone can
record encrypted traffic today and open it then, so the key exchange matters now. On
2026-12-01 the NSA told the operators of US national security systems to
[speed up the move](https://www.nsa.gov/Press-Room/Press-Releases-Statements/Press-Release-View/Article/4662430/nsa-advises-immediate-transition-to-post-quantum-cryptography-to-protect-nation/).
A fleet isn't bound by that, but the reason holds for anyone.

Most of it needs nothing from you: the server's own connections, stored secrets,
webhook signatures and new passkeys are taken care of. Four things are yours: the
proxy, the signing key of an older server, a database on another machine, and backups.
What was chosen and why: [post-quantum decisions](../design/post-quantum.md).

## 1. Check your address

```bash
docker compose exec server olliefms tls check                               # PUBLIC_BASE_URL
docker compose exec server olliefms tls check https://app.example.com https://driver.example.com
```

```
fleet.example.com:443: TLSv1.3, post-quantum
  certificate fleet.example.com: P-384
  issued by E7: P-384
```

It connects twice, the second time offering only the post-quantum hybrids, and sends
nothing. It exits 4 when an address is not post-quantum and 1 when one could not be
checked, so a script can run it after a change. Check every https address people use: the server, the office app, the driver
app and the MCP server. Run it from a network without a proxy that opens https, or you
check that proxy. Postgres 17 or newer with `ssl=on` can be checked too
(`db.example.com:5432`). Postgres 16 and older and SMTP on port 587 can't: they start
in plain text.

**NOT post-quantum** means the proxy in front is too old or has a list of its own:

| Proxy | Post-quantum when |
| --- | --- |
| Caddy | 2.10 or newer, by default. `docker compose pull proxy` updates the shipped one. Remove any `curves` line |
| nginx | Built with OpenSSL 3.5 or newer (`nginx -V`), by default. The official `nginx:stable` image is; Debian 12's and Ubuntu 24.04's OpenSSL is older. Remove any `ssl_ecdh_curve` line, or, with that OpenSSL only, put `X25519MLKEM768` first in it: an older one refuses to start |
| `tailscale serve` | Check it with the command above. The tunnel under it is too once both devices run Tailscale 1.106 |
| Google Cloud load balancer | By default since October 2026, unless its SSL policy says `DEFERRED` |

It works only over TLS 1.3, so leave that on. Older browsers and devices still connect
the old way: nobody is cut off. The Compose file's own proxy holds the certificates of
the addresses you [give it](https.md). Otherwise it serves plain http only, and whatever
holds your certificate is what to check.

### Certificates

A certificate can't be forged after the fact, so this is less urgent. If you choose
its key, take P-384 or RSA 3072 rather than P-256: in Caddy, `key_type p384` among the
global options. Chrome will refuse public certificates **issued by** a P-256 key from
[2027-03-15](https://blog.google/security/keeping-https-connections-safe-in-chrome/).
The command warns about one. Let's Encrypt's issuers are not affected, nor is an
authority of your own that you installed on your devices.

## 2. Replace an older signing key

The built-in accounts sign each access token. A server first started before this
version has a 2048-bit RSA key; new ones have 3072 bits. The old key works on, and the
server says so once at each start. To replace it:

```bash
docker compose exec server olliefms idp key rotate
```

Nobody is signed out: the old key stays published until every token it signed has
expired. No restart is needed. A program that keeps a copy of the server's keys must
fetch them again when it meets a new one, as OpenID Connect libraries do.

With `IDP_SIGNING_ALG=ES256` the key is P-256, which the NSA advises to move off. Set
`RS256`, run `docker compose run --rm server olliefms idp key rotate`, then start the
server again.

With several tenants each has its own key, and only the default one's is reported at
the start. Run the command with `--tenant SLUG` for each. This lists the keys still in
use, as a role that skips row-level security:

```sql
select t.slug, j.alg, length(j.public_key) < 500 as short
from jwks j join tenant t on t.id = j.tenant_id
where j.expires_at is null or j.expires_at > now();
```

## 3. A database on another machine

The Compose file's database is on the same host and is reached without encryption.
For one across a network, require TLS in `DATABASE_URL` (`?sslmode=verify-full`, with
`sslrootcert=/path/ca.pem` for a private authority). The server offers post-quantum
key exchange. Postgres 18 with OpenSSL 3.5 takes it only when told to:

```
ssl_groups = 'X25519MLKEM768:X25519:secp384r1:prime256v1'
```

Postgres 17 can't. Until you upgrade, keep the connection inside a private network or
a tunnel that is post-quantum. For a managed database, ask the provider.

## 4. Backups

A stolen backup can be kept for as long as it takes. Encrypt it with a symmetric key
(AES-256, or `age -p` with a long passphrase), or to an `age` post-quantum key. Avoid
encrypting to an RSA or ordinary PGP key alone. Keep `AUTH_SECRET` and
`MODULES_SECRET_KEY` apart from the backups they open.

## Passkeys and identity providers

New passkeys use a post-quantum signature (ML-DSA) or P-384 when the person's password
manager or security key can, and P-256 when it can't, which is most of them today.
Existing passkeys keep working and don't change; adding a new one is the only way to
move. The server needs Node 24.7 for ML-DSA, which the container image has.

An ML-DSA passkey can't sign in to an older version of the server. If you may have to
go back to one, make sure an owner also has a password or an older passkey.

If you use an outside identity provider that signs with ML-DSA, add it to
`OIDC_ALGORITHMS`, such as `RS256,ML-DSA-65`.

## What nobody can change yet

- **Phone and browser notifications.** The Web Push standard fixes P-256 for their
  content. They pass through Google's, Apple's or Mozilla's service, which could keep them.
- **Public certificates.** No public authority issues post-quantum ones yet.
- **Email.** Between mail servers it is up to them.
