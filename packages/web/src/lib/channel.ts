import type { ChannelEntry, ChannelPage } from "../api/queries";

/** Two letters for an author's avatar. */
export function initials(name: string): string {
  const parts = name.trim().split(/[\s._-]+/).filter(Boolean);
  if (!parts.length) return "?";
  const two = parts.length > 1 ? parts[0]![0]! + parts[1]![0]! : parts[0]!.slice(0, 2);
  return two.toUpperCase();
}

/** One of the design system's graph colours for an author, the same every time. */
export function authorColor(name: string, count = 6): number {
  let h = 0;
  for (const c of name.toLowerCase()) h = (h * 31 + c.charCodeAt(0)) >>> 0;
  return (h % count) + 1;
}

/** The web addresses typed into a note, so they are kept as links too. */
export function urlsIn(text: string): string[] {
  const out = new Set<string>();
  for (const m of text.matchAll(/\bhttps?:\/\/[^\s<>"')\]]+/g)) out.add(m[0].replace(/[.,;:!?]+$/, ""));
  return [...out];
}

/** Seconds as m:ss or h:mm:ss. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const ss = String(s % 60).padStart(2, "0");
  return h ? `${h}:${String(m).padStart(2, "0")}:${ss}` : `${m}:${ss}`;
}

/** Pages arrive newest first; the conversation reads oldest first. */
export function conversation(pages: ChannelPage[] | undefined): ChannelEntry[] {
  return (pages ?? []).flatMap((p) => p.entries).slice().reverse();
}

/** A file name for a recording made in the browser, with the extension its format needs. */
export function recordingName(mime: string, at = new Date()): string {
  const ext = /mp4|aac|m4a/.test(mime) ? "m4a" : /ogg/.test(mime) ? "ogg" : /wav/.test(mime) ? "wav" : "webm";
  return `voice-note-${at.toISOString().replace(/[-:]/g, "").slice(0, 15)}.${ext}`;
}

/** The answer a confirmation button sends, and what the server's outcome means in words. */
export const OUTCOME: Record<string, string> = {
  accepted: "Marked as still in force",
  rejected: "Marked as no longer in force",
  recorded: "Recorded as a decision",
  skipped: "Skipped; it won't be asked again",
};

/** The address of a link, without the scheme, for a chip. */
export function shortUrl(url: string): string {
  try {
    const u = new URL(url);
    const path = u.pathname.replace(/\/+$/, "");
    return `${u.host}${path.length > 28 ? `${path.slice(0, 27)}…` : path}`;
  } catch {
    return url;
  }
}
