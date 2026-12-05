/** 零 Node 依赖的跨层纯类型（供 types.ts / api-types.ts / core/ports.ts 共用）。 */

export type DispatchState =
  | "queued"
  | "executing"
  | "verifying"
  | "accepted"
  | "unverified"
  | "needs_human"
  | "errored"
  | "cancelled";

export type DeliveryStatus = "none" | "pending" | "pr_open" | "merged_local" | "discarded" | "failed";

export interface DeliveryCapabilities {
  enabled: boolean;
  harnesses: string[];
  defaultHarness: string;
  repos: Array<{ alias: string; hasVerify: boolean; provider?: string }>;
}
