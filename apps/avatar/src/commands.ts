import { z } from "zod";
import type { Bus } from "./bus.ts";
import type { Ledger } from "./ledger.ts";
import type { ApiError, CommandName, CommandResult } from "./platform-types.ts";
import type { DomainStoreRegistry } from "./registries.ts";
import { errMsg, log } from "./util.ts";

/**
 * 统一命令层：飞书卡片按钮、控制台按钮、私聊指令、命令行都走这里。
 * 负责参数校验、前置条件检查、审计；命令本身只做“把意图写进账本”，具体执行交给引擎。
 */

export type CommandSource = "web" | "card" | "bot" | "cli";

export interface CommandCtx {
  source: CommandSource;
  /** 操作者（飞书 open_id；控制台/命令行为 "owner"） */
  actor: string;
}

export class CommandError extends Error {
  code: ApiError["error"]["code"];
  constructor(code: ApiError["error"]["code"], message: string) {
    super(message);
    this.code = code;
  }
}

export interface CommandDef<A = unknown> {
  name: CommandName;
  /** 一句话说明（控制台提示、/help 用） */
  title: string;
  schema: z.ZodType<A>;
  /** 审计里的目标对象（如派单 id） */
  target: (args: A) => string;
  run: (args: A, ctx: CommandCtx) => Promise<CommandResult>;
}

export class Commands {
  private defs = new Map<string, CommandDef<unknown>>();
  ledger: Ledger;
  bus?: Bus;
  stores?: DomainStoreRegistry;
  /** 命令写入账本后调用，让引擎尽快领取 */
  kick: () => void = () => undefined;

  constructor(ledger: Ledger, bus?: Bus, stores?: DomainStoreRegistry) {
    this.ledger = ledger;
    this.bus = bus;
    this.stores = stores;
  }

  private writeAudit(row: { source: string; actor: string; command: string; target: string; args: unknown; ok: boolean; message: string }): void {
    if (this.stores?.recordAudit(row)) return;
    this.ledger.audit(row);
  }

  register<A>(def: CommandDef<A>): void {
    this.defs.set(def.name, def as unknown as CommandDef<unknown>);
  }

  has(name: string): boolean {
    return this.defs.has(name);
  }

  names(): CommandName[] {
    return [...this.defs.keys()] as CommandName[];
  }

  list(): { name: CommandName; title: string }[] {
    return [...this.defs.values()].map((d) => ({ name: d.name, title: d.title }));
  }

  /** 返回单个命令的标题与 JSON Schema（供 `pa command <名> --help` 按需自文档发现） */
  describe(name: string): { name: CommandName; title: string; schema: Record<string, unknown> } | undefined {
    const def = this.defs.get(name);
    if (!def) return undefined;
    let schema: Record<string, unknown> = { type: "object" };
    try {
      schema = z.toJSONSchema(def.schema, { unrepresentable: "any", io: "input" }) as Record<string, unknown>;
    } catch {
      schema = { type: "object" };
    }
    return { name: def.name, title: def.title, schema };
  }

  async exec(name: CommandName | string, rawArgs: unknown, ctx: CommandCtx): Promise<CommandResult> {
    const def = this.defs.get(name);
    if (!def) throw new CommandError("not_found", `未知的命令：${name}（该功能可能未启用）`);
    const parsed = def.schema.safeParse(rawArgs ?? {});
    if (!parsed.success) throw new CommandError("invalid", `参数有误：${z.prettifyError(parsed.error)}`);
    const args = parsed.data;
    const target = def.target(args);
    try {
      const r = await def.run(args, ctx);
      this.writeAudit({ source: ctx.source, actor: ctx.actor, command: name, target: r.target ?? target, args, ok: r.ok, message: r.message });
      this.bus?.emit("command.executed", { name, source: ctx.source, ok: r.ok, target: r.target ?? target });
      this.kick();
      return r;
    } catch (e) {
      const msg = errMsg(e);
      this.writeAudit({ source: ctx.source, actor: ctx.actor, command: name, target, args, ok: false, message: msg });
      this.bus?.emit("command.executed", { name, source: ctx.source, ok: false, target });
      log("warn", "命令失败", { command: name, source: ctx.source, err: msg });
      throw e instanceof CommandError ? e : new CommandError("internal", msg);
    }
  }
}

/** 常用参数片段（各模块复用）。 */
export const S = {
  id: z.object({ id: z.string().min(1, "缺少 id") }),
  empty: z.object({}).default({}),
};
