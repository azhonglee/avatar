import type { Config } from "../config.ts";
import type { Lark } from "../lark.ts";
import type { Store } from "../store.ts";
import { deepFind, errMsg, findItems, log } from "../util.ts";
import { formatWikiSourceDoc, LlmWikiClient, sanitizeWikiSegment } from "./llm-wiki.ts";

const isPermissionError = (e: unknown): boolean => /permission|forbidden|无权限|没有权限|权限不足|99991672|131006/i.test(errMsg(e));

export class KnowledgeBase {
  cfg: Config;
  lark: Lark;
  store: Store;
  llmWiki: LlmWikiClient;
  constructor(cfg: Config, lark: Lark, store: Store) {
    this.cfg = cfg;
    this.lark = lark;
    this.store = store;
    this.llmWiki = new LlmWikiClient(cfg);
  }

  get provider(): "feishu" | "llm_wiki" {
    return this.cfg.kb.provider;
  }

  isLlmWiki(): boolean {
    return this.cfg.kb.enabled && this.cfg.kb.provider === "llm_wiki";
  }

  node(title: string): string {
    const n = this.store.get(`kb.node.${title}`);
    if (!n) throw new Error(`知识库节点「${title}」未初始化，请先运行 pa init`);
    return n;
  }

  /** 解析「我的文档库」（my_library）的真实 space_id，并确保其下有一个根节点（space_name）。 */
  private async resolveMyLibrary(): Promise<{ space: string; root: string }> {
    const lib = await this.lark.run(["wiki", "spaces", "get", "--params", JSON.stringify({ space_id: "my_library" })], { as: "user" });
    const space = String(deepFind(lib, "space_id") ?? "my_library");
    const topNodes = await this.lark.run(["wiki", "+node-list", "--space-id", space, "--page-all"], { as: "user" });
    let root = (findItems(topNodes, "node_token").find((n) => String(n.title) === this.cfg.kb.space_name)?.node_token as string | undefined) ?? "";
    if (!root) {
      const created = await this.lark.run(["wiki", "+node-create", "--space-id", space, "--title", this.cfg.kb.space_name], { as: "user" });
      root = String(deepFind(created, "node_token") ?? "");
      if (!root) throw new Error(`在「我的文档库」创建知识库根节点 ${this.cfg.kb.space_name} 失败：${JSON.stringify(created)}`);
      log("info", "已在「我的文档库」创建知识库根节点", { name: this.cfg.kb.space_name, space, root });
    }
    return { space, root };
  }

