import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, test } from "node:test";
import { loadConfig, ROOT } from "../src/config.ts";
import { extractMeegoRefsFromText, extractSingleMeegoRef, localTimeZone, parseTime } from "../../../packages/context/src/index.ts";
import { ContextService } from "../src/context/index.ts";
import { createApp } from "../src/modules.ts";

const STUBS = path.join(ROOT, "test/stubs");
const DAY = 86_400_000;

function makeSandbox(ownerTimezone = "Asia/Shanghai") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pa-ctx-acc-"));
  const ctxDir = path.join(dir, "ctx");
  fs.mkdirSync(ctxDir, { recursive: true });
  const cfgPath = path.join(dir, "config.yaml");
  fs.writeFileSync(
    cfgPath,
    JSON.stringify({
      config_version: 2,
      data_dir: path.join(dir, "data"),
      owner: { open_id: "ou_owner", timezone: ownerTimezone },
      bins: {
        lark: path.join(STUBS, "ctx-lark"),
        acpx: path.join(STUBS, "acpx"),
        bytedcli: path.join(STUBS, "ctx-bytedcli"),
      },
      harnesses: {
        cx: { type: "codex-exec", cmd: path.join(STUBS, "ctx-codex"), sandbox: "danger-full-access" },
      },
      roles: { brain: "cx", worker: "cx", reviewer: "cx" },
      context: {
        enabled: true,
        harness: "cx",
        understand: true,
        proactive: { nudge: false, autonomy: { auto_close: true, mute_legacy: true, create_own_todo: false } },
      },
    }),
  );
  const app = createApp(loadConfig(cfgPath));
  const svc = new ContextService(app);
  const writeFx = (name: string, val: unknown) =>
    fs.writeFileSync(path.join(ctxDir, name), typeof val === "string" ? val : JSON.stringify(val));
  const calls = (): { role: string; argv: string[] }[] => {
    const f = path.join(ctxDir, "calls.log");
    return fs.existsSync(f) ? fs.readFileSync(f, "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : [];
  };
  return { dir, ctxDir, app, svc, writeFx, calls };
}

