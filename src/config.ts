import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import YAML from "yaml";
import { z } from "zod";
import { ENV_NAME_RE, validateLoopbackGatewayUrl } from "./gateway/protocol.ts";
import { validateLlmWikiSourceSubdir, validateLlmWikiUrl } from "./llm-wiki.ts";
import { parseHHMM } from "./notify-prefs.ts";
import { expandHome, registerScrubbedEnvKeys } from "./util.ts";

/** 项目根目录（prompts/、bin/guard/ 都相对它）。 */
export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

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
   * doubao-cli 一次性无头调用结束后是否自动删除本次创建的云端临时会话（未设置时默认 true，防止后台理解/分诊刷屏豆包侧边栏）；
   * 若 extraArgs 含 --resume / -c / --continue 续接已有会话，即使启用也绝不删除。
   */
  ephemeral: z.boolean().optional(),
  env: z.record(z.string(), z.string()).default({}),
  extraArgs: z.array(z.string()).default([]),
});
export type Harness = z.infer<typeof Harness>;

const Schema = z.object({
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
  board: z
    .object({
      name: z.string().default("Agent 看板"),
      /** 看板列（任务清单分组）。“已完成”用任务的完成状态表示，不单独建列。 */
      sections: z
        .object({
          inbox: z.string().default("Inbox"),
          pending: z.string().default("待确认"),
          dispatch: z.string().default("派给Agent"),
          running: z.string().default("Agent进行中"),
          review: z.string().default("待验收"),
          /** 审查未通过 / 无法验证 / 执行出错：需要你介入 */
          attention: z.string().default("需人工介入"),
          waiting: z.string().default("等待他人"),
        })
        .prefault({}),
    })
    .prefault({}),
  kb: z
    .object({
      enabled: z.boolean().default(true),
      /** 知识库后端：feishu（飞书个人知识库）| llm_wiki（本机 LLM Wiki 知识库，写入 raw/sources 并自动 rescan 建图谱与向量索引） */
      provider: z.enum(["feishu", "llm_wiki"]).default("feishu"),
      /** 仅 feishu：指定已有的知识空间 ID（可填 "my_library" 用我的文档库）；留空按 space_name 查找或新建，新建无权限时自动回退到我的文档库 */
      space_id: z.string().default(""),
      space_name: z.string().default("个人知识库"),
      nodes: z.array(z.string()).default(["00 Inbox", "会议纪要", "项目", "主题", "变更日志"]),
      /** 妙记生成后，让 brain 把它整理成知识库里的会议纪要（agent 作业，见 prompts/kb-minutes*.md） */
      minutes_notes: z.boolean().default(true),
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
          /** 自动后台同步批量落盘并触发 LLM Wiki `sources/rescan`（大模型编织与向量化）的冷却间隔（分钟；默认 120，0 表示每次变动立即同步；冷却期内本地工作图谱仍实时更新，避免高频写入反复触发 Source Watch 编织，手动 `pa kb sync` 可立即执行） */
          rescan_cooldown_min: z.number().int().min(0).max(1440).default(120),
        })
        .prefault({}),
    })
    .prefault({}),
  harnesses: z.record(z.string(), Harness),
  roles: z.object({
    /** 分诊、机器人对话、知识库整理等“大脑”工作用哪个 harness */
    brain: z.string(),
    /** 派单结果交叉审查用哪个 harness；留空则不审查 */
    reviewer: z.string().default(""),
  }),
  dispatch: z
    .object({
      default_harness: z.string().default(""),
      max_parallel: z.number().int().min(1).default(2),
      timeout_sec: z.number().int().min(60).default(3600),
      fix_rounds: z.number().int().min(0).default(1),
      /** 同一阶段最多尝试几次（含进程崩溃中断）；超过后落到“需人工介入” */
      max_attempts: z.number().int().min(1).default(2),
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
    })
    .prefault({}),
  /** 验收关卡：派单“完成”由它定义，而不是由执行者退出码定义 */
  acceptance: z
    .object({
      /** 没有任何校验（无 reviewer、无 verify 命令）时：needs_human 进“需人工介入”；review 标为未验证后进“待验收” */
      on_unverified: z.enum(["needs_human", "review"]).default("needs_human"),
      /** reviewer 故障（超时、无输出、结论无法解析）时重试几次；仍失败则需人工介入，不算打回 */
      review_retries: z.number().int().min(0).default(1),
      review_timeout_sec: z.number().int().min(60).default(1200),
      verify_timeout_sec: z.number().int().min(10).default(1800),
    })
    .prefault({}),
  /** Web 控制台与 API（默认监听 0.0.0.0，同局域网可直接访问，令牌鉴权；仅限本机可改为 127.0.0.1） */
  server: z
    .object({
      enabled: z.boolean().default(true),
      host: z.string().default("0.0.0.0"),
      /** 0 表示随机端口（测试用） */
      port: z.number().int().min(0).max(65535).default(7878),
    })
    .prefault({}),
  /** 飞书交互卡片（候选任务、派单进度、验收结果、失败告警、早晚报） */
  cards: z.object({ enabled: z.boolean().default(true) }).prefault({}),
  /** 交付：把派单结果变成 PR/MR、合并到本地分支或放弃 */
  delivery: z
    .object({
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
      /** 放弃后保留 worktree 与分支的天数，期间可以恢复 */
      discard_retention_days: z.number().int().min(0).default(7),
    })
    .prefault({}),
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
          candidate: z.boolean().default(true),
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
  /** 工作上下文：从飞书 / Meego 等信号理解你的项目、事项、知识、动态，并主动反馈与推进 */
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
                ? "context.schedule 已改为分时段对象配置（active_start / active_end / active_interval_min / idle_interval_min），不再接受 cron 字符串，请参考 config.example.yaml 更新"
                : undefined,
          },
        )
        .prefault({}),
      morning: z.string().default("30 8 * * 1-5"),
      evening: z.string().default("30 18 * * 1-5"),
      /** 周报草稿（M3） */
      weekly: z.string().default("0 17 * * 5"),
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
          /** project = 按顶层项目复用滚动长会话（跨群连贯记忆，定时/按轮数轮转）；ephemeral = 每次新建并在结束后清理 */
          mode: z.enum(["project", "ephemeral"]).default("project"),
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
      /**
       * 个人 Web 协议实时通道（独立常驻网关客户端）：
       * Avatar 主进程不再接触个人 Web 加密密钥与 Cookie，仅作为独立 feishu-gateway 的最小权限客户端消费事件流与提交经确认的回复。
       */
      personal_web: z
        .object({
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
          /** 收到真实 @我 或对方私聊时，不等定时采集周期，立刻走单会话快通道理解与提醒 */
          fast_lane: z.boolean().default(true),
          /** 同一会话短时间连发多条消息时合并等待的毫秒数 */
          debounce_ms: z.number().int().min(0).max(30_000).default(2500),
          /** 快通道识别出高优先级「别人在等你」时是否自动起草回复草稿（仅起草，仍需你确认才发） */
          pre_draft: z.boolean().default(false),
          /** 当草稿目标来自个人 Web 原生数字 ID 且尚无开放平台 om_ ID 时，允许你确认后经独立网关发送回复（需网关同时开启 allow_reply 且配置独立 reply_token） */
          send_replies: z.boolean().default(false),
          /** 私聊或群聊中本人 @自己，或他人 @我 且带 /pa 时直接触发 Agent，并以本人身份回复原会话（需同时开启 send_replies 及网关 allow_reply） */
          agent_trigger: z.boolean().default(false),
        })
        .prefault({}),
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
  capture: z
    .object({
      /** 置信度不低于该值的候选任务进“待确认”，更低的只记录 */
      min_confidence: z.number().min(0).max(1).default(0.6),
      /** 置信度不低于该值的直接进 Inbox */
      auto_inbox_confidence: z.number().min(0).max(1).default(0.9),
      /** 首次运行时回看多少小时的消息 */
      lookback_hours: z.number().int().min(1).default(24),
    })
    .prefault({}),
  schedules: z
    .object({
      capture: z.string().default("*/15 * * * *"),
      dispatch: z.string().default("*/5 * * * *"),
      brief_morning: z.string().default("30 8 * * 1-5"),
      brief_evening: z.string().default("30 18 * * 1-5"),
    })
    .prefault({}),
  /** 开启哪些事件长连接（需在飞书开发者后台“事件订阅-长连接”里开启对应事件并发布版本） */
  events: z
    .object({
      bot_messages: z.boolean().default(true),
      task_updates: z.boolean().default(true),
      doc_comments: z.boolean().default(true),
      minutes: z.boolean().default(true),
      /** card.action.trigger：飞书卡片上的按钮 / 表单 */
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
  const v = cfg.dispatch.repos[ref];
  if (v === undefined) return { path: path.resolve(expandHome(ref)) };
  if (typeof v === "string") return { path: path.resolve(expandHome(v)) };
  return { path: path.resolve(expandHome(v.path)), verify: v.verify, provider: v.provider, target_branch: v.target_branch };
}

/** 配置的 zod schema（设置服务用它校验写入）。 */
export const ConfigSchema = Schema;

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

/** 校验个人 Web 独立网关客户端配置，供 loadConfig 与 settings.crossCheck 共用。 */
export function validatePersonalWebConfig(
  pw: z.infer<typeof ConfigSchema>["context"]["personal_web"],
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const sock = pw.gateway_socket.trim();
  const url = pw.gateway_url.trim();
  const readEnv = pw.read_token_env.trim();
  const replyEnv = pw.reply_token_env.trim();

  if (sock && url) {
    issues.push({
      path: "context.personal_web.gateway_url",
      message: "gateway_socket 与 gateway_url 只能二选一",
    });
  }
  if (url) {
    try {
      validateLoopbackGatewayUrl(url);
    } catch (e) {
      issues.push({
        path: "context.personal_web.gateway_url",
        message: e instanceof Error ? e.message : String(e),
      });
    }
  }
  if (readEnv && !ENV_NAME_RE.test(readEnv)) {
    issues.push({ path: "context.personal_web.read_token_env", message: `无效的环境变量名：${readEnv}` });
  }
  if (replyEnv && !ENV_NAME_RE.test(replyEnv)) {
    issues.push({ path: "context.personal_web.reply_token_env", message: `无效的环境变量名：${replyEnv}` });
  }
  if (readEnv && replyEnv && readEnv === replyEnv) {
    issues.push({
      path: "context.personal_web.reply_token_env",
      message: "read_token_env 与 reply_token_env 不能指向同一个环境变量（读写权限必须分离）",
    });
  }
  if (pw.enabled && !sock && !url) {
    issues.push({
      path: "context.personal_web.gateway_socket",
      message: "启用个人 Web 网关时必须配置 gateway_socket 或 gateway_url 之一",
    });
  }
  return issues;
}

/** 校验知识库（LLM Wiki）配置，供 loadConfig 与 settings.crossCheck 共用。 */
export function validateKbConfig(
  kb: z.infer<typeof ConfigSchema>["kb"],
): Array<{ path: string; message: string }> {
  const issues: Array<{ path: string; message: string }> = [];
  const lw = kb.llm_wiki;
  if (kb.provider === "llm_wiki" || lw.url.trim()) {
    try {
      validateLlmWikiUrl(lw.url);
    } catch (e) {
      issues.push({ path: "kb.llm_wiki.url", message: e instanceof Error ? e.message : String(e) });
    }
  }
  const tokenEnv = lw.token_env.trim();
  if (tokenEnv && !ENV_NAME_RE.test(tokenEnv)) {
    issues.push({ path: "kb.llm_wiki.token_env", message: `无效的环境变量名：${tokenEnv}` });
  }
  try {
    validateLlmWikiSourceSubdir(lw.source_subdir);
  } catch (e) {
    issues.push({ path: "kb.llm_wiki.source_subdir", message: e instanceof Error ? e.message : String(e) });
  }
  return issues;
}

export function defaultConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  return env.PA_CONFIG?.trim() || path.join(ROOT, "config.yaml");
}

