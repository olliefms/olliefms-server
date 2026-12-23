import { lookup } from "node:dns/promises";
import { readFile } from "node:fs/promises";
import { isIP } from "node:net";
import nodemailer from "nodemailer";
import type { EmailConfig, SmtpTlsMode } from "../config.js";
import { addressAllowed } from "../webhooks/ssrf.js";

// How a message leaves the server (decision B1): SMTP through nodemailer, or
// the log for development and tests. A transport only sends; the queue, the
// retries and the log are src/email/send.ts.

export type OutboundMessage = {
  from: { name: string; address: string };
  replyTo: string | null;
  to: string;
  subject: string;
  text: string;
  html: string | null;
  messageId: string;
  headers: Record<string, string>;
  // With a cid: shown inline (the logo); without: a file attached.
  attachments: Array<{ cid?: string; filename: string; contentType: string; content: Buffer }>;
};

export type SendResult = { response: string };

export interface EmailTransport {
  readonly kind: "smtp" | "log";
  send(message: OutboundMessage): Promise<SendResult>;
  // Closes pooled connections. Tests and shutdown.
  close?(): void;
}

// Why a send failed: `permanent` when the receiving server refused the message
// for good (an SMTP 5xx answer), so trying again will not help; retryable
// otherwise (connection, timeout, 4xx, a relay refusing this server).
// `aboutAddress` when it is the address that is no good, which puts it on the
// suppression list; a refusal by policy says nothing about the next message.
export class EmailSendError extends Error {
  constructor(
    message: string,
    public readonly permanent: boolean,
    public readonly aboutAddress = permanent,
  ) {
    super(message);
  }
}

export type SmtpSettings = {
  host: string;
  port: number;
  tls: SmtpTlsMode;
  user: string | null;
  password: string | null;
  // What the server calls itself (EHLO). Unset: the machine's own host name.
  clientName?: string;
};

// nodemailer's error: an SMTP reply code when the server answered.
type MailerError = Error & { responseCode?: number; code?: string; response?: string };

export function classifySmtpError(err: unknown): EmailSendError {
  const e = err as MailerError;
  const code = typeof e?.responseCode === "number" ? e.responseCode : null;
  // Only the server's reply, cut short: never the message or credentials.
  const reply = (e?.response ?? e?.message ?? "send failed").replace(/\p{Cc}/gu, " ").slice(0, 300);
  if (code !== null && code >= 500 && code < 600) {
    // 530/535: our own sign-in failed, not the recipient: retry (and the log
    // shows why), rather than suppressing a good address. So is a relay that does
    // not know this server's address, and a sending limit (5.4.5). "User unknown in
    // relay recipient table" is about the recipient.
    const enhanced = /^\d{3}[ -](5\.\d{1,3}\.\d{1,3})\b/.exec(reply)?.[1];
    const policy = enhanced?.startsWith("5.7.") ?? false;
    const ours =
      code === 530 ||
      code === 534 ||
      code === 535 ||
      code === 538 ||
      enhanced === "5.4.5" ||
      ((policy || !enhanced) && /\brelay(?:ing)?\b(?! recipient)/i.test(reply));
    // Any other 5.7.x (RFC 3463) is a policy: spam, DMARC, a closed group.
    return new EmailSendError(`SMTP ${code}: ${reply}`, !ours, !ours && !policy);
  }
  return new EmailSendError(
    code !== null ? `SMTP ${code}: ${reply}` : `${e?.code ?? "error"}: ${reply}`,
    false,
  );
}

