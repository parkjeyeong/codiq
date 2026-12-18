import { spawnSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { build } from "esbuild";

const outdir = await mkdtemp(path.join(os.tmpdir(), "codiq-test-"));
try {
  await build({
    entryPoints: ["agent", "config", "endpoint", "setup", "tools"].map(
      (name) => `src/lib/${name}.ts`,
    ),
    outdir,
    outExtension: { ".js": ".mjs" },
    bundle: true,
    platform: "node",
    format: "esm",
  });
  const result = spawnSync(process.execPath, ["--test", "test/agent.test.mjs"], {
    stdio: "inherit",
    // HOME을 바꿔 사용자의 실제 ~/.codiq 설정을 건드리지 않는다.
    env: { ...process.env, CODIQ_TEST_BUILD: outdir, HOME: outdir, USERPROFILE: outdir },
  });
  process.exitCode = result.status ?? 1;
} finally {
  await rm(outdir, { recursive: true, force: true });
}
