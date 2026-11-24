// The Signer against a fake mishmar binary: a script that serves the local API the way the real signer does.
import assert from "node:assert/strict";
import { execFile, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { platform, tmpdir } from "node:os";
import * as path from "node:path";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { APPROVAL_DEADLINE_SECONDS, APPROVED_SENT_AFTER_MS, DeadlineTooShortError, EngineError, Signer, downloadBinary, findBinary, platformName } from "../src/index.ts";
import type { Decision } from "../src/index.ts";
import { waitCases } from "./waiting.ts";

const FAKE = `#!/usr/bin/env node
// A stand-in for \`mishmar signer run --local ADDR\`: serves the local API.
const http = require("node:http");
const args = process.argv.slice(2);
const addr = args[args.indexOf("--local") + 1];
const config = args.includes("--config") ? args[args.indexOf("--config") + 1] : "";
const token = process.env.MISHMAR_LOCAL_TOKEN || "";
if (process.env.FAKE_EXIT) { process.stderr.write("fake signer: refusing to start\\n"); process.exit(3); }
if (args.includes("--exit-on-stdin-close")) { process.stdin.on("data", () => {}); process.stdin.on("end", () => process.exit(0)); process.stdin.on("error", () => process.exit(0)); }
// With FAKE_DECISION set to a file, /propose and /decisions/<id> answer the decision in it, and each
// proposal's intent is added as a line to the file's .proposed beside it.
const fs = require("node:fs");
const chosen = () => (process.env.FAKE_DECISION ? JSON.parse(fs.readFileSync(process.env.FAKE_DECISION, "utf8")) : undefined);
const send = (res, status, body) => { res.writeHead(status, { "Content-Type": "application/json" }); res.end(JSON.stringify(body)); };
const srv = http.createServer((req, res) => {
  if (!addr.startsWith("unix:") && req.headers.authorization !== "Bearer " + token) return send(res, 401, { code: "unauthorized", message: "token" });
  const p = req.url.split("?")[0];
  let body = "";
  req.on("data", (c) => (body += c));
  req.on("end", () => {
    if (req.method === "GET" && p === "/health") return send(res, 200, { agentId: "agt_1", keyId: "key_1", engine: "http://e/v1", venueKeys: ["vk_1"], config, args, apiKey: process.env.MISHMAR_API_KEY || "" });
    if (req.method === "GET" && p === "/positions") return send(res, 200, [{ symbol: "BTC", size: "0.001" }]);
    if (req.method === "GET" && p === "/decisions/dec_bad") return send(res, 422, { code: "validation", message: "no such decision" });
    if (req.method === "GET" && p.startsWith("/decisions/") && chosen()) return send(res, 200, chosen());
    if (req.method === "POST" && p === "/propose" && chosen()) {
      fs.appendFileSync(process.env.FAKE_DECISION + ".proposed", (body || "{}") + "\\n");
      return send(res, 200, { ...chosen(), intent: JSON.parse(body || "{}") });
    }
    if (req.method === "GET" && p.startsWith("/decisions/")) return send(res, 200, { id: p.slice("/decisions/".length), verdict: "allow", query: req.url });
    if (req.method === "GET" && p === "/decisions") return send(res, 200, { items: [], query: req.url });
    if (req.method === "GET" && (p === "/me" || p.startsWith("/connected-accounts"))) return send(res, 200, { read: req.url });
    if (req.method === "POST" && p === "/propose") return send(res, 200, { id: "dec_1", verdict: "allow", intent: JSON.parse(body || "{}") });
    send(res, 404, { code: "not_found", message: p });
  });
});
if (addr.startsWith("unix:")) srv.listen(addr.slice(5)); else srv.listen(Number(addr.slice(addr.lastIndexOf(":") + 1)), addr.slice(0, addr.lastIndexOf(":")));
process.stderr.write("fake signer: local API listening on " + addr + "\\n");
`;

let dir: string;
let fake: string;

before(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "mishmar-signer-test-"));
  fake = path.join(dir, "mishmar");
  await writeFile(fake, FAKE);
  await chmod(fake, 0o755);
});

