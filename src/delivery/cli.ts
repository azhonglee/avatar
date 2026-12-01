import fs from "node:fs";
import { parseArgs } from "node:util";
import type { App } from "../app.ts";
import { errMsg } from "../util.ts";
import {
  CURSOR_KV_KEY,
  createGatewayClientForConfig,
  formatTokenSourceLabel,
  legacyPersonalWebArtifacts,
  resolveGatewayClientConfig,
  unbindPersonalWebAccount,
  verifyGatewayOwnerForWorkspace,
} from "./personal-web.ts";
import { runPersonalWebSetup, type SetupTokenOrigin } from "./personal-web-setup.ts";

/**
 * 任务交付域 CLI 子命令（`pa delivery ...`）：
 *   - Phase 3 承载个人 Web 网关接入命令（web-setup / web-status / web-unbind / web-logout）；
 *   - Phase 4 追加全局派单查询与审阅命令（ls / diff / log）。
 */
export async function runDeliveryCli(app: App, rest: string[]): Promise<void> {
  const [sub, ...more] = rest;

  if (sub === "web-logout") {
    const legacy = legacyPersonalWebArtifacts(app.cfg);
    const removed: string[] = [];
    const failed: string[] = [];
    for (const f of legacy.files) {
      try {
        fs.rmSync(f, { force: true });
        removed.push(f);
      } catch (e) {
        failed.push(`${f}（${errMsg(e)}）`);
      }
    }
    console.log(removed.length ? `已删除数据目录内的旧版个人 Web 凭据：\n${removed.map((f) => `  ${f}`).join("\n")}` : "数据目录内未发现旧版个人 Web 凭据文件。");
    if (failed.length) {
      console.log(`⚠️ 以下文件删除失败，请检查权限后手动删除：\n${failed.map((f) => `  ${f}`).join("\n")}`);
    }
    if (legacy.externalFiles.length) {
      console.log(
        `⚠️ 检测到数据目录外的 PA_FEISHU_WEB_CRED_FILE 文件（为避免误删独立网关凭据未自动删除，请核实后再手动处理）：\n${legacy.externalFiles.map((f) => `  ${f}`).join("\n")}`,
      );
    }
    if (legacy.envKeys.length) {
      console.log(
        `请从 Avatar 的运行环境（shell / systemd 单元）中移除：${legacy.envKeys.join("、")}，然后重启常驻进程（后台模式：\`bin/pa stop && bin/pa run\`；systemd：\`systemctl --user restart personal-agent\`）。`,
      );
    }
    console.log("旧会话在飞书侧仍可能有效：请在飞书 App 的登录设备管理中移除对应的网页登录；网关的登录/登出请使用 feishu-gateway login / logout。");
    return;
  }

  if (sub === "web-unbind") {
    const { previousOwnerId } = unbindPersonalWebAccount(app);
    console.log(
      previousOwnerId
        ? `已解除当前工作区与个人 Web 账号 ${previousOwnerId} 的绑定，并重置网关游标与状态缓存。`
        : "当前工作区尚未绑定个人 Web 账号，已重置网关游标与状态缓存。",
    );
    console.log("下次连接个人 Web 网关时将自动绑定网关当前账号并从新事件库重新同步。");
    return;
  }

  if (sub === "web-setup") {
    if (more.includes("--help") || more.includes("-h")) {
      console.log(
        `用法：pa delivery web-setup [选项]

  --gateway-config <file>    指定网关 gateway.yaml 路径（缺省查找 FEISHU_GW_CONFIG 或仓库根目录 gateway.yaml）
  --socket <path>            显式指定网关 Unix Socket 路径（与 --url 二选一）
  --url <http://127.0.0.1:…> 显式指定网关回环 HTTP 地址（与 --socket 二选一）
  --read-token-file <path>   从文件读取只读令牌（如 /etc/feishu-gateway/secrets/read-token，推荐用于跨用户部署）
  --read-token <token>       显式传入只读令牌
  --with-reply               显式开启 send_replies 并同步回复令牌（需网关侧同时开启 allow_reply）
  --reply-token-file <path>  配合 --with-reply 从文件读取回复令牌
  --reply-token <token>      配合 --with-reply 显式传入回复令牌
  --no-reply                 显式关闭 send_replies 并从 gateway.env 清理回复令牌
  --verify                   额外执行飞书在线会话核验（GET /v1/status?verify=1）
  --no-verify                跳过网关连通性与鉴权探测，仅校验格式并写入文件`,
      );
      return;
    }
    const { values } = parseArgs({
      args: more,
      options: {
        "gateway-config": { type: "string" },
        socket: { type: "string" },
        url: { type: "string" },
        "read-token": { type: "string" },
        "read-token-file": { type: "string" },
        "with-reply": { type: "boolean" },
        "no-reply": { type: "boolean" },
        "reply-token": { type: "string" },
        "reply-token-file": { type: "string" },
        verify: { type: "boolean" },
        "no-verify": { type: "boolean" },
      },
      allowPositionals: false,
    });
    const res = await runPersonalWebSetup(app, {
      gatewayConfig: values["gateway-config"],
      socket: values.socket,
      url: values.url,
      readToken: values["read-token"],
      readTokenFile: values["read-token-file"],
      withReply: values["with-reply"],
      noReply: values["no-reply"],
      replyToken: values["reply-token"],
      replyTokenFile: values["reply-token-file"],
      verify: values.verify,
      noVerify: values["no-verify"],
    });
    const originLabel = (o: SetupTokenOrigin): string => {
      switch (o) {
        case "gateway_tokens":
          return "本地网关 tokens.json";
        case "file":
          return "指定令牌文件";
        case "arg":
          return "命令行参数";
        case "env":
          return "环境变量";
        case "credential":
          return "systemd 凭据";
        case "env_file":
          return "已有 gateway.env";
      }
    };
    console.log("✅ 个人 Web 网关配置已完成");
    console.log(`配置文件：${res.configFile}${res.configChanged ? "（已更新，原文件备份为 .bak）" : "（无变化）"}`);
    console.log(`凭据文件：${res.envFile}（权限 0600）`);
    console.log(`网关地址：${res.endpointLabel}`);
    console.log(`只读令牌：${res.readTokenEnv}（来源：${originLabel(res.readTokenOrigin)}）`);
    console.log(
      `回复通道：${res.sendReplies ? "已开启" : "已关闭"}（回复令牌：${res.replyTokenStored ? `${res.replyTokenEnv} 已同步` : res.removedReplyTokenFromEnvFile ? "已从 gateway.env 清理" : "未写入"}）`,
    );
    if (res.reachable && res.gatewayStatus) {
      const st = res.gatewayStatus;
      console.log(
        `网关状态：${st.logged_in ? `${st.owner_name || st.owner_id}（ID: ${st.owner_id}）` : `未登录（${st.credential_status}）`}，state=${st.state}，allow_reply=${st.allow_reply}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`,
      );
      if (res.verifiedOnline) {
        console.log(`✅ 飞书在线会话核验通过：${st.owner_name || st.owner_id}（ID: ${st.owner_id}）`);
      }
    }
    for (const w of res.warnings) console.log(`⚠️  ${w}`);
    if (res.daemonRunning) {
      console.log(
        "提示：检测到 Avatar 常驻进程正在运行，请重启以使新配置生效（后台模式：`bin/pa stop && bin/pa run`；systemd：`systemctl --user restart personal-agent`）。",
      );
    }
    return;
  }

  if (sub === "web-status") {
    const verify = more.includes("--verify");
    const gwCfg = app.cfg.delivery.gateway;
    const resolved = resolveGatewayClientConfig(gwCfg, process.env, { dataDir: app.cfg.dataDir });
    const fmtTok = (has: boolean, src: typeof resolved.readTokenSource) => (has ? `已配置（${formatTokenSourceLabel(src)}）` : "未配置");
    console.log(
      `启用状态：${app.cfg.delivery.enabled && gwCfg.enabled ? "已启用" : "未启用"}（delivery.enabled=${app.cfg.delivery.enabled}，send_replies=${gwCfg.send_replies}，agent_trigger=${gwCfg.agent_trigger}）`,
    );
    console.log(
      `网关地址：${resolved.endpointLabel}（只读令牌：${fmtTok(!!resolved.readToken, resolved.readTokenSource)}，回复令牌：${fmtTok(!!resolved.replyToken, resolved.replyTokenSource)}）`,
    );
    if (resolved.envFileError) console.log(`⚠️  凭据文件异常：${resolved.envFileError}`);
    if (!resolved.socketPath && !resolved.baseUrl) {
      if (verify) throw new Error("未配置 delivery.gateway.gateway_socket 或 gateway_url");
      return;
    }
    const client = createGatewayClientForConfig(gwCfg, process.env, { dataDir: app.cfg.dataDir });
    const st = await client.status({ verify });
    if (st.owner_id) verifyGatewayOwnerForWorkspace(app, st.owner_id);
    console.log(`网关账号：${st.logged_in ? `${st.owner_name || st.owner_id}（ID: ${st.owner_id}）` : `未登录（${st.credential_status}）`}`);
    console.log(`运行状态：${st.state}，网关回复开关 allow_reply=${st.allow_reply}，缓存事件 ${st.cached_events} 条（seq ${st.min_seq}..${st.latest_seq}）`);
    console.log(`本地游标：seq=${app.store.get(CURSOR_KV_KEY) ?? "0"}`);
    if (st.last_message_at) {
      console.log(`最近消息：${new Date(st.last_message_at).toLocaleString("zh-CN", { timeZone: app.cfg.owner.timezone, hour12: false })}`);
    }
    if (st.last_error) console.log(`最近错误：${st.last_error}`);
    if (verify) {
      console.log(`✅ 网关在线核验通过：${st.owner_name || st.owner_id}（ID: ${st.owner_id}）`);
    }
    return;
  }

  throw new Error(
    "用法：pa delivery web-setup [选项] | web-status [--verify] | web-unbind | web-logout（个人 Web 扫码登录/登出请使用独立网关命令 feishu-gateway login / logout）",
  );
}
