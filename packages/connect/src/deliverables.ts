/**
 * Read the files an agent explicitly declared with DSH 0.4's `present` tool.
 *
 * `present` appends a durable `deliverables/presented` session event after a
 * successful tool result. The event contains paths and optional descriptions,
 * never file bytes; it is emitted only for declarations the tool accepted.
 * @module dsh-connect/deliverables
 */

export interface PresentedFile {
  path: string;
  description?: string;
}

interface SessionEventLike {
  readonly type?: unknown;
  readonly seq?: unknown;
  readonly data?: unknown;
}

/**
 * Collect unique paths from `deliverables/presented` events after `afterSeq`.
 *
 * The input is intentionally structural: older DSH versions have no such event,
 * and the 0.4 declaration lives in a package that is not a runtime dependency.
 * Duplicate declarations of the same path within the turn are delivered once.
 */
export function collectPresentedFiles(events: readonly unknown[], afterSeq: number): PresentedFile[] {
  const found = new Map<string, PresentedFile>();
  for (const raw of events) {
    const event = raw as SessionEventLike;
    if (event?.type !== "deliverables/presented") continue;
    if (typeof event.seq === "number" && event.seq <= afterSeq) continue;
    const data = event.data;
    if (data === null || typeof data !== "object") continue;
    const files = (data as { files?: unknown }).files;
    if (!Array.isArray(files)) continue;
    for (const item of files) {
      if (item === null || typeof item !== "object") continue;
      const { path, description } = item as { path?: unknown; description?: unknown };
      if (typeof path !== "string" || path.trim() === "") continue;
      if (!found.has(path)) {
        found.set(path, {
          path,
          ...(typeof description === "string" && description.trim() !== "" ? { description } : {}),
        });
      }
    }
  }
  return [...found.values()];
}
