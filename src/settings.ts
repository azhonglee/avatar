import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { Cron } from "croner";
import YAML, { isMap, type Document } from "yaml";
import { z } from "zod";
import type { App } from "./app.ts";
import type { SettingsUpdateResult, SettingsView } from "./platform-types.ts";
import { CONFIG_VERSION, ConfigSchema, detectLegacyConfigKeys, validateContextScheduleConfig, validateGatewayConfig, validateKbConfig } from "./config.ts";
import { parseHHMM } from "./notify-prefs.ts";
import { errMsg, log } from "./util.ts";

/**
 * 设置服务：控制台“设置”页读写 config.yaml。
 *
 *   - 读：文件内容 + 默认值（即保存后的配置），harness.env 里的明文值打码（${VAR} 引用原样显示）
 *   - 写：把局部补丁深合并进 YAML（保留注释和顺序），用与 loadConfig 相同的 schema 和交叉检查校验；
 *     失败返回带点分路径的中文错误，文件不动；成功原子写入（临时文件 + rename，保留 .bak），
 *     可热加载的部分立即同步到内存里的 app.cfg（原地修改，所有组件都能看到），其余标记为需要重启
 *   - 补丁语义：对象逐键合并；数组整体替换；值为 null 表示删除该键（如删除一个仓库别名）；
 *     harness.env 的值等于打码占位符时保持原值不变（前端回传整份配置也不会把密钥覆盖成占位符）
 *   - data_dir / bins 不允许经 API 修改（改错会让守护进程读写别处的数据或执行别的程序）
 */

export const MASK = "******";

const HOT = new Set(["notify", "budget", "delivery", "cards", "lark_web", "applink_host", "context"]);
/** 热加载分组里仍需重启的字段（引擎并发上限、定时任务、模块开关、常驻长连接开关、知识库后端切换在启动时确定） */
const COLD_PATHS = new Set([
  "delivery.enabled",
  "delivery.dispatch.max_parallel",
  "delivery.gateway.enabled",
  "delivery.gateway.gateway_socket",
  "delivery.gateway.gateway_url",
  "delivery.gateway.read_token_env",
  "delivery.gateway.reply_token_env",
  "context.enabled",
  "context.proactive.morning",
  "context.proactive.evening",
  "context.proactive.weekly",
  "context.kb.enabled",
  "context.kb.provider",
  "context.kb.llm_wiki.url",
  "context.kb.llm_wiki.token_env",
  "context.kb.llm_wiki.token_file",
]);
export const FORBIDDEN = ["config_version", "data_dir", "bins"] as const;
/**
 * 禁止通过控制台 API 修改的嵌套敏感/高危写权限路径（仅允许本机编辑 config.yaml 或运行 CLI 命令）：
 *   - 防止 SSRF、任意文件读取或环境变量外泄（gateway/llm_wiki/providers）；
 *   - 防止控制台会话泄露导致远程放开群内自动代答或授予任意本地仓库写权限（send_replies / agent_trigger / repos）。
 */
export const FORBIDDEN_NESTED: readonly (readonly string[])[] = [
  ["delivery", "gateway", "gateway_socket"],
  ["delivery", "gateway", "gateway_url"],
  ["delivery", "gateway", "read_token_env"],
  ["delivery", "gateway", "reply_token_env"],
  ["delivery", "gateway", "send_replies"],
  ["delivery", "gateway", "agent_trigger"],
  ["delivery", "dispatch", "repos"],
  ["delivery", "providers"],
  ["context", "kb", "llm_wiki", "url"],
  ["context", "kb", "llm_wiki", "token_env"],
  ["context", "kb", "llm_wiki", "token_file"],
];

/** 判断某配置路径是否受 FORBIDDEN / FORBIDDEN_NESTED 保护（用于安全清单单测守卫）。 */
export function isForbiddenConfigPath(segs: readonly string[]): boolean {
  if (!segs.length) return false;
  if ((FORBIDDEN as readonly string[]).includes(segs[0])) return true;
  return FORBIDDEN_NESTED.some((prefix) => prefix.length <= segs.length && prefix.every((k, i) => segs[i] === k));
}

type Obj = Record<string, unknown>;
type Issue = { path: string; message: string };

const isObj = (v: unknown): v is Obj => typeof v === "object" && v !== null && !Array.isArray(v);

