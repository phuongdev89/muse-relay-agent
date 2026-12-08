import { randomUUID } from "node:crypto";
import { mkdir, open, rename, unlink } from "node:fs/promises";
import path from "node:path";

/**
 * Atomically writes text or binary data to `targetPath` by writing a sibling
 * temporary file in the same directory, flushing with `fsync`, and renaming.
 */
export async function atomicWriteFile(
  targetPath: string,
  content: string | Uint8Array,
  mode?: number,
): Promise<void> {
  const dir = path.dirname(targetPath);
  await mkdir(dir, { recursive: true });

  const base = path.basename(targetPath);
  const tmpPath = path.join(dir, `.${base}.${process.pid}.${randomUUID()}.tmp`);

  let handle: Awaited<ReturnType<typeof open>> | null = null;
  try {
    handle = await open(tmpPath, "w", mode ?? 0o644);
    if (typeof content === "string") {
      await handle.writeFile(content, { encoding: "utf8" });
    } else {
      await handle.writeFile(content);
    }
    await handle.sync();
    await handle.close();
    handle = null;

    await rename(tmpPath, targetPath);
  } catch (err) {
    if (handle) {
      await handle.close().catch(() => undefined);
    }
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

/**
 * Atomically writes pretty-printed JSON to `targetPath`.
 */
export async function atomicWriteJson(
  targetPath: string,
  value: unknown,
  mode?: number,
): Promise<void> {
  const serialized = `${JSON.stringify(value, null, 2)}\n`;
  await atomicWriteFile(targetPath, serialized, mode);
}
