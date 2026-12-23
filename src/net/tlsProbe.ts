import { connect, type DetailedPeerCertificate, type TLSSocket } from "node:tls";

// What a server at an address does with TLS: the version it picks, whether it
// can agree on keys the post-quantum way, and the keys in its certificates.
// Only handshakes: no request is sent, so a certificate that does not verify
// is reported instead of refused.

// The hybrid of X25519 and ML-KEM-768 that browsers use: whoever wants to open
// a recording later has to break both.
export const HYBRID_GROUP = "X25519MLKEM768";

export type CertificateKey = { subject: string; algorithm: string; p256: boolean };

export type TlsReport = {
  protocol: string;
  postQuantum: boolean;
  // Null when the certificate verifies for this name.
  certificateProblem: string | null;
  // The server's own certificate first, then its issuers as far as they are known.
  certificates: CertificateKey[];
};

const TIMEOUT_MS = 10_000;
// Longer than any real chain.
const MAX_CHAIN = 10;

function handshake<T>(host: string, port: number, group: string | null, read: (socket: TLSSocket) => T) {
  return new Promise<T>((resolve, reject) => {
    const socket = connect({
      host,
      port,
      // A name for SNI, which an IP address can't be.
      ...(/^[\d.]+$|:/.test(host) ? {} : { servername: host }),
      // Reported, not trusted: nothing is sent over this connection.
      rejectUnauthorized: false,
      ...(group ? { ecdhCurve: group, minVersion: "TLSv1.3" as const } : {}),
    });
    const timer = setTimeout(
      () => socket.destroy(Object.assign(new Error("timeout"), { code: "ETIMEDOUT" })),
      TIMEOUT_MS,
    );
    socket.once("secureConnect", () => {
      try {
        resolve(read(socket));
      } catch (err) {
        reject(err);
      }
      socket.destroy();
    });
    socket.on("error", reject);
    socket.once("close", () => {
      clearTimeout(timer);
      reject(Object.assign(new Error("closed during the handshake"), { code: "ECONNRESET" }));
    });
  });
}

function keysOf(leaf: DetailedPeerCertificate): CertificateKey[] {
  const out: CertificateKey[] = [];
  const seen = new Set<string>();
  for (let at: DetailedPeerCertificate | undefined = leaf; at?.raw && out.length < MAX_CHAIN; ) {
    if (seen.has(at.fingerprint256)) break;
    seen.add(at.fingerprint256);
    const curve = at.nistCurve ?? at.asn1Curve;
    out.push({
      subject: String(at.subject?.CN ?? at.subject?.O ?? "(no name)"),
      algorithm: curve ?? (at.modulus ? `RSA ${at.bits}` : "other"),
      p256: curve === "P-256" || curve === "prime256v1",
    });
    at = at.issuerCertificate;
  }
  return out;
}

// Throws the connection's error when the address does not answer with TLS.
export async function probeTls(host: string, port: number): Promise<TlsReport> {
  const report = await handshake(host, port, null, (socket) => ({
    protocol: socket.getProtocol() ?? "unknown",
    certificateProblem: socket.authorized ? null : String(socket.authorizationError ?? "not verified"),
    certificates: keysOf(socket.getPeerCertificate(true)),
  }));
  // Offered nothing else, a server that can't do it ends the handshake.
  const postQuantum = await handshake(host, port, HYBRID_GROUP, () => true).catch(() => false);
  return { ...report, postQuantum };
}