/** 某个配置路径是否保存即生效 */
export function isHotPath(p: string[]): boolean {
  if (!HOT.has(p[0])) return false;
  for (let i = 1; i <= p.length; i++) if (COLD_PATHS.has(p.slice(0, i).join("."))) return false;
  return true;
}

/** 两份配置之间有差异的叶子路径（对象逐键比较，其他值整体比较）。 */
export function diffPaths(a: unknown, b: unknown, prefix: string[] = []): string[][] {
  if (isObj(a) && isObj(b)) {
    const out: string[][] = [];
    for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out.push(...diffPaths(a[k], b[k], [...prefix, k]));
    return out;
  }
  return JSON.stringify(a) === JSON.stringify(b) ? [] : [prefix];
}

/** 把 target 原地同步成 source（对象递归，其他值替换），保留 target 对象本身的引用。 */
function syncInPlace(target: Obj, source: Obj, prefix: string[] = [], skip: (path: string[]) => boolean = () => false): void {
  for (const k of Object.keys(target)) if (!(k in source) && !skip([...prefix, k])) delete target[k];
  for (const [k, v] of Object.entries(source)) {
    const nextPath = [...prefix, k];
    if (skip(nextPath)) continue;
    if (isObj(v) && isObj(target[k])) syncInPlace(target[k] as Obj, v, nextPath, skip);
    else target[k] = structuredClone(v);
  }
}

const ENV_REF = /^\$\{\w+\}$/;

/** harness.env 的明文值打码；${VAR} 引用原样显示 */
function redact(cfg: Obj): Obj {
  const out = structuredClone(cfg);
  const hs = out.harnesses;
  if (isObj(hs)) {
    for (const h of Object.values(hs)) {
      if (!isObj(h) || !isObj(h.env)) continue;
      for (const [k, v] of Object.entries(h.env)) if (typeof v === "string" && !ENV_REF.test(v)) h.env[k] = MASK;
    }
  }
  return out;
}

const fmtPath = (p: readonly PropertyKey[]) => p.map(String).join(".");

/** 与 loadConfig 一致的交叉检查，外加控制台需要的格式检查（时间、时区、cron、引用）。 */
export function crossCheck(cfg: z.infer<typeof ConfigSchema>): Issue[] {
  const issues: Issue[] = [];
  const hasHarness = (n: string) => Object.hasOwn(cfg.harnesses, n);
  const refs: [string, string][] = [
    ["roles.brain", cfg.roles.brain],
    ["roles.debug", cfg.roles.debug],
    ...(cfg.delivery.enabled
      ? ([
          ["roles.worker", cfg.roles.worker],
          ["roles.reviewer", cfg.roles.reviewer],
          ["delivery.dispatch.default_harness", cfg.delivery.dispatch.default_harness],
        ] as [string, string][])
      : []),
    ...(cfg.context.enabled ? ([["context.harness", cfg.context.harness]] as [string, string][]) : []),
    ...Object.entries(cfg.jobs).map(([n, j]) => [`jobs.${n}.harness`, j.harness ?? ""] as [string, string]),
  ];
  for (const [p, name] of refs) if (name && !hasHarness(name)) issues.push({ path: p, message: `引用了未定义的 harness：${name}` });
  for (const [n, h] of Object.entries(cfg.harnesses)) {
    if (h.type === "acpx" && !h.agent === !h.agentCommand) issues.push({ path: `harnesses.${n}`, message: "acpx 类型必须且只能设置 agent 或 agentCommand 之一" });
  }
  const hasProvider = (n: string) => Object.hasOwn(cfg.delivery.providers, n);
  if (cfg.delivery.default_provider && !hasProvider(cfg.delivery.default_provider))
    issues.push({ path: "delivery.default_provider", message: `引用了未定义的交付平台：${cfg.delivery.default_provider}` });
  for (const [alias, r] of Object.entries(cfg.delivery.dispatch.repos)) {
    if (typeof r !== "string" && r.provider && !hasProvider(r.provider))
      issues.push({ path: `delivery.dispatch.repos.${alias}.provider`, message: `引用了未定义的交付平台：${r.provider}` });
  }
  const qs = cfg.notify.quiet_start.trim();
  const qe = cfg.notify.quiet_end.trim();
  if (qs && parseHHMM(qs) === undefined) issues.push({ path: "notify.quiet_start", message: "时间格式应为 HH:MM，如 22:00" });
  if (qe && parseHHMM(qe) === undefined) issues.push({ path: "notify.quiet_end", message: "时间格式应为 HH:MM，如 08:00" });
  if (!qs !== !qe) issues.push({ path: qs ? "notify.quiet_end" : "notify.quiet_start", message: "免打扰的开始和结束时间需要同时填写（都留空表示关闭）" });
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: cfg.owner.timezone });
  } catch {
    issues.push({ path: "owner.timezone", message: `无效的时区：${cfg.owner.timezone}（例如 Asia/Shanghai）` });
  }
  const crons: [string, string][] = [
    ...Object.entries(cfg.jobs).map(([n, j]) => [`jobs.${n}.cron`, j.cron] as [string, string]),
    ...(["morning", "evening", "weekly"] as const).map((k) => [`context.proactive.${k}`, cfg.context.proactive[k]] as [string, string]),
  ];
  for (const [p, expr] of crons) {
    try {
      new Cron(expr, { paused: true }).stop();
    } catch (e) {
      issues.push({ path: p, message: `无效的 cron 表达式「${expr}」：${errMsg(e)}` });
    }
  }
  cfg.context.bot_allow.forEach((p, i) => {
    try {
      new RegExp(p);
    } catch {
      issues.push({ path: `context.bot_allow.${i}`, message: `无效的正则：${p}` });
    }
  });
  issues.push(...validateContextScheduleConfig(cfg.context.schedule));
  issues.push(...validateGatewayConfig(cfg.delivery.gateway));
  issues.push(...validateKbConfig(cfg.context.kb));
  return issues;
}

