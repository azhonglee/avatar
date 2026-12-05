import { randomBytes } from "node:crypto";
import { z } from "zod";
import { CommandError, S, type Commands } from "./commands.ts";
import type { Config } from "./config.ts";
import { card as cardEffect, notify } from "./effects.ts";
import type { Extensions } from "./ext.ts";
import { enqueueJob, resolveJobPrompt } from "./jobs.ts";
import { isDraftManagedEffect, type Ledger } from "./ledger.ts";
import type { DomainStoreRegistry } from "./registries.ts";
import type { Store } from "./store.ts";

export interface CoreDeps {
  cfg: Config;
  ledger: Ledger;
  store?: Store;
  ext?: Extensions;
  stores?: DomainStoreRegistry;
}

/** 注册极简共享内核命令（零业务域依赖）。派单与交付命令由 src/delivery/ 独立注册；work.retry/acknowledge 跨三库路由。 */
export function registerCoreCommands(commands: Commands, d: CoreDeps): void {
  const { cfg, ledger, stores } = d;

  commands.register({
    name: "work.retry",
    title: "重试失败的事件 / 飞书写入 / 作业",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const local = ledger.get(a.id);
      const w = local ?? stores?.get(a.id);
      if (!w) throw new CommandError("not_found", `没有这项工作：${a.id}`);
      if (w.kind === "dispatch") throw new CommandError("invalid", "派单请用“重试”或“返工”");
      if (w.kind === "delivery") throw new CommandError("invalid", "交付失败请在派单卡片重新操作（创建 PR / 合并 / 放弃）");
      if (isDraftManagedEffect(w)) throw new CommandError("invalid", "草稿发送失败请在草稿卡片或看板重新编辑发送");
      const revived = local ? ledger.revive(a.id) : Boolean(stores?.revive(a.id));
      if (!revived) throw new CommandError("conflict", "只有失败落定的工作可以重试");
      return { ok: true, message: "已重新排队", target: a.id };
    },
  });

  commands.register({
    name: "work.acknowledge",
    title: "忽略这条失败",
    schema: S.id,
    target: (a) => a.id,
    run: async (a) => {
      const acked = ledger.acknowledge(a.id) || Boolean(stores?.acknowledge(a.id));
      if (!acked) throw new CommandError("conflict", "只有失败落定的工作可以忽略");
      return { ok: true, message: "已忽略", target: a.id };
    },
  });

  commands.register({
    name: "job.run",
    title: "立即运行作业",
    schema: z.object({ name: z.string().refine((n) => !!cfg.jobs[n], { message: "未定义的作业" }) }),
    target: (a) => a.name,
    run: async (a) => {
      const j = cfg.jobs[a.name];
      const id = `${a.name}:manual-${Date.now()}`;
      enqueueJob(ledger, id, { name: a.name, task: resolveJobPrompt(cfg, j.prompt), harness: j.harness, notify: j.notify });
      return { ok: true, message: "作业已排队", target: `job:${id}` };
    },
  });

  const nonceSchema = z
    .string()
    .trim()
    .regex(/^[a-zA-Z0-9_-]{4,64}$/, "nonce 格式无效");

  commands.register({
    name: "setup.send_test_card",
    title: "发送飞书联通测试卡",
    schema: z.object({ nonce: nonceSchema.optional() }),
    target: (a) => a.nonce ?? "handshake",
    run: async (a) => {
      if (!cfg.owner.open_id) {
        throw new CommandError("conflict", "尚未初始化主人 open_id，请先完成飞书登录并运行 bin/pa init");
      }
      const nonce = a.nonce ?? `hs_${randomBytes(6).toString("hex")}`;
      const now = Date.now();
      const cardJson = d.ext?.cards?.setupHandshakeCard(nonce);
      const effect = cardJson
        ? cardEffect(`setup:${nonce}`, cardJson)
        : notify("✅ Avatar 飞书私信通道已连通（当前未启用交互卡片，跳过卡片回调验证）。");

      ledger.tx(() => {
        if (d.store) {
          d.store.set("setup.handshake.mode", cardJson ? "card" : "notify");
          d.store.set("setup.handshake.nonce", cardJson ? nonce : "");
          d.store.set("setup.handshake.sent_at", String(now));
        }
        ledger.emitInTx(cardJson ? `card:setup:${nonce}` : `setup:${nonce}`, [effect], `setup-handshake-${nonce}`);
      });

      return {
        ok: true,
        message: cardJson ? "已发送飞书联通测试卡，请在飞书点击卡片按钮完成验证" : "已发送飞书联通测试私信",
        target: nonce,
      };
    },
  });

  commands.register({
    name: "setup.verify_card",
    title: "验证飞书卡片回调",
    schema: z.object({ nonce: nonceSchema }),
    target: (a) => a.nonce,
    run: async (a) => {
      const now = Date.now();
      ledger.tx(() => {
        if (d.store) {
          const latestNonce = d.store.get("setup.handshake.nonce") ?? "";
          const prevVerifiedNonce = d.store.get("setup.handshake.verified_nonce") ?? "";
          d.store.set("setup.handshake.verified_at", String(now));
          // 若当前最新发送的测试卡已被验证，点击更早的旧卡不得把 verified_nonce 回退为旧值
          if (!latestNonce || a.nonce === latestNonce || prevVerifiedNonce !== latestNonce) {
            d.store.set("setup.handshake.verified_nonce", a.nonce);
          }
        }
      });
      return {
        ok: true,
        message: "飞书长连接与卡片回调已打通",
        target: a.nonce,
      };
    },
  });
}
