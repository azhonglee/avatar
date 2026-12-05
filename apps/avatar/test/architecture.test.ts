/**
 * 架构与模块边界约束测试（零新增依赖，复用 devDependencies 中的 TypeScript AST 解析器）。
 * 守护 docs/开发规范.md、docs/多包拆分方案.md 与 AGENTS.md 中的 11 条硬约束：
 *   1. packages/feishu-gateway/ 独立部署边界：零依赖包外任何 Avatar 模块；
 *   2. 网关客户端隔离边界：主应用及所有其余子包彻底零源码导入 packages/feishu-gateway/
 *      （独立客户端副本位于 packages/feishu/src/gateway-client/，协议一致性由 test/gateway-protocol-contract.test.ts 守卫）；
 *   3. 前后端契约边界：web/src/ 禁止任何逃出 web/src/ 的本地导入，唯一例外是 web/src/api/types.ts
 *      对 src/api/types.ts 的顶层纯类型导入/再导出（确保 verbatimModuleSyntax 下零运行时依赖）；
 *   4. Node 内置模块必须显式带 node: 前缀；
 *   5. 双域传递闭包零互引（全仓有向 import 图传递闭包）+ 两域禁导 src/api/types.ts + modules.ts 仅允许被 cli.ts（及测试）导入；
 *   6. 工作上下文传递闭包零网关依赖；
 *   7. 任务交付/对话零 Web 控制台依赖，且所有 packages/** 禁止反向导入 apps/avatar/**；
 *   8. 内核反向隔离：除 modules.ts（仅导入域 index.ts）、migrate.ts（一次性拆库）与 api/types.ts（仅纯类型导出 packages/context/src/types.ts）外，
 *      共享内核禁止导入 apps/avatar/src/{context,delivery,chat}/**、packages/context/** 或 packages/workflow/**；
 *   9. SQLite 表归属与下线清理：ctx_* 仅限 packages/context/src/**、gw_* 仅限 packages/feishu-gateway/src/**、wf_* 仅限 packages/workflow/src/**，
 *      packages/{context,workflow}/src 禁止读写旧单库裸表（kv/work/steps/audit），禁止读写 signals 表，禁止残留已下线派单/候选页面与 API 路由；
 *  10. 对话会话表归属：chat_session SQLite 表读写仅允许出现在 apps/avatar/src/chat/**（migrate.ts 一次性拆库豁免）；
 *  11. 5 个独立单元依赖自包含、根 package.json 零依赖无 workspaces 且 CLI 可独立启动。
 */
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const APP_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const ROOT = path.resolve(APP_ROOT, "..", "..");
const SRC_DIR = path.join(APP_ROOT, "src");
const GATEWAY_PKG_DIR = path.join(ROOT, "packages", "feishu-gateway");
const GATEWAY_DIR = path.join(GATEWAY_PKG_DIR, "src");
const GATEWAY_TEST_DIR = path.join(GATEWAY_PKG_DIR, "test");
const FEISHU_PKG_DIR = path.join(ROOT, "packages", "feishu");
const FEISHU_DIR = path.join(FEISHU_PKG_DIR, "src");
const FEISHU_TEST_DIR = path.join(FEISHU_PKG_DIR, "test");
const FEISHU_OFFICIAL_DIR = path.join(FEISHU_DIR, "official");
const FEISHU_CARDS_DIR = path.join(FEISHU_DIR, "cards");
const FEISHU_GW_CLIENT_DIR = path.join(FEISHU_DIR, "gateway-client");
const WORKFLOW_PKG_DIR = path.join(ROOT, "packages", "workflow");
const WORKFLOW_DIR = path.join(WORKFLOW_PKG_DIR, "src");
const WORKFLOW_TEST_DIR = path.join(WORKFLOW_PKG_DIR, "test");
const WORKFLOW_ADAPTERS_DIR = path.join(WORKFLOW_DIR, "adapters");
const CONTEXT_PKG_DIR = path.join(ROOT, "packages", "context");
const CONTEXT_PKG_SRC_DIR = path.join(CONTEXT_PKG_DIR, "src");
const CONTEXT_PKG_TEST_DIR = path.join(CONTEXT_PKG_DIR, "test");
const CONTEXT_WEB_SRC_DIR = path.join(CONTEXT_PKG_DIR, "web", "src");
const CONTEXT_WEB_ENTRY_FILE = path.join(CONTEXT_WEB_SRC_DIR, "index.ts");
const CONTEXT_WEB_API_TYPES_FILE = path.join(CONTEXT_WEB_SRC_DIR, "api", "types.ts");
const CONTEXT_PKG_API_TYPES_FILE = path.join(CONTEXT_PKG_SRC_DIR, "api-types.ts");
const CONTEXT_DIR = path.join(SRC_DIR, "context");
const DELIVERY_DIR = path.join(SRC_DIR, "delivery");
const CHAT_DIR = path.join(SRC_DIR, "chat");
const SERVER_DIR = path.join(SRC_DIR, "server");
const MODULES_FILE = path.join(SRC_DIR, "modules.ts");
const MIGRATE_FILE = path.join(SRC_DIR, "migrate.ts");
const DAEMON_FILE = path.join(SRC_DIR, "daemon.ts");
const CLI_FILE = path.join(SRC_DIR, "cli.ts");
const API_TYPES_FILE = path.join(SRC_DIR, "api", "types.ts");
const CONTEXT_TYPES_FILE = path.join(CONTEXT_PKG_SRC_DIR, "types.ts");
const CONTEXT_INDEX_FILE = path.join(CONTEXT_DIR, "index.ts");
const DELIVERY_INDEX_FILE = path.join(DELIVERY_DIR, "index.ts");
const WEB_SRC_DIR = path.join(APP_ROOT, "web", "src");
const WEB_API_TYPES_FILE = path.join(WEB_SRC_DIR, "api", "types.ts");