describe("工作上下文状态与统计准确性回归", () => {
  let prevCtxDir: string | undefined;
  before(() => {
    prevCtxDir = process.env.CTX_DIR;
  });
  after(() => {
    if (prevCtxDir === undefined) delete process.env.CTX_DIR;
    else process.env.CTX_DIR = prevCtxDir;
  });

  test("parseTime：纯日期 endOfDay 解析为当天 23:59:59.999，占位日期仍为 0", () => {
    assert.equal(parseTime("1970-01-01", "Asia/Shanghai", { endOfDay: true }), 0);
    const start = parseTime("2026-12-04", "Asia/Shanghai");
    const end = parseTime("2026-12-04", "Asia/Shanghai", { endOfDay: true });
    assert.equal(start, Date.parse("2026-12-04T00:00:00.000+08:00"));
    assert.equal(end, Date.parse("2026-12-04T23:59:59.999+08:00"));
    // 带具体时刻的字符串不受 endOfDay 影响
    assert.equal(parseTime("2026-12-04 11:30", "Asia/Shanghai", { endOfDay: true }), Date.parse("2026-12-04T11:30:00.000+08:00"));
  });

  test("pullIm：无时区 create_time 按宿主机本地时区解析（与 owner.timezone 不同时仍准确）；botAllowed 有名机器人不按正文误放行", async () => {
    // 强制 owner.timezone 与宿主机本地时区不同，确保退回旧逻辑在任何时区宿主机上都会失败
    const hostTz = localTimeZone();
    const diffOwnerTz = hostTz === "Asia/Shanghai" ? "America/Los_Angeles" : "Asia/Shanghai";
    const sb = makeSandbox(diffOwnerTz);
    process.env.CTX_DIR = sb.ctxDir;
    try {
      const now = Date.now();
      const fmtLocal = (ms: number) => {
        const parts = new Intl.DateTimeFormat("en-US", {
          timeZone: hostTz,
          year: "numeric",
          month: "2-digit",
          day: "2-digit",
          hour: "2-digit",
          minute: "2-digit",
          hourCycle: "h23",
        })
          .formatToParts(new Date(ms))
          .reduce<Record<string, string>>((a, p) => (p.type === "literal" ? a : { ...a, [p.type]: p.value }), {});
        return `${parts.year}-${parts.month}-${parts.day} ${parts.hour}:${parts.minute}`;
      };
      const expectedMin = Math.floor((now - 5 * 60_000) / 60_000) * 60_000;
      const naiveLocal = fmtLocal(expectedMin);
      assert.notEqual(parseTime(naiveLocal, diffOwnerTz), expectedMin, "测试前提：owner.timezone 与宿主机时区偏移必须不同");

      sb.writeFx("lark.json", {
        at_me: [],
        mine: [],
        p2p: [
          {
            message_id: "om_tz",
            chat_id: "oc_p2p_1",
            chat_type: "p2p",
            msg_type: "text",
            create_time: naiveLocal,
            sender: { id: "ou_peer", name: "同事甲", sender_type: "user" },
            content: "看下这个问题",
          },
          {
            message_id: "om_fake_bot",
            chat_id: "oc_bot_echo",
            chat_type: "p2p",
            msg_type: "text",
            create_time: naiveLocal,
            sender: { id: "cli_echo", name: "转发小助手", sender_type: "app" },
            content: "转述 Meego #7402938162 和 Bits 流水线提醒",
          },
          {
            message_id: "om_real_bot",
            chat_id: "oc_bot_meego",
            chat_type: "p2p",
            msg_type: "text",
            create_time: naiveLocal,
            sender: { id: "cli_meego", name: "Meego 项目管理", sender_type: "app" },
            content: "缺陷通知 #7404187790",
          },
          {
            message_id: "om_nameless_bot",
            chat_id: "oc_bot_noname",
            chat_type: "p2p",
            msg_type: "text",
            create_time: naiveLocal,
            sender: { id: "cli_noname", name: "", sender_type: "app" },
            content: "Meego 通知：请确认",
          },
        ],
        chats: {},
      });

      const rep = await sb.svc.connectors.pullIm();
      assert.equal(rep.dropped, 1, "非白名单具名机器人即使正文含 Meego/Bits 也必须丢弃");
      const o = sb.svc.store.obs("im:om_tz")!;
      assert.equal(o.time, expectedMin, "无时区 create_time 必须与宿主机本地时区一致");
      assert.equal(sb.svc.store.obs("im:om_fake_bot"), undefined);
      assert.ok(sb.svc.store.obs("im:om_real_bot"));
      assert.ok(sb.svc.store.obs("im:om_nameless_bot"), "缺失机器人名称时仍允许按正文兜底匹配");
    } finally {
      sb.app.store.db.close();
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  test("pullMeego：仅拉 in_progress、过滤匿名子任务/空标题（含空 sub_task_info {} 与同 state_8 父节点覆盖）、当天截止不逾期、已修复按 QA 角色 fail-closed", async () => {
    const sb = makeSandbox();
    process.env.CTX_DIR = sb.ctxDir;
    sb.svc.app.store.set("ctx.owner_name", "李迎忠");
    try {
      const todayYmd = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Shanghai" }).format(new Date());
      sb.svc.store.upsertItem({
        strong_key: "meego:7404672001:",
        title: "E2B 线上 503",
        kind: "todo",
        source: "meego",
        status: "open",
        meta: { work_item_id: "7404672001", project_key: "aiplatform" },
      });
      const { item: lockedBug } = sb.svc.store.upsertItem({
        strong_key: "meego:7404672002:",
        title: "用户锁定缺陷",
        kind: "todo",
        source: "meego",
        status: "open",
        meta: { work_item_id: "7404672002", project_key: "aiplatform" },
      });
      sb.svc.store.setItemStatus(lockedBug.id, "open", { lock: true });
      sb.svc.store.upsertItem({
        strong_key: "meego:7404672003:",
        title: "纯QA待验证缺陷",
        kind: "todo",
        source: "meego",
        status: "open",
        meta: { work_item_id: "7404672003", project_key: "aiplatform" },
      });
      sb.svc.store.upsertItem({
        strong_key: "meego:7404672004:",
        title: "已关闭缺陷",
        kind: "todo",
        source: "meego",
        status: "open",
        meta: { work_item_id: "7404672004", project_key: "aiplatform" },
      });

      sb.writeFx("meego.json", {
        list: [
          // 正式父节点（带空 sub_task_info: {} 仍必须识别为父节点）
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7402938162, work_item_name: "【MA】E2B优化项", work_item_type_key: "story" },
            node_info: { node_name: "平台后端", node_state_key: "node_state_8_7402938162" },
            sub_task_info: {},
            schedule: { start_time: todayYmd, end_time: todayYmd },
          },
          // 空标题匿名子任务 → 应跳过
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7402938162, work_item_name: "", work_item_type_key: "story" },
            node_info: { node_name: "", node_state_key: "state_8" },
            sub_task_info: { id: 7403388074, name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          // 带非空 node_name 但与父节点同 state_8 的匿名子任务 → 真正命中 parentNodeStates.has(...) 被跳过
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7402938162, work_item_name: "【MA】E2B优化项", work_item_type_key: "story" },
            node_info: { node_name: "平台后端", node_state_key: "state_8" },
            sub_task_info: { id: 7404057171, name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          // 有明确名称的子任务 → 独立 strong_key 保留
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7402938162, work_item_name: "【MA】E2B优化项", work_item_type_key: "story" },
            node_info: { node_name: "", node_state_key: "state_8" },
            sub_task_info: { id: 7404057172, name: "补齐单测" },
            schedule: { start_time: "", end_time: "" },
          },
          // 缺陷（无节点名）→ 标题不带尾随 "｜"
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404187790, work_item_name: "error_message 未截断", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key_name: "待办", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          // 已修复缺陷（经办人=李迎忠）→ 核验通过并自动关闭
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404672001, work_item_name: "E2B 线上 503", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key: "RESOLVED", start_state_key_name: "已修复", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          // 已修复但被用户锁定 → 保持 open
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404672002, work_item_name: "用户锁定缺陷", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key_name: "已修复", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          // 已修复且主人仅为 QA → fail-closed 保持 open
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404672003, work_item_name: "纯QA待验证缺陷", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key_name: "已修复", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          // 终态已关闭 → 无需 workitem get 直接关闭
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404672004, work_item_name: "已关闭缺陷", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key: "CLOSED", start_state_key_name: "关闭", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
        ],
        work_items: {
          "7404672001": {
            work_item_attribute: {
              work_item_status: { key: "RESOLVED", name: "已修复" },
              role_members: [
                { key: "operator", name: "经办人", members: [{ name: "李迎忠" }] },
                { key: "qa", name: "QA", members: [{ name: "刘森" }] },
              ],
            },
          },
          "7404672002": {
            work_item_attribute: {
              work_item_status: { key: "RESOLVED", name: "已修复" },
              role_members: [{ key: "operator", name: "经办人", members: [{ name: "李迎忠" }] }],
            },
          },
          "7404672003": {
            work_item_attribute: {
              work_item_status: { key: "RESOLVED", name: "已修复" },
              role_members: [
                { key: "operator", name: "经办人", members: [{ name: "王皓南" }] },
                { key: "role_b1d487", name: "QA", members: [{ name: "李迎忠" }] },
              ],
            },
          },
        },
      });

      const rep = await sb.svc.connectors.pullMeego();
      assert.equal(rep.count, 4);
      const todoCall = sb.calls().find((c) => c.role === "bytedcli" && c.argv[1] === "todo")!;
      assert.equal(todoCall.argv[todoCall.argv.indexOf("--todo-scope") + 1], "in_progress");

      const openMeego = sb.svc.store.items({ status: ["open"], source: "meego" });
      const titles = openMeego.map((i) => i.title).sort();
      assert.deepEqual(titles, ["error_message 未截断", "【MA】E2B优化项｜平台后端", "【MA】E2B优化项｜补齐单测", "用户锁定缺陷", "纯QA待验证缺陷"]);

      const story = openMeego.find((i) => i.title === "【MA】E2B优化项｜平台后端")!;
      assert.equal(story.priority, "medium", "今天到期的纯日期排期不应在当天被判逾期升 high");
      const view = sb.svc.views.itemView(story);
      assert.ok(view.why.includes("今天到期"), view.why.join(","));
      assert.ok(!view.why.includes("已逾期"));

      assert.equal(sb.svc.store.itemByKey("meego:7404672001:")!.status, "done");
      assert.match(sb.svc.store.itemByKey("meego:7404672001:")!.close_reason, /已修复/);
      assert.equal(sb.svc.store.itemByKey("meego:7404672002:")!.status, "open", "user_locked 的 Meego 事项不得被自动关闭");
      assert.equal(sb.svc.store.itemByKey("meego:7404672003:")!.status, "open", "主人仅为 QA 时已修复 Meego 事项不得被自动关闭");
      assert.equal(sb.svc.store.itemByKey("meego:7404672004:")!.status, "done");
    } finally {
      sb.app.store.db.close();
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  test("meego() & pullMeego()：structuredContent: null 回退 content JSON；isError 与畸形响应 fail-closed 不误关存量待办", async () => {
    const sb = makeSandbox();
    process.env.CTX_DIR = sb.ctxDir;
    try {
      sb.svc.store.upsertItem({
        strong_key: "meego:7409999001:",
        title: "存量待办",
        kind: "todo",
        source: "meego",
        status: "open",
        meta: { work_item_id: "7409999001", project_key: "aiplatform" },
      });

      // 1) structuredContent: null 时应回退解析 content[0].text
      sb.writeFx("meego.json", {
        raw_todo: {
          status: "success",
          data: {
            result: {
              structuredContent: null,
              content: [{
                type: "text",
                text: JSON.stringify({
                  total: 1,
                  list: [{
                    project_key: "aiplatform",
                    project_name: "ML企业服务",
                    work_item_info: { work_item_id: 7409999001, work_item_name: "存量待办", work_item_type_key: "issue" },
                    node_info: { node_name: "", node_state_key: "" },
                    schedule: {},
                  }],
                }),
              }],
            },
          },
        },
      });
      assert.equal((await sb.svc.connectors.pullMeego()).count, 1);
      assert.equal(sb.svc.store.itemByKey("meego:7409999001:")!.status, "open");

      // 2) MCP isError: true → 抛错且不关闭存量待办
      sb.writeFx("meego.json", {
        raw_todo: { status: "success", data: { result: { isError: true, content: [{ type: "text", text: "rate limited" }] } } },
      });
      await assert.rejects(() => sb.svc.connectors.pullMeego(), /MCP 错误/);
      assert.equal(sb.svc.store.itemByKey("meego:7409999001:")!.status, "open");

      // 3) 缺少有效 list / total → 抛错且不关闭存量待办
      sb.writeFx("meego.json", {
        raw_todo: { status: "success", data: { result: { structuredContent: { total: 0 } } } },
      });
      await assert.rejects(() => sb.svc.connectors.pullMeego(), /list/);
      assert.equal(sb.svc.store.itemByKey("meego:7409999001:")!.status, "open");

      // 4) 非 JSON 脏 stdout（含 `{`）→ 抛出已包装错误而非裸 SyntaxError
      sb.writeFx("meego.json", { raw_todo: "warn {broken json" });
      await assert.rejects(() => sb.svc.connectors.pullMeego(), /bytedcli meego todo list 失败/);
      assert.equal(sb.svc.store.itemByKey("meego:7409999001:")!.status, "open");
    } finally {
      sb.app.store.db.close();
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  test("extractSingleMeegoRef：单 ID 命中、并列 #ID/分隔符/标题+新增 ID 均 fail-closed、英文词边界与非法 projectKey 防护", () => {
    const single = extractSingleMeegoRef(
      { title: "修复 Verifier 上传问题", meta: {} },
      [{ quote: "缺陷 #7404215156", obs: { id: "im:1", source: "im", kind: "bot", conv: "c", conv_name: "Meego", actor_id: "", actor_name: "Meego", is_me: false, time: 1, text: "https://meego.feishu.cn/aiplatform/issue/detail/7404215156", url: "", meta: {} } }],
    );
    assert.deepEqual(single, { id: "7404215156", projectKey: "aiplatform" });

    // 并列 #ID（第二个不带「缺陷」前缀）
    assert.equal(
      extractSingleMeegoRef({ title: "跟进第四轮验证", meta: {} }, [{ quote: "含缺陷 #7404215156 和 #7404454358" }]),
      undefined,
    );
    // URL + 并列 #ID
    assert.equal(
      extractSingleMeegoRef({ title: "跟进验证", meta: {} }, [{ quote: "含 https://meego.feishu.cn/aiplatform/issue/detail/7404215156 和 #7404454358" }]),
      undefined,
    );
    // 顿号分隔无 `#`
    assert.equal(
      extractSingleMeegoRef({ title: "跟进缺陷", meta: {} }, [{ quote: "缺陷 7404215156、7404454358" }]),
      undefined,
    );
    // 标题含单 ID，但后续证据出现第二个 ID → 不得绕过多 ID 保护
    assert.equal(
      extractSingleMeegoRef({ title: "排查缺陷 #7404215156", meta: {} }, [{ quote: "缺陷 #7404215156 已关，另立缺陷 #7404454358" }]),
      undefined,
    );
    // 英文词边界：history / reissue 不得误命中 story / issue
    assert.equal(extractMeegoRefsFromText("check history 7404215156 and reissue 7404454358").size, 0);
    // 非 Meego 编号（Nacos 变更单）
    assert.equal(
      extractSingleMeegoRef({ title: "跟进生产 Nacos 配置变更单 4583815", meta: {} }, [{ quote: "变更单 4583815 请审批" }]),
      undefined,
    );
    // 前导 `-` 的恶意 projectKey 被拒绝
    assert.equal(extractMeegoRefsFromText("https://meego.feishu.cn/--bad/issue/detail/7404215156").size, 0);
    // 带 PR #2410（4位）不影响 10 位 Meego 单 ID 提取
    assert.deepEqual(
      extractSingleMeegoRef({ title: "修复缺陷", meta: {} }, [{ quote: "https://meego.feishu.cn/aiplatform/issue/detail/7404215156 见 PR #2410" }]),
      { id: "7404215156", projectKey: "aiplatform" },
    );
  });

  test("reconcileMeegoImItems：联动关单、QA/缺 owner/缺 role_members fail-closed、真实 URL 多 ID 不误关、TOCTOU 保护与失败退避防饿死", async () => {
    const sb = makeSandbox();
    process.env.CTX_DIR = sb.ctxDir;
    sb.svc.app.store.set("ctx.owner_name", "李迎忠");
    try {
      const now = Date.now();
      const addImItem = (opts: { id: string; title: string; kind?: "todo" | "risk" | "ask_me"; obsKind?: string; senderType?: string; text: string; checkedAt?: number; locked?: boolean; lastSeen?: number }) => {
        const oid = `im:${opts.id}`;
        sb.svc.store.addObs([{
          id: oid,
          source: "im",
          kind: opts.obsKind ?? "bot",
          conv: "oc_m",
          conv_name: "私聊：Meego 项目管理",
          actor_id: "cli_m",
          actor_name: "Meego 项目管理",
          is_me: false,
          time: opts.lastSeen ?? now,
          text: opts.text,
          url: "",
          meta: { sender_type: opts.senderType ?? "app" },
        }]);
        const { item } = sb.svc.store.upsertItem({
          title: opts.title,
          kind: opts.kind ?? "todo",
          source: "im",
          status: "open",
          meta: opts.checkedAt ? { meego_checked_at: opts.checkedAt } : {},
        }, opts.lastSeen ?? now);
        sb.svc.store.addEvidence("item", item.id, oid, opts.text.slice(0, 60), opts.lastSeen ?? now);
        if (opts.locked) sb.svc.store.setItemStatus(item.id, "open", { lock: true });
        return item;
      };

      const closedBug = addImItem({ id: "o1", title: "修复 Verifier 上传", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404215156" });
      // quote 截断到 60 字符把 URL ID 截成 7404672，但 obs.text 完整 → 仍应识别单 ID 并绕过冷却关闭
      const resolvedRd = addImItem({ id: "o2", title: "排查 E2B 503", text: "https://meego.larkoffice.com/aiplatform/issue/detail/7404672001", checkedAt: now - 60_000 });
      // 无 URL 的 IM 事项指向快照里已修复且有 project_key 的项 → 复用快照 projectKey 校验 QA 后关闭
      const resolvedNoUrl = addImItem({ id: "o2b", title: "跟进 E2B 503 缺陷 7404672001", text: "缺陷 #7404672001 已提交" });
      const resolvedOnlyQa = addImItem({ id: "o3", title: "验证他人修复缺陷", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404999001" });
      const resolvedNoRoles = addImItem({ id: "o3b", title: "缺角色信息缺陷", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404999003" });
      const stillOpen = addImItem({ id: "o4", title: "修复快照 restore", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404454358" });
      const errBug = addImItem({ id: "o5", title: "接口异常缺陷", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404999002", lastSeen: now });
      const dupBotTodo = addImItem({ id: "o6", title: "修复 error_message 截断", kind: "todo", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404187790" });
      const humanAsk = addImItem({ id: "o7", title: "请同步 error_message 截断进度", kind: "ask_me", obsKind: "at_me", senderType: "user", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404187790" });
      // 带真实 URL + projectKey 的多 ID 汇总消息（验证绝非因缺 projectKey 假绿）
      const multiChecklist = addImItem({ id: "o8", title: "跟进第四轮验证问题", kind: "risk", text: "含 https://meego.feishu.cn/aiplatform/issue/detail/7404215156 和 #7404454358" });
      const lockedIm = addImItem({ id: "o9", title: "锁定事项", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404215156", locked: true });

      sb.writeFx("meego.json", {
        list: [
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404187790, work_item_name: "error_message 未截断", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key_name: "待办", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
          {
            project_key: "aiplatform",
            project_name: "ML企业服务",
            work_item_info: { work_item_id: 7404672001, work_item_name: "E2B 503", work_item_type_key: "issue" },
            node_info: { node_name: "", node_state_key: "" },
            state_info: { start_state_key_name: "已修复", end_state_key_name: "" },
            schedule: { start_time: "", end_time: "" },
          },
        ],
        work_items: {
          "7404215156": { work_item_attribute: { work_item_status: { key: "CLOSED", name: "关闭" }, role_members: [] } },
          "7404672001": {
            work_item_attribute: {
              work_item_status: { key: "RESOLVED", name: "已修复" },
              role_members: [
                { key: "operator", name: "经办人", members: [{ name: "李迎忠" }] },
                { key: "role_b1d487", name: "QA", members: [{ name: "刘森" }] },
              ],
            },
          },
          "7404999001": {
            work_item_attribute: {
              work_item_status: { key: "RESOLVED", name: "已修复" },
              role_members: [
                { key: "operator", name: "经办人", members: [{ name: "王皓南" }] },
                { key: "role_b1d487", name: "QA", members: [{ name: "李迎忠" }] },
              ],
            },
          },
          "7404999003": {
            work_item_attribute: {
              work_item_status: { key: "RESOLVED", name: "已修复" },
              role_members: [],
            },
          },
          "7404454358": { work_item_attribute: { work_item_status: { key: "重新打开", name: "重新打开" }, role_members: [] } },
          "7404999002": { fail: "403 forbidden" },
          "7404999004": { work_item_attribute: { work_item_status: { key: "CLOSED", name: "关闭" }, role_members: [] } },
        },
      });

      const rep = await sb.svc.connectors.pullMeego();
      assert.equal(rep.reconciled, 4);
      assert.equal(sb.svc.store.item(closedBug.id)!.status, "done");
      assert.equal(sb.svc.store.item(resolvedRd.id)!.status, "done");
      assert.equal(sb.svc.store.item(resolvedNoUrl.id)!.status, "done");
      assert.equal(sb.svc.store.item(resolvedOnlyQa.id)!.status, "open", "纯 QA 角色不得因已修复误关");
      assert.equal(sb.svc.store.item(resolvedNoRoles.id)!.status, "open", "缺失 role_members 时已修复必须 fail-closed");
      assert.equal(sb.svc.store.item(stillOpen.id)!.status, "open");
      assert.equal(sb.svc.store.item(errBug.id)!.status, "open", "workitem get 失败时 fail-closed 不关单");
      assert.ok(Number(sb.svc.store.item(errBug.id)!.meta.meego_err_at) > 0, "失败项应记录退避时间戳");
      assert.equal(sb.svc.store.item(dupBotTodo.id)!.status, "dismissed");
      const meego7790 = sb.svc.store.itemByKey("meego:7404187790:")!;
      assert.ok(sb.svc.store.evidence("item", meego7790.id).some((e) => e.obs_id === "im:o6"));
      assert.equal(sb.svc.store.item(humanAsk.id)!.status, "open");
      assert.equal(sb.svc.store.item(multiChecklist.id)!.status, "open", "带 URL 的多 ID 汇总消息必须 fail-closed 不误关");
      assert.equal(sb.svc.store.item(lockedIm.id)!.status, "open");

      // 失败退避防饿死：maxQueries=1 时，刚失败的 errBug 处于退避期，较老的合法待对账项不会被饿死
      const olderClosed = addImItem({ id: "o10", title: "老缺陷待关", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404999004", lastSeen: now - 5 * DAY });
      const c2 = await sb.svc.connectors.reconcileMeegoImItems({ maxQueries: 1, now: now + 1000 });
      assert.equal(c2, 1);
      assert.equal(sb.svc.store.item(olderClosed.id)!.status, "done");

      // owner_name 缺失时，resolved 必须 fail-closed 不关单
      sb.svc.app.store.set("ctx.owner_name", "");
      const noOwnerResolved = addImItem({ id: "o11", title: "无主人名已修复", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404672001" });
      await sb.svc.connectors.reconcileMeegoImItems({ force: true, now: now + 2000 });
      assert.equal(sb.svc.store.item(noOwnerResolved.id)!.status, "open", "owner_name 为空时不得自动关闭已修复事项");

      // TOCTOU：在 await workitem get 期间用户手动锁定该事项，返回后不得覆盖状态或清零 user_locked
      sb.svc.app.store.set("ctx.owner_name", "李迎忠");
      const raceItem = addImItem({ id: "o12", title: "并发锁定测试", text: "https://meego.feishu.cn/aiplatform/issue/detail/7404215156" });
      const origMeego = (sb.svc.connectors as unknown as { meego: (a: string[]) => Promise<unknown> }).meego.bind(sb.svc.connectors);
      (sb.svc.connectors as unknown as { meego: (a: string[]) => Promise<unknown> }).meego = async (args: string[]) => {
        sb.svc.store.setItemStatus(raceItem.id, "open", { lock: true });
        return origMeego(args);
      };
      await sb.svc.connectors.reconcileMeegoImItems({ force: true, now: now + 3000 });
      const afterRace = sb.svc.store.item(raceItem.id)!;
      assert.equal(afterRace.status, "open", "await 期间被用户锁定后不得覆盖关闭");
      assert.equal(afterRace.user_locked, true, "user_locked 不得被清零");
    } finally {
      sb.app.store.db.close();
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  test("relatedItems & apply：突破 45 条上限、传递展开 pw_chat 别名、保护系统同步事项不被 ref 或 similarOpenItem 篡改/重复", () => {
    const sb = makeSandbox();
    try {
      const now = Date.now();
      const root = sb.svc.store.upsertProject({ name: "方舟 MA", health: "ok" }, now);
      // 同一 open_id 对应两个历史 native_id，验证传递展开
      sb.svc.store.setPwAlias("chat", "999001", "oc_group_a");
      sb.svc.store.setPwAlias("chat", "999002", "oc_group_a");
      sb.svc.store.addObs([
        { id: "pw:old_1", source: "im", kind: "group", conv: "pw_chat:999001", conv_name: "MA群", actor_id: "u1", actor_name: "甲", is_me: false, time: now - 5 * DAY, text: "旧消息 缺陷 #7404215156", url: "", meta: {} },
        { id: "im:new_1", source: "im", kind: "group", conv: "pw_chat:999002", conv_name: "MA群", actor_id: "u1", actor_name: "甲", is_me: false, time: now, text: "缺陷 #7404215156 已关闭，#7404187790 跟进中", url: "", meta: {} },
      ]);
      const target = sb.svc.store.upsertItem({ title: "老缺陷 7404215156 处理", kind: "todo", project_id: root.id, source: "im" }, now - 10 * DAY).item;
      sb.svc.store.addEvidence("item", target.id, "pw:old_1", "缺陷 #7404215156", now - 5 * DAY);
      for (let i = 0; i < 110; i++) {
        const tag = `${i.toString(36)}_${((i * 7919 + 104729) % 999983).toString(36)}_${((i * 3571 + 4219) % 99991).toString(36)}`;
        sb.svc.store.upsertItem({ title: `t${tag}k${i}`, kind: "todo", project_id: root.id, source: "im" }, now - i * 1000);
      }
      const meegoRow = sb.svc.store.upsertItem({
        strong_key: "meego:7404187790:",
        title: "容器启动长堆栈写库未截断触发错误",
        kind: "todo",
        project_id: root.id,
        source: "meego",
        meta: { work_item_id: "7404187790" },
      }, now).item;
      const closedMeego = sb.svc.store.upsertItem({
        strong_key: "meego:7404215999:",
        title: "刚关闭的 Meego 缺陷",
        kind: "todo",
        project_id: root.id,
        source: "meego",
        status: "done",
        meta: { work_item_id: "7404215999" },
      }, now).item;

      const batch = sb.svc.understander.buildBatch([{ conv: "pw_chat:999002", conv_name: "MA群" }], 24_000, {
        scope: { scope: `project:${root.id}`, title: root.name, rootProject: root },
      });
      assert.ok(batch.prompt.includes(target.id), "命中 Meego ID 与传递 pw_chat 别名的老事项必须可见");
      assert.ok(batch.prompt.includes("[meego:7404187790]"), "关联 Meego 事项应以只读提示列出防重");
      const itemLines = batch.prompt.split("\n").filter((l) => /^- \[(itm_|meego:)/.test(l));
      assert.ok(itemLines.length > 80, `应突破旧的 45 条截断（实际 ${itemLines.length}）`);

      // similarOpenItem 不得命中 meego/task 系统事项
      assert.equal(sb.svc.store.similarOpenItem(root.id, "容器启动长堆栈写库未截断触发错误", "todo"), undefined);

      // apply 引用 meego:<wid>（含已关闭项）或 meego 行内部 id：只追加证据，不建重复项、不建孤儿项目、不篡改标题/状态
      const beforeCount = sb.svc.store.items({ status: ["open", "done"] }).length;
      const res = sb.svc.understander.apply(
        {
          projects: [],
          items: [
            { ref: "meego:7404187790", title: "重复标题", kind: "todo", project: "不存在的孤儿项目", status: "open", priority: "high", due: null, counterpart: "", next_step: "", confidence: 0.9, close_reason: "", evidence: [{ obs_id: "im:new_1", quote: "跟进中" }] },
            { ref: "meego:7404215999", title: "已关 Meego 不应重建", kind: "todo", project: "不存在的孤儿项目2", status: "open", priority: "medium", due: null, counterpart: "", next_step: "", confidence: 0.9, close_reason: "", evidence: [{ obs_id: "im:new_1", quote: "已关闭" }] },
            { ref: meegoRow.id, title: "企图篡改标题", kind: "todo", project: "方舟 MA", status: "done", priority: "low", due: null, counterpart: "", next_step: "", confidence: 0.9, close_reason: "误关", evidence: [{ obs_id: "im:new_1", quote: "跟进中" }] },
          ],
          knowledge: [],
          updates: [],
          people: [],
          conflicts: [],
        },
        batch.obs,
        batch.fresh,
      );
      assert.equal(res.created.length, 0);
      assert.equal(sb.svc.store.items({ status: ["open", "done"] }).length, beforeCount);
      assert.equal(sb.svc.store.findProject("不存在的孤儿项目"), undefined, "跳过系统事项前不得提前建孤儿项目");
      assert.equal(sb.svc.store.findProject("不存在的孤儿项目2"), undefined);
      assert.equal(sb.svc.store.item(meegoRow.id)!.title, "容器启动长堆栈写库未截断触发错误");
      assert.equal(sb.svc.store.item(meegoRow.id)!.status, "open");
      assert.equal(sb.svc.store.item(closedMeego.id)!.status, "done");
      assert.ok(sb.svc.store.evidence("item", meegoRow.id).some((e) => e.obs_id === "im:new_1"));
    } finally {
      sb.app.store.db.close();
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  });

  test("store & projectSummary：保留非 unknown health、动态推进活跃时间并钳制未来值、向上汇总子项目活跃度、健康度与 high_items 对称一致", () => {
    const sb = makeSandbox();
    try {
      const now = Date.now();
      const t0 = now - 3 * DAY;
      const t1 = now - 2000;
      const parent = sb.svc.store.upsertProject({ name: "顶层项目", health: "risk" }, t0);
      assert.equal(sb.svc.store.upsertProject({ id: parent.id, name: "顶层项目", health: "unknown" }, t0).health, "risk");
      // 未来时间戳动态必须钳制到 created，不把 last_activity 钉在未来
      sb.svc.store.addUpdate({ project_id: parent.id, time: now + 30 * DAY, summary: "下月里程碑" });
      assert.ok(sb.svc.store.project(parent.id)!.last_activity <= Date.now() + 1000);

      const subActive = sb.svc.store.upsertProject({ name: "评测资源", parent_id: parent.id, health: "unknown" }, t0);
      const subEmptyRisk = sb.svc.store.upsertProject({ name: "旧故障", parent_id: parent.id, health: "risk" }, t0);
      const subMuted = sb.svc.store.upsertProject({ name: "已静音子项", parent_id: parent.id, health: "risk", muted: true }, t0);

      // 仅 1 条 medium risk + 1 条历史讨论冲突 → 不标红
      sb.svc.store.upsertItem({ title: "配额略紧先用着", kind: "risk", priority: "medium", project_id: subActive.id });
      sb.svc.store.addConflict({ project_id: subEmptyRisk.id, topic: "历史方案讨论", claims: [{ claim: "A", obs_id: "", quote: "qA", time: t0 }, { claim: "B", obs_id: "", quote: "qB", time: t0 }] });
      // 标为 unimportant 的 high risk → 不计入 open_items / high_items
      const unimp = sb.svc.store.upsertItem({ title: "阅读申请", kind: "risk", priority: "high", project_id: subActive.id }).item;
      sb.svc.store.setItemField(unimp.id, { feedback: "unimportant" });
      // 已静音子项的高优事项 → 不计入活跃父项目
      sb.svc.store.upsertItem({ title: "静音子项高优", kind: "todo", priority: "high", project_id: subMuted.id });

      assert.equal(sb.svc.views.projectSummary(sb.svc.store.project(subActive.id)!).health, "ok");
      assert.equal(sb.svc.views.projectSummary(sb.svc.store.project(subEmptyRisk.id)!).health, "unknown", "0 待办即使有历史讨论冲突也不标红");

      // 子项目新增动态应向上汇总到顶层卡片的 last_activity
      const pBefore = sb.svc.store.upsertProject({ name: "父活跃测试", health: "ok" }, t0);
      const cChild = sb.svc.store.upsertProject({ name: "子活跃测试", parent_id: pBefore.id, health: "ok" }, t0);
      sb.svc.store.addUpdate({ project_id: cChild.id, time: t1, summary: "子项目最新进展" });
      assert.equal(sb.svc.views.projectSummary(sb.svc.store.project(pBefore.id)!).last_activity, t1);

      const parentSum = sb.svc.views.projectSummary(sb.svc.store.project(parent.id)!);
      assert.equal(parentSum.children, 2);
      assert.equal(parentSum.open_items, 1);
      assert.equal(parentSum.high_items, 0);
      assert.equal(parentSum.health, "ok");

      // 查看已静音父项目自身时，仍保留其活跃子项目汇总
      sb.svc.store.setProject(parent.id, { muted: true });
      const mutedParentSum = sb.svc.views.projectSummary(sb.svc.store.project(parent.id)!);
      assert.equal(mutedParentSum.children, 2);
      assert.equal(mutedParentSum.open_items, 1);

      // 对称性：即使 DB 中 health === "ok"，只要出现高优/逾期事项就必须升为 risk（不能同时显示绿色「正常」和「紧急 / 风险」）
      sb.svc.store.setProject(parent.id, { muted: false, health: "ok" });
      sb.svc.store.upsertProject({ id: subActive.id, name: "评测资源", health: "ok" }, t1);
      sb.svc.store.upsertItem({ title: "线上 P0 故障", kind: "risk", priority: "high", project_id: subActive.id });
      const hotSum = sb.svc.views.projectSummary(sb.svc.store.project(subActive.id)!);
      assert.equal(hotSum.high_items, 1);
      assert.equal(hotSum.health, "risk", "DB 为 ok 但存在高优事项时必须升为 risk");
      assert.equal(sb.svc.views.projectSummary(sb.svc.store.project(parent.id)!).health, "risk");
    } finally {
      sb.app.store.db.close();
      fs.rmSync(sb.dir, { recursive: true, force: true });
    }
  });
});
