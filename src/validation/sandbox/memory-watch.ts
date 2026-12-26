import type { ChildProcess } from "node:child_process";
import { existsSync, readFileSync, readdirSync } from "node:fs";

import { FacetError } from "../../shared/errors/facet-error";
import { TIER0_MEMORY_CAP_BYTES } from "./limits";

const SAMPLE_INTERVAL_MS = 50;

function readProcess<T>(read: () => T): T | undefined {
  try {
    return read();
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === "ENOENT" || code === "ESRCH") return undefined;
    throw error;
  }
}

function residentBytes(pids: Set<number>, group: number): number {
  let kibibytes = 0;
  for (const pid of pids) {
    const status = readProcess(() => readFileSync(`/proc/${pid}/status`, "utf8"));
    if (status === undefined || Number(/^NSpgid:\s+(\d+)/m.exec(status)?.[1]) !== group) {
      pids.delete(pid);
      continue;
    }
    for (const field of status.matchAll(/^Rss(?:Anon|Shmem):\s+(\d+) kB$/gm)) {
      kibibytes += Number(field[1]);
    }
    const tasks = `/proc/${pid}/task`;
    // `/proc` lists children for each task. It does not list them for the full process.
    for (const tid of readProcess(() => readdirSync(tasks)) ?? []) {
      const children = readProcess(() => readFileSync(`${tasks}/${tid}/children`, "utf8"))?.trim();
      if (children) for (const child of children.split(/\s+/)) pids.add(Number(child));
    }
  }
  return kibibytes * 1024;
}

export function watchProcessGroupMemory(
  worker: ChildProcess,
  onFailure: (error: FacetError) => void,
): void {
  const group = worker.pid;
  if (group === undefined || !existsSync("/proc/self/status")) return;
  // Keep known group members when their parent stops.
  const pids = new Set([group]);
  const stop = () => clearInterval(timer);
  const timer = setInterval(() => {
    let observedBytes: number;
    try {
      observedBytes = residentBytes(pids, group);
    } catch (cause) {
      stop();
      onFailure(
        new FacetError("tier0_unavailable", "Cannot read Tier 0 worker memory use.", { cause }),
      );
      return;
    }
    if (observedBytes <= TIER0_MEMORY_CAP_BYTES) return;
    stop();
    onFailure(
      new FacetError("tier0_memory_cap", "The artifact needs too much memory for Tier 0.", {
        details: { observedBytes, capBytes: TIER0_MEMORY_CAP_BYTES },
      }),
    );
  }, SAMPLE_INTERVAL_MS).unref();
  worker.once("exit", stop);
  worker.once("error", stop);
}