interface ModuleRef {
  specifier: string;
  line: number;
  typeOnly: boolean;
}

function listTsFiles(dir: string): string[] {
  const out: string[] = [];
  if (!fs.existsSync(dir)) return out;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listTsFiles(full));
    } else if (entry.isFile() && /\.(ts|tsx)$/.test(entry.name) && !entry.name.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out.sort();
}

function isInside(target: string, dir: string): boolean {
  const rel = path.relative(dir, target);
  return rel === "" || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function resolveLocalPath(file: string, specifier: string): string | undefined {
  if (specifier.startsWith(".")) return path.resolve(path.dirname(file), specifier);
  if (path.isAbsolute(specifier)) return path.resolve(specifier);
  if (specifier.startsWith("file:")) {
    try {
      return path.resolve(fileURLToPath(specifier));
    } catch {
      return undefined;
    }
  }
  return undefined;
}

function relFromRoot(file: string): string {
  return path.relative(ROOT, file).split(path.sep).join("/");
}

/**
 * 在 verbatimModuleSyntax: true 与 Node strip-types 下，只有顶层 `import type` / `export type`
 * 会被完全擦除；`import { type X }` 会保留空副作用导入 `import {}`，不能视为纯类型引用。
 */
function isImportTypeOnly(node: ts.ImportDeclaration): boolean {
  return !!node.importClause?.isTypeOnly;
}

function isExportTypeOnly(node: ts.ExportDeclaration): boolean {
  return node.isTypeOnly;
}

function extractModuleRefs(file: string): ModuleRef[] {
  const code = fs.readFileSync(file, "utf8");
  const kind = file.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sf = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, false, kind);
  const refs: ModuleRef[] = [];

  const push = (specifier: string, pos: number, typeOnly: boolean) => {
    const { line } = sf.getLineAndCharacterOfPosition(pos);
    refs.push({ specifier, line: line + 1, typeOnly });
  };

  const visit = (node: ts.Node) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, node.moduleSpecifier.getStart(sf), isImportTypeOnly(node));
    } else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      push(node.moduleSpecifier.text, node.moduleSpecifier.getStart(sf), isExportTypeOnly(node));
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword &&
      node.arguments.length > 0 &&
      ts.isStringLiteralLike(node.arguments[0])
    ) {
      push(node.arguments[0].text, node.arguments[0].getStart(sf), false);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) && ts.isStringLiteral(node.argument.literal)) {
      push(node.argument.literal.text, node.argument.literal.getStart(sf), true);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return refs;
}

/** 构建全仓 src/ 文件级有向依赖图，并计算任意起点的传递可达集（附最短路径供报错诊断）。 */
function buildSrcImportGraph(): Map<string, string[]> {
  const graph = new Map<string, string[]>();
  for (const file of [
    ...listTsFiles(SRC_DIR),
    ...listTsFiles(GATEWAY_DIR),
    ...listTsFiles(FEISHU_DIR),
    ...listTsFiles(WORKFLOW_DIR),
    ...listTsFiles(CONTEXT_PKG_SRC_DIR),
  ]) {
    const edges: string[] = [];
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (resolved && fs.existsSync(resolved)) edges.push(resolved);
    }
    graph.set(file, edges);
  }
  return graph;
}

function reachableWithPath(graph: Map<string, string[]>, start: string): Map<string, string[]> {
  const paths = new Map<string, string[]>();
  const queue: [string, string[]][] = [[start, [start]]];
  while (queue.length) {
    const [cur, trail] = queue.shift()!;
    for (const next of graph.get(cur) ?? []) {
      if (paths.has(next)) continue;
      const nextTrail = [...trail, next];
      paths.set(next, nextTrail);
      queue.push([next, nextTrail]);
    }
  }
  return paths;
}

