import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML, { isMap, isPair, isScalar, Pair, Scalar, YAMLMap, type Document } from "yaml";
import { z } from "zod";
import { registerScrubbedEnvKeys as registerFeishuScrubbedEnvKeys } from "../../../packages/feishu/src/official/index.ts";
import { ENV_NAME_RE, expandHome, onScrubbedEnvKeysRegistered, parseHHMM, registerScrubbedEnvKeys, validateLlmWikiSourceSubdir, validateLlmWikiUrl, validateLoopbackGatewayUrl } from "./util.ts";

onScrubbedEnvKeysRegistered(registerFeishuScrubbedEnvKeys);

/** 应用根目录（`apps/avatar`，prompts/、bin/tools/、web/ 都相对它）。 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** Monorepo 根目录（`packages/` 与根薄转发 `bin/` 所在目录）。 */
export const REPO_ROOT = path.resolve(ROOT, "..", "..");

function isAvatarMonorepoRoot(dir: string): boolean {
  try {
    const raw = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8")) as { name?: unknown };
    return raw.name === "personal-agent";
  } catch {
    return false;
  }
}

/** 当前配置格式版本号（v2：显式区分左域 context 与右域 delivery，消除迁移判定歧义）。 */
export const CONFIG_VERSION = 2 as const;

/** BSD sysexits EX_CONFIG：用于配置待迁移/不可重试退出，防止守护进程 supervisor / systemd 死循环重启。 */
export const EX_CONFIG = 78;

export class ConfigMigrationError extends Error {
  readonly file: string;
  readonly foundVersion: unknown;
  readonly legacyKeys: string[];
  readonly exitCode = EX_CONFIG;

  constructor(file: string, foundVersion: unknown, legacyKeys: string[]) {
    const versionDesc = foundVersion === undefined ? "缺少 config_version（旧版 v1 配置）" : `config_version=${JSON.stringify(foundVersion)}（需要 ${CONFIG_VERSION}）`;
    const legacyDesc = legacyKeys.length ? `\n检测到的旧版/半迁移字段：${legacyKeys.join("、")}` : "";
    super(
      `配置文件 ${file} 需要迁移到 v${CONFIG_VERSION}（${versionDesc}）。${legacyDesc}\n` +
        `请运行一键保注释迁移命令（自动备份为 .bak）：\n  bin/pa setup repair${file ? ` --config ${file}` : ""}`,
    );
    this.name = "ConfigMigrationError";
    this.file = file;
    this.foundVersion = foundVersion;
    this.legacyKeys = legacyKeys;
  }
}

const Harness = z.object({
  /**
   * 运行方式：acpx（默认，经 ACP 调任一 harness，支持工具）；
   * codex-exec（直接调用本机已登录的 codex CLI；未配置 sandbox 时默认 read-only 防静默提权，显式设 sandbox: danger-full-access 后支持全工具与派单）；
   * doubao-cli（直接调用本机已登录的豆包 CLI `doubao -p -`，支持全部工具档位、bytedcli 与飞书守卫）
   */
  type: z.enum(["acpx", "codex-exec", "doubao-cli"]).default("acpx"),
  /** codex-exec / doubao-cli 使用的命令（留空时按 type 默认取 codex / doubao） */
  cmd: z.string().default(""),
  /**
   * codex-exec 沙箱档位：未设置时默认 read-only（避免已有 codex-exec 配置升级后静默提权）；
   * 需要写文件或调用需联网工具（lark-cli / bytedcli）时请显式设为 danger-full-access。
   */
  sandbox: z.enum(["read-only", "workspace-write", "danger-full-access"]).optional(),
  /** acpx 内置或在 ~/.acpx/config.json 自定义的 agent 名，例如 claude / codex / gemini / deepseek-harness / trae */
  agent: z.string().optional(),
  /** 原始 ACP 启动命令（走 acpx --agent），与 agent 二选一 */
  agentCommand: z.string().optional(),
  model: z.string().optional(),
  /**
   * doubao-cli 一次性无头调用结束后是否自动删除本次创建的云端临时会话（未设置时默认 true，防止后台理解刷屏豆包侧边栏）；
   * 若 extraArgs 含 --resume / -c / --continue 续接已有会话，即使启用也绝不删除。
   */
  ephemeral: z.boolean().optional(),
  env: z.record(z.string(), z.string()).default({}),
  extraArgs: z.array(z.string()).default([]),
});
export type Harness = z.infer<typeof Harness>;

