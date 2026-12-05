# AGENTS.md — Avatar 仓库开发硬约束

本文件是面向 AI Coding Agent（Claude Code / Codex / Gemini 等）的精简操作指南。完整规范见 [docs/开发规范.md](docs/开发规范.md)，架构背景见 [docs/可靠性设计.md](docs/可靠性设计.md)、[docs/产品化架构.md](docs/产品化架构.md) 和 [docs/工作上下文.md](docs/工作上下文.md)。

## 1. 技术栈与运行环境

- **Monorepo 拓扑（禁用 npm `workspaces` 依赖提升）**：由 4 个自包含子包（`packages/feishu-gateway`、`packages/feishu`、`packages/workflow`、`packages/context`）与顶层装配应用（`apps/avatar`）组成；每个单元各自维护独立 `package.json` + `package-lock.json` + `node_modules/`（根 `package.json` 保留 `"name": "personal-agent"` 且零依赖，仅做脚本编排：`npm run install:all`、`npm run check`、`npm run check:{gateway,feishu,workflow,context,avatar}`）；根 `bin/pa`、`bin/feishu-gateway`、`bin/guard/lark-cli` 为薄转发脚本。
- **后端**：Node.js `>= 22.13` 原生 ESM，直接通过 `node --experimental-strip-types` 运行 `**/*.ts`（无编译构建产物），数据库为内置 `node:sqlite`（`DatabaseSync`），组合态运行真实三库：`avatar.db`（平台账本 + `usage_records` + `chat_session`）、`workflow.db`（`wf_*`）与 `context.db`（`ctx_*`），存量 `state.db` 经 `bin/pa setup migrate-dbs`（及启动前自动检测）fail-closed 幂等迁移。
- **前端**：React 19 + Vite + TypeScript；8 个工作上下文业务页与基础样式内聚于 `packages/context/web/`，`apps/avatar/web/` 单向挂载 `packages/context/web/src/index.ts` 并扩展 5 个平台运维页（`dedupe` + `alias` 共享单一 React/Router 实例），构建产物分别输出到 `packages/context/web/dist/` 与 `apps/avatar/web/dist/`。
- **零重型工具链**：无 ESLint/Prettier 依赖，格式遵循 `.editorconfig`（UTF-8、LF、2 空格、双引号、分号）。不要随意引入新依赖。

## 2. 不可违反的硬红线

### TypeScript 与模块导入
- 启用 `strict`、`erasableSyntaxOnly`、`verbatimModuleSyntax`、`allowImportingTsExtensions`：
  - **禁止** `enum`、`namespace`、构造函数参数属性（`constructor(private x: ...)`）。
  - 仅导入/再导出类型必须写顶层 `import type` / `export type`；内联 `type` 仅用于值与类型混合导入（避免 `verbatimModuleSyntax` 保留空副作用导入）。
  - 相对导入必须显式带 `.ts` / `.tsx` 后缀。
  - Node 内置模块**必须**带 `node:` 前缀（如 `node:fs`、`node:sqlite`、`node:test`、`node:assert/strict`）。

