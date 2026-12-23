# Post-quantum encryption: decisions

A record of what was checked across the OllieFMS repositories on 2026-12-23, what was
changed and why. What a deployer does: [encryption](../operations/encryption.md).

## What prompted it

- The NSA's advisory of 2026-12-01, "Immediate Actions to Push Toward Post-Quantum",
  and the [joint statement](https://www.cisa.gov/news-events/news/joint-statement-recent-advances-cryptographic-and-cybersecurity-capabilities)
  with ONCD and CISA. It is addressed to US national security systems. It asks for an
  inventory, names curves other than P-384 and P-521 and EdDSA as things to look for,
  allows hybrid key exchange, and takes RSA 3072 or P-384 as the least for new roots. The
  joint statement says recent findings are not an immediate and widespread threat. We
  read both through [others' quotations](https://words.filippo.io/nsa-advisory/): the
  government sites refuse automated readers.
- Filippo Valsorda infers from it that 256-bit curves may be much weaker than thought,
  without a quantum computer. The NSA has not said so. We act as if it could be true
  where that costs little.
- Chrome will refuse certificates issued by P-256 authorities from 2027-03-15.

## What there is

"Later" says whether something recorded today could be opened later.

| Where | Uses | Later | State |
| --- | --- | --- | --- |
| Browsers and phones to the server | TLS of the proxy in front | Yes, without the hybrid | The deployer's proxy. Tested here: Caddy 2.11 and nginx 1.30 agree on X25519MLKEM768 by default; nginx 1.26 on Debian 12 does not |
| olliefms.com | Google's load balancer | Yes, without the hybrid | On by default at Google since October 2026, on the browser's side |
| Truck tablet to the server | Android's TLS | Yes | Android 17 and older can't. Fixed in the app (PQ6) |
| The server to others (storage, mail, webhooks, push, maps, identity providers) | Node 24's TLS | Yes, where the other side can't | Offers the hybrid by default. Nothing in our code narrows it |
| The server to its database | TLS if asked for | Yes, without the hybrid | Same host in the Compose file. Postgres 18 needs `ssl_groups`, tested; 17 can't |
| Access and ID tokens | RSA 2048 signatures (P-256 optional) | No, but a broken key forges sign-ins | New keys are 3072 bits (PQ2) |
| Passkeys | P-256 or RSA signatures | No, but a broken key signs in | ML-DSA and P-384 offered (PQ4) |
| Browser notifications | P-256 (RFC 8291, RFC 8292) | Yes, by the push service | Fixed by the standard |
| Sessions, refresh tokens, links, device secrets | Random values, kept as SHA-256 | No | Fine |
| Passwords | scrypt | No | Fine |
| Webhooks, page links, form tokens | HMAC-SHA-256 | No | Fine |
| Secrets at rest (signing keys, module and SMTP credentials) | AES-256-GCM, XChaCha20-Poly1305 | No | Fine |
| Tablet's sign-in on the tablet | AES in Android's Keystore | No | Fine |
| Module packages | Not signed yet | No | ADR 0002 phase 5: sign with ML-DSA beside a classic signature |
| The tablet app's signing key | RSA 2048, for the trial only | No | The release key is chosen once: RSA 4096 or stronger |

Symmetric ciphers and hashes of 256 bits are not at risk from any of this.

## Decisions

- **PQ1. Key exchange first, always as a hybrid.** It is the only part where waiting
  loses something that can't be repaired. X25519MLKEM768 is what browsers, Node, Caddy
  and nginx already share, and is as strong as the better of its halves. We use what
  those libraries ship and write no cryptography.
- **PQ2. New signing keys are RSA 3072, not a new algorithm.** Every program that signs
  in through the server reads RS256, and a longer key changes nothing for them. ML-DSA
  tokens would be refused by most OpenID Connect libraries, and the plugin that signs
  can't make them. Because a key can be rotated in a second, this can wait for them.
- **PQ3. Old keys are not rotated by themselves.** They work, the server says at each
  start that a better one is a command away, and an operator picks the moment. ES256
  stays allowed, since removing it would stop servers that use it from starting, with
  the same notice.
- **PQ4. New passkeys are offered ML-DSA-65, ML-DSA-44, ES384 and ES512 before ES256
  and RS256.** The authenticator makes the first it can. No one is asked to enrol again.
  ML-DSA is offered only where this Node can verify it.
- **PQ5. An outside identity provider may sign with ML-DSA, if the deployer lists it.**
  It isn't in the default list: a default should not trust what no provider sends.
- **PQ6. The tablet app carries its own TLS library (Conscrypt).** Trucks keep tablets for
  years, and no Android up to 17 has this as shipped. It adds about 3 MB for a tablet's
  processor. Which certificates are trusted stays Android's decision, and a tablet where
  the library can't load falls back to Android's TLS.
- **PQ7. `olliefms tls check` answers "are we doing it?"** A guide can't: it depends on
  the proxy's build. The check offers only hybrids and sees whether the handshake
  works. A connection that fails for another reason is reported as not known.
- **PQ8. Nobody is cut off.** Older browsers and devices still connect as before. A
  server that refuses them is a choice for its owner.

## Against other products

- Geotab [says](https://www.geotab.com/security/pqc-readiness/) its cloud and API have
  the same hybrid, and is still rolling it out to its cameras.
- Samsara's website takes it, but its API did not when a third party
  [tested](https://apitracker.io/post-quantum/samsara) on 2026-12-23.
- We found nothing published by Motive, Fleetio or Trimble in a short search.

Where we go further: the in-truck tablet has it now, on Android versions that don't;
passkeys can already be post-quantum; and whoever runs the server can prove it with one
command instead of taking a vendor's word.

## Later

- ML-DSA for tokens, once the common OpenID Connect libraries verify it.
- Post-quantum certificates, once public authorities issue them. Google plans a test
  service for January 2027.
- Notifications, once Web Push has a successor to P-256.
