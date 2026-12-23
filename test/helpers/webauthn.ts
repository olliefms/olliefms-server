import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  type KeyObject,
  randomBytes,
  sign,
} from "node:crypto";

const RP_ID = "localhost";
const ORIGIN = "http://localhost:3000";

export type PasskeyAlg = "ES256" | "ES384" | "ML-DSA-65";

export type SoftwarePasskey = {
  id: string;
  privateKey: KeyObject;
};

// A software authenticator for the registration and authentication ceremonies.
// Attestation is "none". The signature is the DER form Node produces, which
// @simplewebauthn/server unwraps.
export function createSoftwarePasskey(alg: PasskeyAlg = "ES256"): SoftwarePasskey {
  const { privateKey } =
    alg === "ML-DSA-65"
      ? generateKeyPairSync("ml-dsa-65")
      : generateKeyPairSync("ec", { namedCurve: alg === "ES384" ? "secp384r1" : "prime256v1" });
  return { id: randomBytes(32).toString("base64url"), privateKey };
}

// What a registration may vary: the origin in the client data, and the
// authenticator data's flags (0x01 user present, 0x04 user verified, 0x40
// attested credential data). The default, 0x41, has no user verification.
export type RegistrationOptions = { origin?: string; flags?: number };

export function registrationResponse(
  passkey: SoftwarePasskey,
  challenge: string,
  options: RegistrationOptions = {},
) {
  const client = clientData("webauthn.create", challenge, options.origin ?? ORIGIN);
  const attestation = attestationObject(registrationAuthData(passkey, options.flags ?? 0x41));
  return {
    id: passkey.id,
    rawId: passkey.id,
    type: "public-key" as const,
    response: {
      clientDataJSON: client.toString("base64url"),
      attestationObject: attestation.toString("base64url"),
    },
  };
}

// What an authentication may vary, for tests that need a wrong one: the origin
// in the client data, the RP ID whose hash leads the authenticator data, its
// flags (0x01 user present, 0x04 user verified) and its signature counter.
export type AssertionOptions = { origin?: string; rpId?: string; flags?: number; counter?: number };

export function authenticationResponse(
  passkey: SoftwarePasskey,
  challenge: string,
  options: AssertionOptions = {},
) {
  const client = clientData("webauthn.get", challenge, options.origin ?? ORIGIN);
  const counter = Buffer.alloc(4);
  counter.writeUInt32BE(options.counter ?? 0);
  const authData = Buffer.concat([
    createHash("sha256")
      .update(options.rpId ?? RP_ID)
      .digest(),
    Buffer.from([options.flags ?? 0x01]),
    counter,
  ]);
  const clientHash = createHash("sha256").update(client).digest();
  const type = passkey.privateKey.asymmetricKeyType;
  const curve = passkey.privateKey.asymmetricKeyDetails?.namedCurve;
  const signature = sign(
    type === "ml-dsa-65" ? null : curve === "secp384r1" ? "sha384" : "sha256",
    Buffer.concat([authData, clientHash]),
    passkey.privateKey,
  );
  return {
    id: passkey.id,
    rawId: passkey.id,
    type: "public-key" as const,
    response: {
      clientDataJSON: client.toString("base64url"),
      authenticatorData: authData.toString("base64url"),
      signature: signature.toString("base64url"),
    },
  };
}

export function passkeyChallengeCookie(res: Response): string {
  const set = res.headers.getSetCookie?.() ?? [];
  const line = set.find((cookie) => cookie.includes("better-auth-passkey"));
  const pair = line?.split(";")[0];
  if (!pair) throw new Error("passkey challenge cookie was not set");
  return pair;
}

function clientData(type: "webauthn.create" | "webauthn.get", challenge: string, origin = ORIGIN): Buffer {
  return Buffer.from(JSON.stringify({ type, challenge, origin, crossOrigin: false }));
}

// The passkey's public key as the passkey table stores it: COSE, base64.
export const storedPublicKey = (passkey: SoftwarePasskey): string => coseKey(passkey).toString("base64");

function coseKey(passkey: SoftwarePasskey): Buffer {
  if (passkey.privateKey.asymmetricKeyType === "ml-dsa-65") {
    // The raw key is the end of its SPKI form.
    const spki = createPublicKey(passkey.privateKey).export({ format: "der", type: "spki" });
    return Buffer.concat([
      Buffer.from([0xa3]),
      cborUint(1),
      cborUint(7),
      cborUint(3),
      cborNeg(-49),
      cborNeg(-1),
      cborBytes(spki.subarray(-1952)),
    ]);
  }
  const jwk = passkey.privateKey.export({ format: "jwk" }) as { crv: string; x: string; y: string };
  return coseEc(jwk.crv === "P-384", Buffer.from(jwk.x, "base64url"), Buffer.from(jwk.y, "base64url"));
}

function registrationAuthData(passkey: SoftwarePasskey, flags: number): Buffer {
  const credId = Buffer.from(passkey.id, "base64url");
  const credLen = Buffer.alloc(2);
  credLen.writeUInt16BE(credId.length);
  return Buffer.concat([
    createHash("sha256").update(RP_ID).digest(),
    Buffer.from([flags]),
    Buffer.alloc(4),
    Buffer.alloc(16),
    credLen,
    credId,
    coseKey(passkey),
  ]);
}

function attestationObject(authData: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa3]),
    cborText("fmt"),
    cborText("none"),
    cborText("attStmt"),
    Buffer.from([0xa0]),
    cborText("authData"),
    cborBytes(authData),
  ]);
}

function coseEc(p384: boolean, x: Buffer, y: Buffer): Buffer {
  return Buffer.concat([
    Buffer.from([0xa5]),
    cborUint(1),
    cborUint(2),
    cborUint(3),
    cborNeg(p384 ? -35 : -7),
    cborNeg(-1),
    cborUint(p384 ? 2 : 1),
    cborNeg(-2),
    cborBytes(x),
    cborNeg(-3),
    cborBytes(y),
  ]);
}

function cborText(value: string): Buffer {
  const bytes = Buffer.from(value);
  return Buffer.concat([Buffer.from([0x60 + bytes.length]), bytes]);
}

function cborBytes(value: Buffer): Buffer {
  if (value.length < 24) return Buffer.concat([Buffer.from([0x40 + value.length]), value]);
  if (value.length < 256) return Buffer.concat([Buffer.from([0x58, value.length]), value]);
  return Buffer.concat([Buffer.from([0x59, (value.length >> 8) & 0xff, value.length & 0xff]), value]);
}

function cborUint(value: number): Buffer {
  return Buffer.from([value]);
}

function cborNeg(value: number): Buffer {
  const n = -1 - value;
  return Buffer.from(n < 24 ? [0x20 + n] : [0x38, n]);
}
