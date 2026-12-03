import { createReadStream } from "node:fs";
import { StringDecoder } from "node:string_decoder";
import { CliError, errorChain, failed, usage } from "../../cli/errors.js";
import type { CliIo } from "../../cli/runner.js";

export type PasswordSource = { kind: "file"; path: string } | { kind: "stdin" } | { kind: "prompt" };

export type PasswordLimits = { minPasswordLength: number; maxPasswordLength: number };

// Well past any accepted password, so a wrong file is not read without end.
const READ_MAX_BYTES = 4096;

// Where the password will come from. Checked before anything else happens, and
// never from an argument.
export function passwordSource(
  io: CliIo,
  flags: { file: string | undefined; prompt?: boolean },
): PasswordSource {
  const terminal = io.stdin.isTTY === true;
  if (flags.file !== undefined && flags.prompt) throw usage("use --password-file or --prompt, not both");
  if (flags.file === "-") {
    // A terminal would echo what is typed.
    if (terminal) throw usage("--password-file - reads piped input; leave it out to be prompted");
    return { kind: "stdin" };
  }
  if (flags.file !== undefined) return { kind: "file", path: flags.file };
  if (terminal) return { kind: "prompt" };
  if (flags.prompt) throw usage("--prompt needs a terminal; use --password-file");
  throw usage("a password is needed: use --password-file F (- reads stdin) or run on a terminal");
}

async function readCapped(stream: AsyncIterable<Buffer | string>): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of stream) {
    const bytes = Buffer.from(chunk);
    size += bytes.length;
    if (size > READ_MAX_BYTES) throw usage("the password input is too long");
    chunks.push(bytes);
  }
  return Buffer.concat(chunks);
}

async function readInput(source: { kind: "file"; path: string } | { kind: "stdin" }, io: CliIo | undefined) {
  let bytes: Buffer;
  try {
    const stream = source.kind === "file" ? createReadStream(source.path) : io?.stdin;
    if (!stream) throw failed("no input to read the password from");
    bytes = await readCapped(stream);
  } catch (err) {
    if (err instanceof CliError) throw err;
    // The path is not repeated: it may be a password given in the wrong place.
    const code = errorChain(err)[0]?.code;
    throw failed(`cannot read the password${typeof code === "string" ? ` (${code})` : ""}`);
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    throw usage("the password is not valid UTF-8");
  }
  // Exactly one trailing newline: the one an editor or echo adds.
  return text.replace(/\r?\n$/, "");
}

// A password file, as --password-file reads it: at most 4 KiB, UTF-8, one
// trailing newline dropped. Failures are CliErrors that never quote the path
// or the content.
export function readPasswordFile(path: string): Promise<string> {
  return readInput({ kind: "file", path }, undefined);
}

// Two entries typed in raw mode, so the terminal echoes neither.
function promptTwice(io: CliIo): Promise<[string, string]> {
  const { stdin, stderr } = io;
  return new Promise((resolve, reject) => {
    const decoder = new StringDecoder("utf8");
    const entries: string[] = [];
    let typed: string[] = [];
    let escapeSequence: "none" | "started" | "inside" = "none";
    let previous = "";
    let finished = false;

    const finish = (settle: () => void) => {
      finished = true;
      stdin.off("data", onData);
      stdin.off("end", onClose);
      stdin.off("error", onClose);
      stdin.setRawMode?.(false);
      stdin.pause();
      settle();
    };
    const cancel = () => {
      stderr.write("\n");
      finish(() => reject(failed("password entry cancelled")));
    };
    const onClose = () => cancel();
    const onKey = (key: string) => {
      const last = previous;
      previous = key;
      // Arrow and function keys arrive as escape sequences.
      if (escapeSequence === "started") {
        escapeSequence = key === "[" || key === "O" ? "inside" : "none";
        return;
      }
      if (escapeSequence === "inside") {
        if (/[A-Za-z~]/.test(key)) escapeSequence = "none";
        return;
      }
      if (key === "\u001b") {
        escapeSequence = "started";
      } else if (key === "\r" || key === "\n") {
        if (key === "\n" && last === "\r") return;
        stderr.write("\n");
        entries.push(typed.join(""));
        typed = [];
        const [first, second] = entries;
        if (first !== undefined && second !== undefined) finish(() => resolve([first, second]));
        else stderr.write("Repeat password: ");
      } else if (key === "\u0003" || key === "\u0004") {
        cancel();
      } else if (key === "\u007f" || key === "\b") {
        typed.pop();
      } else if (key === "\u0015") {
        typed = [];
      } else if (key >= " " && typed.length < READ_MAX_BYTES) {
        typed.push(key);
      }
    };
    const onData = (chunk: Buffer | string) => {
      for (const key of typeof chunk === "string" ? chunk : decoder.write(chunk)) {
        if (finished) return;
        onKey(key);
      }
    };

    // Raw mode first, so nothing typed early is echoed.
    stdin.setRawMode?.(true);
    stderr.write("Password: ");
    stdin.on("end", onClose);
    stdin.on("error", onClose);
    stdin.on("data", onData);
    stdin.resume();
  });
}

export async function readPassword(
  source: PasswordSource,
  io: CliIo,
  limits: PasswordLimits,
): Promise<string> {
  let password: string;
  if (source.kind === "prompt") {
    const [first, second] = await promptTwice(io);
    if (first !== second) throw usage("the passwords do not match");
    password = first;
  } else {
    password = await readInput(source, io);
  }
  if (password.length < limits.minPasswordLength) {
    throw usage(`the password must be at least ${limits.minPasswordLength} characters`);
  }
  if (password.length > limits.maxPasswordLength) {
    throw usage(`the password must be at most ${limits.maxPasswordLength} characters`);
  }
  return password;
}
