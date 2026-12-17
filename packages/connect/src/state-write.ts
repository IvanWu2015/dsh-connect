import { closeSync, fsyncSync, linkSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { basename, dirname, join } from "node:path";

/** The previous complete generation is retained separately from the primary. */
export const backupFor = (file: string): string => join(dirname(file), `.${basename(file)}.valid`);

/** Keep the previous primary until its replacement and recovery copy are in
 * place. Creation is explicit because a missing primary is usually an error. */
export function replaceFile(file: string, content: string, mayCreate = true): boolean {
  let fd: number | undefined;
  let scratch: string | undefined;
  const dir = dirname(file), tmp = join(dir, `.${basename(file)}.write-${process.pid}-${randomUUID()}`);
  scratch = join(dir, `.${basename(file)}.previous-${randomUUID()}`);
  try {
    mkdirSync(dir, { recursive: true });
    fd = openSync(tmp, "wx", 0o600);
    writeFileSync(fd, content, "utf8");
    fsyncSync(fd);
    closeSync(fd); fd = undefined;
    try { linkSync(file, scratch); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT" && mayCreate) scratch = undefined;
      else {
        const code = (error as NodeJS.ErrnoException).code;
        if (!["EPERM", "EACCES", "ENOTSUP", "EXDEV"].includes(code ?? "")) throw error;
        const st = readFileSync(file);
        fd = openSync(scratch!, "wx", 0o600);
        writeFileSync(fd, st);
        fsyncSync(fd); closeSync(fd); fd = undefined;
      }
    }
    renameSync(tmp, file);
    if (scratch !== undefined) {
      const old = backupFor(file), pending = scratch;
      try { renameSync(pending, old); } catch (error) {
        if (!["EEXIST", "EPERM", "EXDEV"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
        // Windows may not atomically replace the backup. The new primary is
        // already installed, so replacing the old generation no longer loses it.
        rmSync(old, { force: true }); renameSync(pending, old);
      }
      scratch = undefined;
    }
    try { const dirFd = openSync(dir, "r"); try { fsyncSync(dirFd); } finally { closeSync(dirFd); } } catch { /* Windows */ }
    return true;
  } catch {
    if (fd !== undefined) try { closeSync(fd); } catch { /* already closed */ }
    for (const scratchFile of [tmp, scratch]) if (scratchFile !== undefined) try { rmSync(scratchFile, { force: true }); } catch { /* already moved/deleted */ }
    return false;
  }
}

export function readState<T>(file: string, restore: (input: unknown) => T | undefined): { value: T | undefined; error?: unknown; recovered: boolean } {
  let first: unknown;
  for (const [i, path] of [file, backupFor(file)].entries()) {
    try {
      const value = restore(JSON.parse(readFileSync(path, "utf8")));
      if (value !== undefined) return { value, recovered: i !== 0 };
      if (i === 0) first = new Error("invalid state document shape");
    } catch (error) { if (i === 0 || first !== undefined) first ??= error; }
  }
  return first === undefined ? { value: undefined, recovered: false } : { value: undefined, error: first, recovered: false };
}