const KbSchema = z.object({
  enabled: z.boolean().default(true),
  /** 知识库后端：feishu（飞书个人知识库）| llm_wiki（本机 LLM Wiki 知识库，写入 raw/sources 并自动 rescan 建图谱与向量索引） */
  provider: z.enum(["feishu", "llm_wiki"]).default("feishu"),
  /** 仅 feishu：指定已有的知识空间 ID（可填 "my_library" 用我的文档库）；留空按 space_name 查找或新建，新建无权限时自动回退到我的文档库 */
  space_id: z.string().default(""),
  space_name: z.string().default("个人知识库"),
  nodes: z.array(z.string()).default(["00 Inbox", "会议纪要", "项目", "主题", "变更日志"]),
  /** 妙记生成后，让 brain 把它整理成知识库里的会议纪要（agent 作业，见 prompts/kb-minutes*.md） */
  minutes_notes: z.boolean().default(true),
  /**
   * 对外会话（个人 Web @自己）的只读知识库可见范围：
   *   - shared_projects_and_manual（默认）：跨项目隔离、有共同项目的群之间共享该项目族知识 + 手工公开笔记；未归属群 fail-closed 仅放行手工公开笔记；
   *   - manual_only：屏蔽所有自动同步的项目文档，仅放行手工/通用 wiki 笔记；
   *   - off：个人 Web 路径完全关闭知识库预检索。
   */
  external_scope: z.enum(["shared_projects_and_manual", "manual_only", "off"]).default("shared_projects_and_manual"),
  /** 仅 llm_wiki：本机 LLM Wiki 本地 HTTP API 与源文件同步配置 */
  llm_wiki: z
    .object({
      /** 本机 LLM Wiki API 地址（仅允许 127.0.0.1 / localhost / [::1]） */
      url: z.string().default("http://127.0.0.1:19828"),
      /** 目标项目：current（当前打开项目）| UUID | 绝对路径 | 项目名 */
      project: z.string().default("current"),
      /** 令牌环境变量名（优先于 token_file；勿把明文令牌写进 config.yaml） */
      token_env: z.string().default("LLM_WIKI_API_TOKEN"),
      /** 令牌文件路径（默认 ~/.config/llm-wiki/api-token） */
      token_file: z.string().default("~/.config/llm-wiki/api-token"),
      /** Avatar 写入源文件的子目录（位于 <project.path>/raw/sources/<source_subdir>/） */
      source_subdir: z.string().default("avatar"),
      /** 是否把工作图谱（Working Context）抽取的知识/结论自动同步沉淀到 LLM Wiki 并触发 rescan */
      sync_context: z.boolean().default(true),
      /** 自动同步到 LLM Wiki 的最低知识置信度（默认 0.7；人工/命令写入的 confidence=1 始终同步） */
      sync_min_confidence: z.number().min(0).max(1).default(0.7),
      /** 自动后台同步批量落盘并触发 LLM Wiki `sources/rescan`（大模型编织与向量化）的冷却间隔（分钟；默认 120，0 表示每次变动立即同步） */
      rescan_cooldown_min: z.number().int().min(0).max(1440).default(120),
    })
    .prefault({}),
});

const GatewayClientSchema = z.object({
  /** 是否启用独立个人 Web 网关客户端（需先独立运行 `feishu-gateway run` 并配置 gateway_socket 或 gateway_url） */
  enabled: z.boolean().default(false),
  /** 网关 Unix Domain Socket 路径（推荐，如 /run/feishu-gateway/gateway.sock）；与 gateway_url 二选一 */
  gateway_socket: z.string().default(""),
  /** 网关回环 HTTP 地址（仅允许 127.0.0.1 / localhost / [::1]，如 http://127.0.0.1:7879）；与 gateway_socket 二选一 */
  gateway_url: z.string().default(""),
  /** 存放网关只读令牌（read_token）的环境变量名；勿把明文令牌写进 config.yaml */
  read_token_env: z.string().default("FEISHU_GW_READ_TOKEN"),
  /** 存放网关回复令牌（reply_token）的环境变量名；仅 send_replies: true 时使用 */
  reply_token_env: z.string().default("FEISHU_GW_REPLY_TOKEN"),
  /** 允许经独立网关向触发会话发送回复（需网关侧同时开启 allow_reply 并提供独立 reply_token） */
  send_replies: z.boolean().default(false),
  /** 仅限本人消息开头 @自己 时触发零工具隔离的只读自由问答，并以本人身份回复原会话（需同时开启 send_replies 及网关 allow_reply） */
  agent_trigger: z.boolean().default(false),
  /** 交付域独立维护的禁止代答会话清单（chat_id / pw_chat:<id> / 群名关键字）；模式 2（工作上下文关闭）时作为 fail-closed 兜底规则 */
  deny_chats: z.array(z.string()).default([]),
});

const DispatchSchema = z.object({
  default_harness: z.string().default(""),
  max_parallel: z.number().int().min(1).default(2),
  timeout_sec: z.number().int().min(60).default(3600),
  fix_rounds: z.number().int().min(0).default(1),
  /** 同一阶段最多尝试几次（含进程崩溃中断）；超过后落到 `errored` */
  max_attempts: z.number().int().min(1).default(2),
  /**
   * 实验：acpx 类执行者使用具名持久会话（`sessions ensure` + `prompt -s`）而非一次性 `exec`，返工轮次续接同一会话、只发审查意见；
   * 中断或失败重入时退役旧会话（cancel + close）并换新会话，终态关闭会话。codex-exec / doubao-cli 不受影响；审查者始终无状态。
   */
  worker_session: z.boolean().default(false),
  /**
   * 仓库别名 → 本地路径，或 { path, verify }；任务描述里写 `repo: 别名` 即在该仓库的 git worktree 中执行。
   * verify 是确定性校验命令（如 npm test），在 worktree 里运行，失败即打回返工。
   */
  repos: z
    .record(
      z.string(),
      z.union([
        z.string(),
        z.object({
          path: z.string(),
          verify: z.string().optional(),
          /** 交付：用 delivery.providers 里的哪个平台创建 PR/MR（缺省用 delivery.default_provider） */
          provider: z.string().optional(),
          /** 交付：PR/MR 的目标分支（缺省用仓库当前默认分支） */
          target_branch: z.string().optional(),
        }),
      ]),
    )
    .default({}),
});