  /**
   * 幂等：找到同名空间/节点就复用。agent 只往这个空间里写。
   * 企业飞书通常不允许普通用户通过 OpenAPI 创建顶层知识空间：遇到无权限时自动回退到「我的文档库」，
   * 在其下建一个名为 space_name 的根节点，再把子节点建在它下面。
   */
  async init(): Promise<void> {
    if (!this.cfg.kb.enabled) return;
    if (this.cfg.kb.provider === "llm_wiki") {
      try {
        const h = await this.llmWiki.health();
        if (!h.enabled) {
          log("warn", "LLM Wiki 本地 API 未开启，跳过知识库初始化检查", { url: this.cfg.kb.llm_wiki.url });
          return;
        }
        const p = await this.llmWiki.resolveProject();
        this.store.set("kb.llm_wiki.project_id", p.id);
        this.store.set("kb.llm_wiki.project_name", p.name);
        log("info", "已连接 LLM Wiki 知识库项目", { project: p.name, id: p.id, path: p.path });
      } catch (e) {
        log("warn", "LLM Wiki 知识库尚未就绪（不影响启动；请在 LLM Wiki 中打开项目后自动生效）", { err: errMsg(e) });
      }
      return;
    }
    const configured = this.cfg.kb.space_id.trim();
    let space = this.store.get("kb.space") ?? "";
    let root = this.store.get("kb.root") ?? "";
    const mode = this.store.get("kb.space_mode") ?? "";

    if (configured === "my_library") {
      if (!space || !root || mode !== "my_library") {
        ({ space, root } = await this.resolveMyLibrary());
        this.store.set("kb.space", space);
        this.store.set("kb.root", root);
        this.store.set("kb.space_mode", "my_library");
      }
    } else if (configured) {
      if (space !== configured || root) {
        space = configured;
        root = "";
        this.store.set("kb.space", space);
        this.store.set("kb.root", "");
        this.store.set("kb.space_mode", "space");
      }
    } else if (!space) {
      const spaces = await this.lark.run(["wiki", "+space-list", "--page-all"], { as: "user" });
      space = (findItems(spaces, "space_id").find((s) => s.name === this.cfg.kb.space_name)?.space_id as string | undefined) ?? "";
      if (!space) {
        try {
          const created = await this.lark.run(["wiki", "+space-create", "--name", this.cfg.kb.space_name, "--description", "由 personal-agent 维护"], { as: "user" });
          space = String(deepFind(created, "space_id") ?? "");
          if (!space) throw new Error(`创建知识空间失败：${JSON.stringify(created)}`);
          log("info", "已创建知识空间", { name: this.cfg.kb.space_name, space });
          this.store.set("kb.space_mode", "space");
        } catch (e) {
          if (!isPermissionError(e)) throw e;
          log("warn", "没有创建独立知识空间的权限，回退到「我的文档库」", { err: errMsg(e) });
          ({ space, root } = await this.resolveMyLibrary());
          this.store.set("kb.root", root);
          this.store.set("kb.space_mode", "my_library");
        }
      } else {
        this.store.set("kb.space_mode", "space");
      }
      this.store.set("kb.space", space);
    }

    const listArgs = ["wiki", "+node-list", "--space-id", space, "--page-all"];
    if (root) listArgs.push("--parent-node-token", root);
    const nodes = await this.lark.run(listArgs, { as: "user" });
    const existing = new Map(findItems(nodes, "node_token").map((n) => [String(n.title), String(n.node_token)]));
    for (const title of this.cfg.kb.nodes) {
      let token = existing.get(title);
      if (!token) {
        const createArgs = ["wiki", "+node-create", "--space-id", space, "--title", title];
        if (root) createArgs.push("--parent-node-token", root);
        const created = await this.lark.run(createArgs, { as: "user" });
        token = String(deepFind(created, "node_token") ?? "");
        if (!token) throw new Error(`创建知识库节点 ${title} 失败：${JSON.stringify(created)}`);
        log("info", "已创建知识库节点", { title, token });
      }
      this.store.set(`kb.node.${title}`, token);
    }
  }

  /** 在指定节点/分类下新建一篇 Markdown 文档，返回飞书文档链接或 LLM Wiki 源相对路径。 */
  async createDoc(
    parentTitle: string,
    title: string,
    markdown: string,
    opts: { filename?: string; project?: string; rescan?: boolean; updated?: string } = {},
  ): Promise<string> {
    if (!this.cfg.kb.enabled) {
      throw new Error("知识库未启用（kb.enabled = false）");
    }
    if (this.cfg.kb.provider === "llm_wiki") {
      const date = new Intl.DateTimeFormat("en-CA", { timeZone: this.cfg.owner.timezone }).format(new Date());
      const hasDateInTitle = /\b\d{4}-\d{2}-\d{2}\b/.test(title);
      const defaultName = hasDateInTitle ? sanitizeWikiSegment(title, "doc") : `${date}-${sanitizeWikiSegment(title, "doc")}`;
      const filename = opts.filename ?? defaultName;
      const doc = formatWikiSourceDoc({ title, category: parentTitle, project: opts.project, updated: opts.updated ?? date }, markdown);
      const written = await this.llmWiki.writeSource({
        category: parentTitle,
        filename,
        content: doc,
        project: opts.project,
        rescan: opts.rescan,
      });
      return written.relPath;
    }
    const created = await this.lark.run(
      ["docs", "+create", "--doc-format", "markdown", "--title", title, "--parent-token", this.node(parentTitle), "--content", "-"],
      { as: "user", input: markdown },
    );
    return String(deepFind(created, "url") ?? deepFind(created, "document_id") ?? "");
  }
}