after(async () => {
  await rm(dir, { recursive: true, force: true });
});

test("the Signer runs the binary and proposes through it", async () => {
  const config = path.join(dir, "agent.json");
  await writeFile(config, "{}");
  const logs: string[] = [];
  const s = new Signer({ config, binary: fake, startTimeoutMs: 10_000, onLog: (l) => logs.push(l) });
  await s.start();
  try {
    assert.ok(s.address?.startsWith("unix:"));
    const h = await s.health();
    assert.equal(h.agentId, "agt_1");
    assert.equal(h.config, config);
    const d = (await s.order({ connectedAccountId: "ta_1", symbol: "BTC", side: "buy", size: "0.001", price: "79500", validForSeconds: 30 })) as unknown as { intent: unknown; verdict: string };
    assert.equal(d.verdict, "allow");
    assert.deepEqual(d.intent, { orderType: "limit", reduceOnly: false, validForSeconds: 30, channel: false, connectedAccountId: "ta_1", symbol: "BTC", side: "buy", size: "0.001", price: "79500" });
    const c = (await s.cancel("ta_1", "BTC", "msh-1-abc")) as unknown as { intent: { kind: string; targetClientOrderId: string } };
    assert.equal(c.intent.kind, "cancel");
    assert.equal(c.intent.targetClientOrderId, "msh-1-abc");
    assert.deepEqual(await s.positions(), [{ symbol: "BTC", size: "0.001" }]);
    assert.equal((await s.decision("dec_7")).id, "dec_7");
    assert.match(String((await s.decisions({ connectedAccountId: "ta_1", limit: 5 })).query), /connectedAccountId=ta_1/);
    await assert.rejects(s.decision("dec_bad"), (err: unknown) => err instanceof EngineError && err.status === 422 && err.code === "validation");
    assert.equal((await s.wait("dec_7", { timeoutMs: 1000 })).id, "dec_7");
    assert.ok(logs.some((l) => l.includes("local API listening")));
  } finally {
    const child = s.process;
    await s.stop();
    assert.ok(child && (child.exitCode !== null || child.signalCode !== null), "the child was stopped");
    assert.equal(s.process, undefined);
    assert.equal(s.address, undefined);
  }
});

test("the Signer reads connected-account data through the child", async () => {
  const s = new Signer({ binary: fake, startTimeoutMs: 10_000 });
  await s.start();
  const read = async (p: Promise<unknown>) => ((await p) as { read: string }).read;
  try {
    assert.equal(await read(s.me()), "/me");
    assert.equal(await read(s.connectedAccounts()), "/connected-accounts");
    assert.equal(await read(s.accountBalances("ta_1")), "/connected-accounts/ta_1/balances");
    assert.equal(await read(s.accountPositions("ta_1", { at: "2026-11-01" })), "/connected-accounts/ta_1/positions?at=2026-11-01");
    assert.equal(
      await read(s.accountTransactions("ta_1", { from: new Date("2026-11-01T02:00:00+02:00"), kind: "trade", limit: 5 })),
      "/connected-accounts/ta_1/transactions?from=2026-11-01T00%3A00%3A00Z&kind=trade&limit=5",
    );
    assert.equal(await read(s.accountEquity("ta_1", { resolution: "day" })), "/connected-accounts/ta_1/equity?resolution=day");
  } finally {
    await s.stop();
  }
});