const AcceptanceSchema = z.object({
  /** 没有任何校验（无 reviewer、无 verify 命令）时：needs_human 落 `needs_human`；review 标为 `unverified` 可进入交付 */
  on_unverified: z.enum(["needs_human", "review"]).default("needs_human"),
  /** reviewer 故障（超时、无输出、结论无法解析）时重试几次；仍失败则需人工介入，不算打回 */
  review_retries: z.number().int().min(0).default(1),
  review_timeout_sec: z.number().int().min(60).default(1200),
  verify_timeout_sec: z.number().int().min(10).default(1800),
});

const Schema = z.object({
  /** 显式配置版本号（v2 起必填） */
  config_version: z.literal(CONFIG_VERSION),
  owner: z
    .object({
      /** 你的 open_id（ou_xxx）；留空则 pa init 时从 lark-cli auth status 推断并保存 */
      open_id: z.string().default(""),
      timezone: z.string().default("Asia/Shanghai"),
    })
    .prefault({}),
  data_dir: z.string().default("~/.personal-agent"),
  bins: z
    .object({
      lark: z.string().default("lark-cli"),
      acpx: z.string().default("acpx"),
      /** Meego 采集 / Codebase 交付及各 agent 工具调用所用的 bytedcli（同时透传 byted-cli 别名） */
      bytedcli: z.string().default("bytedcli"),
    })
    .prefault({}),
  applink_host: z.string().default("applink.feishu.cn"),
  /** 飞书网页域名，用于拼文档/妙记链接；企业租户一般是 https://<租户>.feishu.cn */
  lark_web: z.string().default("https://feishu.cn"),
  harnesses: z.record(z.string(), Harness),
  roles: z.object({
    /** 机器人对话、知识库整理、通用作业等“大脑”工作用哪个 harness */
    brain: z.string(),
    /** /do、/dev 任务执行者（留空回退 delivery.dispatch.default_harness || roles.brain） */
    worker: z.string().default(""),
    /** /debug 问题排查角色（留空回退 roles.brain） */
    debug: z.string().default(""),
    /** /review 审查角色与派单交叉审查（仅 delivery.enabled 时用于派单审查；留空则派单不审查、/review 回退 roles.brain） */
    reviewer: z.string().default(""),
  }),
  /** Web 控制台与 API（默认监听 0.0.0.0，同局域网可直接访问，令牌鉴权；仅限本机可改为 127.0.0.1） */
  server: z
    .object({
      enabled: z.boolean().default(true),
      host: z.string().default("0.0.0.0"),
      /** 0 表示随机端口（测试用） */
      port: z.number().int().min(0).max(65535).default(7878),
    })
    .prefault({}),
  /** 飞书交互卡片（主动服务卡片、派单进度、验收结果、失败告警） */
  cards: z.object({ enabled: z.boolean().default(true) }).prefault({}),
  /** 用量与预算：0 表示不限制 */
  budget: z
    .object({
      daily_usd: z.number().min(0).default(0),
      per_task_usd: z.number().min(0).default(0),
      /** 每百万 token 单价（美元），按 harness 名；没配的只记耗时不计费 */
      pricing: z.record(z.string(), z.object({ input: z.number().min(0), output: z.number().min(0) })).default({}),
    })
    .prefault({}),
  /** 通知偏好 */
  notify: z
    .object({
      /** 免打扰时段（按 owner.timezone，如 "22:00"–"08:00"）；期间的非紧急私信延后到结束时发送 */
      quiet_start: z.string().default(""),
      quiet_end: z.string().default(""),
      types: z
        .object({
          progress: z.boolean().default(true),
          result: z.boolean().default(true),
          failure: z.boolean().default(true),
          brief: z.boolean().default(true),
          /** 工作上下文的实时提醒（新的高优先级请求 / 风险） */
          nudge: z.boolean().default(true),
        })
        .prefault({}),
    })
    .prefault({}),
  /** 左域：工作上下文（定时拉取消费 + 图谱大脑 + 主动服务 + 知识库，零 Gateway 依赖） */
  context: z
    .object({
      enabled: z.boolean().default(true),
      /** 理解用哪个 harness（缺省用 roles.brain） */
      harness: z.string().default(""),
      /** 是否把消息内容发给模型做理解；关闭时只做确定性采集（Meego / 飞书任务直接成为事项） */
      understand: z.boolean().default(true),
      /** 首次采集回看天数 */
      lookback_days: z.number().int().min(1).max(30).default(7),
      /** 采集 + 理解调度（按 owner.timezone，支持活跃时段与非活跃时段分频；保存即热生效） */
      schedule: z
        .object(
          {
            /** 活跃时段开始（HH:MM；与 active_end 同时留空则全天按 active_interval_min 采集） */
            active_start: z.string().default("10:00"),
            /** 活跃时段结束（HH:MM；支持跨午夜，如 10:00–01:30） */
            active_end: z.string().default("23:30"),
            /** 活跃时段采集间隔（分钟） */
            active_interval_min: z.number().int().min(1).max(1440).default(10),
            /** 非活跃时段采集间隔（分钟；0 表示非活跃时段暂停定时采集） */
            idle_interval_min: z.number().int().min(0).max(1440).default(60),
          },
          {
            error: (iss) =>
              typeof iss.input === "string"
                ? "context.schedule 已改为分时段对象配置（active_start / active_end / active_interval_min / idle_interval_min），不再接受 cron 字符串，请参考 config.example.yaml 或运行 bin/pa setup repair 迁移"
                : undefined,
          },
        )
        .prefault({}),
      sources: z
        .object({
          meego: z.boolean().default(true),
          im: z.boolean().default(true),
          minutes: z.boolean().default(true),
          calendar: z.boolean().default(true),
          tasks: z.boolean().default(true),
          /** 文档评论 @我（来自 drive.notice.comment_add_v1 事件，需在 events.doc_comments 开启） */
          docs: z.boolean().default(true),
        })
        .prefault({}),
      /** 群消息范围：smart = 按项目/未关事项/参与度动态分级（重点关注 / 大群低频汇总 / 仅 @我）；spoken = @我、私聊和我发言过的群；allowlist = 只看 groups_allow 里的群（加上 @我、私聊） */
      groups: z.enum(["smart", "spoken", "allowlist"]).default("smart"),
      /** 智能关注（groups = smart）与手动低频会话的节奏参数 */
      focus: z
        .object({
          /** 群里我发言或被 @ 后的短期观察窗口（小时）；窗口内未产出未关事项则自动退回冷群 */
          spoken_watch_hours: z.number().int().min(1).max(168).default(24),
          /** 大群 / 低密度项目群 / 机器人通知的攒批汇总间隔（分钟；0 表示不做定时低频汇总，仅在出现 @我 或我发言时触发） */
          digest_interval_min: z.number().int().min(0).max(1440).default(180),
        })
        .prefault({}),
      /** 理解层项目级滚动会话（仅当理解 harness 为 doubao-cli 时生效） */
      session: z
        .object({
          /**
           * project = 全局大脑 + 全局图谱 + 每个顶层项目各复用 1 个滚动长会话（跨群连贯记忆，定时/按轮数轮转）；
           * single = 所有作用域共用 1 个滚动长会话（豆包侧边栏只占 1 行；所有调用全局串行，后台理解期间主人提问需排队；
           *          各项目群原文与主人对话混在同一会话历史中，跨项目隔离与提示注入面弱于 project；轮数/时长上限为全部作用域共享，
           *          建议调大 max_turns；仅单一滚动 harness（启用理解且支持滚动时优先 context.harness，否则 roles.brain）走共享会话，其他 harness 降级为无状态）；
           * ephemeral = 每次新建并在结束后清理
           */
          mode: z.enum(["single", "project", "ephemeral"]).default("project"),
          /** 单个滚动会话最多连续复用轮数，达到后自动轮转新建并删旧会话 */
          max_turns: z.number().int().min(1).max(200).default(20),
          /** 单个滚动会话最长存活小时数，超过后自动轮转新建并删旧会话 */
          max_age_hours: z.number().int().min(1).max(168).default(24),
          /** 轮转或重置时是否自动删除旧云端会话（默认 true，保持豆包侧边栏每个项目只占 1 行） */
          delete_rotated: z.boolean().default(true),
        })
        .prefault({}),
      groups_allow: z.array(z.string()).default([]),
      /** 永远不读的会话（chat_id 或群名关键字；个人 Web 通道还可写 pw_chat:<原生会话ID>） */
      groups_deny: z.array(z.string()).default([]),
      max_groups: z.number().int().min(1).max(200).default(40),
      /** 保留哪些机器人的通知（名字或内容匹配任一正则即保留；其余机器人消息当噪音丢弃） */
      bot_allow: z.array(z.string()).default(["Meego", "项目管理", "Codebase", "云文档", "审批", "智能纪要", "MLOps", "Bits"]),
      /** Meego / 飞书任务创建超过这么多天且没有近期动静的，视为历史遗留 */
      legacy_days: z.number().int().min(30).default(180),
      /** 低于这个置信度的识别结果标为「待确认」 */
      min_confidence: z.number().min(0).max(1).default(0.5),
      /** 每次理解最多处理多少个会话 */
      max_convs_per_cycle: z.number().int().min(1).default(30),
      /**
       * 你说「不重要」的事项类型：标题匹配任一正则的事项自动降为不重要（仍保留，排在最后），
       * 也会告诉模型按低优先级输出。
       */
      not_important: z.array(z.string()).default(["阅读申请", "权限申请", "编辑权限", "审批待办", "临期权限", "权限.*续期"]),
      /** 同时跑几批理解（会话互不重叠）；首次回看积压多时调大能明显加快 */
      understand_parallel: z.number().int().min(1).max(8).default(2),
      /** 主动服务：晨间卡 / 收尾卡 / 周报草稿 / 实时提醒 / 低风险自主动作 */
      proactive: z
        .object({
          morning: z.string().default("30 8 * * 1-5"),
          evening: z.string().default("30 18 * * 1-5"),
          weekly: z.string().default("0 17 * * 5"),
          /** 实时提醒：新出现的高优先级请求 / 风险立刻发卡片 */
          nudge: z.boolean().default(true),
          /** 自主等级（M4）：只影响你自己的低风险动作；对外可见的动作永远需要你确认 */
          autonomy: z
            .object({
              /** 有明确证据（你已回复 / Meego 已完成）时自动关闭事项 */
              auto_close: z.boolean().default(true),
              /** 自动静音历史遗留项目 */
              mute_legacy: z.boolean().default(true),
              /** 你承诺的事自动在飞书任务里给自己建一条待办 */
              create_own_todo: z.boolean().default(false),
            })
            .prefault({}),
        })
        .prefault({}),
      /** 个人知识库（Feishu KB 或本机 LLM Wiki），归工作上下文域所有 */
      kb: KbSchema.prefault({}),
    })
    .prefault({}),
  /** 右域：任务交付（独占个人 Web 网关客户端 + 机器人私聊 + 编码派单、验收与 PR/本地合并） */
  delivery: z
    .object({
      enabled: z.boolean().default(true),
      /** 独立个人 Web 网关客户端（仅用于 IM 触发 Agent 与回复消息，不写入工作上下文和知识库） */
      gateway: GatewayClientSchema.prefault({}),
      /** 统一对话会话管理（按 chat_key 关联本地代理 Agent 会话，以及默认美化消息卡片开关） */
      chat_session: z
        .object({
          /** 是否启用按会话 / 话题独立的 Local Agent 会话（false = 全部对话入口无状态） */
          enabled: z.boolean().default(true),
          /** 主窗口会话空闲过期小时数（主要对 doubao-cli 云端会话生效；acpx 同时受 acpx_idle_minutes 与停机关闭约束） */
          main_idle_hours: z.number().int().min(1).max(720).default(12),
          /** 话题会话空闲过期天数（主要对 doubao-cli 云端会话生效；acpx 同时受 acpx_idle_minutes 与停机关闭约束） */
          thread_idle_days: z.number().int().min(1).max(90).default(7),
          /** 单个会话最多连续复用轮数，达到后自动轮转 */
          max_turns: z.number().int().min(1).max(200).default(20),
          /** 轮转或重置时是否自动删除旧 doubao-cli 云端会话 */
          delete_rotated: z.boolean().default(true),
          /** 最多同时保活的 acpx 对话会话数（超出按 LRU 淘汰并关闭脱离进程） */
          max_acpx_sessions: z.number().int().min(1).max(50).default(6),
          /** acpx 对话会话空闲自动关闭分钟数（释放脱离进程；守护进程优雅停机也会关闭全部非他进程持有的 acpx 会话） */
          acpx_idle_minutes: z.number().int().min(5).max(1440).default(60),
          /** 个人 Web 话题单次拉取外部消息条数上限（主窗口上限 12；设为 0 时仍保留显式引用消息） */
          thread_context_limit: z.number().int().min(0).max(50).default(30),
          /** 机器人私聊与全局命令回执默认发送美化 Schema 2.0 交互卡片 */
          card_reply: z.boolean().default(true),
        })
        .prefault({}),
      /** 编码派单执行配置 */
      dispatch: DispatchSchema.prefault({}),
      /** 验收关卡：派单“完成”由它定义，而不是由执行者退出码定义 */
      acceptance: AcceptanceSchema.prefault({}),
      default_provider: z.string().default(""),
      providers: z
        .record(
          z.string(),
          z.object({
            type: z.enum(["github", "gitlab", "codebase"]),
            /** GitLab/自建实例的地址，如 https://gitlab.example.com；GitHub 缺省 https://api.github.com */
            base_url: z.string().optional(),
            /** 存放访问令牌的环境变量名（codebase 走 bytedcli 登录态，不需要） */
            token_env: z.string().optional(),
            /** 推送用的 git remote 名 */
            remote: z.string().default("origin"),
          }),
        )
        .default({}),
      /** 创建 PR/MR 时是否默认草稿态 */
      draft_pr: z.boolean().default(false),
      /** 放弃后保留 worktree 与分支的天数，期间可以恢复 */
      discard_retention_days: z.number().int().min(0).default(7),
    })
    .prefault({}),
  /** 工作引擎（一般不用改） */
  engine: z
    .object({
      lease_sec: z.number().min(1).default(60),
      tick_ms: z.number().int().min(50).default(5000),
      retry_base_ms: z.number().int().min(10).default(5000),
      retry_max_ms: z.number().int().min(10).default(600_000),
      /** 事件处理、飞书写入各自最多尝试几次 */
      event_attempts: z.number().int().min(1).default(6),
      effect_attempts: z.number().int().min(1).default(10),
    })
    .prefault({}),
  /** 开启哪些开放平台事件长连接（需在飞书开发者后台“事件与回调-长连接”里开启对应事件并发布版本） */
  events: z
    .object({
      bot_messages: z.boolean().default(true),
      doc_comments: z.boolean().default(true),
      minutes: z.boolean().default(true),
      /** card.action.trigger：飞书卡片上的按钮 / 表单（内核共享，模式 1/2/3 均可使用） */
      card_actions: z.boolean().default(true),
    })
    .prefault({}),
  /** 定时的 agent 作业：用 brain（或指定 harness）带受限的 lark-cli 执行一段提示词 */
  jobs: z
    .record(
      z.string(),
      z.object({
        cron: z.string(),
        prompt: z.string(),
        harness: z.string().optional(),
        notify: z.boolean().default(true),
      }),
    )
    .default({}),
});

