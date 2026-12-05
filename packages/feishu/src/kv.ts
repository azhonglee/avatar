import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * 纯键值存储契约（零 Ledger / 零业务表依赖）：
 *   - `apps/avatar` 注入基于主库 `kv` 表的适配器；
 *   - `packages/feishu` 独立运行（`feishu-cli`）时使用内置 `SqliteKvStore`（`feishu.db`）。
 */
export interface KvStore {
  get(key: string): string | undefined;
  set(key: string, value: string): void;
  delete(key: string): void;
  deletePrefix(prefix: string): number;
  listPrefix(prefix: string): Array<{ key: string; value: string }>;
  /** 按值反查首个匹配前缀的 key（例如按 message_id 反查 `card.msg.<key>`）。 */
  findKeyByValue(prefix: string, value: string): string | undefined;
  /** 保证批量迁移/解绑清理原子性。 */
  tx<T>(fn: () => T): T;
}

function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, "\\$&") + "%";
}

/** 幂等执行辅助：已存在 `op.<key>` 非空值时直接返回旧值，否则执行 fn 并落库（与 Avatar `Store.once` 键名对齐）。 */
export async function kvOnce(kv: Pick<KvStore, "get" | "set">, key: string, fn: () => Promise<string>): Promise<string> {
  const k = `op.${key}`;
  const prev = kv.get(k);
  if (prev) return prev;
  const val = await fn();
  kv.set(k, val);
  return val;
}

/** 独立模式内置轻量 SQLite `KvStore`（`<dataDir>/feishu.db`）。 */
export class SqliteKvStore implements KvStore {
  readonly db: DatabaseSync;
  private txDepth = 0;

  constructor(dataDir: string, filename = "feishu.db") {
    const dir = path.resolve(dataDir);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, filename);
    this.db = new DatabaseSync(file);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 10000;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS kv (
        k TEXT PRIMARY KEY,
        v TEXT NOT NULL
      );
    `);
  }

  get(key: string): string | undefined {
    const r = this.db.prepare("SELECT v FROM kv WHERE k = ?").get(key) as { v: string } | undefined;
    return r?.v;
  }

  set(key: string, value: string): void {
    this.db.prepare("INSERT OR REPLACE INTO kv (k, v) VALUES (?, ?)").run(key, value);
  }

  delete(key: string): void {
    this.db.prepare("DELETE FROM kv WHERE k = ?").run(key);
  }

  deletePrefix(prefix: string): number {
    const r = this.db.prepare("DELETE FROM kv WHERE k LIKE ? ESCAPE '\\'").run(escapeLikePrefix(prefix));
    return Number(r.changes);
  }

  listPrefix(prefix: string): Array<{ key: string; value: string }> {
    const rows = this.db
      .prepare("SELECT k, v FROM kv WHERE k LIKE ? ESCAPE '\\' ORDER BY k ASC")
      .all(escapeLikePrefix(prefix)) as Array<{ k: string; v: string }>;
    return rows.map((r) => ({ key: r.k, value: r.v }));
  }

  findKeyByValue(prefix: string, value: string): string | undefined {
    const r = this.db
      .prepare("SELECT k FROM kv WHERE k LIKE ? ESCAPE '\\' AND v = ? LIMIT 1")
      .get(escapeLikePrefix(prefix), value) as { k: string } | undefined;
    return r?.k;
  }

  tx<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.db.exec("BEGIN IMMEDIATE");
    this.txDepth++;
    try {
      const out = fn();
      this.db.exec("COMMIT");
      this.txDepth--;
      return out;
    } catch (e) {
      this.txDepth--;
      try {
        this.db.exec("ROLLBACK");
      } catch {
        // ignore rollback error
      }
      throw e;
    }
  }

  close(): void {
    this.db.close();
  }
}

/** 轻量内存 `KvStore`（适合离线单测与无状态脚本）。 */
export class MemoryKvStore implements KvStore {
  private readonly map = new Map<string, string>();

  get(key: string): string | undefined {
    return this.map.get(key);
  }

  set(key: string, value: string): void {
    this.map.set(key, value);
  }

  delete(key: string): void {
    this.map.delete(key);
  }

  deletePrefix(prefix: string): number {
    let n = 0;
    for (const k of [...this.map.keys()]) {
      if (k.startsWith(prefix)) {
        this.map.delete(k);
        n++;
      }
    }
    return n;
  }

  listPrefix(prefix: string): Array<{ key: string; value: string }> {
    const out: Array<{ key: string; value: string }> = [];
    for (const [key, value] of this.map.entries()) {
      if (key.startsWith(prefix)) out.push({ key, value });
    }
    out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    return out;
  }

  findKeyByValue(prefix: string, value: string): string | undefined {
    for (const [k, v] of this.map.entries()) {
      if (k.startsWith(prefix) && v === value) return k;
    }
    return undefined;
  }

  tx<T>(fn: () => T): T {
    const snap = new Map(this.map);
    try {
      return fn();
    } catch (e) {
      this.map.clear();
      for (const [k, v] of snap) this.map.set(k, v);
      throw e;
    }
  }
}