/** 校验一份完整配置（未带默认值的原始对象）。 */
export function validateConfig(raw: unknown): { ok: true; data: z.infer<typeof ConfigSchema> } | { ok: false; errors: Issue[] } {
  if (isObj(raw)) {
    const legacy = detectLegacyConfigKeys(raw);
    if (raw.config_version !== CONFIG_VERSION || legacy.length > 0) {
      const legacyHint = legacy.length ? `（检测到旧版字段：${legacy.join("、")}）` : "";
      return {
        ok: false,
        errors: [
          {
            path: "config_version",
            message: `配置需要迁移到 config_version: ${CONFIG_VERSION}${legacyHint}，请运行 \`bin/pa setup repair\``,
          },
        ],
      };
    }
  }
  const parsed = ConfigSchema.safeParse(raw ?? {}, { error: z.locales.zhCN().localeError });
  if (!parsed.success) return { ok: false, errors: parsed.error.issues.map((i) => ({ path: fmtPath(i.path), message: i.message })) };
  const errors = crossCheck(parsed.data);
  return errors.length ? { ok: false, errors } : { ok: true, data: parsed.data };
}

/** 补丁的叶子路径（null 表示删除；对象继续展开；空对象也算叶子） */
function leaves(patch: Obj, prefix: string[] = []): { path: string[]; value: unknown }[] {
  const out: { path: string[]; value: unknown }[] = [];
  for (const [k, v] of Object.entries(patch)) {
    if (isObj(v) && Object.keys(v).length) out.push(...leaves(v, [...prefix, k]));
    else out.push({ path: [...prefix, k], value: v });
  }
  return out;
}

function getIn(o: unknown, p: readonly string[]): unknown {
  let cur = o;
  for (const k of p) {
    if (!isObj(cur) || !Object.hasOwn(cur, k)) return undefined;
    cur = cur[k];
  }
  return cur;
}

function deleteIn(o: Obj, p: readonly string[]): void {
  if (!p.length) return;
  let cur: unknown = o;
  for (let i = 0; i < p.length - 1; i++) {
    if (!isObj(cur) || !Object.hasOwn(cur, p[i])) return;
    cur = cur[p[i]];
  }
  if (isObj(cur)) delete cur[p[p.length - 1]];
}

/**
 * 把补丁合并进 YAML 文档：已有映射逐键合并（保留注释），其余位置整体写入。
 * 与当前生效值（current，带默认值）相同的叶子跳过，前端回传整份配置时文件里只落真正的改动。
 */