export type Config = z.infer<typeof Schema> & { dataDir: string; file: string };
export type ContextSchedule = Config["context"]["schedule"];

/** 解析 `repo:` 引用：配置里的别名（字符串或 {path, verify}），否则当作路径。 */
export interface RepoSpec {
  path: string;
  verify?: string;
  provider?: string;
  target_branch?: string;
}

export function repoSpec(cfg: Config, ref: string): RepoSpec {
  const v = cfg.delivery.dispatch.repos[ref];
  if (v === undefined) return { path: path.resolve(expandHome(ref)) };
  if (typeof v === "string") return { path: path.resolve(expandHome(v)) };
  return { path: path.resolve(expandHome(v.path)), verify: v.verify, provider: v.provider, target_branch: v.target_branch };
}

/** 配置的 zod schema（设置服务用它校验写入）。 */
export const ConfigSchema = Schema;

const isPlainRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** 检测原始配置对象中仍存在的 v1 遗留/半迁移键（用于 loadConfig / validateConfig / doctor 阻断）。 */
export function detectLegacyConfigKeys(raw: unknown): string[] {
  if (!isPlainRecord(raw)) return [];
  const found: string[] = [];
  for (const top of ["kb", "dispatch", "acceptance", "capture", "schedules", "board"]) {
    if (Object.hasOwn(raw, top) && raw[top] !== undefined) found.push(top);
  }
  const ctx = isPlainRecord(raw.context) ? raw.context : undefined;
  if (ctx) {
    for (const k of ["personal_web", "morning", "evening", "weekly", "nudge", "autonomy"]) {
      if (Object.hasOwn(ctx, k) && ctx[k] !== undefined) found.push(`context.${k}`);
    }
  }
  const events = isPlainRecord(raw.events) ? raw.events : undefined;
  if (events && Object.hasOwn(events, "task_updates") && events.task_updates !== undefined) {
    found.push("events.task_updates");
  }
  const notify = isPlainRecord(raw.notify) ? raw.notify : undefined;
  const nTypes = notify && isPlainRecord(notify.types) ? notify.types : undefined;
  if (nTypes && Object.hasOwn(nTypes, "candidate") && nTypes.candidate !== undefined) {
    found.push("notify.types.candidate");
  }
  return found;
}

