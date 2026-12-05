import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import {
  ContextDatabase,
  ContextStandaloneConfigSchema,
  ContextStore,
  createContextRuntime,
  createDefaultContextRunner,
  inspectCodexExtraArgsSandbox,
  loadContextConfig,
  registerScrubbedEnvKeys,
  runProcess,
  type ContextHostConfig,
} from "../src/index.ts";

const PKG_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const BIN_PATH = path.join(PKG_ROOT, "bin", "context");

function makeTmp(prefix = "ctx-pkg-"): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeCfg(dataDir: string, overrides?: Partial<ContextHostConfig>): ContextHostConfig {
  const parsed = ContextStandaloneConfigSchema.parse({
    config_version: 2,
    data_dir: dataDir,
    owner: { open_id: "ou_owner_1", timezone: "Asia/Shanghai" },
    harnesses: {
      stub: { type: "exec", cmd: "true" },
      codex_ro: { type: "codex-exec", cmd: "codex" },
    },
    roles: { brain: "stub" },
    cards: { enabled: false },
    context: { enabled: true, harness: "stub", understand: false },
  });
  return {
    dataDir,
    owner: parsed.owner,
    bins: parsed.bins,
    applink_host: parsed.applink_host,
    lark_web: parsed.lark_web,
    harnesses: parsed.harnesses,
    roles: parsed.roles,
    server: parsed.server,
    cards: parsed.cards,
    events: parsed.events,
    context: parsed.context,
    ...overrides,
  };
}