export function loadConfig(file = defaultConfigPath()): Config {
  if (!fs.existsSync(file)) {
    throw new Error(`找不到配置文件 ${file}。可运行 \`bin/pa setup\` 交互式引导配置，或先执行：cp config.example.yaml config.yaml 并按需修改`);
  }
  const parsed = Schema.safeParse(YAML.parse(fs.readFileSync(file, "utf8")) ?? {});
  if (!parsed.success) throw new Error(`配置文件 ${file} 有误：\n${z.prettifyError(parsed.error)}`);
  const cfg = parsed.data;
  for (const name of [cfg.roles.brain, cfg.roles.reviewer, cfg.dispatch.default_harness].filter(Boolean)) {
    if (!cfg.harnesses[name]) throw new Error(`配置引用了未定义的 harness：${name}`);
  }
  for (const h of Object.values(cfg.harnesses)) {
    if (h.type === "acpx" && !h.agent === !h.agentCommand) throw new Error("acpx 类型的 harness 必须且只能设置 agent 或 agentCommand 之一");
  }
  const extraIssues = [
    ...validateContextScheduleConfig(cfg.context.schedule),
    ...validatePersonalWebConfig(cfg.context.personal_web),
    ...validateKbConfig(cfg.kb),
  ];
  if (extraIssues.length) {
    throw new Error(`配置文件 ${file} 有误：\n${extraIssues.map((i) => `- ${i.path}: ${i.message}`).join("\n")}`);
  }
  registerScrubbedEnvKeys([cfg.context.personal_web.read_token_env, cfg.context.personal_web.reply_token_env, cfg.kb.llm_wiki.token_env]);
  const dataDir = path.resolve(expandHome(cfg.data_dir));
  for (const sub of ["logs", "runs", "workspace", "worktrees"]) fs.mkdirSync(path.join(dataDir, sub), { recursive: true });
  return { ...cfg, dataDir, file };
}