export interface MigrateConfigResult {
  yaml: string;
  changed: boolean;
  moved: string[];
  removed: string[];
  warnings: string[];
}

function pairKeyName(item: unknown): string | undefined {
  if (!isPair(item)) return undefined;
  if (isScalar(item.key)) return String(item.key.value);
  return String(item.key);
}

function findMapPair(map: YAMLMap, key: string): Pair | undefined {
  for (const item of map.items) {
    if (pairKeyName(item) === key) return item as Pair;
  }
  return undefined;
}

function getMapAt(doc: Document, pathSegs: string[]): YAMLMap | undefined {
  let cur: unknown = doc.contents;
  for (const seg of pathSegs) {
    if (!isMap(cur)) return undefined;
    const p = findMapPair(cur, seg);
    if (!p) return undefined;
    cur = p.value;
  }
  return isMap(cur) ? cur : undefined;
}

function ensureMapAt(doc: Document, pathSegs: string[]): YAMLMap {
  if (!isMap(doc.contents)) {
    doc.contents = new YAMLMap();
  }
  let cur = doc.contents as YAMLMap;
  for (const seg of pathSegs) {
    const existing = findMapPair(cur, seg);
    if (existing && isMap(existing.value)) {
      cur = existing.value;
    } else if (existing) {
      const m = new YAMLMap();
      existing.value = m;
      cur = m;
    } else {
      const m = new YAMLMap();
      cur.items.push(new Pair(new Scalar(seg), m));
      cur = m;
    }
  }
  return cur;
}

