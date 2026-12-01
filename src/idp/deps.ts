import type { Config } from "../config.js";
import type { TrustedProxies } from "../core/auth/public.js";
import type { Db } from "../db/client.js";

// What the built-in identity provider's routes are built from.
// proxies: TRUSTED_PROXIES, for the client network the sign-in limiter keys on.
export type IdpDeps = { db: Db; config: Config; proxies: TrustedProxies };
