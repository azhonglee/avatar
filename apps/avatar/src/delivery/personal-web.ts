import {
  inspectPersonalWebBoundary as inspectBoundaryCore,
  inspectPersonalWebDenyChats as inspectDenyChatsCore,
  inspectPersonalWebGateway as inspectGatewayCore,
  PermanentGatewayReplyError,
  PersonalWebBridge as PersonalWebBridgeCore,
  unbindPersonalWebAccount as unbindCore,
  verifyGatewayOwnerForWorkspace as verifyOwnerCore,
  type GatewayReplyResult,
  type PersonalWebBridgeHooks,
  type PersonalWebCheckResult,
  type PersonalWebHost,
  type PersonalWebInspection,
  type ResolvedGatewayClientConfig,
} from "../../../../packages/feishu/src/gateway-client/index.ts";
import type { App } from "../app.ts";
import { notify, PermanentEffectError } from "../effects.ts";
import { getDeliveryChatSessions } from "../chat/chat-sessions.ts";

export {
  ALIAS_OPEN_GROUP_PREFIX,
  BOUND_OWNER_KV_KEY,
  createGatewayClientForConfig,
  CURSOR_KV_KEY,
  EPOCH_KV_KEY,
  evaluateLocalGatewayDenyChats,
  formatTokenSourceLabel,
  GATEWAY_ENV_FILENAME,
  gatewayEnvFilePath,
  hasTrailingPwDisclaimer,
  legacyPersonalWebArtifacts,
  matchPersonalWebAgentTrigger,
  MAX_AGENT_TRIGGER_AGE_MS,
  migratePersonalWebKv,
  OPEN_GROUP_CACHE_TTL_MS,
  parseGatewayEnvText,
  readCachedOpenGroup,
  readGatewayEnvFile,
  resolveGatewayClientConfig,
  resolveOpenGroupNames,
  SENT_REPLY_IDS_KV_KEY,
  STATE_KV_KEY,
  writeGatewayEnvFile,
  type GatewayBridgeConfig,
  type GatewayEnvFileReadResult,
  type GatewayTokenSource,
  type PersonalWebAgentMatch,
  type PersonalWebAgentTrigger,
  type PersonalWebAgentTriggerKind,
  type PersonalWebBridgeHooks,
  type PersonalWebCheckResult,
  type PersonalWebHost,
  type PersonalWebInspection,
  type PersonalWebReactArgs,
  type PersonalWebStatus,
  type ResolvedGatewayClientConfig,
} from "../../../../packages/feishu/src/gateway-client/index.ts";

/** 将 Avatar `App` 投影为纯飞书底座的 `PersonalWebHost`（零 `chat_session` / 零 `Ledger` 泄露进 `packages/feishu`）。 */
export function toPersonalWebHost(app: App): PersonalWebHost {
  return {
    getConfig: () => ({
      dataDir: app.cfg.dataDir,
      timezone: app.cfg.owner.timezone,
      deliveryEnabled: app.cfg.delivery.enabled,
      gateway: app.cfg.delivery.gateway,
      threadContextLimit: app.cfg.delivery.chat_session.thread_context_limit,
    }),
    kv: app.store,
    getChatName: (ocId, opts) => app.lark.getChatName(ocId, opts),
    sync: app.sync,
    onAlert: (ev) => {
      app.ledger.emit(ev.key, [notify(ev.markdown, "failure")], ev.dedupe);
      app.engine.kick();
    },
  };
}

export function verifyGatewayOwnerForWorkspace(app: App, ownerId: string): void {
  verifyOwnerCore(app.store, ownerId);
}

export function unbindPersonalWebAccount(app: App): { previousOwnerId: string } {
  return unbindCore(app.store, () => app.sync.clearConvAliases());
}

export function inspectPersonalWebDenyChats(
  app: App,
  opts: { timeoutMs?: number } = {},
): Promise<PersonalWebCheckResult> {
  return inspectDenyChatsCore(toPersonalWebHost(app), opts);
}

export function inspectPersonalWebBoundary(
  app: App,
  env: NodeJS.ProcessEnv = process.env,
  preResolved?: ResolvedGatewayClientConfig,
): PersonalWebCheckResult {
  return inspectBoundaryCore(toPersonalWebHost(app), env, preResolved);
}

export function inspectPersonalWebGateway(
  app: App,
  opts: { env?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
): Promise<PersonalWebInspection> {
  return inspectGatewayCore(toPersonalWebHost(app), opts);
}

/** Avatar 宿主封装：注入 `chat_session` 清理回调并将 `PermanentGatewayReplyError` 映射为 `PermanentEffectError`。 */
export class PersonalWebBridge extends PersonalWebBridgeCore {
  constructor(app: App, hooks: PersonalWebBridgeHooks) {
    super(toPersonalWebHost(app), {
      ...hooks,
      onMessageDeleted: async (ev) => {
        await getDeliveryChatSessions(app)?.retireByThreadRoot("pw", ev.chatId, ev.messageId);
        await hooks.onMessageDeleted?.(ev);
      },
      onChatDenied: async (ev) => {
        await getDeliveryChatSessions(app)?.retireByChat("pw", ev.chatId);
        await hooks.onChatDenied?.(ev);
      },
    });
  }

  override async sendVerifiedReply(args: {
    chat_id: string;
    message_id: string;
    root_id?: string;
    text: string;
    cid: string;
  }): Promise<GatewayReplyResult> {
    try {
      return await super.sendVerifiedReply(args);
    } catch (err) {
      if (err instanceof PermanentGatewayReplyError) {
        throw new PermanentEffectError(err.message, err.cause ?? err);
      }
      throw err;
    }
  }
}

const BRIDGE_BY_APP = new WeakMap<App, PersonalWebBridge>();

export function setPersonalWebBridge(app: App, bridge: PersonalWebBridge): void {
  BRIDGE_BY_APP.set(app, bridge);
}

export function getPersonalWebBridge(app: App): PersonalWebBridge | undefined {
  return BRIDGE_BY_APP.get(app);
}