function deletePairFromMap(map: YAMLMap, key: string): boolean {
  const idx = map.items.findIndex((it) => pairKeyName(it) === key);
  if (idx < 0) return false;
  map.items.splice(idx, 1);
  return true;
}

/**
 * 将 v1（或半迁移）config.yaml 文本保注释迁移至 config_version: 2。
 * - 优先保留 AST 节点及其注释；
 * - 若新旧路径同时存在，以新路径显式配置为准并合并缺失子键，再移除旧路径。
 */
export function migrateConfigYamlToV2(yamlText: string): MigrateConfigResult {
  const doc: Document = YAML.parseDocument(yamlText);
  if (doc.errors.length) {
    throw new Error(`配置文件 YAML 语法错误：${doc.errors.map((e) => e.message).join("；")}`);
  }
  if (doc.contents && !isMap(doc.contents)) {
    throw new Error("配置文件顶层必须是 YAML 键值映射（对象）");
  }
  if (!doc.contents) doc.contents = new YAMLMap();
  const root = doc.contents as YAMLMap;

  const moved: string[] = [];
  const removed: string[] = [];
  const warnings: string[] = [];

  const movePath = (src: string[], dst: string[]): void => {
    const srcParent = getMapAt(doc, src.slice(0, -1));
    if (!srcParent) return;
    const srcKey = src[src.length - 1];
    const srcPair = findMapPair(srcParent, srcKey);
    if (!srcPair) return;

    const dstParent = ensureMapAt(doc, dst.slice(0, -1));
    const dstKey = dst[dst.length - 1];
    const dstPair = findMapPair(dstParent, dstKey);

    if (!dstPair) {
      const newKey = new Scalar(dstKey);
      if (isScalar(srcPair.key)) {
        if (srcPair.key.commentBefore) newKey.commentBefore = srcPair.key.commentBefore;
        if (srcPair.key.spaceBefore) newKey.spaceBefore = srcPair.key.spaceBefore;
      }
      dstParent.items.push(new Pair(newKey, srcPair.value));
      deletePairFromMap(srcParent, srcKey);
      moved.push(`${src.join(".")} → ${dst.join(".")}`);
      return;
    }

    if (isMap(dstPair.value) && isMap(srcPair.value)) {
      let mergedCount = 0;
      for (const item of srcPair.value.items) {
        const k = pairKeyName(item);
        if (!k) continue;
        if (!findMapPair(dstPair.value, k)) {
          dstPair.value.items.push(item);
          mergedCount++;
        }
      }
      deletePairFromMap(srcParent, srcKey);
      moved.push(`${src.join(".")} → ${dst.join(".")}${mergedCount ? `（合并 ${mergedCount} 项）` : "（沿用目标已有值）"}`);
      warnings.push(`同时检测到 ${src.join(".")} 与 ${dst.join(".")}，已优先保留 ${dst.join(".")} 并清理旧键`);
      return;
    }

    deletePairFromMap(srcParent, srcKey);
    removed.push(src.join("."));
    warnings.push(`同时检测到 ${src.join(".")} 与 ${dst.join(".")}，已保留 ${dst.join(".")} 并移除旧键`);
  };

  const removePath = (target: string[]): void => {
    const parent = getMapAt(doc, target.slice(0, -1));
    if (!parent) return;
    if (deletePairFromMap(parent, target[target.length - 1])) {
      removed.push(target.join("."));
    }
  };

  // 1) 显式写入/修正 config_version: 2（置于首行便于一眼识别）
  const existingVer = findMapPair(root, "config_version");
  const prevVer = existingVer && isScalar(existingVer.value) ? existingVer.value.value : undefined;
  if (!existingVer) {
    root.items.unshift(new Pair(new Scalar("config_version"), new Scalar(CONFIG_VERSION)));
    moved.push(`+ config_version: ${CONFIG_VERSION}`);
  } else if (prevVer !== CONFIG_VERSION) {
    existingVer.value = new Scalar(CONFIG_VERSION);
    moved.push(`config_version: ${String(prevVer)} → ${CONFIG_VERSION}`);
  }

  // 2) 迁移左域（工作上下文）字段
  movePath(["kb"], ["context", "kb"]);
  movePath(["context", "morning"], ["context", "proactive", "morning"]);
  movePath(["context", "evening"], ["context", "proactive", "evening"]);
  movePath(["context", "weekly"], ["context", "proactive", "weekly"]);
  movePath(["context", "nudge"], ["context", "proactive", "nudge"]);
  movePath(["context", "autonomy"], ["context", "proactive", "autonomy"]);

  // 兼容极老的 cron 字符串 context.schedule
  const ctxMap = getMapAt(doc, ["context"]);
  if (ctxMap) {
    const schedPair = findMapPair(ctxMap, "schedule");
    if (schedPair && isScalar(schedPair.value) && typeof schedPair.value.value === "string") {
      schedPair.value = doc.createNode({
        active_start: "10:00",
        active_end: "23:30",
        active_interval_min: 10,
        idle_interval_min: 60,
      });
      moved.push("context.schedule(cron字符串) → 分时段对象");
    }
  }

  // 3) 迁移右域（任务交付）字段
  movePath(["context", "personal_web"], ["delivery", "gateway"]);
  movePath(["dispatch"], ["delivery", "dispatch"]);
  movePath(["acceptance"], ["delivery", "acceptance"]);

  // 4) 移除已废弃的 v1 字段
  removePath(["capture"]);
  removePath(["schedules"]);
  removePath(["board"]);
  removePath(["events", "task_updates"]);
  removePath(["notify", "types", "candidate"]);

  const outYaml = doc.toString();
  const changed = outYaml !== yamlText;
  return { yaml: outYaml, changed, moved, removed, warnings };
}

