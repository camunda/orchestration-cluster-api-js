import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";
import { describe, expect, it } from "vitest";

const runtimeDir = resolve(__dirname, "../src/runtime");

describe("Node-only loading in the ESM bundle (no global require)", () => {
  it("runtime sources never call bare require() (it throws in the ESM dist)", () => {
    const offenders: string[] = [];
    for (const f of readdirSync(runtimeDir)) {
      if (!f.endsWith(".ts") || f === "nodeRequire.ts") continue;
      const src = readFileSync(join(runtimeDir, f), "utf8");
      src.split("\n").forEach((line, i) => {
        if (
          /(^|[^\w.])require\(/.test(line) &&
          !line.trim().startsWith("*") &&
          !line.trim().startsWith("//")
        )
          offenders.push(`${f}:${i + 1}`);
      });
    }
    expect(offenders).toEqual([]);
  });

  it("ESM-bundled auth builds the undici TLS dispatcher and loads Node built-ins", async () => {
    const dir = mkdtempSync(join(tmpdir(), "esm-require-"));
    try {
      const out = join(dir, "auth.mjs");
      await build({
        entryPoints: [join(runtimeDir, "auth.ts")],
        bundle: true,
        format: "esm",
        platform: "node",
        packages: "external",
        outfile: out,
        logLevel: "silent",
      });
      const probe = join(dir, "probe.mjs");
      writeFileSync(
        probe,
        `import { tlsDispatcherFactory } from ${JSON.stringify(out)};
         const d = tlsDispatcherFactory.create({});
         if (!d || typeof d.dispatch !== 'function') throw new Error('no dispatcher');
         console.log('ok');`,
      );
      const res = execFileSync(process.execPath, [probe], {
        cwd: resolve(__dirname, ".."),
        env: {
          ...process.env,
          NODE_PATH: resolve(__dirname, "../node_modules"),
        },
        encoding: "utf8",
      });
      expect(res.trim()).toBe("ok");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30000);
});
