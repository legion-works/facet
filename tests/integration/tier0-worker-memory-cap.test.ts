import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { FacetClient, publishArtifact, readBack } from "../../src/cli/client";
import { startFacetService, type RunningService } from "../../src/service/server";
import type { Tier0Input } from "../../src/shared/contracts/validation";
import { FacetError } from "../../src/shared/errors/facet-error";
import { createQuietLogger } from "../../src/shared/logging/logger";
import { TIER0_TIMEOUT_MS } from "../../src/validation/sandbox/limits";
import {
  createTier0Runner,
  createTier0RunnerForTests,
  probeTier0Isolation,
} from "../../src/validation/tier0/runner";

const MIB = 1024 * 1024;

function isLive(pid: number): boolean {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    const state = stat[stat.lastIndexOf(")") + 2];
    return state !== "Z" && state !== "X";
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "ENOENT" && code !== "ESRCH") throw error;
    return false;
  }
}

test.skipIf(!existsSync("/proc/self/status") || !probeTier0Isolation().available)(
  "publish rejects excess resident memory in the worker group and serves the next artifact",
  async () => {
    const root = mkdtempSync(join(tmpdir(), "facet-memory-cap-"));
    const workerEntry = join(root, "worker.ts");
    const helperEntry = join(root, "helper.ts");
    const childPidFile = join(root, "child-pid");
    const grandchildPidFile = join(root, "grandchild-pid");
    const productionWorker = resolve(import.meta.dir, "../../src/validation/tier0/worker-entry.ts");
    const source = Uint8Array.from(new TextEncoder().encode("# Report under allocation test"));
    const sha = createHash("sha256").update(source).digest("hex");
    const pids: number[] = [];
    const runner = createTier0RunnerForTests(0, {
      workerEntry,
      timeoutMs: TIER0_TIMEOUT_MS * 2,
      onWorkerSpawn: (pid) => pids.push(pid),
    });
    let service: RunningService | undefined;
    let observedBytes: unknown;
    try {
      // No process uses 1 GiB, but the group total is more than 1 GiB.
      // Keep the leaf alive to check the effect of the group signal.
      await Bun.write(
        helperEntry,
        `const leaf = process.argv[2] === "leaf";
const pages = [];
const child = leaf ? null : Bun.spawn([process.execPath, import.meta.path, "leaf"], {
  stdin: "ignore", stdout: "ignore", stderr: "inherit",
});
if (child) await Bun.write(${JSON.stringify(grandchildPidFile)}, String(child.pid));
for (let i = 0; i < 36; ++i) {
  const chunk = Buffer.allocUnsafeSlow(${16 * MIB});
  for (let offset = 0; offset < chunk.length; offset += 4096) chunk[offset] = 1;
  pages.push(chunk);
  await Bun.sleep(25);
}
if (child) await child.exited;
else await Bun.sleep(3000);
if (pages.at(-1)[0] !== 1) process.exitCode = 3;
`,
      );
      await Bun.write(
        workerEntry,
        `import { writeFileSync } from "node:fs";
import { runWorkerLoop } from ${JSON.stringify(productionWorker)};

process.exitCode = await runWorkerLoop(
  Bun.stdin.stream().getReader(),
  (response) => {
    if (JSON.parse(response).result.revisionSha === ${JSON.stringify(sha)}) {
      const child = Bun.spawn([process.execPath, ${JSON.stringify(helperEntry)}], {
        stdin: "ignore", stdout: "ignore", stderr: "inherit",
      });
      writeFileSync(${JSON.stringify(childPidFile)}, String(child.pid));
      void child.exited.then((code) => {
        if (code !== 0) process.exit(code);
        process.stdout.write(response);
      });
      return;
    }
    process.stdout.write(response);
  },
  (message) => process.stderr.write(message),
);
`,
      );
      service = await startFacetService({
        dbPath: join(root, "facet.sqlite"),
        installTokenPath: join(root, "install.token"),
        promoteTokenPath: join(root, "promote.token"),
        lockPath: join(root, "facet.lock"),
        evidencePath: join(root, "evidence"),
        logger: createQuietLogger({ component: "memory-cap-integration" }),
        tier0Runner: Object.assign(
          async (input: Tier0Input) => {
            try {
              return await runner(input);
            } catch (error) {
              if (error instanceof FacetError) observedBytes = error.details?.["observedBytes"];
              throw error;
            }
          },
          { close: () => runner.close?.() },
        ),
      });
      const client = new FacetClient({ baseUrl: service.url, installToken: service.installToken });
      const rejected = await publishArtifact(client, {
        artifactType: "markdown",
        bytes: source.buffer,
      });
      const failure = await readBack(client, { ...rejected, tier: 0 });
      expect(failure.verdict.status).toBe("error");
      expect(failure.verdict.observed.discriminativeErrors).toEqual([
        { code: "tier0_memory_cap", message: "The artifact needs too much memory for Tier 0." },
      ]);
      if (typeof observedBytes !== "number") throw new Error("No memory sample in the error");
      console.log(`Tier 0 group RSS at kill: ${(observedBytes / MIB).toFixed(1)} MiB`);
      expect(observedBytes).toBeGreaterThan(1024 * MIB);
      expect(observedBytes).toBeLessThanOrEqual(1280 * MIB);

      const group = [
        pids[0]!,
        Number(readFileSync(childPidFile, "utf8")),
        Number(readFileSync(grandchildPidFile, "utf8")),
      ];
      expect(group.every((pid) => Number.isSafeInteger(pid) && pid > 0)).toBe(true);
      expect(new Set(group).size).toBe(3);
      const deadline = Date.now() + 2000;
      while (group.some(isLive) && Date.now() < deadline) await Bun.sleep(10);
      expect(group.filter(isLive)).toEqual([]);

      const next = await publishArtifact(client, {
        artifactType: "markdown",
        bytes: Uint8Array.from(new TextEncoder().encode("# Next report")).buffer,
      });
      expect((await readBack(client, { ...next, tier: 0 })).verdict.status).toBe("ok");
      expect(pids).toHaveLength(2);
      expect(pids[0]).not.toBe(pids[1]);
    } finally {
      try {
        await service?.stop();
      } finally {
        runner.close?.();
        rmSync(root, { recursive: true, force: true });
      }
    }
  },
  TIER0_TIMEOUT_MS * 3 + 5000,
);

test.skipIf(!probeTier0Isolation().available)(
  "the capped worker parses a good artifact of every type",
  async () => {
    const examples = [
      ["status-report.md", "markdown"],
      ["legion-sequence.mmd", "mermaid"],
      ["metric-card.svg", "svg"],
      ["timeseries.vl.json", "chart"],
      ["fleet-dashboard.html", "html"],
      ["capacity-report.tsx", "tsx", "static"],
      ["tsx-interactive-counter.tsx", "tsx", "interactive"],
    ] as const;
    const runner = createTier0Runner(0);
    try {
      for (const [file, artifactType, execution] of examples) {
        const source = Uint8Array.from(
          readFileSync(join(import.meta.dir, "../../templates", file)),
        );
        const result = await runner({
          revisionSha: createHash("sha256").update(source).digest("hex"),
          artifactType,
          renderer: "svg",
          source,
          lexical: {
            rendererRootSvgCount: 0,
            mermaidNodeCount: 0,
            visibleSvgCount: 0,
            opaqueRegionCount: 0,
            externalImageCount: 0,
          },
          ...(execution === undefined ? {} : { execution }),
        });
        expect([file, result.status]).toEqual([file, "ok"]);
      }
    } finally {
      runner.close?.();
    }
  },
  TIER0_TIMEOUT_MS * 3,
);