/** 校验工作上下文分时段采集调度配置，供 loadConfig 与 settings.crossCheck 共用。 */
export function validateContextScheduleConfig(
  schedule: z.infer<typeof ConfigSchema>["context"]["schedule"],
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const startRaw = schedule.active_start.trim();
  const endRaw = schedule.active_end.trim();
  const s = startRaw ? parseHHMM(startRaw) : undefined;
  const e = endRaw ? parseHHMM(endRaw) : undefined;
  if (startRaw && (!/^\d{2}:\d{2}$/.test(schedule.active_start) || s === undefined)) {
    issues.push({ path: "context.schedule.active_start", message: "时间格式应为 HH:MM，如 10:00" });
  }
  if (endRaw && (!/^\d{2}:\d{2}$/.test(schedule.active_end) || e === undefined)) {
    issues.push({ path: "context.schedule.active_end", message: "时间格式应为 HH:MM，如 23:30" });
  }
  if (!startRaw !== !endRaw) {
    issues.push({
      path: startRaw ? "context.schedule.active_end" : "context.schedule.active_start",
      message: "活跃时段的开始和结束时间需要同时填写（都留空表示全天按活跃间隔采集）",
    });
  }
  if (s !== undefined && e !== undefined && s === e) {
    issues.push({
      path: "context.schedule.active_end",
      message: "活跃时段的开始和结束时间不能相同（全天按同一间隔请将起止时间都留空）",
    });
  }
  return issues;
}

