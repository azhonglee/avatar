import type { App } from "../app.ts";
import { chatReplyCard, type ChatCardView } from "./chat-cards.ts";

/**
 * 绑定统一对话 `chat:<id>` 卡片原地刷新与事件中文名（归顶层对话层独占，与 Headless workflow 派单卡解耦）。
 */
export function bindChatCards(app: App): void {
  let boundCardsRef: App["ext"]["cards"] | undefined;

  const attach = (): void => {
    const cards = app.ext.cards;
    if (!cards || boundCardsRef === cards) return;
    boundCardsRef = cards;

    cards.registerEventLabels({
      "im.message.receive_v1": "私聊机器人的消息",
      "personal_web.agent_trigger": "个人会话 @自己 触发",
    });

    cards.register("chat", (id, notice, cmd, _args, res) => {
      const cardKey = `chat:${id}`;
      const raw = app.store.get(`chat.card.${id}`);
      if (!raw) return;
      try {
        const saved = JSON.parse(raw) as ChatCardView;
        const next: ChatCardView = { ...saved, cardKey };
        if (cmd === "dispatch.create" && res.ok) {
          next.canCreateDev = false;
          next.devHandoff = undefined;
          try {
            app.store.set(`chat.card.${id}`, JSON.stringify(next));
          } catch {
            // 忽略
          }
        }
        const { card: rebuilt } = chatReplyCard({ ...next, notice });
        cards.emit(cardKey, rebuilt);
      } catch {
        // 忽略损坏快照
      }
    });
  };

  attach();
  app.bus.on("cards.registered", attach);
}
