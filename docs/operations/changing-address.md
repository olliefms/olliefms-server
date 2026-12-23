# Changing the server's address

What to do when the server moves, say from `https://fleet.example.com` to
`https://tms.example.com`. No data depends on the address, but sign-ins do.

## Before

- Keep the old address working for a while if you can, by a redirect or a second
  name on the reverse proxy. Tracking links already sent to brokers, and links in
  emails, point there.
- If `RP_ID` changes too, **every passkey stops working**: a passkey belongs to the
  name it was made for. Keep `RP_ID` if the new address still falls under it
  (`example.com` covers both names above). Otherwise make sure each person, the
  owner first, has a password or will be sent a reset link.

## The change

1. Set `PUBLIC_BASE_URL`, and `RP_ID` if it must change. If you set
   `API_RESOURCE`, `IDP_ISSUER` or `CORS_ORIGINS` yourself, change those too.
2. Restart. With the built-in sign-in, the server lets every registered program
   ask for tokens at the new address, and logs how many:
   `the API's address is now https://tms.example.com: 4 client(s) may ask for it`.
   There is nothing to run.
3. Go through the table.

| What | What happens | What to do |
| --- | --- | --- |
| People in the app | Signed out | Sign in again. If the web app moved too, give its client the new redirect URI |
| Service accounts | Same id and secret | Point the integration at the new address: the API, the token endpoint (`<address>/idp/oauth2/token`) and the `resource` it asks for |
| Agents such as Claude | The connection is to the old address | Add the new `<address>/mcp` and sign in, then remove the old connection |
| Truck tablets | A tablet's secret does not depend on the address, but the tablet calls the one it was paired with | Nothing while the old address still reaches the server. Otherwise pair it again with a code made for its `deviceId` ([tablets](truck-tablets.md#pairing-a-tablet)) |
| Webhooks you receive from OllieFMS | Go on as before | Nothing |
| Modules connected to another service | Connected still; the redirect address is new | Register `<address>/v1/modules/{name}/connect/callback` with the service before connecting again |
| External identity provider | Its tokens must name the new address | Change the audience there, or keep the old one in `OIDC_AUDIENCE` |

A program that asks for a new token with a sign-in from the old address gets
`invalid_grant`, which makes it ask its person to sign in again.

## If a program is refused

`client … is not linked to resource(s) …`: servers from before this page did not
do step 2, so every program registered before the move was refused. Upgrade and
restart.

`resource must be …`: the program still asks for the old address. Change its
`resource`.