test("架构边界 #1：packages/feishu-gateway/src 不得逃出 src/、test 不得逃出包目录", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(GATEWAY_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (!isInside(resolved, GATEWAY_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (src 禁止引用 src/ 之外路径)`);
      }
    }
  }
  for (const file of listTsFiles(GATEWAY_TEST_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (!isInside(resolved, GATEWAY_PKG_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (test 禁止引用包外路径)`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `packages/feishu-gateway/ 必须保持独立部署边界，禁止引用边界外模块：\n${violations.join("\n")}`,
  );
});

test("架构边界 #2：主应用与其余子包彻底零源码导入 packages/feishu-gateway/（协议一致性由契约单测保障）", () => {
  const violations: string[] = [];
  for (const file of [
    ...listTsFiles(SRC_DIR),
    ...listTsFiles(FEISHU_DIR),
    ...listTsFiles(WORKFLOW_DIR),
    ...listTsFiles(CONTEXT_PKG_SRC_DIR),
  ]) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (isInside(resolved, GATEWAY_PKG_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Phase 3 起禁止主应用及任何子包源码导入 packages/feishu-gateway/（客户端已独立至 packages/feishu/src/gateway-client/）：\n${violations.join("\n")}`,
  );
});

test("架构边界 #3b：packages/feishu 零包外依赖、零 Agent / Ledger / chat_session / workflow / context 依赖", () => {
  const violations: string[] = [];
  const FORBIDDEN_SPEC = /(?:^|[\/_-])(?:harness|ledger|chat-sessions?|workflow|context)(?:\.|\/|$)/i;
  for (const file of listTsFiles(FEISHU_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (resolved && !isInside(resolved, FEISHU_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (feishu/src 禁止引用 src/ 之外路径)`);
      }
      if (FORBIDDEN_SPEC.test(ref.specifier)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (feishu 禁止依赖 Agent/Ledger/业务域)`);
      }
    }
  }
  for (const file of listTsFiles(FEISHU_TEST_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (resolved && !isInside(resolved, FEISHU_PKG_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (test 禁止引用包外路径)`);
      }
    }
  }
  assert.deepEqual(violations, [], `packages/feishu 纯飞书底座边界违例：\n${violations.join("\n")}`);
});

test("架构边界 #3：前后端契约与单向 Web 挂载边界（web/src 与 packages/context/web/src）", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(WEB_SRC_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (isInside(resolved, WEB_SRC_DIR)) continue;
      const allowedTypes = file === WEB_API_TYPES_FILE && resolved === API_TYPES_FILE && ref.typeOnly;
      const allowedContextUi = resolved === CONTEXT_WEB_ENTRY_FILE;
      if (!allowedTypes && !allowedContextUi) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (typeOnly=${ref.typeOnly})`);
      }
    }
  }
  for (const file of listTsFiles(CONTEXT_WEB_SRC_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (isInside(resolved, CONTEXT_WEB_SRC_DIR)) continue;
      const allowedTypes = file === CONTEXT_WEB_API_TYPES_FILE && resolved === CONTEXT_PKG_API_TYPES_FILE && ref.typeOnly;
      if (!allowedTypes) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (typeOnly=${ref.typeOnly})`);
      }
    }
  }
  // 校验 packages/context/src/api-types.ts 及其传递类型文件零运行时语句、零 node: 依赖
  const visitedTypes = new Set<string>();
  const typeQueue = [CONTEXT_PKG_API_TYPES_FILE];
  while (typeQueue.length) {
    const tf = typeQueue.shift()!;
    if (visitedTypes.has(tf) || !fs.existsSync(tf)) continue;
    visitedTypes.add(tf);
    const code = fs.readFileSync(tf, "utf8");
    const sf = ts.createSourceFile(tf, code, ts.ScriptTarget.Latest, false, ts.ScriptKind.TS);
    for (const stmt of sf.statements) {
      const pure =
        ts.isInterfaceDeclaration(stmt) ||
        ts.isTypeAliasDeclaration(stmt) ||
        (ts.isImportDeclaration(stmt) && isImportTypeOnly(stmt)) ||
        (ts.isExportDeclaration(stmt) && isExportTypeOnly(stmt)) ||
        ts.isEmptyStatement(stmt);
      if (!pure) {
        const { line } = sf.getLineAndCharacterOfPosition(stmt.getStart(sf));
        violations.push(`${relFromRoot(tf)}:${line + 1} 包含非纯类型顶层语句（api-types 必须零运行时）`);
      }
    }
    for (const ref of extractModuleRefs(tf)) {
      if (ref.specifier.startsWith("node:") || isBuiltin(ref.specifier)) {
        violations.push(`${relFromRoot(tf)}:${ref.line} -> ${ref.specifier} (api-types 传递闭包禁止 Node 内置模块)`);
        continue;
      }
      const resolved = resolveLocalPath(tf, ref.specifier);
      if (resolved) typeQueue.push(resolved);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `前端契约与跨包 UI 挂载违例（web/src 仅允许 api/types.ts 纯类型引用及单向导入 packages/context/web/src/index.ts；packages/context/web/src 仅允许 api/types.ts 纯类型引用零运行时 api-types.ts）：\n${violations.join("\n")}`,
  );
});

