# Avatar

飞书个人 superagent，采用**「工作上下文（Working Context）」与「任务交付（Task Delivery）」双域解耦架构**：

- **工作上下文域（`src/context/`）**：定时经 `lark-cli` 从飞书消息、Meego、妙记、日历、飞书任务和文档评论里拉取消费，维护项目、事项、知识库、动态、人与冲突；通过**主动服务**（晨间卡、收尾卡、实时提醒、草稿确认）与**本机 Web 看板**（今天 · 项目 · 事项 · 知识 · 动态 · 人 · 草稿）帮你理清优先级，起草回复 / 跟进 / Meego 评论 / 周报，**你确认后才以你本人身份发出**。
- **任务交付域（`src/delivery/`）**：独占**飞书个人 Web 网关**（群/私聊 `@自己` 零工具实时问答）与**机器人私聊**（`/do` / `/list` / 自由问答），把需要动手的代码任务交给 Claude Code / Codex / Gemini 等 harness 执行（经 [acpx](https://github.com/openclaw/acpx)），经确定性校验与交叉审查后，在**自包含飞书交互卡片**（严格 ≤ 20 KB）与自动私聊发送的完整 **`.patch` 补丁文件**里一键完成审阅、建 PR / MR 或本地快进合并。
- **灵活三模式**：支持**仅开工作上下文**（`context.enabled: true, delivery.enabled: false`，注意该模式下设计上不提供飞书自由对话入口，保留主动卡片按钮回调）、**仅开任务交付**（`context.enabled: false, delivery.enabled: true`，零 `ctx_*` 表创建），或**双域全开**（经强类型 `DomainSync` 双向协同：跨项目隔离知识检索 / 共同项目群共享、强幂等看板委托与单调 `rev` PR 回显、主人卡片确认的知识沉淀）。

![Avatar 架构图](docs/assets/avatar-target-architecture.png)

设计文档：[多包拆分方案](docs/多包拆分方案.md) · [产品化架构](docs/产品化架构.md) · [工作上下文](docs/工作上下文.md) · [总体方案](docs/方案.md) · [可靠性设计](docs/可靠性设计.md) · [开发规范](docs/开发规范.md)（AI Agent 速查见 [AGENTS.md](AGENTS.md)）。

## 快速开始

### 方式一：交互式引导一键启动（推荐）

```bash
# 1. 依赖（Node ≥ 22.13，飞书交互卡片需 lark-cli ≥ 1.0.100；acpx 仅使用 acpx 类 harness 时需要）
npm i -g @larksuite/cli acpx
npm run install:all

# 2. 逐一引导选择运行模式（完整 / 仅工作上下文 / 仅任务交付 / 仅确定性采集）、飞书登录、可选个人 Web 网关并启动
bin/pa setup

# 从旧版（v1）config.yaml 升级到 config_version: 2（保注释原子迁移）：
bin/pa setup repair

# 将存量单库 state.db 幂等拆分为 avatar.db / workflow.db / context.db（启动时也会自动 fail-closed 检查）：
bin/pa setup migrate-dbs [--export-card-keys] [--json]

# 日常一键联动启停（若启用了本机个人 Web 网关，会一并启停 feishu-gateway）
bin/pa up
bin/pa down
```

### 方式二：分步手动配置

```bash
# 1. 依赖（Node ≥ 22.13，飞书交互卡片需 lark-cli ≥ 1.0.100）
npm i -g @larksuite/cli acpx
npx skills add larksuite/cli -y -g     # 可选：给各 harness 装飞书官方 skills

# 2. 飞书应用与登录（按提示在浏览器完成）
lark-cli config init --new
#   开发者后台：开启“刷新 user_access_token”；“事件与回调 → 长连接”开启
#   im.message.receive_v1（启用任务交付时）、drive.notice.comment_add_v1、
#   minutes.minute.generated_v1、card.action.trigger，然后发布版本
lark-cli auth login --recommend

# 3. 本项目
npm run install:all
npm run build:web                              # 构建本机 Web 控制台
cp apps/avatar/config.example.yaml config.yaml # 配置含 config_version: 2；按需改 harness、仓库、交付平台与模式开关
bin/pa doctor                          # 逐项体检（缺项与旧版配置均附修复指引）
bin/pa init                            # 记录主人 open_id 并按需初始化知识库空间
bin/pa publish-doc docs/方案.md --parent 项目   # 把方案发布成飞书文档

# 4. 先试一轮工作上下文（会把消息内容发给 context.harness 对应的模型，见 docs/工作上下文.md）
bin/pa context run && bin/pa context today

# 5. 常驻运行 & 打开控制台
bin/pa run                             # 默认后台常驻（单实例锁 + 崩溃自动重启；配置需迁移时退出码 78 不重启风暴）；前台加 -v，停止用 bin/pa stop
bin/pa console                         # 打印带令牌的控制台登录链接（默认 http://<局域网IP>:7878）

# 6. 可选：个人 Web 实时通道（群/私聊 @自己 秒级代答），需单独部署 feishu-gateway
#    步骤见 docs/工作上下文.md「个人 Web 实时通道」
```

控制台默认监听 `0.0.0.0:7878`，同局域网浏览器可直接打开打印的 `http://<局域网IP>:7878/login?token=...`；如需仅限本机访问，可将 `server.host` 设为 `127.0.0.1` 并经 SSH / VS Code 端口转发访问（`ssh -L 7878:127.0.0.1:7878 <开发机>`）。

## 日常使用

| 你做什么 | 发生什么 |
|---|---|
| 什么都不做（工作上下文） | 按分时段调度定时经 `lark-cli` 采集（默认活跃时段 `10:00–23:30` 每 10 分钟、非活跃时段每小时）Meego / 消息 / 妙记 / 日历 / 飞书任务 / 文档评论并理解（每条结论带原文证据）；工作日 8:30 发**晨间卡**、18:30 发**收尾卡**；新紧急请求或风险**实时提醒**；周五起草周报 |
| 在卡片或 Web 看板处理事项 | 「完成 / 稍后 / 不对 / 不重要」；「不对」沉淀为校准样例；冲突选定后沉淀为项目决策知识；草稿卡片或看板确认后以你本人身份发出（知识沉淀草稿 `kb_entry` 确认后直接落入知识库，不外发消息） |
| 看板一键「交给 Agent」 | 双域全开时，事项详情点击「交给 Agent」以 `ctx:<item_id>` 强幂等委托给任务交付域；进度、PR 链接与动态经单调 `rev` 自动回显到事项详情的「Agent 委托记录」 |
| 飞书发起与验收派单 | 私聊机器人 `/do` 弹出派单表单卡片（`/list` 查看全局派单，CLI 可用 `pa delivery ls/diff/log`）。同一派单只有一张自包含**飞书交互卡片**（≤ 20 KB），完成后先跑仓库 `verify` 命令再交叉审查，终态自动把完整 `.patch` 与超长报告作为文件消息发到你私聊；一键「发送完整 Diff」「创建 PR」（GitHub / GitLab / 公司 Codebase）、「快进合并到本地分支」、「带意见返工」、「换执行者重试」或「放弃」（保留期内可恢复） |
| 群/私聊本人开头 `@自己`（可选 Gateway） | 经独立 `feishu-gateway` 秒级触发零工具隔离问答，按当前会话所属项目执行跨项目知识库隔离（共同项目群共享）与 fail-closed 静音/排除核验，末尾附带代答免责提示 |
| 进程崩溃或重启 | 所有工作、派单与飞书写意图均落本地 SQLite 账本，租约过期或持有者进程已死即被接管并从 git 检查点续跑；重启后工作上下文自动向交付域对账补齐委托状态 |
| 平台运维与设置 | Web 控制台「平台运维」查看定时作业、健康队列（一键重试/忽略）、花费预算、结构化体检与可视化设置（保留 YAML 注释；高危开关只读保护） |

## 命令

```
pa setup [--no-start] [-y|--yes]       交互式引导三模式配置、飞书登录、可选个人 Web 网关并启动
pa setup repair                        将旧版 v1 config.yaml 原子迁移至 config_version: 2（保留注释）
pa setup migrate-dbs [--json]          将存量 state.db 幂等拆分为三库（avatar.db / workflow.db / context.db；半迁移态退出 78）
pa up | down [--gateway-config <f>]    一键联动后台启停（启用本机个人 Web 网关时同步启停 feishu-gateway）
pa doctor | init | run [-v] | stop | dispatch | status
pa context run | today | digest [morning|evening] [--print] | split <项目>
                                       工作上下文：采集理解 / 看今天 / 发晨间或收尾卡 / 拆子项目
pa delivery ls [--state active|review|done|all] | diff <id> [--stat] | log <id> [--step <name>] [--tail <n>]
                                       任务交付全局视图、终端完整 diff 审阅与步骤日志查看
pa delivery web-setup [选项]           自动配置个人 Web 网关并同步只读令牌到 <data_dir>/gateway.env（0600）
pa delivery web-status [--verify]      查询独立飞书个人 Web 网关状态
pa delivery web-unbind                 解除当前工作区与个人 Web 账号的绑定并重置本地网关游标
pa delivery web-logout                 清理旧版进程内个人 Web 残留在数据目录的会话凭据
feishu-gateway init | login [--force-switch-account] | run [-v] | stop | status [--verify] [--json] | logout | tokens
                                       独立飞书个人 Web 常驻网关（单独进程 / OS 用户 / 容器部署）
pa console [--rotate]                  打印控制台登录链接（--rotate 作废旧令牌）
pa command <名称> [JSON 参数]          通过统一命令层执行操作（与卡片/控制台按钮一致）
pa job <名称> | ask <文字> | publish-doc <file.md> [--title] [--parent 节点名]
pa guard-check <none|readonly|agent> -- <lark-cli 参数…>
```

## 代码结构（无 `workspaces` 提升的 Monorepo 多包布局）

每个子包与 `apps/avatar` 均持有独立 `package.json` + `package-lock.json` + CLI（`--json` + 本地 HTTP/Socket），可按需独立运行或 `git subtree split` 迁出：

```
package.json                  根编排脚本（name: personal-agent，零依赖，无 workspaces）
bin/                          根薄转发脚本：pa → apps/avatar/bin/pa · feishu-gateway · guard/lark-cli
packages/
  feishu-gateway/             独立部署的飞书个人 Web 常驻网关（gw_* 表，零包外源码依赖）
  feishu/                     纯飞书通道与 Schema 2.0 卡片底座（official / cards / gateway-client / feishu-cli）
  workflow/                   Headless 通道无关任务交付工作流引擎（workflow.db: wf_*，可选 adapters/feishu/）
  context/                    工作上下文引擎（context.db: ctx_*）+ 内聚 8 页 Web 看板（packages/context/web/）
apps/avatar/                  顶层组合装配应用（avatar.db: work/steps/audit/kv/usage_records/chat_session）
  src/
    cli.ts                    命令入口（modules.ts 与 migrate.ts 的唯一运行期导入方）
    modules.ts                装配根：注册共享平台模块 + context 与 delivery 两对等域
    migrate.ts                state.db → 三库四态 fail-closed 幂等拆库迁移器（异常退出码 78）
    chat/                     统一单轨对话与 chat_session 表（bot / chat-sessions / chat-cards / chat-card-binding）
    context/ · delivery/      两域宿主薄适配器（真实挂载 context.db 与 workflow.db）
    app.ts / runtime.ts / ledger.ts / engine.ts / effects.ts / commands.ts / sync.ts / usage.ts / harness.ts / server/ / cards/ / api/
  web/                        宿主 React 19 + Vite SPA 壳（单向挂载 packages/context/web + 5 个平台运维页）
  prompts/ · deploy/ · test/  提示词、systemd 单元（RestartPreventExitStatus=78）与跨包集成/架构测试（11 条 AST 守卫）
.github/workflows/            CI（5 个独立 lockfile 缓存 + npm run check）、Claude 自动 review
```

## 可靠性与安全边界

- **11 条架构隔离硬红线**：由 `apps/avatar/test/architecture.test.ts` 通过 TypeScript AST 传递闭包自动守护，保证 5 单元依赖自包含、`feishu-gateway` 独立部署、主应用零导入 `feishu-gateway`、双域零互引、所有 `packages/**` 禁导 `apps/avatar/**`、共享内核零反向依赖，以及 `ctx_*`/`wf_*`/`gw_*`/`chat_session` 表严格归属各自包/目录。详见 [docs/开发规范.md](docs/开发规范.md) 与 [docs/多包拆分方案.md](docs/多包拆分方案.md)。
- **能重启就能续跑**：所有工作和飞书写操作均记在本地 SQLite 账本，租约过期或持有者进程已死即被接管并从 git 检查点继续。详见 [docs/可靠性设计.md](docs/可靠性设计.md)。
- **完成 = 达标**：派单能否通过验收（`accepted`）由验收关卡决定（确定性校验 + 结构化审查），未通过/无校验/审查器故障落 `needs_human`（需人工介入）。
- **草稿确认与知识沉淀防注入**：工作上下文草稿与来自派单/私聊的知识沉淀提案（`proposeKbEntry`）均须经主人在卡片或看板显式确认后才发出或落库；`personal_web` 通道硬禁止调用知识沉淀，且群聊 `@自己` 检索严格按 `avatar_root_project_id` 执行跨项目隔离与共同项目群共享。
- **工具权限与飞书守卫软护栏**：agent 默认在 `PATH` 下经 `bin/guard/lark-cli` 的 `agent` 级守卫调用 `lark-cli`（审计记入 `<data_dir>/logs/guard.log`），`codex-exec` 未显式配置 `sandbox: danger-full-access` 时默认保持 `read-only`；交叉审查者会在审查前后核验 git worktree 未变更。**注意**：`bin/guard/lark-cli` 是默认入口软护栏而非 OS 级沙箱，需要强隔离请使用独立 OS 用户或容器。
- **控制台鉴权与配置安全**：访问需令牌（HttpOnly Cookie 或 Bearer），写请求校验同源与 JSON；`src/settings.ts` 禁止经 API 修改 `data_dir`、`bins`、网关地址/令牌变量名及高危开关（`delivery.gateway.send_replies`、`delivery.gateway.agent_trigger`、`delivery.dispatch.repos`），并由自动化单测巡检全部敏感叶子键名。
- **个人 Web 独立常驻网关边界（可选，默认关闭）**：协议、AES-256-GCM 加密会话 Cookie 与长连接完整隔离在独立进程 `bin/feishu-gateway`（[gateway.example.yaml](packages/feishu-gateway/gateway.example.yaml)、[feishu-gateway.service](packages/feishu-gateway/deploy/feishu-gateway.service)、[Dockerfile.gateway](packages/feishu-gateway/deploy/Dockerfile.gateway)），通过 `0660` Unix Socket + 读写双令牌与 Avatar 通信；部署、令牌加载、私聊排除与账号切换细则见 [docs/工作上下文.md](docs/工作上下文.md#6-个人-web-实时通道归属任务交付域-srcdelivery可选)。

## 开发与本地演示

开发约定、模块边界与提交前清单见 [docs/开发规范.md](docs/开发规范.md) 与 [AGENTS.md](AGENTS.md)。

```bash
npm run install:all                    # 为 5 个独立单元分别安装依赖
npm run check                          # 5 包全量聚合校验（gateway / feishu / workflow / context / avatar）
npm run check:avatar                   # 仅校验 apps/avatar（前后端类型检查 + 全部测试 + 前端构建）
npm test                               # apps/avatar 后端测试（含 11 条 AST 架构边界 + 拆库迁移 + 三模式矩阵 + 端到端）
npm run typecheck                      # apps/avatar 后端类型检查
npm run build:web                      # 构建 apps/avatar 前端控制台到 apps/avatar/web/dist/
npm run test:web                       # apps/avatar 前端 Vitest 组件测试
npm run typecheck:web                  # apps/avatar 前端类型检查
npm run dev:web                        # Vite 开发服务器（代理 /api 到 127.0.0.1:7878）

# 无需飞书账号，在本地用桩数据预览完整控制台：
node --experimental-strip-types --disable-warning=ExperimentalWarning apps/avatar/web/scripts/demo-server.ts
```

### CI 与 Claude 自动 Review（`.github/workflows/`）

| Workflow | 何时运行 | 做什么 |
|---|---|---|
| `ci.yml` | 每个 PR、推送到 `main` | `npm ci && npm run check` |
| `claude-review.yml` | 非草稿 PR 创建、重新打开或转为可评审时 | Claude 按 [AGENTS.md](AGENTS.md) 与开发规范审查一次，发行内评论和中文总结；只评论、不改代码 |
| `claude.yml` | PR / Issue 评论、PR review 里写 `@claude …`（仅限对仓库有写权限的 Owner / 成员 / 协作者，机器人评论不触发） | 在 PR 上按要求修复并把提交推到 PR 分支（随后由 CI 校验）、回答问题或重新 review；在 Issue 上推到新的 `claude/issue-…` 分支，开 PR 后才跑 CI |

## 联调注意

框架用桩程序验证过全部编排与前后端链路；接真实飞书 / 代码平台时请核对 [docs/产品化架构.md](docs/产品化架构.md) 第 6 节的联调清单（`card.action.trigger` 回调、`im messages patch`、`file.send` 附件发送，以及 `bytedcli codebase mr create` 返回字段）。