/** 校验个人 Web 独立网关客户端配置（delivery.gateway），供 loadConfig 与 settings.crossCheck 共用。 */
export function validateGatewayConfig(
  gw: z.infer<typeof ConfigSchema>["delivery"]["gateway"],
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const sock = gw.gateway_socket.trim();
  const url = gw.gateway_url.trim();
  const readEnv = gw.read_token_env.trim();
  const replyEnv = gw.reply_token_env.trim();

  if (sock && url) {
    issues.push({
      path: "delivery.gateway.gateway_url",
      message: "gateway_socket 与 gateway_url 只能二选一",
    });
  }
  if (url) {
    try {
      validateLoopbackGatewayUrl(url);
    } catch (e) {
      issues.push({
        path: "delivery.gateway.gateway_url",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (readEnv && !ENV_NAME_RE.test(readEnv)) {
    issues.push({ path: "delivery.gateway.read_token_env", message: `无效的环境变量名：${readEnv}` });
  }
  if (replyEnv && !ENV_NAME_RE.test(replyEnv)) {
    issues.push({ path: "delivery.gateway.reply_token_env", message: `无效的环境变量名：${replyEnv}` });
  }
  if (readEnv && replyEnv && readEnv === replyEnv) {
    issues.push({
      path: "delivery.gateway.reply_token_env",
      message: "read_token_env 与 reply_token_env 不能指向同一个环境变量（读写权限必须分离）",
    });
  }
  if (gw.enabled && !sock && !url) {
    issues.push({
      path: "delivery.gateway.gateway_socket",
      message: "启用个人 Web 网关时必须配置 gateway_socket 或 gateway_url 之一",
    });
  }
  return issues;
}

/** 校验知识库（LLM Wiki）配置（context.kb），供 loadConfig 与 settings.crossCheck 共用。 */
export function validateKbConfig(
  kb: z.infer<typeof ConfigSchema>["context"]["kb"],
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const lw = kb.llm_wiki;
  if (kb.provider === "llm_wiki" || lw.url.trim()) {
    try {
      validateLlmWikiUrl(lw.url);
    } catch (e) {
      issues.push({ path: "context.kb.llm_wiki.url", message: e instanceof Error ? e.message : String(e) });
    }
  }
  const tokenEnv = lw.token_env.trim();
  if (tokenEnv && !ENV_NAME_RE.test(tokenEnv)) {
    issues.push({ path: "context.kb.llm_wiki.token_env", message: `无效的环境变量名：${tokenEnv}` });
  }
  try {
    validateLlmWikiSourceSubdir(lw.source_subdir);
  } catch (e) {
    issues.push({ path: "context.kb.llm_wiki.source_subdir", message: e instanceof Error ? e.message : String(e) });
  }
  return issues;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const explicit = env.PA_CONFIG?.trim();
  if (explicit) return explicit;
  const appCfg = path.join(ROOT, "config.yaml");
  if (fs.existsSync(appCfg)) return appCfg;
  if (isAvatarMonorepoRoot(REPO_ROOT)) {
    const repoCfg = path.join(REPO_ROOT, "config.yaml");
    if (fs.existsSync(repoCfg)) return repoCfg;
  }
  return appCfg;
}

export function loadConfig(file = defaultConfigPath()): Config {
  if (!fs.existsSync(file)) {
    throw new Error(`找不到配置文件 ${file}。可运行 \`bin/pa setup\` 交互式引导配置，或先执行：cp apps/avatar/config.example.yaml config.yaml 并按需修改`);
  }
  const raw: unknown = YAML.parse(fs.readFileSync(file, "utf8")) ?? {};
  if (isPlainRecord(raw)) {
    const legacyKeys = detectLegacyConfigKeys(raw);
    if (raw.config_version !== CONFIG_VERSION || legacyKeys.length > 0) {
      throw new ConfigMigrationError(file, raw.config_version, legacyKeys);
    }
  }
  const parsed = Schema.safeParse(raw);
  if (!parsed.success) throw new Error(`配置文件 ${file} 有误：\n${z.prettifyError(parsed.error)}`);
  const cfg = parsed.data;
  const harnessRefs = [
    cfg.roles.brain,
    cfg.roles.debug,
    ...(cfg.delivery.enabled ? [cfg.roles.worker, cfg.roles.reviewer, cfg.delivery.dispatch.default_harness] : []),
    ...(cfg.context.enabled ? [cfg.context.harness] : []),
  ].filter(Boolean);
  for (const name of harnessRefs) {
    if (!cfg.harnesses[name]) throw new Error(`配置引用了未定义的 harness：${name}`);
  }
  for (const h of Object.values(cfg.harnesses)) {
    if (h.type === "acpx" && !h.agent === !h.agentCommand) throw new Error("acpx 类型的 harness 必须且只能设置 agent 或 agentCommand 之一");
  }
  const extraIssues = [
    ...validateContextScheduleConfig(cfg.context.schedule),
    ...validateGatewayConfig(cfg.delivery.gateway),
    ...validateKbConfig(cfg.context.kb),
  ];
  if (extraIssues.length) {
    throw new Error(`配置文件 ${file} 有误：\n${extraIssues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}`);
  }
  registerScrubbedEnvKeys([
    cfg.delivery.gateway.read_token_env,
    cfg.delivery.gateway.reply_token_env,
    cfg.context.kb.llm_wiki.token_env,
    ...Object.values(cfg.delivery.providers).map((p) => p.token_env ?? ""),
  ]);
  const dataDir = path.resolve(expandHome(cfg.data_dir));
  for (const sub of ["logs", "runs", "workspace", "worktrees"]) fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
  return { ...cfg, dataDir, file };
}
