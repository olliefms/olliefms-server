# Changing the server's address

What to do when the server moves, say from `https://fleet.example.com` to
`https://tms.example.com`. No data depends on the address, but sign-ins do. This
is about `PUBLIC_BASE_URL`; the address of a tenant that has its own has no
command to change it ([tenancy](tenancy.md#addresses-and-sign-in)).

## Before

- **Keep the old address answering for a while.** Tracking links already sent to
  brokers point there, and so do links in emails and the truck tablets. At the
  reverse proxy:
  - pass `/v1/*` on to the server under the old name too. Do not redirect it:
    many programs drop their sign-in, or turn a POST into a GET, on a redirect;
  - redirect everything else, such as `/track/*`, to the new address. Forms on
    those pages are refused under the old one.
- **If `RP_ID` changes too, every passkey stops working**: a passkey belongs to
  the name it was made for. Keep `RP_ID` if the new address still falls under it
  (`example.com` covers both names above). Otherwise people sign in with a
  password, or need a new passkey: after the move, make each a link with
  `olliefms user passkey reset <user> --link`, the owner first. With
  `AUTH_LOCAL_SIGNIN=false` the link is the only way in.

## The change

1. Stop every instance of the server.
2. Set `PUBLIC_BASE_URL`, and `RP_ID` if it must change. If you set
   `API_RESOURCE`, `IDP_ISSUER` or `CORS_ORIGINS` yourself, change those too.
3. Start the server. With the built-in sign-in, it lets every registered program
   ask for tokens at the new address, and logs how many:
   `the API's address is now https://tms.example.com: 4 client(s) may ask for it`.
   There is no command to run.
4. Go through the table.

| What | What happens | What to do |
| --- | --- | --- |
| People in the app | Their sign-in ends | Sign in again |
| The Sign in button after setting a password | It goes to the old address | Set `OFFICE_APP_URL` and `DRIVER_APP_URL` to where the apps are now, unless they start with `{base_url}` |
| The web app, if it moved too | Sign-in refuses its new address | Change its redirect and post-logout URIs in `IDP_CLIENTS_FILE`, or register it again (`olliefms idp client add`) and give the app the new client id. Add its origin to `CORS_ORIGINS` |
| Service accounts | Same id and secret | Point the integration at the new address: the API, the token endpoint (`<address>/idp/oauth2/token`) and the `resource` it asks for |
| Agents such as Claude | The connection is to the old address | Add the new `<address>/mcp` and sign in, then remove the old connection |
| Truck tablets | A tablet's secret does not depend on the address, but the tablet calls the one it was paired with | Nothing while the old address still passes `/v1/*` on. Before it stops, pair each again with a code made for its `deviceId` ([tablets](truck-tablets.md#pairing-a-tablet)) |
| Webhooks you receive from OllieFMS | Go on as before | Nothing |
| Modules connected to another service | Connected still; the redirect address is new | Register `<address>/v1/modules/{name}/connect/callback` with the service before connecting again |

People are asked again to allow a program they had allowed at the old address.

With an external identity provider, its tokens must name the new address. Until
you have changed the audience there, set `API_RESOURCE` to the old address.

If you go back to the old address, sign-ins from there that have not expired
work again.

## If a program is refused

- `invalid_grant`: its sign-in is from the old address. A program takes this as
  the sign to ask its person to sign in again.
- `resource must be …`: it still asks for the old address. Change its `resource`.
- `client … is not linked to resource(s) …`: the server is older than this page
  and did not do step 3. Upgrade and restart. The same can happen to a program
  registered by an old instance left running during the change: restart.