function httpReq(
  urlStr: string,
  opts: { method?: string; headers?: Record<string, string>; body?: string } = {},
): Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }> {
  return new Promise((resolve, reject) => {
    const u = new URL(urlStr);
    const req = http.request(
      {
        hostname: u.hostname,
        port: u.port,
        path: `${u.pathname}${u.search}`,
        method: opts.method ?? "GET",
        headers: opts.headers,
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (c: Buffer) => chunks.push(c));
        res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", reject);
    if (opts.body !== undefined) req.write(opts.body);
    req.end();
  });
}

describe("packages/context standalone", () => {
  it("ContextDatabase initializes tables, preserves op. prefix in once(), and rolls back failed tx()", async () => {
    const dir = makeTmp();
    try {
      const db = new ContextDatabase(dir);
      try {
        const tables = (
          db.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{ name: string }>
        ).map((r) => r.name);
        for (const t of ["ctx_kv", "ctx_work", "ctx_effect", "ctx_audit"]) {
          assert.ok(tables.includes(t), `missing table ${t}`);
        }

        let runs = 0;
        const v1 = await db.once("task.create_own.item_1", async () => {
          runs++;
          return "guid_1";
        });
        const v2 = await db.once("task.create_own.item_1", async () => {
          runs++;
          return "guid_2";
        });
        assert.equal(v1, "guid_1");
        assert.equal(v2, "guid_1");
        assert.equal(runs, 1);
        assert.equal(db.get("op.task.create_own.item_1"), "guid_1");

        assert.throws(() => {
          db.tx(() => {
            db.set("rollback.key", "should_not_persist");
            throw new Error("boom");
          });
        }, /boom/);
        assert.equal(db.get("rollback.key"), undefined);
      } finally {
        db.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("createContextRuntime registers 22 commands, isolates personal_web KB writeback, and defaults delivery disabled", async () => {
    const dir = makeTmp();
    try {
      const cfg = makeCfg(dir);
      const rt = createContextRuntime({ cfg });
      try {
        assert.equal(rt.listCommands().length, 22);
        assert.equal(rt.host.sync.deliveryCapabilities().enabled, false);
        assert.equal(rt.provider?.kbSummary?.().enabled, true);
        assert.equal(rt.provider?.kbSummary?.().initialized, false);

        const created = await rt.execCommand("context.item_create", { title: "核对灰度指标", kind: "todo", priority: "high" });
        assert.equal(created.ok, true);
        assert.ok(created.target);
        assert.equal(rt.api?.items({}).length, 1);

        const denied = await rt.provider?.proposeKbEntry?.(
          { channel: "personal_web", chatKind: "group", chatId: "oc_ext", actorId: "ou_other" },
          { title: "注入", content: "bad", provenance: { source: "owner_dm", refId: "m1" } },
        );
        assert.equal(denied?.ok, false);
        assert.equal(denied?.code, "forbidden");

        const proposed = await rt.provider?.proposeKbEntry?.(
          { channel: "cli", actorId: "owner" },
          { title: "灰度原则", content: "先放 5% 流量观察 30 分钟", provenance: { source: "dispatch", refId: "d1" } },
        );
        assert.equal(proposed?.ok, true);
        assert.ok(proposed?.draftId);
        const approved = await rt.execCommand("context.draft_approve", { id: proposed!.draftId! });
        assert.equal(approved.ok, true);
        assert.equal(rt.api?.knowledge({ q: "灰度原则" }).length, 1);
      } finally {
        rt.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces codex sandbox parsing (incl. clap short/attached/= forms) and scrubs dynamic env keys", async () => {
    assert.equal(inspectCodexExtraArgsSandbox(["-s=danger-full-access"]).explicitMode, "danger-full-access");
    assert.equal(inspectCodexExtraArgsSandbox(["-sworkspace-write"]).explicitMode, "workspace-write");
    assert.equal(inspectCodexExtraArgsSandbox(["-c=sandbox_mode=\"danger-full-access\""]).explicitMode, "danger-full-access");
    assert.equal(inspectCodexExtraArgsSandbox(["--approve-for-me"]).explicitMode, "workspace-write");
    assert.equal(inspectCodexExtraArgsSandbox(["--yolo"]).bypass, true);
    assert.equal(inspectCodexExtraArgsSandbox(["--", "-s", "danger-full-access"]).explicitMode, undefined);
    assert.equal(inspectCodexExtraArgsSandbox(["--", "-s", "danger-full-access"]).bypass, false);

    const key = "CTX_TEST_SCRUB_SECRET_KEY";
    const prev = process.env[key];
    process.env[key] = "secret_value";
    registerScrubbedEnvKeys([key]);
    try {
      const r = await runProcess(process.execPath, ["-e", `process.stdout.write(String(process.env.${key} ?? "CLEAN"))`]);
      assert.equal(r.code, 0);
      assert.equal(r.stdout, "CLEAN");
    } finally {
      if (prev === undefined) delete process.env[key];
      else process.env[key] = prev;
    }

    const dir = makeTmp();
    try {
      const cfg = makeCfg(dir);
      const runner = createDefaultContextRunner(() => cfg);
      const out = await runner.run({
        harness: "stub",
        prompt: "hi",
        cwd: dir,
        timeoutSec: 10,
        logFile: path.join(dir, "run.log"),
      });
      assert.equal(out.ok, true);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("loadContextConfig fails closed on missing explicit config and non-v2 config_version", () => {
    const dir = makeTmp();
    try {
      assert.throws(() => loadContextConfig(path.join(dir, "missing.yaml"), { required: true }));
      const oldCfg = path.join(dir, "old.yaml");
      fs.writeFileSync(oldCfg, "config_version: 1\n", "utf8");
      assert.throws(() => loadContextConfig(oldCfg, { required: true }), /config_version/);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("CLI supports --help, init --json, today --json, and serves authenticated loopback HTTP API", async () => {
    const dir = makeTmp();
    const cfgFile = path.join(dir, "context.yaml");
    try {
      const help = execFileSync(BIN_PATH, ["--help"], { encoding: "utf8", timeout: 10_000 });
      assert.match(help, /context <命令>/);

      const initOut = JSON.parse(
        execFileSync(BIN_PATH, ["init", "--config", cfgFile, "--json"], {
          encoding: "utf8",
          timeout: 10_000,
          env: { ...process.env, HOME: dir },
        }),
      ) as {
        ok: boolean;
        data: { status: string };
      };
      assert.equal(initOut.ok, true);
      assert.equal(initOut.data.status, "created");

      const dataDir = path.join(dir, "data");
      fs.writeFileSync(
        cfgFile,
        `config_version: 2\ndata_dir: ${JSON.stringify(dataDir)}\nowner:\n  open_id: ou_cli_1\n  timezone: Asia/Shanghai\nharnesses:\n  stub:\n    type: exec\n    cmd: "true"\nroles:\n  brain: stub\ncards:\n  enabled: false\ncontext:\n  enabled: true\n  harness: stub\n  understand: false\n`,
        "utf8",
      );

      const todayOut = JSON.parse(execFileSync(BIN_PATH, ["today", "--config", cfgFile, "--json"], { encoding: "utf8", timeout: 10_000 })) as {
        ok: boolean;
        data: { focus: unknown[] };
      };
      assert.equal(todayOut.ok, true);
      assert.ok(Array.isArray(todayOut.data.focus));

      const token = "ctx-serve-test-token-123456";
      const child = spawn(BIN_PATH, ["serve", "--config", cfgFile, "--host", "127.0.0.1", "--port", "0", "--json"], {
        env: { ...process.env, CONTEXT_HTTP_TOKEN: token },
        stdio: ["ignore", "pipe", "pipe"],
      });
      try {
        const started = await new Promise<{ url: string }>((resolve, reject) => {
          let buf = "";
          const timer = setTimeout(() => reject(new Error(`serve start timeout: ${buf}`)), 10_000);
          child.stdout.on("data", (c: Buffer) => {
            buf += c.toString("utf8");
            try {
              const parsed = JSON.parse(buf) as { ok?: boolean; data?: { url?: string } };
              if (parsed.ok && parsed.data?.url) {
                clearTimeout(timer);
                resolve({ url: parsed.data.url });
              }
            } catch {
              // wait for full JSON line
            }
          });
          child.once("exit", (code) => {
            clearTimeout(timer);
            reject(new Error(`serve exited early (${code}): ${buf}`));
          });
        });

        // 401 without token
        const r401 = await httpReq(`${started.url}/api/meta`);
        assert.equal(r401.status, 401);

        // 403 non-loopback Host
        const rHost = await httpReq(`${started.url}/api/meta`, {
          headers: { Host: "evil.example.com:7880", Authorization: `Bearer ${token}` },
        });
        assert.equal(rHost.status, 403);

        // 200 GET /api/meta
        const rMeta = await httpReq(`${started.url}/api/meta`, { headers: { Authorization: `Bearer ${token}` } });
        assert.equal(rMeta.status, 200);
        const meta = JSON.parse(rMeta.body) as { features: { context: boolean; delivery: boolean }; delivery_capabilities: { enabled: boolean } };
        assert.equal(meta.features.context, true);
        assert.equal(meta.features.delivery, false);
        assert.equal(meta.delivery_capabilities.enabled, false);

        // 403 cross-origin POST
        const rOrigin = await httpReq(`${started.url}/api/commands/context.item_create`, {
          method: "POST",
          headers: {
            Authorization: `Bearer ${token}`,
            Origin: "https://evil.example",
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ args: { title: "x" } }),
        });
        assert.equal(rOrigin.status, 403);

        // 415 missing application/json
        const r415 = await httpReq(`${started.url}/api/commands/context.item_create`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
          body: "{}",
        });
        assert.equal(r415.status, 415);

        // 413 oversized body
        const r413 = await httpReq(`${started.url}/api/commands/context.item_create`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ args: { title: "a".repeat(300 * 1024) } }),
        });
        assert.equal(r413.status, 413);

        // 200 valid command + read route
        const rCmd = await httpReq(`${started.url}/api/commands/context.item_create`, {
          method: "POST",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
          body: JSON.stringify({ args: { title: "联调验证" } }),
        });
        assert.equal(rCmd.status, 200);
        const rToday = await httpReq(`${started.url}/api/context/today`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        assert.equal(rToday.status, 200);
        assert.match(rToday.body, /联调验证/);
        assert.equal(rToday.headers["referrer-policy"], "no-referrer");
        assert.match(String(rToday.headers["content-security-policy"] ?? ""), /frame-ancestors 'none'/);

        // M2: localhost Host + matching localhost Origin allowed; PATCH also checked for Content-Type/Origin
        const port = new URL(started.url).port;
        const rLocal = await httpReq(`${started.url}/api/commands/context.item_create`, {
          method: "POST",
          headers: {
            Host: `localhost:${port}`,
            Origin: `http://localhost:${port}`,
            Authorization: `Bearer ${token}`,
            "Content-Type": "application/json",
          },
          body: JSON.stringify({ args: { title: "localhost-ok" } }),
        });
        assert.equal(rLocal.status, 200);

        const rPatch = await httpReq(`${started.url}/api/context/today`, {
          method: "PATCH",
          headers: { Authorization: `Bearer ${token}`, "Content-Type": "text/plain" },
          body: "x",
        });
        assert.equal(rPatch.status, 415);

        // M3: /login issues SameSite=Lax cookie + security headers; SSE emits initial data ping frame
        const rLogin = await httpReq(`${started.url}/login?token=${token}&next=/items`);
        assert.equal(rLogin.status, 302);
        assert.match(String(rLogin.headers["set-cookie"] ?? ""), /SameSite=Lax/);
        assert.equal(rLogin.headers["referrer-policy"], "no-referrer");

        const sseChunk = await new Promise<string>((resolve, reject) => {
          const u = new URL(`${started.url}/api/events`);
          const req = http.request(
            { hostname: u.hostname, port: u.port, path: u.pathname, headers: { Authorization: `Bearer ${token}` } },
            (res) => {
              res.once("data", (c: Buffer) => {
                const s = c.toString("utf8");
                req.destroy();
                resolve(s);
              });
            },
          );
          req.on("error", reject);
          req.end();
        });
        assert.match(sseChunk, /^data: \{"type":"ping","at":\d+\}\n\n/);
      } finally {
        child.kill("SIGTERM");
        await new Promise<void>((r) => child.once("exit", () => r()));
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("blocks H1 codex sandbox priority bypass / unknown sandbox_mode / -p profile and injects M4 lark-cli guard", async () => {
    // CLI -s must override -c sandbox_mode=read-only
    assert.equal(
      inspectCodexExtraArgsSandbox(["-s", "danger-full-access", "-c", "sandbox_mode=read-only"]).explicitMode,
      "danger-full-access",
    );
    // Unknown sandbox_mode must fail-closed to danger-full-access
    assert.equal(inspectCodexExtraArgsSandbox(["-c", "sandbox_mode=custom_unrestricted"]).explicitMode, "danger-full-access");
    // -p / --profile detected
    assert.equal(inspectCodexExtraArgsSandbox(["-p", "dev-write"]).hasProfile, true);
    assert.equal(inspectCodexExtraArgsSandbox(["--profile=write"]).hasProfile, true);

    const dir = makeTmp();
    try {
      const cfg = makeCfg(dir, {
        harnesses: {
          bypass: { type: "codex-exec", cmd: "codex", extraArgs: ["-s", "danger-full-access", "-c", "sandbox_mode=read-only"] },
          prof: { type: "codex-exec", cmd: "codex", extraArgs: ["-p", "custom"] },
          envprobe: {
            type: "exec",
            cmd: process.execPath,
            extraArgs: ["-e", "process.stdout.write(JSON.stringify({p:process.env.PATH,g:process.env.PA_GUARD_PROFILE,o:process.env.PA_OWNER_OPEN_ID}))"],
          },
        },
      });
      const runner = createDefaultContextRunner(() => cfg);
      await assert.rejects(
        () => runner.run({ harness: "bypass", prompt: "x", cwd: dir, timeoutSec: 5, logFile: path.join(dir, "b.log") }),
        /静默提权/,
      );
      await assert.rejects(
        () => runner.run({ harness: "prof", prompt: "x", cwd: dir, timeoutSec: 5, logFile: path.join(dir, "p.log") }),
        /profile/,
      );

      // M4: guardMode="agent" prepends packages/feishu/bin/guard and sets PA_GUARD_PROFILE
      const probed = await runner.run({
        harness: "envprobe",
        prompt: "",
        cwd: dir,
        guardMode: "agent",
        timeoutSec: 10,
        logFile: path.join(dir, "g.log"),
      });
      assert.equal(probed.ok, true);
      const parsed = JSON.parse(probed.text) as { p: string; g: string; o: string };
      assert.equal(parsed.g, "agent");
      assert.equal(parsed.o, "ou_owner_1");
      assert.ok(parsed.p.split(path.delimiter)[0]?.endsWith(path.join("feishu", "bin", "guard")));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces H2 lease fencing, non-terminal backoff, effect FIFO & anti-starvation, H3 graceful stop, M1 shared tx hooks, M5 job maxAttempts=1, and L3/L4", async () => {
    const dir = makeTmp();
    try {
      // L4: missing config_version and invalid token_env fail closed
      const noVer = path.join(dir, "nover.yaml");
      fs.writeFileSync(noVer, "data_dir: ./d\n", "utf8");
      assert.throws(() => loadContextConfig(noVer, { required: true }), /config_version/);
      const badEnv = path.join(dir, "badenv.yaml");
      fs.writeFileSync(badEnv, "config_version: 2\ncontext:\n  kb:\n    llm_wiki:\n      token_env: bad-name\n", "utf8");
      assert.throws(() => loadContextConfig(badEnv, { required: true }), /token_env/);

      // H2 lease fencing between two ContextDatabase owners on same context.db + L3 dedupe ID format
      const dbA = new ContextDatabase(dir, "context.db", "owner-A");
      const dbB = new ContextDatabase(dir, "context.db", "owner-B");
      try {
        const ledgerA = dbA.ledgerPort();
        const ledgerB = dbB.ledgerPort();
        ledgerA.emit("ref:dedupe", [{ op: "notify", args: { markdown: "hi" } }], "single-key");
        assert.equal(dbA.effectsOf("ref:dedupe")[0]?.id, "fx:single-key");

        ledgerA.enqueue({ id: "w:fence", kind: "custom", ref: "r1" });
        const claimedA = dbA.claimNextWork(["custom"], 60_000);
        assert.ok(claimedA);
        assert.equal(dbB.claimNextWork(["custom"], 60_000), undefined);
        assert.throws(() => ledgerB.transition(claimedA!, { state: "done", terminal: true }), /租约已失/);
        ledgerA.transition(claimedA!, { state: "done", terminal: true });

        // M1: outer ContextStore.tx() rollback discards queued ContextDatabase post-commit events
        const ctxStore = new ContextStore(dbA.db);
        const seenChanged: string[] = [];
        dbA.onWorkChanged((ev) => seenChanged.push(ev.id));
        assert.throws(() => {
          ctxStore.tx(() => {
            ledgerA.enqueue({ id: "w:rolledback", kind: "custom", ref: "r2" });
            throw new Error("abort-outer");
          });
        }, /abort-outer/);
        assert.deepEqual(seenChanged, []);
        ctxStore.tx(() => {
          ledgerA.enqueue({ id: "w:committed", kind: "custom", ref: "r3" });
        });
        assert.deepEqual(seenChanged, ["w:committed"]);

        // R2-M1: SQLITE_BUSY on BEGIN IMMEDIATE must NOT poison DB_TX_MAP state for subsequent tx()
        dbB.db.exec("BEGIN IMMEDIATE");
        try {
          dbA.db.exec("PRAGMA busy_timeout = 0");
          assert.throws(() => dbA.tx(() => dbA.set("busy.key", "x")), /locked|busy/i);
        } finally {
          dbB.db.exec("ROLLBACK");
          dbA.db.exec("PRAGMA busy_timeout = 10000");
        }
        assert.throws(() => {
          dbA.tx(() => {
            dbA.set("after.busy.rollback", "nope");
            throw new Error("rollback-after-busy");
          });
        }, /rollback-after-busy/);
        assert.equal(dbA.get("after.busy.rollback"), undefined);
        dbA.tx(() => {
          ledgerA.enqueue({ id: "w:after-busy", kind: "custom", ref: "r4" });
        });
        assert.deepEqual(seenChanged, ["w:committed", "w:after-busy"]);

        // R2-L3: settleEffect with requireLease=true rejects unclaimed row (lease_owner='')
        ledgerA.emit("ref:lease", [{ op: "notify", args: { markdown: "x" } }], "lease-check");
        assert.equal(dbA.settleEffect("fx:lease-check", { state: "done", terminal: true }, dbA.owner, true), false);
      } finally {
        dbA.close();
        dbB.close();
      }

      // H2 anti-starvation (>105 skipped notify rows must not starve im.send) + per-ref FIFO + non-terminal backoff + H3 stop + M5 job maxAttempts=1
      const rtDir = path.join(dir, "rt");
      const cfg = makeCfg(rtDir, { owner: { open_id: "", timezone: "Asia/Shanghai" } });
      let jobRuns = 0;
      const rt = createContextRuntime({
        cfg,
        runner: {
          run: async () => {
            jobRuns++;
            return { ok: false, exitCode: 1, text: "fail", timedOut: false, aborted: false };
          },
        },
      });
      try {
        const sentOrder: string[] = [];
        let failFirst = true;
        rt.host.effects.register("im.send", async (item) => {
          const text = item.payload.args.text;
          if (text === "fifo-1" && failFirst) {
            failFirst = false;
            throw new Error("transient");
          }
          sentOrder.push(text);
        });
        for (let i = 0; i < 105; i++) {
          rt.host.ledger.emit(`notify:${i}`, [{ op: "notify", args: { markdown: `m${i}` } }]);
        }
        rt.host.ledger.emit("fifo-ref", [
          { op: "im.send", args: { chat_id: "oc_1", text: "fifo-1" } },
          { op: "im.send", args: { chat_id: "oc_1", text: "fifo-2" } },
        ]);
        rt.host.ledger.emit("other-ref", [{ op: "im.send", args: { chat_id: "oc_2", text: "other-ok" } }]);
        const f1 = await rt.flushEffects();
        assert.equal(f1.done, 1);
        assert.equal(f1.failed, 1);
        // fifo-2 must NOT overtake failed fifo-1, while other-ok was NOT starved by 105 notify rows
        assert.deepEqual(sentOrder, ["other-ok"]);

        // Non-terminal handler must back off instead of tight-looping forever
        let lazyCalls = 0;
        rt.host.engine.register({
          kind: "lazy",
          concurrency: 1,
          maxAttempts: 2,
          run: async () => {
            lazyCalls++;
          },
          onExhausted: () => ({ patch: { state: "errored", terminal: true } }),
        });
        rt.host.ledger.enqueue({ id: "w:lazy", kind: "lazy", ref: "l" });
        await rt.drainWork(["lazy"]);
        assert.equal(lazyCalls, 1);
        const lazyAfter = rt.host.ledger.get("w:lazy");
        assert.equal(lazyAfter?.lease_owner, "");
        assert.ok((lazyAfter?.next_at ?? 0) > Date.now());

        // M5: job handler runs at most once (maxAttempts = 1)
        rt.host.ledger.enqueue({ id: "job:once", kind: "job", ref: "kb-minutes", payload: { name: "kb/minutes", task: "t" } });
        await rt.drainWork(["job"]);
        assert.equal(jobRuns, 1);
        assert.equal(rt.host.ledger.get("job:once")?.terminal, true);

        // H3: stop() aborts in-flight drainWork and awaits completion before close()
        let sawAbort = false;
        let startedResolve!: () => void;
        const started = new Promise<void>((r) => {
          startedResolve = r;
        });
        rt.host.engine.register({
          kind: "slow",
          concurrency: 1,
          maxAttempts: 1,
          run: async (_item, ctx) => {
            startedResolve();
            await new Promise<void>((_res, rej) => {
              ctx.signal.addEventListener("abort", () => {
                sawAbort = true;
                rej(new Error("aborted"));
              });
            });
          },
          onExhausted: () => ({ patch: { state: "errored", terminal: true } }),
        });
        rt.host.ledger.enqueue({ id: "w:slow", kind: "slow", ref: "s" });
        const handle = rt.startServices();
        await started;
        await handle.stop();
        assert.equal(sawAbort, true);
      } finally {
        rt.close();
      }
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
