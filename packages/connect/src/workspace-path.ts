/**
 * Read a workspace's main directory across DSH 0.3 and 0.4.
 *
 * DSH 0.4 turned a Workspace from "one directory" into "an environment that
 * owns directories": `Workspace.path` is gone. The registry's `create(path)`
 * and `resolveByPath(path)` still exist, but `list()` now returns Workspace
 * entities whose path has to come from
 * `registry.environments.mainDirectory(workspace.defaultEnvironmentId)`.
 *
 * The tiny adapter keeps the legacy `path` field readable (the 0.3 tests and
 * hand-built stubs still use it) while making the 0.4 shape the primary path.
 * @module dsh-connect/workspace-path
 */

/** Structural subset of a Workspace value from either DSH line. */
export interface WorkspaceLike {
  readonly title?: string;
  /** DSH ≤ 0.3 only; removed in 0.4. */
  readonly path?: string;
  /** DSH 0.4 only. */
  readonly defaultEnvironmentId?: string;
  readonly sessionIds?: readonly unknown[];
}

/** Structural subset of `ctx.workspaceRegistry` needed for path reads. */
export interface WorkspaceRegistryLike {
  list?: () => readonly WorkspaceLike[];
  environments?: {
    mainDirectory?: (id: string) => string;
  };
}

/**
 * Main directory of a workspace, or `""` when neither shape can answer.
 * Never throws: a registry whose environment record vanished is a missing
 * path, not a reason to take down a chat turn.
 */
export function workspaceDirectory(
  registry: WorkspaceRegistryLike | undefined,
  workspace: WorkspaceLike | undefined,
): string {
  if (workspace === undefined) return "";
  if (typeof workspace.path === "string") return workspace.path;
  const id = workspace.defaultEnvironmentId;
  if (typeof id === "string" && id !== "") {
    try {
      const path = registry?.environments?.mainDirectory?.(id);
      if (typeof path === "string") return path;
    } catch {
      // The workspace may have been deleted between list() and this read.
    }
  }
  return "";
}

/** Workspace rows with their resolved main directory, in registry order. */
export function workspaceRows(
  registry: WorkspaceRegistryLike | undefined,
): { path: string; title: string; sessionIds?: readonly unknown[] }[] {
  const rows: { path: string; title: string; sessionIds?: readonly unknown[] }[] = [];
  for (const workspace of registry?.list?.() ?? []) {
    const path = workspaceDirectory(registry, workspace);
    if (path === "") continue;
    rows.push({
      path,
      title: workspace.title === undefined || workspace.title === "" ? path : workspace.title,
      ...(workspace.sessionIds === undefined ? {} : { sessionIds: workspace.sessionIds }),
    });
  }
  return rows;
}

/** First workspace's main directory (`list()[0]` in registry order). */
export function firstWorkspaceDirectory(registry: WorkspaceRegistryLike | undefined): string | undefined {
  let list: readonly WorkspaceLike[];
  try {
    list = registry?.list?.() ?? [];
  } catch {
    return undefined;
  }
  // Skip a broken first workspace whose environment vanished; a later valid
  // row is still a better default than process.cwd().
  for (const workspace of list) {
    const path = workspaceDirectory(registry, workspace);
    if (path !== "") return path;
  }
  return undefined;
}
