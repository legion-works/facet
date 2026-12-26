import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { spawnDirectWorker } from "../../src/validation/sandbox/netns";
import { TIER0_TIMEOUT_MS } from "../../src/validation/sandbox/limits";

function readLimitLine(child: ReturnType<typeof spawnDirectWorker>): Promise<string> {
  return new Promise((resolve, reject) => {
    let buffer = "";
    const timer = setTimeout(
      () => reject(new Error("worker did not report its ulimit within the timeout")),
      TIER0_TIMEOUT_MS,
    );
    const stdout = child.stdout;
    const stderr = child.stderr;
    if (stdout === null || stderr === null) throw new Error("worker spawned without pipes");
    stdout.setEncoding("utf8");
    stdout.on("data", (chunk: string) => {
      buffer += chunk;
      const newline = buffer.indexOf("\n");
      if (newline >= 0) {
        clearTimeout(timer);
        resolve(buffer.slice(0, newline).trim());
      }
    });
    stderr.setEncoding("utf8");
    stderr.on("data", (chunk: string) => {
      clearTimeout(timer);
      reject(new Error(`worker stderr: ${chunk}`));
    });
    child.on("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

describe("Tier 0 worker data limit", () => {
  test.skipIf(!existsSync("/proc/self/limits"))(
    "the worker inherits a 24 GiB RLIMIT_DATA hard limit",
    async () => {
      // Read the kernel limit to check that the shell applies `ulimit -d`.
      const child = spawnDirectWorker([
        "-e",
        "const fs = require('fs'); " +
          "const line = fs.readFileSync('/proc/self/limits', 'utf8')" +
          ".split('\\n').find((c) => c.startsWith('Max data size')); " +
          "console.log(line.split(/\\s+/).slice(3, 5).join(' '));",
      ]);
      try {
        const reported = await readLimitLine(child);
        // The kernel reports bytes, but the shell input unit is KiB.
        const expectedBytes = 24 * 1024 ** 3;
        expect(reported).toBe(`${expectedBytes} ${expectedBytes}`);
      } finally {
        child.kill("SIGKILL");
      }
    },
    TIER0_TIMEOUT_MS + 10_000,
  );
});
