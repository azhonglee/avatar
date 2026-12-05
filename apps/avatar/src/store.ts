import { DatabaseSync } from "node:sqlite";
import path from "node:path";

/**
 * 本地状态：kv（游标、知识库 ID、幂等操作结果）。
 * 工作的进度与副作用在账本里（ledger.ts，和本类共用同一个 SQLite 文件）。
 */
function escapeLikePrefix(prefix: string): string {
  return prefix.replace(/[\\%_]/g, "\\$&") + "%";
}

export class Store {
  db: DatabaseSync;
  private txDepth = 0;

  constructor(dataDir: string, filename = "avatar.db") {
    this.db = new DatabaseSync(path.join(dataDir, filename));
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 10000;
      CREATE TABLE IF NOT EXISTS kv (k TEXT PRIMARY KEY, v TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, kind TEXT NOT NULL, at INTEGER NOT NULL);
      -- runs 是旧版的运行记录，已由 ledger 的 work/steps 取代，保留表以兼容旧数据
      CREATE TABLE IF NOT EXISTS runs (
        id INTEGER PRIMARY KEY AUTOINCREMENT, task_guid TEXT NOT NULL, harness TEXT NOT NULL,
        role TEXT NOT NULL, status TEXT NOT NULL, started INTEGER NOT NULL, ended INTEGER,
        cwd TEXT NOT NULL DEFAULT '', summary TEXT NOT NULL DEFAULT '', log TEXT NOT NULL DEFAULT '');
    `);
  }

  get(k: string): string | undefined {
    const row = this.db.prepare("SELECT v FROM kv WHERE k = ?").get(k) as { v: string } | undefined;
    return row?.v;
  }

  set(k: string, v: string): void {
    this.db.prepare("INSERT INTO kv (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v").run(k, v);
  }

  delete(k: string): void {
    this.db.prepare("DELETE FROM kv WHERE k = ?").run(k);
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
    if (this.txDepth > 0 || this.db.isTransaction) return fn();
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

  /** 旧版去重表的写入（只保留给兼容测试；新代码用 ledger.enqueue 的主键去重）。 */
  markSeen(id: string, kind: string): boolean {
    const r = this.db.prepare("INSERT OR IGNORE INTO seen (id, kind, at) VALUES (?, ?, ?)").run(id, kind, Date.now());
    return r.changes > 0;
  }

  /**
   * 幂等的外部创建操作：同一 key 只创建一次，结果记在 kv。
   * 创建成功与记录结果之间崩溃仍可能重复——外部接口没有幂等参数时这是能做到的最小窗口。
   */
  async once(key: string, create: () => Promise<string>): Promise<string> {
    const k = `op.${key}`;
    const done = this.get(k);
    if (done) return done;
    const v = await create();
    this.set(k, v);
    return v;
  }

  prune(days = 30): void {
    const cutoff = Date.now() - days * 86_400_000;
    this.db.prepare("DELETE FROM seen WHERE at < ?").run(cutoff);
  }
}
