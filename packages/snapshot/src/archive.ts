import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, open, readdir, stat } from "node:fs/promises";
import { dirname, join, relative, resolve, sep } from "node:path";
import { Readable } from "node:stream";
import { pipeline as streamPipeline } from "node:stream/promises";
import { InputError } from "@kg/core";

/**
 * A snapshot folder as one file, for download and upload over HTTP: a plain POSIX tar (ustar) of
 * regular files. The record and vector files inside are gzipped already, so the archive is not.
 * Only what this module writes is read back: regular files and folders, relative paths, no links.
 */

const BLOCK = 512;

function octal(n: number, width: number): string {
  return n.toString(8).padStart(width - 1, "0") + "\0";
}

function header(name: string, size: number, mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK, 0);
  let base = name;
  let prefix = "";
  if (Buffer.byteLength(name) > 100) {
    const cut = name.lastIndexOf("/", 155);
    if (cut <= 0 || Buffer.byteLength(name.slice(cut + 1)) > 100) throw new InputError(`path too long for the archive: ${name}`);
    prefix = name.slice(0, cut);
    base = name.slice(cut + 1);
  }
  h.write(base, 0, 100, "utf8");
  h.write(octal(0o644, 8), 100, 8, "ascii");
  h.write(octal(0, 8), 108, 8, "ascii");
  h.write(octal(0, 8), 116, 8, "ascii");
  h.write(octal(size, 12), 124, 12, "ascii");
  h.write(octal(Math.floor(mtime / 1000), 12), 136, 12, "ascii");
  h.write("        ", 148, 8, "ascii");
  h.write("0", 156, 1, "ascii");
  h.write("ustar\0", 257, 6, "ascii");
  h.write("00", 263, 2, "ascii");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(octal(sum, 7) + " ", 148, 8, "ascii");
  return h;
}

async function walk(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(p)));
    else if (e.isFile()) out.push(p);
  }
  return out.sort();
}

/** Streams every regular file under `dir` as a tar archive. */
export function packDirectory(dir: string): Readable {
  async function* gen(): AsyncGenerator<Buffer> {
    for (const file of await walk(dir)) {
      const st = await stat(file);
      yield header(relative(dir, file).split(sep).join("/"), st.size, st.mtimeMs);
      for await (const chunk of createReadStream(file)) yield chunk as Buffer;
      const pad = (BLOCK - (st.size % BLOCK)) % BLOCK;
      if (pad) yield Buffer.alloc(pad, 0);
    }
    yield Buffer.alloc(BLOCK * 2, 0);
  }
  return Readable.from(gen());
}

function field(h: Buffer, start: number, len: number): string {
  const raw = h.subarray(start, start + len);
  const end = raw.indexOf(0);
  return raw.subarray(0, end === -1 ? len : end).toString("utf8");
}

/**
 * Unpacks an archive file into `dir`, refusing anything that is not a plain file or folder, and any
 * path that would land outside `dir`. `maxBytes` bounds what the archive may expand to.
 */
export async function unpackArchive(archive: string, dir: string, maxBytes = 64 * 1024 ** 3): Promise<number> {
  const root = resolve(dir);
  await mkdir(root, { recursive: true });
  const fh = await open(archive, "r");
  let pos = 0;
  let files = 0;
  let total = 0;
  try {
    const h = Buffer.alloc(BLOCK);
    for (;;) {
      const { bytesRead } = await fh.read(h, 0, BLOCK, pos);
      if (bytesRead < BLOCK) throw new InputError("the archive ends early");
      pos += BLOCK;
      if (h.every((b) => b === 0)) return files;
      if (field(h, 257, 5) !== "ustar") throw new InputError("not a snapshot archive (ustar tar expected)");
      const stored = Number.parseInt(field(h, 148, 8).trim(), 8);
      let sum = 0;
      for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 32 : h[i]!;
      if (sum !== stored) throw new InputError("the archive is damaged (header checksum)");
      const prefix = field(h, 345, 155);
      const name = (prefix ? `${prefix}/` : "") + field(h, 0, 100);
      const size = Number.parseInt(field(h, 124, 12).trim() || "0", 8);
      const type = field(h, 156, 1) || "0";
      if (!Number.isFinite(size) || size < 0) throw new InputError(`bad size for ${name}`);
      const target = resolve(root, name);
      if (!name || name.startsWith("/") || name.split("/").includes("..") || (target !== root && !target.startsWith(root + sep))) throw new InputError(`refusing path ${name}`);
      if (type === "5") {
        await mkdir(target, { recursive: true });
        continue;
      }
      if (type !== "0") throw new InputError(`refusing ${name}: only plain files are accepted`);
      total += size;
      if (total > maxBytes) throw new InputError("the archive expands beyond the size limit");
      await mkdir(dirname(target), { recursive: true });
      if (size === 0) await (await open(target, "w")).close();
      else await streamPipeline(fh.createReadStream({ start: pos, end: pos + size - 1, autoClose: false }), createWriteStream(target));
      pos += Math.ceil(size / BLOCK) * BLOCK;
      files += 1;
    }
  } finally {
    await fh.close();
  }
}
