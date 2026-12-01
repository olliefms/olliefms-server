import type { Config } from "../config.js";
import type { Db } from "../db/client.js";
import type { Auth } from "./betterAuth.js";

// What the built-in identity provider's routes are built from.
export type IdpDeps = { db: Db; auth: Auth; config: Config };