test("编码规范 #4：全仓 Node 内置模块导入必须显式带 node: 前缀", () => {
  const targets = [
    ...listTsFiles(SRC_DIR),
    ...listTsFiles(GATEWAY_DIR),
    ...listTsFiles(GATEWAY_TEST_DIR),
    ...listTsFiles(FEISHU_DIR),
    ...listTsFiles(FEISHU_TEST_DIR),
    ...listTsFiles(WORKFLOW_DIR),
    ...listTsFiles(WORKFLOW_TEST_DIR),
    ...listTsFiles(CONTEXT_PKG_SRC_DIR),
    ...listTsFiles(CONTEXT_PKG_TEST_DIR),
    ...listTsFiles(CONTEXT_WEB_SRC_DIR),
    path.join(CONTEXT_PKG_DIR, "web", "vite.config.ts"),
    ...listTsFiles(path.join(APP_ROOT, "test")),
    ...listTsFiles(path.join(ROOT, "scripts")),
    ...listTsFiles(WEB_SRC_DIR),
    ...listTsFiles(path.join(APP_ROOT, "web", "scripts")),
    path.join(APP_ROOT, "web", "vite.config.ts"),
  ];
  const violations: string[] = [];
  for (const file of targets) {
    for (const ref of extractModuleRefs(file)) {
      if (resolveLocalPath(file, ref.specifier) !== undefined || ref.specifier.startsWith("node:")) continue;
      if (isBuiltin(ref.specifier)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> "${ref.specifier}" (应写为 "node:${ref.specifier}")`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Node 内置模块必须显式使用 node: 前缀：\n${violations.join("\n")}`,
  );
});

test("架构边界 #5：双域传递闭包零互引、两域禁导 src/api/types.ts、src/modules.ts 仅允许被 src/cli.ts 导入", () => {
  const graph = buildSrcImportGraph();
  const violations: string[] = [];

  for (const file of [...listTsFiles(CONTEXT_DIR), ...listTsFiles(CONTEXT_PKG_SRC_DIR)]) {
    const reach = reachableWithPath(graph, file);
    for (const [target, trail] of reach) {
      if (isInside(target, DELIVERY_DIR) || isInside(target, CHAT_DIR)) {
        violations.push(`[context -> delivery/chat] ${trail.map(relFromRoot).join(" -> ")}`);
      }
      if (target === API_TYPES_FILE) {
        violations.push(`[context -> api/types] ${trail.map(relFromRoot).join(" -> ")}`);
      }
      if (file !== CONTEXT_PKG_API_TYPES_FILE && target === CONTEXT_PKG_API_TYPES_FILE) {
        violations.push(`[context -> context/api-types] ${trail.map(relFromRoot).join(" -> ")}`);
      }
    }
  }

  for (const file of [...listTsFiles(DELIVERY_DIR), ...listTsFiles(CHAT_DIR)]) {
    const reach = reachableWithPath(graph, file);
    for (const [target, trail] of reach) {
      if (isInside(target, CONTEXT_DIR) || isInside(target, CONTEXT_PKG_SRC_DIR)) {
        violations.push(`[delivery/chat -> context] ${trail.map(relFromRoot).join(" -> ")}`);
      }
      if (target === API_TYPES_FILE) {
        violations.push(`[delivery/chat -> api/types] ${trail.map(relFromRoot).join(" -> ")}`);
      }
    }
  }

  for (const file of listTsFiles(SRC_DIR)) {
    if (file === CLI_FILE) continue;
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (file !== MODULES_FILE && resolved === MODULES_FILE) {
        violations.push(`[modules.ts 仅允许 cli.ts 导入] ${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
      }
      if (file !== MIGRATE_FILE && resolved === MIGRATE_FILE) {
        violations.push(`[migrate.ts 仅允许 cli.ts 导入] ${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `双域传递闭包与装配根隔离违例：\n${violations.join("\n")}`,
  );
});

test("架构边界 #4b：packages/workflow 核心零飞书 / 零 Web / 零包外依赖，且主入口禁导 adapters/", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(WORKFLOW_DIR)) {
    const inAdapter = isInside(file, WORKFLOW_ADAPTERS_DIR);
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (resolved) {
        if (inAdapter && !isInside(resolved, WORKFLOW_DIR) && !isInside(resolved, FEISHU_CARDS_DIR)) {
          violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (workflow adapters 仅允许引用 workflow/src 或 feishu/src/cards)`);
        }
        if (!inAdapter && !isInside(resolved, WORKFLOW_DIR)) {
          violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (workflow 核心禁止引用 src/ 之外路径)`);
        }
        if (file === path.join(WORKFLOW_DIR, "index.ts") && isInside(resolved, WORKFLOW_ADAPTERS_DIR)) {
          violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (主入口禁导 adapters/)`);
        }
        if (!inAdapter && isInside(resolved, WORKFLOW_ADAPTERS_DIR)) {
          violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (核心模块禁导 adapters/)`);
        }
      }
      if (!inAdapter && /(?:^|[\/@_-])(?:lark|feishu)/i.test(ref.specifier)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (workflow 核心禁止飞书依赖)`);
      }
    }
  }
  for (const file of listTsFiles(WORKFLOW_TEST_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (resolved && !isInside(resolved, WORKFLOW_PKG_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (test 禁止引用包外路径)`);
      }
    }
  }
  assert.deepEqual(violations, [], `packages/workflow 独立 Headless 边界违例：\n${violations.join("\n")}`);
});

