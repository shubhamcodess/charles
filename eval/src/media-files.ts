/**
 * Real picture and recording files for the media questions, so real vision, OCR and speech models
 * have something to read. Pictures are SVG diagrams rendered to PNG by Quick Look; meetings are
 * spoken with the system voices and joined by ffmpeg. Needs macOS (`say`, `qlmanage`) and ffmpeg.
 */
import { execFile } from "node:child_process";
import { mkdtemp, readdir, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);

export async function assertRealMediaTools(): Promise<void> {
  for (const [cmd, args] of [["say", ["-v", "?"]], ["qlmanage", ["-h"]], ["ffmpeg", ["-version"]]] as const) {
    try {
      await run(cmd, [...args]);
    } catch (e) {
      // qlmanage -h exits non-zero but exists; only a missing binary matters.
      if ((e as NodeJS.ErrnoException).code === "ENOENT") throw new Error(`real media fixtures need ${cmd} (macOS with ffmpeg installed)`);
    }
  }
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

export interface DiagramSpec {
  title: string;
  from: string;
  to: string;
  label: string;
}

/** A two-box architecture diagram with a labelled arrow, as a square PNG. */
export async function renderDiagramPng(out: string, d: DiagramSpec): Promise<void> {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="1000" height="1000" viewBox="0 0 1000 1000">
<rect width="1000" height="1000" fill="#ffffff"/>
<defs><marker id="a" markerWidth="12" markerHeight="12" refX="10" refY="6" orient="auto"><path d="M0,0 L12,6 L0,12 z" fill="#222"/></marker></defs>
<text x="500" y="120" font-family="Helvetica" font-size="40" text-anchor="middle" fill="#111">${esc(d.title)}</text>
<rect x="250" y="220" width="500" height="140" rx="14" fill="#e8f0ff" stroke="#2050a0" stroke-width="4"/>
<text x="500" y="302" font-family="Helvetica" font-size="40" text-anchor="middle">${esc(d.from)}</text>
<line x1="500" y1="360" x2="500" y2="635" stroke="#222" stroke-width="5" marker-end="url(#a)"/>
<text x="500" y="505" font-family="Helvetica" font-size="28" text-anchor="middle" fill="#222" stroke="#ffffff" stroke-width="10" paint-order="stroke">${esc(d.label)}</text>
<rect x="250" y="640" width="500" height="140" rx="14" fill="#fff4e0" stroke="#a06010" stroke-width="4"/>
<text x="500" y="722" font-family="Helvetica" font-size="40" text-anchor="middle">${esc(d.to)}</text>
</svg>`;
  const dir = await mkdtemp(join(tmpdir(), "kg-svg-"));
  try {
    await writeFile(join(dir, "d.svg"), svg);
    await run("qlmanage", ["-t", "-s", "1000", "-o", dir, join(dir, "d.svg")]);
    const png = (await readdir(dir)).find((f) => f.endsWith(".png"));
    if (!png) throw new Error("Quick Look did not render the diagram");
    await rename(join(dir, png), out);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

export interface Turn {
  voice: string;
  text: string;
}

/** Each turn is spoken by its voice and padded or cut to `seconds`, so turn k starts at k * seconds. */
export async function speakMeeting(out: string, turns: Turn[], seconds = 30): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "kg-say-"));
  try {
    const parts: string[] = [];
    for (const [k, t] of turns.entries()) {
      const aiff = join(dir, `t${k}.aiff`);
      const wav = join(dir, `t${k}.wav`);
      await run("say", ["-v", t.voice, "-r", "185", "-o", aiff, t.text]);
      await run("ffmpeg", ["-y", "-loglevel", "error", "-i", aiff, "-af", "apad", "-t", String(seconds), "-ar", "16000", "-ac", "1", wav]);
      parts.push(`file '${wav}'`);
    }
    await writeFile(join(dir, "list.txt"), parts.join("\n"));
    await run("ffmpeg", ["-y", "-loglevel", "error", "-f", "concat", "-safe", "0", "-i", join(dir, "list.txt"), "-c:a", "aac", "-b:a", "64k", out]);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}
