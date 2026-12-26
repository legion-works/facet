/**
 * Resource caps applied to the Tier 0 parse worker.
 *
 * Each cap is named and exposed so tests, the runner, and the netns
 * wrapper can agree on a single value. A failing cap produces a typed
 * Tier 0 failure (timeout, output cap, …) that the parent maps to a
 * `Tier0Result` (or, when the worker cannot even start, a typed
 * `FacetError`).
 */

/** Wall-clock budget for one Tier 0 worker invocation. */
export const TIER0_TIMEOUT_MS = 5_000;

/**
 * TSX includes worker boot, a cold Bun.build, and static SSR in this budget:
 * the parent starts the timer before the pooled worker has imported Bun and React.
 */
export const TIER0_TSX_COLD_P95_BASELINE_MS = 250;
export const TIER0_TSX_CONTENTION_FACTOR = 3;
export const TIER0_TSX_TIMEOUT_MS = 2_000;

/**
 * Maximum number of bytes the worker may write to STDOUT before the
 * parent truncates the stream and records a typed protocol error.
 * The cap accommodates bounded compiled TSX evidence while still
 * catching an unbounded or misbehaving worker.
 */
export const TIER0_OUTPUT_CAP_BYTES = 4 * 1024 * 1024;

/** Maximum NDJSON request line accepted by the long-lived Tier 0 worker. */
export const TIER0_INPUT_CAP_BYTES = 8 * 1024 * 1024;

/** Limit for anonymous and shared resident memory in the worker group, in bytes. */
export const TIER0_MEMORY_CAP_BYTES = 1024 ** 3;

/**
 * RLIMIT_DATA limits private writable memory between samples. It includes Bun's reservations.
 * These reservations do not use physical memory until Bun writes to them.
 * The largest measured VmData was 10,490,256 KiB for `interactive-delayed.tsx`.
 */
export const TIER0_DATA_LIMIT_BYTES = 24 * 1024 ** 3;