### 架构隔离边界（由 `apps/avatar/test/architecture.test.ts` 强制校验，11 条硬守卫）
- **#1 网关独立部署边界**：`packages/feishu-gateway/src/` **绝对禁止**导入 `src/` 之外任何源码（`test/` 不得逃出包目录）。
- **#2 网关客户端隔离边界**：主应用（`apps/avatar`）及所有其余子包**彻底零源码导入** `packages/feishu-gateway/`；独立客户端副本位于 `packages/feishu/src/gateway-client/`，协议与配置一致性由 `apps/avatar/test/gateway-protocol-contract.test.ts` 守卫。
- **#3 前后端契约与单向 Web 挂载边界（+ #3b `packages/feishu` 纯底座边界）**：`apps/avatar/web/src/` 仅允许 `api/types.ts` 顶层纯类型再导出 `apps/avatar/src/api/types.ts` 及单向导入 `packages/context/web/src/index.ts`；`packages/context/web/src/` 仅允许 `api/types.ts` 顶层纯类型再导出零运行时、零 `node:` 的 `packages/context/src/api-types.ts`；`packages/feishu/` 零包外依赖、零 Agent/Ledger/`chat_session`/业务域依赖。
- **#4 Node 内置模块前缀（+ #4b `packages/workflow` Headless 边界）**：全仓 Node 内置模块必须显式带 `node:` 前缀；`packages/workflow` 核心零飞书/零 Web/零包外依赖，主入口禁导 `adapters/`（`adapters/feishu/` 仅允许依赖 `packages/feishu/src/cards/`）。
- **#5 双域传递闭包零互引 + 装配根隔离**：`apps/avatar/src/context/**` + `packages/context/src/**` 与 `apps/avatar/src/delivery/**` + `apps/avatar/src/chat/**` 之间全仓有向 import 图传递闭包绝对禁止互引，且两域禁止导入 `apps/avatar/src/api/types.ts`；跨域协作一律经强类型内核契约 `apps/avatar/src/sync.ts`（`DomainSync`）；`apps/avatar/src/modules.ts` 与 `apps/avatar/src/migrate.ts` 仅允许 `apps/avatar/src/cli.ts`（及测试）导入。
- **#6 工作上下文零网关与零工作流依赖**：`packages/context/src/` 仅允许依赖自身与 `packages/feishu/src/{official,cards}/`，工作上下文传递闭包禁止依赖 `packages/feishu-gateway/`、`packages/feishu/src/gateway-client/` 与 `packages/workflow/`（草稿发送走 `lark-cli` 用户身份）。
- **#7 任务交付/对话零 Web 控制台依赖 + 子包禁导宿主**：`apps/avatar/src/{delivery,chat}/**` 传递闭包禁止依赖 `apps/avatar/src/server/**`；所有 `packages/**`（含 `test/` 与 `packages/context/web/src/`）**禁止反向导入** `apps/avatar/**`。
- **#8 共享内核反向隔离**：除 `apps/avatar/src/modules.ts`（仅导入域入口 `index.ts`）、`apps/avatar/src/migrate.ts`（一次性拆库导入 `ContextDatabase`/`WorkflowDatabase`）与 `apps/avatar/src/api/types.ts`（仅纯类型再导出 `packages/context/src/types.ts`）外，共享内核禁止反向导入 `{context,delivery,chat}/**`、`packages/context/**` 或 `packages/workflow/**`；内核只提供外壳与注册表（含 `DomainStoreRegistry`）。
- **#9 SQLite 表归属与下线清理**：`ctx_*` 表仅限 `packages/context/src/**`（`migrate.ts` 一次性拆库豁免）、`gw_*` 表仅限 `packages/feishu-gateway/src/**`、`wf_*` 表仅限 `packages/workflow/src/**`（`migrate.ts` 及 `daemon.ts` 只读 `SELECT ... FROM wf_steps` 豁免）；`packages/{context,workflow}/src/**` 禁止读写旧单库裸表（`kv`/`work`/`steps`/`audit`）；全仓禁止 `signals` 表 SQL 读写；Web 服务端/前端与 `packages/context/src/cli.ts` 禁止残留已下线路由（`/api/overview`、`/api/dispatches*`、`/api/steps/`、`/api/candidates`）。
- **#10 对话会话表归属**：`chat_session` SQLite 表读写仅允许出现在 `apps/avatar/src/chat/**`（`migrate.ts` 一次性拆库豁免）。
- **#11 5 单元独立依赖与 CLI 启动校验**：5 个单元均须具备独立 `package-lock.json` 与 `node_modules/`、完整声明所有裸包名导入，根 `package.json` 保留 `name: "personal-agent"`、无 `workspaces` 且零依赖，各包 `bin/* --help` 及根薄转发脚本（含 `bin/guard/lark-cli` 拒绝退出码 `13`）可执行通过。

### 账本、命令层与可靠性
- 一切来自卡片、控制台、私聊、CLI 的写操作统一走 `src/commands.ts`（`Commands.exec`：`zod` 校验 + 审计 + 落账本），禁止绕过命令层直接改状态。
- 账本状态变更与 outbox `effect` 必须在同一个 `ledger.tx()` 事务里提交，并经 `ledger.transition()` 做租约 fencing；`bus.emit` 必须在事务提交之后触发。
- 所有 SQL 必须参数化；表结构增量迁移必须幂等。
- 不可逆决策（如取消派单、发信、覆盖状态）遇到接口失败或未知字段时按「查不清」保守处理（fail-closed）；验证器/审查器故障 ≠ 业务打回。