test("the Signer over localhost needs its token", async () => {
  const port = await new Promise<number>((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
  const s = new Signer({ binary: fake, address: `127.0.0.1:${port}` });
  await s.start();
  try {
    assert.ok(s.token && s.token.length > 20);
    assert.equal((await s.health()).agentId, "agt_1");
    const saved = s.token;
    s.token = "wrong";
    await assert.rejects(s.health(), (err: unknown) => err instanceof EngineError && err.status === 401);
    s.token = saved;
  } finally {
    await s.stop();
  }
});

test("the Signer reports a child that exits", async () => {
  const saved = process.env.FAKE_EXIT;
  process.env.FAKE_EXIT = "1";
  try {
    await assert.rejects(new Signer({ binary: fake }).start(), /status 3[\s\S]*refusing to start/);
  } finally {
    if (saved === undefined) delete process.env.FAKE_EXIT;
    else process.env.FAKE_EXIT = saved;
  }
});

test("findBinary looks in the right places", async () => {
  const savedBin = process.env.MISHMAR_BIN;
  const savedPath = process.env.PATH;
  try {
    delete process.env.MISHMAR_BIN;
    process.env.PATH = path.join(dir, "nowhere");
    assert.equal(await findBinary(fake), fake);
    process.env.MISHMAR_BIN = fake;
    assert.equal(await findBinary(), fake);
    delete process.env.MISHMAR_BIN;
    process.env.PATH = dir;
    assert.equal(await findBinary(), fake);
  } finally {
    if (savedBin === undefined) delete process.env.MISHMAR_BIN;
    else process.env.MISHMAR_BIN = savedBin;
    process.env.PATH = savedPath;
  }
});

/** The folder findBinary takes from a home of its own holding `folders` under .mishmar/bin, each with an executable mishmar, and no binary in MISHMAR_BIN or on the PATH. */
async function releaseFoundAmong(name: string, folders: string[]): Promise<string> {
  const home = path.join(dir, name);
  for (const f of folders) {
    await mkdir(path.join(home, ".mishmar", "bin", f), { recursive: true });
    await writeFile(path.join(home, ".mishmar", "bin", f, "mishmar"), "#!/bin/sh\n");
    await chmod(path.join(home, ".mishmar", "bin", f, "mishmar"), 0o755);
  }
  const saved = { bin: process.env.MISHMAR_BIN, path: process.env.PATH, home: process.env.HOME };
  try {
    delete process.env.MISHMAR_BIN;
    process.env.PATH = path.join(dir, "nowhere");
    process.env.HOME = home;
    return path.relative(path.join(home, ".mishmar", "bin"), path.dirname(await findBinary()));
  } finally {
    for (const [k, v] of [["MISHMAR_BIN", saved.bin], ["PATH", saved.path], ["HOME", saved.home]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

test("findBinary takes the newest release under ~/.mishmar/bin by number: v0.5.10 over v0.5.9", async () => {
  assert.equal(await releaseFoundAmong("home-patch", ["v0.5.9", "v0.5.10"]), "v0.5.10");
});

test("unchanged: findBinary takes a newer minor release over a higher patch number: v0.6.0 over v0.5.10", async () => {
  assert.equal(await releaseFoundAmong("home-minor", ["v0.5.10", "v0.6.0"]), "v0.6.0");
});

test("findBinary takes a release over its pre-release: v0.6.0 over v0.6.0-rc1", async () => {
  assert.equal(await releaseFoundAmong("home-rc", ["v0.6.0-rc1", "v0.6.0"]), "v0.6.0");
});

test("findBinary takes a release over a folder whose name is not a release, even one later by text: v0.5.1 over work", async () => {
  assert.equal(await releaseFoundAmong("home-other", ["work", "v0.5.1"]), "v0.5.1");
});

test("unchanged: with no release among the folders, findBinary takes the last name by text", async () => {
  assert.equal(await releaseFoundAmong("home-none", ["custom", "latest", "Zed", "build-2"]), "latest");
});

test("downloadBinary checks the release checksum", async () => {
  const src = path.join(dir, "release");
  await mkdir(src, { recursive: true });
  await writeFile(path.join(src, "mishmar"), "#!/bin/sh\necho mishmar\n");
  await chmod(path.join(src, "mishmar"), 0o755);
  const name = `mishmar_v0.1.0_${platformName()}`;
  const archivePath = path.join(dir, `${name}.tar.gz`);
  await new Promise<void>((resolve, reject) => execFile("tar", ["-czf", archivePath, "-C", src, "mishmar"], (err) => (err ? reject(err) : resolve())));
  const archive = await readFile(archivePath);
  const sums = `${createHash("sha256").update(archive).digest("hex")}  ${name}.tar.gz\n0000  other.tar.gz\n`;
  const fetched: string[] = [];
  const fakeFetch = (async (url: string | URL | Request) => {
    const u = String(url);
    fetched.push(u);
    if (u.endsWith("SHA256SUMS")) return new Response(sums);
    if (u.endsWith(`${name}.tar.gz`)) return new Response(archive);
    return new Response("nope", { status: 404 });
  }) as typeof fetch;
  const out = await downloadBinary("v0.1.0", path.join(dir, "bin"), fakeFetch);
  assert.equal(await readFile(out, "utf8"), "#!/bin/sh\necho mishmar\n");
  assert.deepEqual(fetched, [
    "https://github.com/mishmar-io/mishmar/releases/download/v0.1.0/SHA256SUMS",
    `https://github.com/mishmar-io/mishmar/releases/download/v0.1.0/${name}.tar.gz`,
  ]);
  const tampered = (async (url: string | URL | Request) =>
    String(url).endsWith("SHA256SUMS") ? new Response(sums) : new Response(Buffer.concat([archive, Buffer.from("x")]))) as typeof fetch;
  await assert.rejects(downloadBinary("v0.1.0", path.join(dir, "bin2"), tampered), /checksum/);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

async function goneWithin(pid: number, ms: number): Promise<boolean> {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (!alive(pid)) return true;
    await new Promise((r) => setTimeout(r, 50));
  }
  return false;
}

function freeTcpPort(): Promise<number> {
  return new Promise((resolve) => {
    const srv = createServer();
    srv.listen(0, "127.0.0.1", () => {
      const p = (srv.address() as { port: number }).port;
      srv.close(() => resolve(p));
    });
  });
}

/** Run the fake as a signer of its own, as systemd or Docker would, and wait until it listens. */
async function runOnItsOwn(address: string, env: NodeJS.ProcessEnv = process.env) {
  const child = spawn(fake, ["signer", "run", "--local", address], { env, stdio: ["ignore", "ignore", "pipe"] });
  await new Promise<void>((resolve) => child.stderr.once("data", () => resolve()));
  return child;
}

test("the child is told to stop with this process", async () => {
  const s = await new Signer({ binary: fake }).start();
  try {
    assert.ok(((await s.health()).args as string[]).includes("--exit-on-stdin-close"));
    assert.ok(s.process?.stdin, "the child's stdin is a pipe");
  } finally {
    await s.stop();
  }
});

test("the child dies with a killed parent", { skip: platform() === "win32" }, async () => {
  const index = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "src", "index.ts");
  const script = path.join(dir, "parent.mts");
  await writeFile(
    script,
    `import { Signer } from ${JSON.stringify(index)};\n` +
      `const s = await new Signer({ binary: ${JSON.stringify(fake)}, onLog: () => {} }).start();\n` +
      `console.log(s.process.pid);\n` +
      `setInterval(() => {}, 1000);\n`,
  );
  const parent = spawn(process.execPath, [...process.execArgv, script], { stdio: ["ignore", "pipe", "inherit"] });
  let child: number | undefined;
  try {
    child = await new Promise<number>((resolve, reject) => {
      parent.stdout.once("data", (b: Buffer) => resolve(Number(String(b).trim())));
      parent.once("exit", (code) => reject(new Error(`the parent exited first: ${code}`)));
    });
    assert.ok(alive(child), "the signer runs");
    parent.kill("SIGKILL"); // no cleanup runs in the parent
    assert.ok(await goneWithin(child, 10_000), "the signer outlived the process that started it");
  } finally {
    parent.kill("SIGKILL");
    if (child !== undefined && alive(child)) process.kill(child, "SIGKILL");
  }
});

test("connect speaks to a running signer and leaves it running", { skip: platform() === "win32" }, async () => {
  // A short path: a Unix socket's path is limited to about a hundred bytes.
  const short = await mkdtemp(path.join(tmpdir(), "mishmar-"));
  const address = "unix:" + path.join(short, "signer.sock");
  const running = await runOnItsOwn(address);
  try {
    const s = await Signer.connect(address, { startTimeoutMs: 10_000 });
    assert.equal(s.process, undefined, "connect starts nothing");
    const h = await s.health();
    assert.equal(h.agentId, "agt_1");
    assert.ok(!(h.args as string[]).includes("--exit-on-stdin-close"));
    assert.equal((await s.order({ connectedAccountId: "ta_1", symbol: "BTC", side: "buy", size: "0.001", price: "1" })).verdict, "allow");
    await s.stop();
    assert.equal(running.exitCode, null, "stop() left the signer running");
    assert.ok(alive(running.pid as number));
    // It can be spoken to again.
    assert.deepEqual(await (await Signer.connect(address)).positions(), [{ symbol: "BTC", size: "0.001" }]);
  } finally {
    running.kill("SIGKILL");
    await rm(short, { recursive: true, force: true });
  }
});

test("connect over TCP needs the token", async () => {
  const saved = process.env.MISHMAR_LOCAL_TOKEN;
  delete process.env.MISHMAR_LOCAL_TOKEN;
  const port = await freeTcpPort();
  const address = `127.0.0.1:${port}`;
  try {
    await assert.rejects(Signer.connect(address), /token/);
    const running = await runOnItsOwn(address, { ...process.env, MISHMAR_LOCAL_TOKEN: "t0ken" });
    try {
      assert.equal((await (await Signer.connect(address, { token: "t0ken", startTimeoutMs: 10_000 })).health()).agentId, "agt_1");
      // A wrong token is refused at once, not retried until the timeout.
      const start = Date.now();
      await assert.rejects(Signer.connect(address, { token: "wrong", startTimeoutMs: 10_000 }), (err: unknown) => err instanceof EngineError && err.status === 401);
      assert.ok(Date.now() - start < 5_000);
    } finally {
      running.kill("SIGKILL");
    }
  } finally {
    if (saved !== undefined) process.env.MISHMAR_LOCAL_TOKEN = saved;
  }
});

test("the Signer hands the API key to the child", async () => {
  const saved = process.env.MISHMAR_API_KEY;
  delete process.env.MISHMAR_API_KEY;
  const key = "msk_self_main_abcdefgh2345_" + "A".repeat(43);
  const withKey = new Signer({ binary: fake, apiKey: key, startTimeoutMs: 10_000 });
  await withKey.start();
  try {
    assert.equal(((await withKey.health()) as unknown as { apiKey?: string }).apiKey, key);
  } finally {
    await withKey.stop();
  }
  // Without the option the child's environment is this process's: nothing set.
  const without = new Signer({ binary: fake, startTimeoutMs: 10_000 });
  await without.start();
  try {
    assert.equal(((await without.health()) as unknown as { apiKey?: string }).apiKey, "");
  } finally {
    await without.stop();
    if (saved !== undefined) process.env.MISHMAR_API_KEY = saved;
  }
});

test("an order stands 300 s when no deadline is given and as given otherwise; a cancel keeps 60 s", async () => {
  const s = await new Signer({ binary: fake, startTimeoutMs: 10_000 }).start();
  const sent = async (p: Promise<Decision>) => ((await p) as unknown as { intent: { validForSeconds: number } }).intent.validForSeconds;
  const order = { connectedAccountId: "ta_1", symbol: "BTC", side: "buy" as const, size: "0.001", price: "79500" };
  try {
    assert.equal(await sent(s.order(order)), 300);
    assert.equal(await sent(s.order({ ...order, validForSeconds: 45 })), 45);
    assert.equal(await sent(s.order({ ...order, validForSeconds: 900 })), 900);
    assert.equal(await sent(s.cancel("ta_1", "BTC", "msh-1-abc")), 60);
    assert.equal(await sent(s.cancel("ta_1", "BTC", "msh-1-abc", 300)), 300);
  } finally {
    await s.stop();
  }
});

test("the two numbers of an order that needs approval", () => {
  assert.equal(APPROVED_SENT_AFTER_MS, 70_000);
  assert.equal(APPROVAL_DEADLINE_SECONDS, 180);
});

// Times long past, so that a check against this machine's clock instead of the decision's own would show.
const PROPOSED_AT = "2020-01-01T00:00:00Z";
const plus = (ms: number) => new Date(Date.parse(PROPOSED_AT) + ms).toISOString();

/** A decision for an order sent in one step that waits for a person, with a deadline `validForMs` after it was proposed. */
const held = (validForMs: number): Record<string, unknown> => ({
  id: "dec_held",
  verdict: "require_approval",
  approval: { status: "pending" },
  proposal: { kind: "order", symbol: "BTC", expiresAt: plus(validForMs) },
  submission: { proposedAt: PROPOSED_AT, venueMessage: { venueKeyId: "vk_1", scheme: "ecdsa-2p" } },
});

/** A Signer on the fake whose /propose answers what `decide` writes, and how many proposals the fake was sent. */
async function signerAnswering(name: string) {
  const file = path.join(dir, `${name}.json`);
  const saved = process.env.FAKE_DECISION;
  process.env.FAKE_DECISION = file;
  try {
    const s = await new Signer({ binary: fake, startTimeoutMs: 10_000 }).start();
    return {
      s,
      decide: (d: Record<string, unknown>) => writeFile(file, JSON.stringify(d)),
      proposed: async () => (await readFile(file + ".proposed", "utf8").catch(() => "")).split("\n").filter(Boolean).length,
    };
  } finally {
    if (saved === undefined) delete process.env.FAKE_DECISION;
    else process.env.FAKE_DECISION = saved;
  }
}

const anOrder = { connectedAccountId: "ta_1", symbol: "BTC", side: "buy" as const, size: "0.001", price: "79500", validForSeconds: 60 };

test("order() fails at once when the order waits for a person and can never be sent in time, and proposes nothing again", async () => {
  const { s, decide, proposed } = await signerAnswering("too-short");
  try {
    await decide(held(60_000));
    const err = await s.order(anOrder).then(
      () => assert.fail("order() returned"),
      (e: unknown) => e,
    );
    assert.ok(err instanceof DeadlineTooShortError);
    assert.ok(err instanceof Error);
    assert.equal(err.name, "DeadlineTooShortError");
    assert.equal(
      err.message,
      "This order needs approval, and its deadline (60 s) is too short: an approved order is sent no sooner than 70 seconds after it was proposed, so this one will not be sent. Propose it again with a deadline of at least 180 seconds.",
    );
    assert.equal(err.validForSeconds, 60);
    const { validForSeconds: _, ...asked } = anOrder;
    assert.deepEqual(err.decision, { ...held(60_000), intent: { orderType: "limit", reduceOnly: false, validForSeconds: 60, channel: false, ...asked } });
    assert.equal(await proposed(), 1, "exactly one proposal reached the signer");
  } finally {
    await s.stop();
  }
});

test("order() names the order's own deadline in whole seconds", async () => {
  const { s, decide } = await signerAnswering("too-short-seconds");
  try {
    for (const [validForMs, seconds] of [
      [1_000, 1],
      [45_000, 45],
      [69_999, 69],
    ] as const) {
      await decide(held(validForMs));
      await assert.rejects(s.order(anOrder), (err: unknown) => {
        assert.ok(err instanceof DeadlineTooShortError, String(err));
        assert.equal(err.validForSeconds, seconds);
        assert.ok(err.message.startsWith(`This order needs approval, and its deadline (${seconds} s) is too short:`), err.message);
        return true;
      });
    }
  } finally {
    await s.stop();
  }
});

const change = (f: (d: { proposal: Record<string, unknown>; submission?: Record<string, unknown> } & Record<string, unknown>) => void) => {
  const d = held(60_000) as Parameters<typeof f>[0];
  f(d);
  return d;
};

const notTooShort: [string, Record<string, unknown>][] = [
  ["70 s: it can be sent if approved at once", held(70_000)],
  ["179 s: it can be sent if approved in time", held(179_000)],
  ["300 s", held(300_000)],
  ["allowed", change((d) => (d.verdict = "allow"))],
  ["blocked", change((d) => (d.verdict = "block"))],
  ["a cancel", change((d) => (d.proposal.kind = "cancel"))],
  ["no submission", change((d) => delete d.submission)],
  ["through the channel: a submission with no one-step message", change((d) => delete d.submission!.venueMessage)],
  ["a one-step message that is null", change((d) => (d.submission!.venueMessage = null))],
  ["no proposal time", change((d) => delete d.submission!.proposedAt)],
  ["a proposal time that is not a time", change((d) => (d.submission!.proposedAt = "yesterday"))],
  ["no deadline", change((d) => delete d.proposal.expiresAt)],
  ["a deadline that is not a time", change((d) => (d.proposal.expiresAt = "2020-13-45T99:00:00Z"))],
  ["a deadline that is a number", change((d) => (d.proposal.expiresAt = Date.parse(PROPOSED_AT) + 60_000))],
  ["a deadline before the proposal", change((d) => (d.proposal.expiresAt = plus(-1_000)))],
  ["a deadline equal to the proposal time", change((d) => (d.proposal.expiresAt = PROPOSED_AT))],
  ["no proposal", change((d) => delete (d as Record<string, unknown>).proposal)],
];

test("order() returns the decision as it is for every other decision, and for one that lacks a field the check reads", async () => {
  const { s, decide, proposed } = await signerAnswering("not-too-short");
  try {
    for (const [name, d] of notTooShort) {
      await decide(d);
      const got = await s.order(anOrder).catch((err: unknown) => assert.fail(`${name}: order() threw ${String(err)}`));
      const { intent: _, ...decision } = got as Record<string, unknown>;
      assert.deepEqual(decision, d, name);
    }
    assert.equal(await proposed(), notTooShort.length, "one proposal per order, none again");
  } finally {
    await s.stop();
  }
});

test("unchanged: propose() is not checked: it returns the decision of an order that can never be sent in time", async () => {
  const { s, decide } = await signerAnswering("propose-raw");
  try {
    await decide(held(60_000));
    const d = (await s.propose({ ...anOrder })) as Record<string, unknown>;
    assert.equal(d.id, "dec_held");
  } finally {
    await s.stop();
  }
});

test("wait with no timeout stops at the order's deadline, through the signer", async () => {
  const { s, decide } = await signerAnswering("wait-deadline");
  try {
    await decide({ ...held(60_000), proposal: { kind: "order", expiresAt: new Date(Date.now() + 300).toISOString() } });
    const start = Date.now();
    const d = await s.wait("dec_held", { intervalMs: 50 });
    const took = Date.now() - start;
    assert.equal(d.approval?.status, "pending");
    assert.ok(took >= 250 && took < 3_000, `took ${took} ms`);
  } finally {
    await s.stop();
  }
});

// The signer's reads stood in for in this process, so that wait() runs on a fake clock.
waitCases("Signer", (decisionAt, onRead) => {
  let n = 0;
  const s = new Signer({ binary: fake });
  s.decision = async () => {
    onRead();
    return decisionAt(n++);
  };
  return (options) => s.wait("dec_w", options);
});