export function applyConfigYamlPatch(doc: Document, patch: Obj, current: unknown, prefix: string[] = []): void {
  for (const [k, v] of Object.entries(patch)) {
    const p = [...prefix, k];
    const node = doc.getIn(p, true);
    if (v === null) {
      doc.deleteIn(p);
    } else if (isObj(v) && (isMap(node) || node === undefined)) {
      applyConfigYamlPatch(doc, v, current, p);
    } else if (JSON.stringify(getIn(current, p)) === JSON.stringify(v)) {
      continue; // 与当前生效值相同
    } else {
      // 标量直接给值：yaml 会原地改已有标量节点，保留它的行尾注释
      doc.setIn(p, typeof v === "object" ? doc.createNode(v) : v);
    }
  }
}

/** 校验伴生文件（如 .bak）：若存在则必须是普通文件，严禁符号链接。 */
function inspectBackupRegularOrAbsent(file: string): void {
  try {
    const st = fs.lstatSync(file);
    if (st.isSymbolicLink() || !st.isFile()) {
      throw new Error(`拒绝写入非普通文件或符号链接：${file}`);
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return;
    throw e;
  }
}

/**
 * 解析配置文件的真实写入目标：
 *   - 若不存在：直接新建普通文件；
 *   - 若为普通文件：原地原子替换；
 *   - 若为符号链接（如 dotfiles 软链管理 config.yaml）：解析 realpath 到真实普通文件并在其所在目录原子替换，
 *     既保留符号链接本身，又拒绝悬空软链或指向目录/设备文件的目标。
 */
function resolveConfigWriteTarget(file: string): { targetFile: string; existing?: fs.Stats } {
  let lst: fs.Stats;
  try {
    lst = fs.lstatSync(file);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === "ENOENT") return { targetFile: file };
    throw e;
  }
  if (lst.isSymbolicLink()) {
    let realFile: string;
    try {
      realFile = fs.realpathSync(file);
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === "ENOENT") {
        throw new Error(`拒绝写入悬空符号链接（目标文件不存在）：${file}`);
      }
      throw e;
    }
    const realSt = fs.lstatSync(realFile);
    if (realSt.isSymbolicLink() || !realSt.isFile()) {
      throw new Error(`拒绝写入非普通文件：${file} -> ${realFile}`);
    }
    return { targetFile: realFile, existing: realSt };
  }
  if (!lst.isFile()) {
    throw new Error(`拒绝写入非普通文件：${file}`);
  }
  return { targetFile: file, existing: lst };
}

