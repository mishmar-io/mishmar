/**
 * The signer as a child process, or one already running.
 *
 * `Signer` starts `mishmar signer run --local …` with the agent's config and
 * talks to it over a Unix socket (or, on Windows, localhost with a token).
 * The child holds the agent's key and its halves of the venue keys; this
 * process holds no secret at all. An order is an intent: the child turns it
 * into a proposal signed with the agent's key, sends it one-shot where it can
 * build the venue's message, through the channel otherwise, and hands back
 * the decision as the engine recorded it. The agent's reads pass through the
 * child the same way.
 *
 *     const s = await new Signer().start();          // ~/.mishmar/agent.json, mishmar on PATH
 *     let d = await s.order({ connectedAccountId: "ta_…", symbol: "BTC", side: "buy", size: "0.001", price: "79500" });
 *     if (d.verdict === "require_approval") d = await s.wait(d.id);
 *     await s.stop();
 *
 * The first time, the agent's API key from the console is all the child
 * needs: with `MISHMAR_API_KEY` set (or `new Signer({ apiKey })`) and no
 * config yet, it writes the config from the key, and while it runs it
 * generates the trading keys the console adds for the agent, logging what to
 * approve or register at the venue.
 *
 * The child lives and dies with this process: it gets a pipe on stdin that
 * is never written to and stops when the pipe closes, so it does not outlive
 * a bot that crashed or was killed. A signer run on its own instead (systemd,
 * launchd, Docker: `mishmar signer run --local unix:/path`) is reached with
 * `Signer.connect`, which never starts or stops it; that is the way for
 * several processes of one agent, or to keep the signer connected across bot
 * restarts. One signer runs per config: a second one on the same config
 * stops at once and says which process holds it.
 *
 * The binary is found through `MISHMAR_BIN`, the PATH, or
 * `~/.mishmar/bin/<version>/mishmar`; `downloadBinary` fetches a release from
 * GitHub and checks it against the release's checksums.
 */

