/**
 * 架构与模块边界约束测试（零新增依赖，复用 devDependencies 中的 TypeScript AST 解析器）。
 * 守护 docs/开发规范.md 与 AGENTS.md 中的核心硬约束：
 *   1. src/gateway/ 独立部署边界：零依赖 Avatar 上层业务模块；
 *   2. 网关客户端隔离边界：Avatar 主进程仅允许从 src/gateway/ 导入 {client,protocol,config,daemon-core}.ts，
 *      且这些公开白名单文件自身的本地依赖也必须封闭在白名单内，防止直接或间接引入网关服务端与 feishu-web 协议层；
 *   3. 前后端契约边界：web/src/ 禁止任何逃出 web/src/ 的本地导入，唯一例外是 web/src/api/types.ts
 *      对 src/api/types.ts 的顶层纯类型导入/再导出（确保 verbatimModuleSyntax 下零运行时依赖）；
 *   4. Node 内置模块必须显式带 node: 前缀。
 */
import assert from "node:assert/strict";
import fs from "node:fs";
import { isBuiltin } from "node:module";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const SRC_DIR = path.join(ROOT, "src");
const GATEWAY_DIR = path.join(SRC_DIR, "gateway");
const GATEWAY_PUBLIC_CLIENT_FILES = new Set([
  path.join(GATEWAY_DIR, "client.ts"),
  path.join(GATEWAY_DIR, "protocol.ts"),
  path.join(GATEWAY_DIR, "config.ts"),
  path.join(GATEWAY_DIR, "daemon-core.ts"),
]);
const API_TYPES_FILE = path.join(SRC_DIR, "api", "types.ts");
const WEB_SRC_DIR = path.join(ROOT, "web", "src");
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

test("架构边界：src/gateway/ 不得依赖目录之外的 Avatar 业务模块", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(GATEWAY_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (!isInside(resolved, GATEWAY_DIR)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `src/gateway/ 必须保持独立部署边界，禁止引用外部模块：\n${violations.join("\n")}`,
  );
});

test("架构边界：Avatar 主进程仅允许导入 src/gateway/{client,protocol,config,daemon-core}.ts 且公开模块不得传递引入服务端/协议层", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(SRC_DIR)) {
    if (isInside(file, GATEWAY_DIR)) continue;
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (isInside(resolved, GATEWAY_DIR) && !GATEWAY_PUBLIC_CLIENT_FILES.has(resolved)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier}`);
      }
    }
  }
  for (const file of GATEWAY_PUBLIC_CLIENT_FILES) {
    assert.ok(fs.existsSync(file), `网关公开白名单文件缺失：${relFromRoot(file)}`);
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (!GATEWAY_PUBLIC_CLIENT_FILES.has(resolved)) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (公开白名单文件不得依赖非白名单本地模块)`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Avatar 主进程仅允许通过 src/gateway/{client,protocol,config,daemon-core}.ts 引用网关目录，禁止直接或间接引入网关服务端或 feishu-web 协议层：\n${violations.join("\n")}`,
  );
});

test("架构边界：web/src/ 仅允许 web/src/api/types.ts 顶层纯类型引用 src/api/types.ts", () => {
  const violations: string[] = [];
  for (const file of listTsFiles(WEB_SRC_DIR)) {
    for (const ref of extractModuleRefs(file)) {
      const resolved = resolveLocalPath(file, ref.specifier);
      if (!resolved) continue;
      if (isInside(resolved, WEB_SRC_DIR)) continue;
      const allowed = file === WEB_API_TYPES_FILE && resolved === API_TYPES_FILE && ref.typeOnly;
      if (!allowed) {
        violations.push(`${relFromRoot(file)}:${ref.line} -> ${ref.specifier} (typeOnly=${ref.typeOnly})`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `web/src/ 禁止本地导入逃出 web/src/，仅允许 web/src/api/types.ts 顶层纯类型再导出 src/api/types.ts：\n${violations.join("\n")}`,
  );
});

test("编码规范：全仓 Node 内置模块导入必须显式带 node: 前缀", () => {
  const targets = [
    ...listTsFiles(SRC_DIR),
    ...listTsFiles(path.join(ROOT, "test")),
    ...listTsFiles(path.join(ROOT, "scripts")),
    ...listTsFiles(WEB_SRC_DIR),
    ...listTsFiles(path.join(ROOT, "web", "scripts")),
    path.join(ROOT, "web", "vite.config.ts"),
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