/** 经随机独占临时文件（O_CREAT | O_EXCL | O_NOFOLLOW）+ fchmod + fsync + rename 原子写入。 */
function writeFileAtomicSecure(file: string, text: string, mode: number): void {
  const dir = path.dirname(file);
  const rand = crypto.randomBytes(6).toString("hex");
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${rand}.tmp`);
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | (fs.constants.O_NOFOLLOW ?? 0);
  let fd: number | undefined;
  try {
    fd = fs.openSync(tmp, flags, mode);
    fs.fchmodSync(fd, mode);
    fs.writeFileSync(fd, text, "utf8");
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = undefined;
    fs.renameSync(tmp, file);
  } catch (e) {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // 忽略关闭异常，保留原始错误
      }
    }
    fs.rmSync(tmp, { force: true });
    throw e;
  }
}

/**
 * 原子写入配置文件：
 *   - 普通文件原地原子替换；有效符号链接（dotfiles 场景）解析到真实目标目录原子写入并保留软链；
 *   - 悬空软链、非普通文件以及符号链接 .bak 一律拒绝；
 *   - 若目标已存在则保留原文件权限并原子备份 .bak，尚不存在则以 createMode（默认 0600）创建。
 */
export function writeConfigAtomic(file: string, text: string, opts: { createMode?: number } = {}): void {
  const { targetFile, existing } = resolveConfigWriteTarget(file);
  if (existing) inspectBackupRegularOrAbsent(`${targetFile}.bak`);
  fs.mkdirSync(path.dirname(targetFile), { recursive: true });
  const mode = existing ? existing.mode & 0o777 : (opts.createMode ?? 0o600);
  if (existing) {
    const prevText = fs.readFileSync(targetFile, "utf8");
    writeFileAtomicSecure(`${targetFile}.bak`, prevText, mode);
  }
  writeFileAtomicSecure(targetFile, text, mode);
}

/** 去掉补丁里 harness.env 的打码占位符（保持原值） */
function dropMasked(patch: Obj): void {
  const hs = patch.harnesses;
  if (!isObj(hs)) return;
  for (const h of Object.values(hs)) {
    if (!isObj(h) || !isObj(h.env)) continue;
    for (const [k, v] of Object.entries(h.env)) if (v === MASK) delete h.env[k];
  }
}

export class SettingsService {
  app: App;
  /** 启动时文件里的配置（带默认值）：据此判断是否有需要重启才生效的改动 */
  private startup: Obj | undefined;
  private restartFlag = false;
  private chain: Promise<unknown> = Promise.resolve();

  constructor(app: App) {
    this.app = app;
    const r = this.readFile();
    if (r.ok) this.startup = r.data as Obj;
  }

  get file(): string {
    return this.app.cfg.file;
  }

  private readFile(): { ok: true; doc: Document; data: z.infer<typeof ConfigSchema> } | { ok: false; errors: Issue[] } {
    if (!this.file || !fs.existsSync(this.file)) return { ok: false, errors: [{ path: "", message: `找不到配置文件 ${this.file || "（未指定）"}` }] };
    const doc = YAML.parseDocument(fs.readFileSync(this.file, "utf8"));
    if (doc.errors.length) return { ok: false, errors: doc.errors.map((e) => ({ path: "", message: `配置文件语法错误：${e.message}` })) };
    const v = validateConfig(doc.toJS());
    return v.ok ? { ok: true, doc, data: v.data } : v;
  }

  /** 文件里的配置与启动时相比，是否有需要重启才生效的差异（current 缺省时读文件） */
  private restartRequired(current?: Obj): boolean {
    if (this.restartFlag) return true;
    if (!current) {
      const r = this.readFile();
      if (!r.ok) return false;
      current = r.data as Obj;
    }
    if (!this.startup) return false;
    return diffPaths(this.startup, current).some((p) => !isHotPath(p));
  }

  get(): SettingsView {
    const r = this.readFile();
    let config: Obj;
    if (r.ok) config = r.data as Obj;
    else {
      // 文件当前不可用（被手工改坏等）：显示内存中生效的配置
      const { dataDir: _d, file: _f, ...mem } = this.app.cfg;
      config = mem as Obj;
    }
    const hot_reload: Record<string, boolean> = {};
    for (const k of Object.keys(ConfigSchema.shape)) hot_reload[k] = HOT.has(k);
    for (const p of COLD_PATHS) hot_reload[p] = false;
    return { config: redact(config), hot_reload, file: this.file, restart_required: this.restartRequired(r.ok ? (r.data as Obj) : undefined) };
  }

  put(patch: Record<string, unknown>): Promise<SettingsUpdateResult> {
    const run = this.chain.then(() => this.doPut(patch));
    this.chain = run.catch(() => undefined);
    return run;
  }

  private doPut(input: Record<string, unknown>): SettingsUpdateResult {
    const fail = (errors: Issue[]): SettingsUpdateResult => {
      this.audit(input, false, `保存失败：${errors.map((e) => `${e.path || "配置"}：${e.message}`).join("；")}`.slice(0, 1000));
      return { ok: false, errors, restart_required: this.restartRequired() };
    };
    if (!isObj(input)) return fail([{ path: "", message: "请求体必须是对象" }]);
    const patch = structuredClone(input);
    dropMasked(patch);

    const cur = this.readFile();
    if (!cur.ok) return fail(cur.errors);
    const doc = cur.doc;
    // data_dir / bins：回传原值（前端提交整份配置）可以，改动一律拒绝
    const trial = doc.clone();
    const before = (doc.toJS() ?? {}) as Obj;
    applyConfigYamlPatch(trial, patch, cur.data);
    const after = (trial.toJS() ?? {}) as Obj;
    const forbidden = FORBIDDEN.filter((k) => {
      if (!Object.hasOwn(patch, k)) return false;
      const sch = ConfigSchema.shape[k];
      const a = sch.safeParse(before[k]);
      const b = sch.safeParse(after[k]);
      return !b.success || JSON.stringify(a.data) !== JSON.stringify(b.data);
    });
    if (forbidden.length) return fail(forbidden.map((k) => ({ path: k, message: `出于安全考虑，${k} 不能在控制台修改，请直接编辑 ${this.file}` })));
    const leafSchemaOf = (segs: readonly string[]): z.ZodType => {
      let node: unknown = ConfigSchema;
      for (const seg of segs) {
        while (node && typeof (node as { unwrap?: () => unknown }).unwrap === "function") {
          node = (node as { unwrap: () => unknown }).unwrap();
        }
        const shape = (node as { shape?: Record<string, unknown> } | undefined)?.shape;
        if (!shape || !(seg in shape)) throw new Error(`内部配置错误：未知受保护路径 ${segs.join(".")}`);
        node = shape[seg];
      }
      return node as z.ZodType;
    };
    const forbiddenNested = FORBIDDEN_NESTED.filter((p) => {
      const beforeVal = getIn(cur.data, p);
      const parsedAfter = leafSchemaOf(p).safeParse(getIn(after, p));
      return !parsedAfter.success || JSON.stringify(beforeVal) !== JSON.stringify(parsedAfter.data);
    });
    if (forbiddenNested.length) {
      return fail(
        forbiddenNested.map((p) => ({
          path: p.join("."),
          message: `出于安全考虑，${p.join(".")} 不能在控制台修改，请直接编辑 ${this.file}`,
        })),
      );
    }
    for (const k of FORBIDDEN) delete patch[k]; // 没有改动：不写进文件
    for (const p of FORBIDDEN_NESTED) deleteIn(patch, p); // 没有改动：不写进文件
    applyConfigYamlPatch(doc, patch, cur.data);
    const v = validateConfig(doc.toJS());
    if (!v.ok) return fail(v.errors);
    const unknown = leaves(patch)
      .filter((l) => l.value !== null && getIn(v.data, l.path) === undefined)
      .map((l) => ({ path: l.path.join("."), message: "未知的配置项" }));
    if (unknown.length) return fail(unknown);

    const changed = diffPaths(cur.data, v.data);
    if (!changed.length) {
      this.audit(input, true, "配置没有变化");
      return { ok: true, errors: [], restart_required: this.restartRequired(v.data as Obj) };
    }
    try {
      this.writeAtomic(doc.toString());
    } catch (e) {
      return fail([{ path: "", message: `写入配置文件失败：${errMsg(e)}` }]);
    }
    this.applyHot(v.data as Obj);
    const cold = changed.filter((p) => !isHotPath(p)).map((p) => p.join("."));
    if (cold.length && !this.startup) this.restartFlag = true;
    const restart = this.restartRequired(v.data as Obj);
    this.audit(
      input,
      true,
      `已保存 ${changed.length} 项：${changed.map((p) => p.join(".")).join("、")}`.slice(0, 600) + (cold.length ? `；需要重启常驻进程生效：${cold.join("、")}`.slice(0, 400) : ""),
    );
    log("info", "设置已保存", { changed: changed.length, restart_required: restart });
    return { ok: true, errors: [], restart_required: restart };
  }

  /** 临时文件 + rename；原文件先复制为 .bak；保持原文件权限 */
  private writeAtomic(text: string): void {
    writeConfigAtomic(this.file, text);
  }

  /** 可热加载的分组原地同步到 app.cfg */
  private applyHot(data: Obj): void {
    const cfg = this.app.cfg as unknown as Obj;
    for (const k of HOT) {
      const src = data[k];
      if (isObj(src) && isObj(cfg[k])) syncInPlace(cfg[k] as Obj, src, [k], (p) => !isHotPath(p));
      else if (src !== undefined) cfg[k] = structuredClone(src);
    }
  }

  private audit(args: Record<string, unknown>, ok: boolean, message: string): void {
    try {
      const safe = isObj(args) ? redact(args) : args;
      this.app.ledger.audit({ source: "web", actor: "owner", command: "settings.update", target: "config", args: safe, ok, message });
    } catch (e) {
      log("warn", "写设置审计失败", { err: errMsg(e) });
    }
  }
}

export function registerSettings(app: App): void {
  const svc = new SettingsService(app);
  app.ext.settings = { get: () => svc.get(), put: (patch) => svc.put(patch) };
}
