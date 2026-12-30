import { constants, type BigIntStats, type Stats } from "node:fs";
import { isAbsolute } from "node:path";
import * as fsFiles from "node:fs/promises";
import { basename, extname, join, relative } from "node:path";

export const MAX_FILE_BYTES = 20 * 1024 * 1024;
export const FEISHU_IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".webp", ".gif"]);

export type FileReadError = "outside" | "missing" | "directory" | "invalid" | "too-large";
export type FileReadResult =
  | { data: Buffer; filename: string; path: string }
  | { error: FileReadError; path: string };

/** Open, size-check and fully read a resolved file, rejecting symlinks and replacements. */
async function readVerifiedFile(requested: string, limit: number): Promise<FileReadResult> {
  let handle;
  let path = requested;
  try {
    if (!Number.isSafeInteger(limit) || limit < 0) return { error: "invalid", path };
    // Refuse reparse-point directory entries instead of trying to race-check
    // a pathname that can be swapped between resolution and open on Windows.
    const target = await fsFiles.lstat(requested);
    if (target.isSymbolicLink()) return { error: "outside", path };
    path = await fsFiles.realpath(requested);
    if ((await fsFiles.lstat(path)).isSymbolicLink()) return { error: "outside", path };
    handle = await fsFiles.open(path, constants.O_RDONLY, 0o600);
    const before: Stats | BigIntStats = await handle.stat();
    if (before.isDirectory()) return { error: "directory", path };
    if (!before.isFile()) return { error: "invalid", path };
    if (before.size > limit) return { error: "too-large", path };
    const data = Buffer.allocUnsafe(Number(before.size));
    let offset = 0;
    while (offset < data.length) {
      const got = await handle.read(data, offset, data.length - offset, offset);
      if (got.bytesRead === 0) return { error: "missing", path };
      offset += got.bytesRead;
    }
    const extra = Buffer.allocUnsafe(1);
    if ((await handle.read(extra, 0, 1, data.length)).bytesRead > 0) return { error: "too-large", path };
    const after: Stats | BigIntStats = await handle.stat();
    const rootEntry = await fsFiles.realpath(requested);
    if (rootEntry !== path || after.ino !== before.ino || after.dev !== before.dev || after.ctimeMs !== before.ctimeMs || after.size !== before.size) {
      return { error: "outside", path };
    }
    return { data, filename: basename(path), path };
  } catch (error) {
    if (process.env.DSH_REVIEW_FILE_ERROR === '1') console.log(String(error));
    return { error: "missing", path };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Resolve once to the canonical file; never grant access using an extra
 * directory without an explicit absolute path and real file location. */
export async function readOutboundFile(arg: string, workDir: string, extras: readonly string[] = [], limit = MAX_FILE_BYTES): Promise<FileReadResult> {
  if (!arg || /[\u0000-\u001f]/.test(arg)) return { error: "invalid", path: arg };
  const requested = isAbsolute(arg) ? arg : join(workDir, arg);
  try {
    const roots = await Promise.all([workDir, ...extras].map(entry => fsFiles.realpath(isAbsolute(entry) ? entry : join(workDir, entry))));
    const path = await fsFiles.realpath(requested);
    const inside = roots.some(root => {
      const part = relative(root, path);
      return part !== "" && part !== ".." && !part.startsWith(".." + "/") && !part.startsWith("..\\") && !part.split(/[/\\]/).includes("..");
    });
    if (!inside) return { error: "outside", path };
    return await readVerifiedFile(requested, limit);
  } catch (error) {
    if (process.env.DSH_REVIEW_FILE_ERROR === '1') console.log(String(error));
    return { error: "missing", path: requested };
  }
}

/**
 * Read a file explicitly declared as a deliverable.
 *
 * `present` is a model-selected declaration, not user consent to upload a
 * host file. Automatic delivery therefore uses the same explicit workspace
 * boundary as `/send` (plus configured workspaces), with the same symlink,
 * size and replacement checks. Files outside it need a human-authorized path.
 */
export async function readDeliverableFile(arg: string, workDir: string, extras: readonly string[] = [], limit = MAX_FILE_BYTES): Promise<FileReadResult> {
  return readOutboundFile(arg, workDir, extras, limit);
}
export function classifyFeishuFile(filename: string): "image" | "file" {
  return FEISHU_IMAGE_EXTENSIONS.has(extname(filename).toLowerCase()) ? "image" : "file";
}
