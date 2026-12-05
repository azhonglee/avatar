import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";
import { defaultGatewayConfigPath } from "../src/config.ts";
import { initGateway } from "../src/init.ts";

describe("feishu-gateway standalone config & init", () => {
  it("defaultGatewayConfigPath prioritizes FEISHU_GW_CONFIG > pkg gateway.yaml > monorepo root gateway.yaml (with package name guard)", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fgw-cfg-"));
    try {
      const monoRoot = path.join(tmp, "avatar");
      const pkgRoot = path.join(monoRoot, "packages", "feishu-gateway");
      fs.mkdirSync(pkgRoot, { recursive: true });
      const pkgCfg = path.join(pkgRoot, "gateway.yaml");
      const repoCfg = path.join(monoRoot, "gateway.yaml");

      // Neither exists -> defaults to package-local gateway.yaml
      assert.equal(defaultGatewayConfigPath({ pkgRoot, env: {} }), pkgCfg);

      // Unrelated parent dir named `packages` with gateway.yaml -> MUST NOT read parent gateway.yaml
      fs.writeFileSync(repoCfg, "allow_reply: false\n", "utf8");
      fs.writeFileSync(path.join(monoRoot, "package.json"), JSON.stringify({ name: "unrelated-repo" }), "utf8");
      assert.equal(defaultGatewayConfigPath({ pkgRoot, env: {} }), pkgCfg);

      // Real personal-agent monorepo root with legacy gateway.yaml -> falls back to repoCfg
      fs.writeFileSync(path.join(monoRoot, "package.json"), JSON.stringify({ name: "personal-agent" }), "utf8");
      assert.equal(defaultGatewayConfigPath({ pkgRoot, env: {} }), repoCfg);

      // Package-local gateway.yaml takes precedence over legacy repoCfg
      fs.writeFileSync(pkgCfg, "allow_reply: false\n", "utf8");
      assert.equal(defaultGatewayConfigPath({ pkgRoot, env: {} }), pkgCfg);

      // Explicit FEISHU_GW_CONFIG wins over both
      const explicit = path.join(tmp, "custom.yaml");
      assert.equal(defaultGatewayConfigPath({ pkgRoot, env: { FEISHU_GW_CONFIG: explicit } }), explicit);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it("initGateway reads packages/feishu-gateway/gateway.example.yaml template", () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "fgw-init-"));
    const prevHome = process.env.HOME;
    try {
      const cfgPath = path.join(tmp, "gateway.yaml");
      const fakeHome = path.join(tmp, "home");
      fs.mkdirSync(fakeHome, { recursive: true });
      process.env.HOME = fakeHome;
      const res = initGateway({ configPath: cfgPath });
      assert.equal(res.configStatus, "created");
      const created = fs.readFileSync(cfgPath, "utf8");
      const template = fs.readFileSync(new URL("../gateway.example.yaml", import.meta.url), "utf8");
      assert.equal(created, template);
    } finally {
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});
