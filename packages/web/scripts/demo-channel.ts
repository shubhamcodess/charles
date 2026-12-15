// The interview channel for the demo: a short conversation (a note with a file and a ticket link, a
// voice note, a decision posted by its author), and a stand-in for the speech model, so a note recorded
// in the browser comes back with a transcript line that says what a real server would do.
import { mkdir, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { Channel, type ChannelDeps } from "@kg/ledger";
import type { TranscriptPiece, Transcriber } from "@kg/inference";
import { toneWav } from "./demo-media.js";

const SEEDED = "standup-voice-note.wav";

/** No speech model runs in the demo: the seeded voice note has its words, anything else a stand-in line. */
export class DemoTranscriber implements Transcriber {
  readonly model = "demo-transcriber";
  async transcribe(path: string): Promise<TranscriptPiece[]> {
    if (basename(path).endsWith(SEEDED)) {
      return [
        { start: 0, end: 38, speaker: "Raj", text: "Quick note after standup. The reservation sweeper now runs every minute, and holds that are older than fifteen minutes get released." },
        { start: 38, end: 74, speaker: "Raj", text: "We tried thirty seconds first but it doubled the load on the stock ledger during the sale, so we went back to one minute." },
        { start: 74, end: 104, speaker: "Raj", text: "If carts start expiring too early again, look at INV-4 and the cart validation in ORD-7 before touching the hold time." },
      ];
    }
    return [{ start: 0, end: 5, text: "The demo has no speech model, so this line stands in for the transcript. A real server transcribes the note on this machine." }];
  }
}

/** A few entries, oldest first, so the conversation reads in order. Files go where uploads would. */
export async function seedDemoChannel(deps: ChannelDeps, uploadsDir: string, projectId: string): Promise<void> {
  // Posted over the last two weeks, so the times read like a real conversation.
  let at = new Date();
  const channel = new Channel({ ...deps, clock: () => at.toISOString() });
  const when = (daysAgo: number, hour: number) => {
    at = new Date(Date.now() - daysAgo * 86_400_000);
    at.setUTCHours(hour, 12, 0, 0);
  };
  const dir = join(uploadsDir, "channel", projectId);
  await mkdir(dir, { recursive: true });
  const notes = join(dir, "20261201090000-payments-review-notes.md");
  await writeFile(notes, "# Payments review, Dec 1\n\n- Refunds over 500 euros: finance signs off as the second approver.\n- Soft declines: one retry after 30 seconds (PAY-12).\n- Open: who owns the refund audit export.\n");
  when(12, 9);
  await channel.post(projectId, { author: "meera", text: "Notes from the payments review are attached. The refund approver rule is the part people keep asking about.", attachments: [notes], links: ["https://acme.atlassian.net/browse/PAY-12"] });
  const voice = join(dir, `20261203101500-${SEEDED}`);
  await writeFile(voice, toneWav(104, [0, 38, 74]));
  when(8, 5);
  await channel.post(projectId, { author: "raj", audio: voice });
  when(8, 6);
  await channel.post(projectId, { author: "ankit", text: "Expired stock holds are released by the sweeper every minute; holds last 15 minutes.", decision: true, scope: ["InventoryService", "INV-4"] });
  when(1, 11);
  await channel.post(projectId, { author: "priya", text: "Heads up: the outbox relay change is live in staging. The old three-retry rule in the notifications page is out of date now.", links: ["https://acme.atlassian.net/browse/NOT-9"] });
}