test("架构边界 #6：packages/context 仅允许引用 feishu/{official,cards}，工作上下文传递闭包零网关与零工作流依赖", () => {
  const graph = buildSrcImportGraph();
  const violations: string[] = [];
  for (const file of listTsFiles(CONTEXT_PKG_SRC_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (
        !isInside(resolved, CONTEXT_PKG_SRC_DIR) &&
        !isInside(resolved, FEISHU_OFFICIAL_DIR) &&
        !isInside(resolved, FEISHU_CARDS_DIR)
      ) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (packages/context/src 仅允许依赖自身与 feishu/src/{official,cards})`);
      }
    }
  }
  for (const file of listTsFiles(CONTEXT_PKG_TEST_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (!isInside(resolved, CONTEXT_PKG_DIR) && !isInside(resolved, FEISHU_OFFICIAL_DIR) && !isInside(resolved, FEISHU_CARDS_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (context test 禁止引用越界路径)`);
      }
    }
  }
  for (const file of [...listTsFiles(CONTEXT_DIR), ...listTsFiles(CONTEXT_PKG_SRC_DIR)]) {
    const reach = reachableWithPath(graph, file);
    for (const [target, trail] of reach) {
      if (isInside(target, GATEWAY_PKG_DIR) || isInside(target, FEISHU_GW_CLIENT_DIR) || isInside(target, WORKFLOW_PKG_DIR)) {
        violations.push(`${trail.map(relFromRoot).join(" -> ")}`);
        break;
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `工作上下文传递闭包禁止依赖 packages/feishu-gateway/、packages/feishu/src/gateway-client/、packages/workflow/ 或宿主 src/：\n${violations.join("\n")}`,
  );
});

