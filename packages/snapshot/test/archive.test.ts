import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createWriteStream } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { describe, expect, it } from "vitest";
import { packDirectory, unpackArchive } from "../src/index.js";

describe("snapshot archive", () => {
  it("packs a folder and unpacks it unchanged, long paths included", async () => {
    const src = await mkdtemp(join(tmpdir(), "kg-pack-"));
    const deep = join(src, "blobs", "sha256", "ab", "x".repeat(60), "y".repeat(40));
    await mkdir(deep, { recursive: true });
    await writeFile(join(src, "manifest.json"), '{"format":1}');
    await writeFile(join(deep, "z".repeat(90) + ".bin"), Buffer.alloc(1500, 7));
    await writeFile(join(src, "empty.txt"), "");
    const tar = join(await mkdtemp(join(tmpdir(), "kg-tar-")), "s.tar");
    await pipeline(packDirectory(src), createWriteStream(tar));
    const out = await mkdtemp(join(tmpdir(), "kg-unpack-"));
    expect(await unpackArchive(tar, out)).toBe(3);
    expect(await readFile(join(out, "manifest.json"), "utf8")).toBe('{"format":1}');
    expect(await readFile(join(out, "blobs", "sha256", "ab", "x".repeat(60), "y".repeat(40), "z".repeat(90) + ".bin"))).toEqual(Buffer.alloc(1500, 7));
    expect(await readFile(join(out, "empty.txt"), "utf8")).toBe("");
  });

  it("refuses archives that expand past the limit", async () => {
    const src = await mkdtemp(join(tmpdir(), "kg-pack-"));
    await writeFile(join(src, "big.bin"), Buffer.alloc(4096));
    const tar = join(await mkdtemp(join(tmpdir(), "kg-tar-")), "s.tar");
    await pipeline(packDirectory(src), createWriteStream(tar));
    await expect(unpackArchive(tar, await mkdtemp(join(tmpdir(), "kg-unpack-")), 1000)).rejects.toThrow(/size limit/);
  });
});