export function smtpTransport(s: SmtpSettings, opts: { pinnedAddress?: string } = {}): EmailTransport {
  const mailer = nodemailer.createTransport({
    host: opts.pinnedAddress ?? s.host,
    port: s.port,
    ...(s.clientName ? { name: s.clientName } : {}),
    secure: s.tls === "implicit",
    requireTLS: s.tls === "starttls",
    ignoreTLS: s.tls === "none",
    // The certificate is checked against the name, not the pinned address.
    tls: { servername: s.host, minVersion: "TLSv1.2" },
    ...(s.user ? { auth: { user: s.user, pass: s.password ?? "" } } : {}),
    connectionTimeout: 15_000,
    greetingTimeout: 15_000,
    socketTimeout: 60_000,
    disableFileAccess: true,
    disableUrlAccess: true,
  });
  return {
    kind: "smtp",
    async send(m) {
      try {
        const info = await mailer.sendMail({
          from: { name: m.from.name, address: m.from.address },
          ...(m.replyTo ? { replyTo: m.replyTo } : {}),
          to: m.to,
          subject: m.subject,
          text: m.text,
          ...(m.html ? { html: m.html } : {}),
          messageId: m.messageId,
          headers: m.headers,
          attachments: m.attachments.map((a) =>
            a.cid
              ? {
                  cid: a.cid,
                  filename: a.filename,
                  contentType: a.contentType,
                  content: a.content,
                  contentDisposition: "inline" as const,
                }
              : {
                  filename: a.filename,
                  contentType: a.contentType,
                  content: a.content,
                  contentDisposition: "attachment" as const,
                },
          ),
        });
        return { response: String(info.response ?? "").slice(0, 300) };
      } catch (err) {
        throw classifySmtpError(err);
      }
    },
    close: () => mailer.close(),
  };
}

// Writes each message's envelope to the server log, never its body (it can
// hold a secret link). EMAIL_PROVIDER=log.
export function logTransport(log: (line: string) => void = console.log): EmailTransport {
  return {
    kind: "log",
    async send(m) {
      log(`email (log): to=${m.to} subject=${JSON.stringify(m.subject)} message-id=${m.messageId}`);
      return { response: "logged" };
    },
  };
}

// The server's default transport, or null when EMAIL_PROVIDER is off.
// clientName: the From address's domain. A relay that knows its senders by
// network address may refuse a container's name for itself, such as "localhost".
export async function serverTransport(cfg: EmailConfig, clientName?: string): Promise<EmailTransport | null> {
  if (cfg.provider === "log") return logTransport();
  if (cfg.provider !== "smtp" || !cfg.smtp) return null;
  const pw = cfg.smtp.password;
  const password = pw === null ? null : "value" in pw ? pw.value : (await readFile(pw.file, "utf8")).trim();
  return smtpTransport({ ...cfg.smtp, password, ...(clientName ? { clientName } : {}) });
}

// The ports a tenant's own SMTP server may use.
export const TENANT_SMTP_PORTS = [25, 465, 587, 2525] as const;

export class SmtpTargetError extends Error {}

export type HostResolver = (host: string) => Promise<Array<{ address: string; family: number }>>;
const systemResolver: HostResolver = (host) => lookup(host, { all: true, verbatim: true });

// A tenant's SMTP host, resolved and checked like a webhook's (no private or
// reserved address), so a tenant cannot reach inside the server's network.
// The connection goes to the address checked.
export async function resolveTenantSmtpHost(host: string, resolve: HostResolver = systemResolver) {
  const bare = host.replace(/^\[|\]$/g, "");
  if (bare === "localhost" || bare.endsWith(".localhost")) throw new SmtpTargetError("names a local host");
  let addresses: Array<{ address: string; family: number }>;
  if (isIP(bare)) addresses = [{ address: bare, family: isIP(bare) }];
  else {
    try {
      addresses = await resolve(bare);
    } catch {
      throw new SmtpTargetError(`${bare} did not resolve`);
    }
  }
  if (!addresses.length) throw new SmtpTargetError(`${bare} did not resolve`);
  for (const a of addresses)
    if (!addressAllowed(a.address))
      throw new SmtpTargetError(`${bare} resolves to a private or reserved address`);
  return (addresses[0] as { address: string }).address;
}
