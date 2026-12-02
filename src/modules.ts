import { createKernelApp, type App } from "./app.ts";
import { registerCards } from "./cards/index.ts";
import type { Config } from "./config.ts";
import { registerContext } from "./context/index.ts";
import { registerDelivery } from "./delivery/index.ts";
import { registerPlatform } from "./platform.ts";
import { registerUsage } from "./usage.ts";

/**
 * 唯一装配根（只允许被 src/cli.ts 与测试入口导入）。
 * 内核（src/app.ts）绝不反向导入本文件，彻底切断两域经由 app.ts 的传递引用循环。
 */
export function registerModules(app: App): void {
  registerPlatform(app);
  registerUsage(app);
  registerCards(app);
  registerDelivery(app); // 在 usage 与 cards 之后：挂预算守卫、注册派单/交付卡片与事件
  registerContext(app); // 在 cards 之后：注册主动卡片、命令展示名与同步提供者
}

export function createApp(cfg: Config): App {
  const app = createKernelApp(cfg);
  app.createApp = createApp;
  registerModules(app);
  return app;
}