test("架构边界 #7：任务交付/对话零 Web 控制台依赖，且所有 packages/** 禁止反向导入 apps/avatar/**", () => {
  const graph = buildSrcImportGraph();
  const violations: string[] = [];
  for (const file of [...listTsFiles(DELIVERY_DIR), ...listTsFiles(CHAT_DIR)]) {
    const reach = reachableWithPath(graph, file);
    for (const [target, trail] of reach) {
      if (isInside(target, SERVER_DIR)) {
        violations.push(`[delivery/chat -> server] ${trail.map(relFromRoot).join(" -> ")}`);
        break;
      }
    }
  }
  const allPkgFiles = [
    ...listTsFiles(GATEWAY_DIR),
    ...listTsFiles(GATEWAY_TEST_DIR),
    ...listTsFiles(FEISHU_DIR),
    ...listTsFiles(FEISHU_TEST_DIR),
    ...listTsFiles(WORKFLOW_DIR),
    ...listTsFiles(WORKFLOW_TEST_DIR),
    ...listTsFiles(CONTEXT_PKG_SRC_DIR),
    ...listTsFiles(CONTEXT_PKG_TEST_DIR),
    ...listTsFiles(CONTEXT_WEB_SRC_DIR),
  ];
  for (const file of allPkgFiles) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (resolved && isInside(resolved, APP_ROOT)) {
        violations.push(`[packages -> apps/avatar] ${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `delivery/chat 零 Web 控制台及 packages/** 禁导 apps/avatar/** 违例：\n${violations.join("\n")}`,
  );
});

test("架构边界 #8：共享内核反向隔离（除 modules.ts、migrate.ts 与 api/types.ts 外禁止导入业务域与 chat/）", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(SRC_DIR)) {
    if (isInside(file, CONTEXT_DIR) || isInside(file, DELIVERY_DIR) || isInside(file, CHAT_DIR)) continue;
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      const inContext = isInside(resolved, CONTEXT_DIR) || isInside(resolved, CONTEXT_PKG_DIR);
      const inDelivery = isInside(resolved, DELIVERY_DIR) || isInside(resolved, CHAT_DIR);
      const inWorkflow = isInside(resolved, WORKFLOW_PKG_DIR);
      if (!inContext && !inDelivery && !inWorkflow) continue;

      if (file === MODULES_FILE && (resolved === CONTEXT_INDEX_FILE || resolved === DELIVERY_INDEX_FILE)) continue;
      if (
        file === MIGRATE_FILE &&
        (resolved === path.join(CONTEXT_PKG_SRC_DIR, "index.ts") || resolved === path.join(WORKFLOW_DIR, "index.ts"))
      ) {
        continue;
      }
      if (file === API_TYPES_FILE && resolved === CONTEXT_TYPES_FILE && ref.typeOnly) continue;

      violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
    }
  }
  assert.deepEqual(
    violations,
    [],
    `共享内核禁止反向导入 apps/avatar/src/{context,delivery,chat}/**、packages/context/** 或 packages/workflow/**：\n${violations.join("\n")}`,
  );
});

test("架构边界 #9：SQLite 表归属（ctx_* / gw_* / wf_* 严格归属各自包、零 signals 读写）与已下线 Web 路由清理", () => {
  const ctxViolations: string[] = [];
  const gwViolations: string[] = [];
  const wfViolations: string[] = [];
  const signalsViolations: string[] = [];
  const removedRouteViolations: string[] = [];
  const CTX_TABLE_SQL_RE = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|JOIN|ON)\s+["'`]?ctx_[a-z][a-z0-9_]*["'`]?\b/gi;
  const CTX_TABLE_RE = /\bctx_[a-z][a-z0-9_]*\b/g;
  const GW_TABLE_SQL_RE = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|JOIN|ON)\s+["'`]?gw_[a-z][a-z0-9_]*["'`]?\b/gi;
  const WF_TABLE_SQL_RE = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|JOIN|ON)\s+["'`]?wf_[a-z][a-z0-9_]*["'`]?\b/gi;
  const WF_WRITE_SQL_RE = /\b(?:INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE)\s+["'`]?wf_[a-z][a-z0-9_]*["'`]?\b/gi;
  const SIGNALS_SQL_RE = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE)\s+signals\b/gi;
  const LEGACY_SHARED_SQL_RE = /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE)\s+["'`]?(?:kv|work|steps|audit)["'`]?\b/gi;
  const legacyPkgSqlViolations: string[] = [];
  const REMOVED_WEB_LITERALS = ["/api/overview", "/api/dispatches", "/api/steps/", "/api/candidates", "DispatchesPage", "CandidatesPage"] as const;

  for (const file of [
    ...listTsFiles(SRC_DIR),
    ...listTsFiles(GATEWAY_DIR),
    ...listTsFiles(FEISHU_DIR),
    ...listTsFiles(WORKFLOW_DIR),
    ...listTsFiles(CONTEXT_PKG_SRC_DIR),
  ]) {
    const code = fs.readFileSync(file, "utf8");
    const rel = relFromRoot(file);
    if (!isInside(file, CONTEXT_PKG_SRC_DIR) && file !== MIGRATE_FILE) {
      const sqlM = code.match(CTX_TABLE_SQL_RE);
      if (sqlM) ctxViolations.push(`${rel} (SQL): ${[...new Set(sqlM)].join(", ")}`);
      if (
        isInside(file, DELIVERY_DIR) ||
        isInside(file, CHAT_DIR) ||
        isInside(file, SERVER_DIR) ||
        isInside(file, GATEWAY_DIR) ||
        isInside(file, FEISHU_DIR) ||
        isInside(file, WORKFLOW_DIR)
      ) {
        const m = code.match(CTX_TABLE_RE);
        if (m) ctxViolations.push(`${rel}: ${[...new Set(m)].join(", ")}`);
      }
    }
    if (!isInside(file, GATEWAY_DIR)) {
      const gm = code.match(GW_TABLE_SQL_RE);
      if (gm) gwViolations.push(`${rel}: ${[...new Set(gm)].join(", ")}`);
    }
    if (!isInside(file, WORKFLOW_DIR) && file !== MIGRATE_FILE) {
      if (file === DAEMON_FILE) {
        // daemon.ts 允许只读 SELECT wf_steps（pa stop 超时强杀清理 §4.3 #4），严禁写 wf_* 或查其他 wf_* 表
        const wm = code.match(WF_TABLE_SQL_RE) ?? [];
        const bad = wm.filter((hit) => !/^FROM\s+wf_steps$/i.test(hit.trim()));
        const ww = code.match(WF_WRITE_SQL_RE) ?? [];
        if (bad.length || ww.length) wfViolations.push(`${rel}: ${[...new Set([...bad, ...ww])].join(", ")}`);
      } else {
        const wm = code.match(WF_TABLE_SQL_RE);
        if (wm) wfViolations.push(`${rel}: ${[...new Set(wm)].join(", ")}`);
      }
    }
    const sm = code.match(SIGNALS_SQL_RE);
    if (sm) signalsViolations.push(`${rel}: ${[...new Set(sm)].join(", ")}`);
    if (isInside(file, CONTEXT_PKG_SRC_DIR) || isInside(file, WORKFLOW_DIR)) {
      const lm = code.match(LEGACY_SHARED_SQL_RE);
      if (lm) legacyPkgSqlViolations.push(`${rel}: ${[...new Set(lm)].join(", ")}`);
    }
  }

  for (const file of [
    ...listTsFiles(SERVER_DIR),
    ...listTsFiles(WEB_SRC_DIR),
    ...listTsFiles(CONTEXT_WEB_SRC_DIR),
    path.join(CONTEXT_PKG_SRC_DIR, "cli.ts"),
  ]) {
    const code = fs.readFileSync(file, "utf8");
    const rel = relFromRoot(file);
    for (const lit of REMOVED_WEB_LITERALS) {
      if (code.includes(lit)) removedRouteViolations.push(`${rel}: 包含已下线标识 "${lit}"`);
    }
  }

  assert.deepEqual(ctxViolations, [], `ctx_* 表仅允许出现在 packages/context/src/**（migrate.ts 一次性拆库豁免）：\n${ctxViolations.join("\n")}`);
  assert.deepEqual(gwViolations, [], `gw_* 表仅允许出现在 packages/feishu-gateway/src/**：\n${gwViolations.join("\n")}`);
  assert.deepEqual(wfViolations, [], `wf_* 表仅允许出现在 packages/workflow/src/**（migrate.ts 与 daemon.ts 只读 wf_steps 豁免）：\n${wfViolations.join("\n")}`);
  assert.deepEqual(signalsViolations, [], `全仓禁止任何 signals 表 SQL 读写：\n${signalsViolations.join("\n")}`);
  assert.deepEqual(legacyPkgSqlViolations, [], `packages/{context,workflow}/src 禁止直接读写旧单库裸表（kv/work/steps/audit）：\n${legacyPkgSqlViolations.join("\n")}`);
  assert.deepEqual(removedRouteViolations, [], `Web 服务端与前端禁止残留已下线派单/候选页面与 API 路由：\n${removedRouteViolations.join("\n")}`);
});

test("架构边界 #10：chat_session SQLite 表读写仅允许出现在 apps/avatar/src/chat/**（migrate.ts 一次性拆库豁免）", () => {
  const violations: string[] = [];
  const CHAT_SESSION_SQL_RE =
    /\b(?:FROM|INTO|UPDATE|DELETE\s+FROM|CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|DROP\s+TABLE(?:\s+IF\s+EXISTS)?|ALTER\s+TABLE|ON)\s+chat_session\b/gi;
  for (const file of [
    ...listTsFiles(SRC_DIR),
    ...listTsFiles(GATEWAY_DIR),
    ...listTsFiles(FEISHU_DIR),
    ...listTsFiles(WORKFLOW_DIR),
    ...listTsFiles(CONTEXT_PKG_SRC_DIR),
  ]) {
    if (isInside(file, CHAT_DIR) || file === MIGRATE_FILE) continue;
    const code = fs.readFileSync(file, "utf8");
    const m = code.match(CHAT_SESSION_SQL_RE);
    if (m) violations.push(`${relFromRoot(file)}: ${[...new Set(m)].join(", ")}`);
  }
  assert.deepEqual(violations, [], `chat_session 表仅允许出现在 apps/avatar/src/chat/**：\n${violations.join("\n")}`);
});

function barePackageName(specifier: string): string {
  if (specifier.startsWith("@")) {
    const [scope, name] = specifier.split("/");
    return name ? `${scope}/${name}` : specifier;
  }
  return specifier.split("/")[0]!;
}

test("架构边界 #11：5 个独立单元依赖自包含、根 package.json 零依赖无 workspaces 且 CLI 可独立启动", () => {
  for (const [pkgDir, srcDir, testDir, binName, webDir] of [
    [GATEWAY_PKG_DIR, GATEWAY_DIR, GATEWAY_TEST_DIR, "feishu-gateway", undefined],
    [FEISHU_PKG_DIR, FEISHU_DIR, FEISHU_TEST_DIR, "feishu-cli", undefined],
    [WORKFLOW_PKG_DIR, WORKFLOW_DIR, WORKFLOW_TEST_DIR, "workflow", undefined],
    [CONTEXT_PKG_DIR, CONTEXT_PKG_SRC_DIR, CONTEXT_PKG_TEST_DIR, "context", CONTEXT_WEB_SRC_DIR],
    [APP_ROOT, SRC_DIR, path.join(APP_ROOT, "test"), "pa", WEB_SRC_DIR],
  ] as const) {
    assert.ok(fs.existsSync(path.join(pkgDir, "package-lock.json")), `${relFromRoot(pkgDir)} 必须包含独立 package-lock.json`);
    const pkg = JSON.parse(fs.readFileSync(path.join(pkgDir, "package.json"), "utf8")) as {
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    const deps = new Set(Object.keys(pkg.dependencies ?? {}));
    const allDeps = new Set([...deps, ...Object.keys(pkg.devDependencies ?? {})]);
    const depViolations: string[] = [];
    const scopes: Array<readonly [string[], Set<string>, string]> = [
      [listTsFiles(srcDir), deps, "dependencies"],
      [listTsFiles(testDir), allDeps, "dependencies/devDependencies"],
    ];
    if (webDir) {
      scopes.push([listTsFiles(webDir), allDeps, "web dependencies/devDependencies"]);
    }
    for (const [files, allowed, scopeLabel] of scopes) {
      for (const file of files) {
        for (const ref of extractModuleRefs(file)) {
          if (resolveLocalPath(file, ref.specifier) !== undefined || ref.specifier.startsWith("node:")) continue;
          const pkgName = barePackageName(ref.specifier);
          if (!allowed.has(pkgName)) {
            depViolations.push(`${relFromRoot(file)}:${ref.line} -> "${pkgName}" 未声明在 ${binName} ${scopeLabel}`);
          } else if (!fs.existsSync(path.join(pkgDir, "node_modules", ...pkgName.split("/")))) {
            depViolations.push(`${relFromRoot(file)}:${ref.line} -> "${pkgName}" 缺失于 ${relFromRoot(pkgDir)}/node_modules`);
          }
        }
      }
    }
    assert.deepEqual(depViolations, [], `${binName} 独立依赖边界违例：\n${depViolations.join("\n")}`);

    const pkgBin = path.join(pkgDir, "bin", binName);
    const outPkg = execFileSync(pkgBin, ["--help"], { cwd: pkgDir, encoding: "utf8", timeout: 10_000 });
    assert.match(outPkg, new RegExp(binName === "pa" ? "\\bpa\\b" : binName));
    if (binName === "feishu-gateway" || binName === "pa") {
      const outRoot = execFileSync(path.join(ROOT, "bin", binName), ["--help"], { cwd: ROOT, encoding: "utf8", timeout: 10_000 });
      assert.equal(outRoot, outPkg, `根薄转发 bin/${binName} 与 ${relFromRoot(pkgBin)} 输出应完全一致`);
    }
    if (binName === "feishu-cli") {
      let code = 0;
      try {
        execFileSync(path.join(ROOT, "bin", "guard", "lark-cli"), ["auth", "status"], {
          cwd: ROOT,
          env: { ...process.env, PA_GUARD_PROFILE: "agent", PA_OWNER_OPEN_ID: "ou_1", PA_LARK_REAL: "/bin/true" },
          stdio: "pipe",
          timeout: 10_000,
        });
      } catch (e) {
        code = (e as { status?: number }).status ?? 0;
      }
      assert.equal(code, 13, "根薄转发 bin/guard/lark-cli 应以退出码 13 拒绝禁止域");
    }
  }

  const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8")) as {
    name?: string;
    workspaces?: unknown;
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
  };
  assert.equal(rootPkg.name, "personal-agent", "根 package.json name 必须保留为 personal-agent 以兼容跨包根目录探测");
  assert.equal(rootPkg.workspaces, undefined, "禁止启用 npm workspaces 依赖提升");
  assert.equal(Object.keys(rootPkg.dependencies ?? {}).length, 0, "根 package.json dependencies 必须为空");
  assert.equal(Object.keys(rootPkg.devDependencies ?? {}).length, 0, "根 package.json devDependencies 必须为空");
});