import { execFile, spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, chmod, mkdir, mkdtemp, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import * as http from "node:http";
import * as net from "node:net";
import { arch, homedir, platform, tmpdir } from "node:os";
import * as path from "node:path";
import { EngineError, WAIT_WITHOUT_DEADLINE_MS, expiresAtOf, resolved, timeOf, when } from "./client.ts";
import type { Decision, DecisionPage } from "./client.ts";
import type { AccountPositionSnapshot, AccountTransactionPage, AgentIdentity, BalanceSnapshot, ConnectedAccount, EquityQuery, EquitySeries, TransactionQuery, When } from "./data.ts";

export const RELEASES = "https://github.com/mishmar-io/mishmar/releases/download";
/** The release the SDK fetches when it has to (the npm bin: `npx -y mishmar …`); bumped with each release. */
export const RELEASE = "v0.7.0";
const ENV_BINARY = "MISHMAR_BIN";
const ENV_LOCAL_TOKEN = "MISHMAR_LOCAL_TOKEN";
const ENV_API_KEY = "MISHMAR_API_KEY";

/** The release asset's os_arch for this machine: linux_amd64, darwin_arm64, … */
export function platformName(): string {
  const os = ({ linux: "linux", darwin: "darwin", win32: "windows" } as Record<string, string>)[platform()];
  const cpu = ({ x64: "amd64", arm64: "arm64" } as Record<string, string>)[arch()];
  if (!os || !cpu) throw new Error(`no mishmar release for ${platform()}/${arch()}`);
  return `${os}_${cpu}`;
}

/** `name` with `.exe` on Windows. */
export function exe(name: string): string {
  return platform() === "win32" ? name + ".exe" : name;
}

/** Whether `p` is set and this process may execute it. */
export async function executable(p: string | undefined): Promise<boolean> {
  if (!p) return false;
  try {
    await access(p, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Whether the file starts with `#!`: a script, never the mishmar binary itself. */
async function isScript(p: string): Promise<boolean> {
  const f = await open(p, "r");
  try {
    const { bytesRead, buffer } = await f.read(Buffer.alloc(2), 0, 2, 0);
    return bytesRead === 2 && buffer[0] === 0x23 && buffer[1] === 0x21;
  } finally {
    await f.close();
  }
}

/** What `findBinary` passes over on the PATH; the argument and `MISHMAR_BIN` are always taken as given. */
export interface FindBinaryOptions {
  /** Skip a `mishmar` that is a script (starts with `#!`): the binary is native, and a script by that name is a wrapper such as the npm or PyPI one. */
  skipScripts?: boolean;
  /** Real paths never to return: a wrapper's own, so it does not run itself. */
  exclude?: string[];
  /** Look no further than the PATH: never return a release under `~/.mishmar/bin` (the npm bin runs only its pinned one). */
  skipDownloaded?: boolean;
}

/** A folder name under `~/.mishmar/bin` that is a release: `v1.2.3`, the `v` optional, then nothing or `-…` or `+…`. */
const RELEASE_FOLDER = /^v?([0-9]+)\.([0-9]+)\.([0-9]+)([-+][\s\S]*)?$/;

/**
 * Newest first, for the folders under `~/.mishmar/bin`: releases by their
 * numbers (v0.5.10 before v0.5.9), a release before its pre-release, two
 * suffixes by text; then every name that is not a release, by text, last
 * first. Text is compared as `sort()` compares it, never by locale.
 */
function newestFirst(a: string, b: string): number {
  const x = RELEASE_FOLDER.exec(a);
  const y = RELEASE_FOLDER.exec(b);
  if (x && !y) return -1;
  if (y && !x) return 1;
  if (x && y) {
    for (let i = 1; i <= 3; i++) {
      const m = BigInt(x[i] as string);
      const n = BigInt(y[i] as string);
      if (m !== n) return m > n ? -1 : 1;
    }
    const [s, t] = [x[4], y[4]];
    if (s === undefined && t !== undefined) return -1;
    if (t === undefined && s !== undefined) return 1;
    if (s !== undefined && t !== undefined && s !== t) return s > t ? -1 : 1;
  }
  return a === b ? 0 : a > b ? -1 : 1;
}

/**
 * Where the mishmar binary is: the argument, `MISHMAR_BIN`, the PATH, or a
 * release `downloadBinary` fetched (the newest by version). Throws with what
 * to do when there is none.
 */
export async function findBinary(explicit?: string, options: FindBinaryOptions = {}): Promise<string> {
  for (const c of [explicit, process.env[ENV_BINARY]]) if (await executable(c)) return c as string;
  const name = exe("mishmar");
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir) continue;
    const c = path.join(dir, name);
    if (!(await executable(c))) continue;
    if (options.skipScripts && (await isScript(c))) continue;
    if (options.exclude?.length && options.exclude.includes(await realpath(c).catch(() => c))) continue;
    return c;
  }
  if (!options.skipDownloaded) {
    const home = path.join(homedir(), ".mishmar", "bin");
    try {
      for (const version of (await readdir(home)).sort(newestFirst)) {
        const c = path.join(home, version, name);
        if (await executable(c)) return c;
      }
    } catch {
      // no downloads yet
    }
  }
  throw new Error(
    "no mishmar binary: install it from https://github.com/mishmar-io/mishmar/releases (or call downloadBinary(version)), put it on the PATH or in MISHMAR_BIN",
  );
}

/**
 * Fetch the release `version` (a tag, v0.1.0) for this machine into `destDir`
 * (default `~/.mishmar/bin/<version>`), after checking its SHA-256 against the
 * release's SHA256SUMS. Returns the binary's path.
 */
export async function downloadBinary(version: string, destDir?: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const name = `mishmar_${version}_${platformName()}`;
  const base = `${RELEASES}/${version}`;
  const sumsRes = await fetchImpl(`${base}/SHA256SUMS`);
  if (!sumsRes.ok) throw new Error(`${base}/SHA256SUMS: HTTP ${sumsRes.status}`);
  let want: string | undefined;
  for (const line of (await sumsRes.text()).split("\n")) {
    const parts = line.trim().split(/\s+/);
    if (parts.length === 2 && parts[1]?.replace(/^\*/, "") === `${name}.tar.gz`) want = parts[0]?.toLowerCase();
  }
  if (!want) throw new Error(`${name}.tar.gz is not in the release's SHA256SUMS`);
  const res = await fetchImpl(`${base}/${name}.tar.gz`);
  if (!res.ok) throw new Error(`${base}/${name}.tar.gz: HTTP ${res.status}`);
  const archive = Buffer.from(await res.arrayBuffer());
  const got = createHash("sha256").update(archive).digest("hex");
  if (got !== want) throw new Error(`${name}.tar.gz: checksum ${got} is not the release's ${want}`);
  const dir = destDir ?? path.join(homedir(), ".mishmar", "bin", version);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  const work = await mkdtemp(path.join(tmpdir(), "mishmar-"));
  // Unpacked beside the final path and renamed into it, so an interrupted download leaves no partial binary there.
  const staging = await mkdtemp(path.join(dir, ".download-"));
  const out = path.join(dir, exe("mishmar"));
  try {
    const file = path.join(work, `${name}.tar.gz`);
    await writeFile(file, archive);
    await new Promise<void>((resolve, reject) =>
      execFile("tar", ["-xzf", file, "-C", staging, exe("mishmar")], (err) => (err ? reject(err) : resolve())),
    );
    await chmod(path.join(staging, exe("mishmar")), 0o755);
    await rename(path.join(staging, exe("mishmar")), out);
  } finally {
    await rm(work, { recursive: true, force: true });
    await rm(staging, { recursive: true, force: true });
  }
  return out;
}

/** An order to propose. Sizes and prices are decimal strings as the venue quotes them. */
export interface OrderIntent {
  connectedAccountId: string;
  symbol: string;
  side: "buy" | "sell";
  size: string;
  /** limit (the default; needs price) or market (priced at the engine's mark). */
  orderType?: "limit" | "market";
  price?: string;
  reduceOnly?: boolean;
  leverage?: string;
  /** How long the proposal stands, at most 86400; default 300. */
  validForSeconds?: number;
  /** Leave the venue request to the engine and the signer's poller even where one-shot is possible. */
  channel?: boolean;
}

export interface SignerOptions {
  /** The signer's config file; default $MISHMAR_AGENT_CONFIG or ~/.mishmar/agent.json. */
  config?: string;
  /**
   * The agent's API key from the console (msk_…), which the child writes the
   * config from when there is none yet; default $MISHMAR_API_KEY, which the
   * child reads itself.
   */
  apiKey?: string;
  /** The mishmar binary; default what findBinary finds. */
  binary?: string;
  /** Where the child listens: unix:/path, or host:port on a loopback address (with a token); default a private socket. */
  address?: string;
  startTimeoutMs?: number;
  timeoutMs?: number;
  logLevel?: "debug" | "info" | "warn" | "error";
  /** Where the child's log lines go; default stderr. */
  onLog?: (line: string) => void;
}

/** How to reach a signer that runs on its own (`Signer.connect`). */
export interface ConnectOptions {
  /** The signer's token, for a loopback host:port; default $MISHMAR_LOCAL_TOKEN. */
  token?: string;
  startTimeoutMs?: number;
  timeoutMs?: number;
}

type Query = Record<string, string | number | undefined>;

/**
 * The soonest an approved order that was sent in one step goes to the venue,
 * counted from when it was proposed, on the venue where that is soonest. An
 * order of that kind with a shorter deadline is never sent once a rule asks a
 * person for it.
 */
export const APPROVED_SENT_AFTER_MS = 70_000;
/** The deadline, in seconds, to give an order that may need approval, on any venue. */
export const APPROVAL_DEADLINE_SECONDS = 180;

/**
 * `Signer.order` was answered with a decision for an order sent in one step
 * that waits for a person, with a deadline under APPROVED_SENT_AFTER_MS: it
 * will not be sent whatever the person does. The decision is as the engine
 * recorded it; nothing was proposed again. Propose the order again with a
 * longer deadline.
 */
export class DeadlineTooShortError extends Error {
  readonly decision: Decision;
  /** The order's deadline, whole seconds from when it was proposed to when it expires. */
  readonly validForSeconds: number;

  constructor(decision: Decision, validForSeconds: number) {
    super(
      `This order needs approval, and its deadline (${validForSeconds} s) is too short: an approved order is sent no sooner than ${APPROVED_SENT_AFTER_MS / 1000} seconds after it was proposed, so this one will not be sent. Propose it again with a deadline of at least ${APPROVAL_DEADLINE_SECONDS} seconds.`,
    );
    this.name = "DeadlineTooShortError";
    this.decision = decision;
    this.validForSeconds = validForSeconds;
  }
}

/**
 * The deadline in ms of an order sent in one step that waits for a person,
 * when it is too short for that order ever to be sent; `undefined` for any
 * other decision, and for one that lacks a field this reads. It reads the
 * decision alone (the verdict, the one-step message, and the two times the
 * engine recorded), never this machine's clock.
 */
function tooShortForApproval(d: Decision): number | undefined {
  const proposal = d.proposal as { kind?: unknown; expiresAt?: unknown } | null | undefined;
  const submission = d.submission as { venueMessage?: unknown; proposedAt?: unknown } | null | undefined;
  if (d.verdict !== "require_approval" || proposal?.kind !== "order") return undefined;
  if (submission?.venueMessage === undefined || submission.venueMessage === null) return undefined;
  const proposedAt = timeOf(submission.proposedAt);
  const expiresAt = timeOf(proposal.expiresAt);
  if (proposedAt === undefined || expiresAt === undefined) return undefined;
  const validFor = expiresAt - proposedAt;
  if (validFor <= 0 || validFor >= APPROVED_SENT_AFTER_MS) return undefined;
  return validFor;
}

/**
 * The agent's signer, run as a child process and spoken to over its local API.
 * The child stops when this process exits, however it exits. `Signer.connect`
 * speaks to a signer that runs on its own instead.
 */
export class Signer {
  readonly options: SignerOptions;
  address: string | undefined;
  token: string | undefined;
  process: ChildProcess | undefined;
  #dir: string | undefined;
  #stderrTail: string[] = [];
  #attached = false;
  #ready = false;

  constructor(options: SignerOptions = {}) {
    this.options = options;
    this.address = options.address;
  }

  /**
   * Speak to a signer that already runs on its own (`mishmar signer run
   * --local ADDRESS`, kept up by systemd, launchd or Docker), and wait until it
   * answers. `address` is `unix:/path`, or a loopback host:port with the
   * signer's token. Nothing is started, and `stop` leaves the signer running.
   */
  static async connect(address: string, options: ConnectOptions = {}): Promise<Signer> {
    const s = new Signer({ address, startTimeoutMs: options.startTimeoutMs, timeoutMs: options.timeoutMs });
    s.#attached = true;
    if (!address.startsWith("unix:")) {
      s.token = options.token ?? process.env[ENV_LOCAL_TOKEN];
      if (!s.token) throw new Error(`${address}: a signer on a TCP port needs its token: pass { token } or set ${ENV_LOCAL_TOKEN}`);
    }
    return s.start();
  }

  /** Start the child and wait until its local API answers; for a signer from `connect`, only wait until it answers. */
  async start(): Promise<Signer> {
    if (this.#attached) {
      if (!this.#ready) {
        await this.#waitReady(() => undefined);
        this.#ready = true;
      }
      return this;
    }
    if (this.process) return this;
    const binary = await findBinary(this.options.binary);
    const env = { ...process.env };
    if (!this.address) {
      if (platform() === "win32") {
        this.address = `127.0.0.1:${await freePort()}`;
      } else {
        this.#dir = await mkdtemp(path.join(tmpdir(), "mishmar-"));
        this.address = "unix:" + path.join(this.#dir, "signer.sock");
      }
    }
    if (!this.address.startsWith("unix:")) {
      this.token ??= randomBytes(32).toString("base64url");
      env[ENV_LOCAL_TOKEN] = this.token;
    }
    if (this.options.apiKey) env[ENV_API_KEY] = this.options.apiKey;
    // The child stops when its stdin closes: when this process exits, however
    // it exits. Nothing is ever written to it.
    const args = ["signer", "run", "--local", this.address, "--log-level", this.options.logLevel ?? "info", "--exit-on-stdin-close"];
    if (this.options.config) args.push("--config", this.options.config);
    const child = spawn(binary, args, { env, stdio: ["pipe", "ignore", "pipe"] });
    child.stdin?.on("error", () => {}); // a child that exits first may close it under us
    this.process = child;
    let exited: { code: number | null; signal: NodeJS.Signals | null } | undefined;
    child.on("exit", (code, signal) => {
      exited = { code, signal };
    });
    const onLog = this.options.onLog ?? ((line: string) => process.stderr.write(line + "\n"));
    let pending = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      pending += chunk.toString("utf8");
      const lines = pending.split("\n");
      pending = lines.pop() ?? "";
      for (const line of lines) {
        this.#stderrTail.push(line);
        if (this.#stderrTail.length > 40) this.#stderrTail.shift();
        onLog(line);
      }
    });
    await this.#waitReady(() => exited);
    return this;
  }

  async #waitReady(exitedOf: () => { code: number | null; signal: NodeJS.Signals | null } | undefined): Promise<void> {
    const deadline = Date.now() + (this.options.startTimeoutMs ?? 15_000);
    for (;;) {
      const exited = exitedOf();
      if (exited) {
        const tail = this.#stderrTail.join("\n");
        await this.#cleanup();
        throw new Error(`the signer exited with status ${exited.code ?? exited.signal} before it was ready:\n${tail}`);
      }
      try {
        await this.#request("GET", "/health", { timeoutMs: 2_000 });
        return;
      } catch (err) {
        if (err instanceof EngineError) throw err;
        if (Date.now() >= deadline) {
          await this.stop();
          throw new Error(`the signer did not answer on ${this.address} within ${this.options.startTimeoutMs ?? 15_000} ms`);
        }
        await new Promise((r) => setTimeout(r, 100));
      }
    }
  }

  /**
   * Stop the child, gently then not: its stdin closes, which stops it, and it
   * gets SIGTERM, then SIGKILL after 5 s. A signer from `connect` keeps
   * running; this only forgets it was ready.
   */
  async stop(): Promise<void> {
    if (this.#attached) {
      this.#ready = false;
      return;
    }
    const child = this.process;
    if (!child) return;
    try {
      child.stdin?.destroy();
      if (child.exitCode === null && child.signalCode === null) {
        const gone = new Promise<void>((resolve) => child.once("exit", () => resolve()));
        child.kill("SIGTERM");
        const timer = new Promise<"timeout">((resolve) => setTimeout(() => resolve("timeout"), 5_000));
        if ((await Promise.race([gone, timer])) === "timeout") {
          child.kill("SIGKILL");
          await gone;
        }
      }
    } finally {
      await this.#cleanup();
    }
  }

  async #cleanup(): Promise<void> {
    this.process = undefined;
    if (this.#dir) {
      await rm(this.#dir, { recursive: true, force: true });
      this.#dir = undefined;
      this.address = undefined;
    }
  }

  // Proposals

  /** Send an intent (the local API's ProposeRequest) and get the decision back. */
  async propose(intent: Record<string, unknown>): Promise<Decision> {
    return (await this.#request("POST", "/propose", { body: intent })) as Decision;
  }

  /**
   * Propose an order. A limit order needs a price; a market order is priced at
   * the engine's mark. It stands 300 s unless `validForSeconds` says otherwise.
   * Throws DeadlineTooShortError, which carries the decision, when the order
   * was sent in one step, waits for a person, and its deadline is too short
   * for it ever to be sent.
   */
  async order(intent: OrderIntent): Promise<Decision> {
    const d = await this.propose({ orderType: "limit", reduceOnly: false, validForSeconds: 300, channel: false, ...intent });
    const validFor = tooShortForApproval(d);
    if (validFor !== undefined) throw new DeadlineTooShortError(d, Math.floor(validFor / 1000));
    return d;
  }

  /** Cancel a resting order this agent placed, by the clientOrderId its decision carries. */
  async cancel(connectedAccountId: string, symbol: string, clientOrderId: string, validForSeconds = 60): Promise<Decision> {
    return this.propose({ connectedAccountId, symbol, kind: "cancel", targetClientOrderId: clientOrderId, validForSeconds });
  }

  // Reads, through the child

  async health(): Promise<Record<string, unknown>> {
    return (await this.#request("GET", "/health")) as Record<string, unknown>;
  }

  async decision(decisionId: string): Promise<Decision> {
    return (await this.#request("GET", `/decisions/${encodeURIComponent(decisionId)}`)) as Decision;
  }

  async decisions(query: { connectedAccountId?: string; verdict?: string; from?: string; to?: string; cursor?: string; limit?: number } = {}): Promise<DecisionPage> {
    return (await this.#request("GET", "/decisions", { query })) as DecisionPage;
  }

  async approvals(status?: string): Promise<Record<string, unknown>[]> {
    return (await this.#request("GET", "/approvals", { query: { status } })) as Record<string, unknown>[];
  }

  async positions(): Promise<Record<string, unknown>[]> {
    return (await this.#request("GET", "/positions")) as Record<string, unknown>[];
  }

  async pnl(query: { from?: string; to?: string } = {}): Promise<Record<string, unknown>> {
    return (await this.#request("GET", "/pnl", { query })) as Record<string, unknown>;
  }

  async connectedAccount(connectedAccountId: string): Promise<Record<string, unknown>> {
    return (await this.#request("GET", `/connected-accounts/${encodeURIComponent(connectedAccountId)}`)) as Record<string, unknown>;
  }

  async venueRules(connectedAccountId: string, symbol?: string): Promise<Record<string, unknown>> {
    return (await this.#request("GET", `/connected-accounts/${encodeURIComponent(connectedAccountId)}/venue-rules`, { query: { symbol } })) as Record<string, unknown>;
  }

  // Connected-account data, through the child: the same reads as Client's, signed with the agent's key there.

  /** Who the agent's key belongs to: the agent, its Mishmar account, whether it reads or trades, and the key id. */
  async me(): Promise<AgentIdentity> {
    return (await this.#request("GET", "/me")) as AgentIdentity;
  }

  /** The connected accounts this agent was given. */
  async connectedAccounts(): Promise<ConnectedAccount[]> {
    return (await this.#request("GET", "/connected-accounts")) as ConnectedAccount[];
  }

  /** The connected account's balances, each with its value in USD, at `at` (default now). */
  async accountBalances(connectedAccountId: string, { at }: { at?: When } = {}): Promise<BalanceSnapshot> {
    return (await this.#request("GET", `/connected-accounts/${encodeURIComponent(connectedAccountId)}/balances`, { query: { at: when(at) } })) as BalanceSnapshot;
  }

  /** The venue's net positions on the connected account, whoever placed them, at `at` (default now). */
  async accountPositions(connectedAccountId: string, { at }: { at?: When } = {}): Promise<AccountPositionSnapshot> {
    return (await this.#request("GET", `/connected-accounts/${encodeURIComponent(connectedAccountId)}/positions`, { query: { at: when(at) } })) as AccountPositionSnapshot;
  }

  /** A page of the connected account's transactions, newest first; `origin.own` marks this agent's trades. */
  async accountTransactions(connectedAccountId: string, q: TransactionQuery = {}): Promise<AccountTransactionPage> {
    const query = { from: when(q.from), to: when(q.to), kind: q.kind, cursor: q.cursor, limit: q.limit };
    return (await this.#request("GET", `/connected-accounts/${encodeURIComponent(connectedAccountId)}/transactions`, { query })) as AccountTransactionPage;
  }

  /** The connected account's value in USD over time, oldest point first. */
  async accountEquity(connectedAccountId: string, q: EquityQuery = {}): Promise<EquitySeries> {
    const query = { from: when(q.from), to: when(q.to), resolution: q.resolution };
    return (await this.#request("GET", `/connected-accounts/${encodeURIComponent(connectedAccountId)}/equity`, { query })) as EquitySeries;
  }

  /**
   * Poll a decision until it no longer waits for a person, or until timeoutMs;
   * returns the last read. Without timeoutMs it waits until the order's
   * deadline (`proposal.expiresAt` of the first read), or 60 s when the
   * decision names none.
   */
  async wait(decisionId: string, { timeoutMs, intervalMs = 1_000 }: { timeoutMs?: number; intervalMs?: number } = {}): Promise<Decision> {
    const start = Date.now();
    let deadline = timeoutMs === undefined ? undefined : start + timeoutMs;
    for (;;) {
      const d = await this.decision(decisionId);
      const end = (deadline ??= expiresAtOf(d) ?? start + WAIT_WITHOUT_DEADLINE_MS);
      if (resolved(d) || Date.now() >= end) return d;
      await new Promise((r) => setTimeout(r, Math.min(intervalMs, Math.max(0, end - Date.now()))));
    }
  }

  // Plumbing

  #request(method: string, p: string, { body, query, timeoutMs }: { body?: unknown; query?: Query; timeoutMs?: number } = {}): Promise<unknown> {
    const address = this.address;
    if (!address) return Promise.reject(new Error("the signer is not started"));
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query ?? {})) if (v !== undefined) params.set(k, String(v));
    const queryText = params.toString();
    const data = body === undefined ? undefined : JSON.stringify(body);
    const headers: Record<string, string> = { Accept: "application/json" };
    if (data !== undefined) headers["Content-Type"] = "application/json";
    if (this.token) headers["Authorization"] = "Bearer " + this.token;
    const target: http.RequestOptions = address.startsWith("unix:")
      ? { socketPath: address.slice("unix:".length) }
      : { host: address.slice(0, address.lastIndexOf(":")), port: Number(address.slice(address.lastIndexOf(":") + 1)) };
    return new Promise((resolve, reject) => {
      const req = http.request(
        { ...target, method, path: p + (queryText ? "?" + queryText : ""), headers, timeout: timeoutMs ?? this.options.timeoutMs ?? 40_000 },
        (res) => {
          const chunks: Buffer[] = [];
          res.on("data", (c: Buffer) => chunks.push(c));
          res.on("end", () => {
            const text = Buffer.concat(chunks).toString("utf8");
            if ((res.statusCode ?? 0) >= 400) {
              let code = "http_error";
              let message = res.statusMessage || text.slice(0, 200);
              try {
                const parsed = JSON.parse(text) as { code?: unknown; message?: unknown };
                if (typeof parsed.code === "string") code = parsed.code;
                if (typeof parsed.message === "string") message = parsed.message;
              } catch {
                // not JSON: keep the text
              }
              reject(new EngineError(res.statusCode ?? 0, code, message));
              return;
            }
            try {
              resolve(text ? JSON.parse(text) : null);
            } catch (err) {
              reject(err);
            }
          });
        },
      );
      req.on("timeout", () => req.destroy(new Error("the signer did not answer in time")));
      req.on("error", reject);
      if (data !== undefined) req.write(data);
      req.end();
    });
  }
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.listen(0, "127.0.0.1", () => {
      const port = (srv.address() as net.AddressInfo).port;
      srv.close(() => resolve(port));
    });
    srv.on("error", reject);
  });
}