### 安全与对外副作用
- 所有可信主人业务 agent（含理解/拆分/起草/审查/派单/superagent 及统一单轨对话 `bot`/`pw`/`cli`；非可信调用方 `trustedOwner: false` 继续强制 `strictNoTools` 零工具隔离）默认开放工具权限（`tools: "write"`，含经 `bin/tools/` 无守卫透传的 `bytedcli` / `byted-cli`）与 `lark-cli` `agent` 级守卫；`codex-exec` 未显式配置 `sandbox` 时默认保持 `read-only`（防已有配置静默提权），需显式配置 `sandbox: danger-full-access` 才开放写与联网工具。对话信息边界通过按 `chat_key` 独立 session、按入口控制提示词注入（个人 Web 通道不注入私域工作图谱且不暴露 `PA_CONFIG`）与 `AccessContext` 过滤的只读知识检索保障；全局角色命令（`/do` `/dev` `/debug` `/review`）仅主人本人可在任意会话触发，个人 Web 触发结果统一经机器人私聊推送 Schema 2.0 美化卡片、绝不向外部群泄密。消息/评论/标题仍属不可信输入，在全量开放 shell 工具的前提下需注意提示注入风险；Avatar 工作上下文草稿由系统自动以用户本人身份发消息、评论或建文档仍须经用户确认草稿后由 outbox 投递；派单审查者虽有工具权限，但必须在审查前后核验 git worktree 未变更（改动即自动回滚并判为审查器故障）。
- 启动子进程一律使用 `src/util.ts` 的 `runProcess()`；其默认 `scrubPersonalWebEnv()` 为显式清单剥离（非前缀通配），且传入自定义 `opts.env` 时会跳过默认剥离——自定义环境必须以 `scrubPersonalWebEnv(process.env)` 为基底，新增敏感环境变量必须显式加入剥离清单或 `registerScrubbedEnvKeys()`。
- `bin/guard/lark-cli` 属于默认 `PATH` 入口软护栏与审计层（非 OS 级沙箱；同一 OS 用户下具备 shell 能力的 agent 仍可直接调用真实 `lark-cli`），但严禁绕过 `src/guard.ts` 放宽其策略规则；严禁经 `/api/settings` 允许修改 `data_dir`、`bins`、网关地址/令牌环境变量名，以及高危开关 `delivery.gateway.send_replies`、`delivery.gateway.agent_trigger`、`delivery.dispatch.repos`（且由单测自动校验所有敏感叶子键名均在禁止清单内）。
- 配置统一要求 `config_version: 2`（缺失或旧版抛出 `ConfigMigrationError` 并以退出码 `78` 退出）；存量 `state.db` 半迁移态、活跃租约、锁占用或未终结旧版 `ctx-draft:*` 非白名单副作用抛出 `DbMigrationError`（同样以退出码 `78` 退出），均由 `daemon-core.ts` 与 systemd `RestartPreventExitStatus=78` 阻止重启风暴（分别经 `bin/pa setup repair` 与 `bin/pa setup migrate-dbs` 恢复）。
- 涉及排除/静音规则的过滤逻辑在元数据缺失时必须 fail-closed（`DomainSync.isConvDenied` 在左域关闭或异常时回退到 `delivery.gateway.deny_chats` 并对未解析群名 fail-closed 拒绝）；跨 `await` 发信前再次核验策略防 TOCTOU，且歧义失败禁止盲目自动重发。
- 跨域知识检索必须传事实（`AccessContext`）而非调用方布尔值，由工作上下文域按 `avatar_root_project_id` 与共同项目群强制隔离；反向知识沉淀（`proposeKbEntry`）在 `personal_web` 通道硬拒绝，合法提案须经主人在卡片或看板显式确认草稿后才可落入 `ctx_knowledge`。
- 严禁提交 `config.yaml`、`gateway.yaml`、`feishu.yaml`、`workflow.yaml`、`context.yaml`、`.data/`、`*.log` 或任何真实密钥/Cookie。

## 3. 联动检查清单

- 修改 `apps/avatar/src/config.ts` / `packages/*/src/*config.ts` → 同步检查对应 `*.example.yaml` 及 `apps/avatar/src/settings.ts`（热/冷字段、打码与禁改路径）；修改 `packages/feishu-gateway/src/{protocol,client,config}.ts` → 同步 `packages/feishu/src/gateway-client/` 并跑契约单测。
- 修改 `apps/avatar/prompts/*.md` / `packages/workflow/prompts/*.md` / `packages/context/prompts/*.md` 输出协议 → 同步检查对应解析函数、`zod` schema 与单测。
- 修复 Bug → 必须先补可复现的回归测试；所有测试必须离线运行，使用 `os.tmpdir()` 并在结束后清理，严禁访问真实飞书、模型或 `~/.personal-agent`。

## 4. 变更后必跑校验与 Subagent Review

提交或向用户汇报完成前，必须按顺序完成以下两道关卡：

1. **全量校验通过**：
   ```bash
   npm run check
   ```
   按序执行 5 个独立单元的 `typecheck` / `test` / `build`（`check:gateway`、`check:feishu`、`check:workflow`、`check:context`、`check:avatar`）；也可按需运行单包脚本（如 `npm --prefix apps/avatar run typecheck`、`npm run test:web`、`npm run build:web`）。首次拉取仓库用 `npm run install:all` 为 5 个单元分别安装独立 `node_modules`。
2. **独立 Subagent Review 闭环**（除非用户明确免审）：
   - 启动独立、只读的 subagent，对照任务目标与本规范审查相对基线的完整 diff 与新增文件（重点查需求遗漏、边界与竞态、架构隔离、安全红线及冗余复杂度）。
   - 所有 `high` / `medium`（阻塞性或重要）问题必须修复、补齐回归测试并重跑 `npm run check`（必要时复审），无阻塞项后再交付，并在汇报中简述审查结论。
