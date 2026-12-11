import { mkdtempSync, writeFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import {
  HashingEmbedder,
  HeuristicDecisionModel,
  htmlToMarkdown,
  LexicalReranker,
  loadRegistry,
  markdownSections,
  NativeConverter,
  OllamaVision,
  parseSubtitles,
  SubtitleTranscriber,
  vectorIndexName,
} from "../src/index.js";

const cos = (a: number[], b: number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);

describe("fakes", () => {
  it("hashing embedder is deterministic, normalized and roughly semantic", async () => {
    const e = new HashingEmbedder(256);
    const [a, b, c] = await e.embed([{ text: "order service retries payment" }, { text: "payment retries in OrderService" }, { text: "kubernetes ingress tls" }], "document");
    expect(Math.abs(cos(a!, a!) - 1)).toBeLessThan(1e-9);
    expect(cos(a!, b!)).toBeGreaterThan(cos(a!, c!));
  });
  it("reranker prefers overlapping passages", async () => {
    const [hi, lo] = await new LexicalReranker().rerank("refund flow", ["The refund flow calls the ledger", "Deploying with helm"]);
    expect(hi!).toBeGreaterThan(lo!);
  });
  it("decision model judges relevance and checks claims", async () => {
    const d = new HeuristicDecisionModel();
    const [p1, p2] = await d.yesNo("Does this passage help answer: which table do consumers use?", ["All consumers use the outbox table.", "The weather was nice."]);
    expect(p1!).toBeGreaterThan(0.5);
    expect(p2!).toBeLessThan(0.5);
    expect((await d.verify("order service publishes order created", "the order service publishes order created events")).verdict).toBe("supported");
    expect((await d.verify("order service publishes order created", "the order service no longer publishes order created")).verdict).toBe("contradicted");
    expect((await d.choose("why was the refund retry originally introduced", ["how-it-works", "why-history", "who-owns"])).label).toBe("why-history");
  });
});

describe("native conversion", () => {
  it("splits markdown by headings and keeps tables whole", () => {
    const md = "# Title\nintro\n## Design\ntext\n| a | b |\n| - | - |\n| 1 | 2 |\n```\n# not a heading\n```\n### Deep\nmore";
    const { title, sections } = markdownSections(md);
    expect(title).toBe("Title");
    expect(sections.find((s) => s.kind === "table")?.headingPath).toEqual(["Title", "Design"]);
    expect(sections.some((s) => s.text.includes("# not a heading"))).toBe(true);
    expect(sections.at(-1)?.headingPath).toEqual(["Title", "Design", "Deep"]);
  });
  it("turns html into markdown", () => {
    const { title, markdown } = htmlToMarkdown("<html><head><title>T &amp; U</title></head><body><h2>Sec</h2><p>Hello<br>world</p><table><tr><th>a</th><th>b</th></tr></table><script>x()</script></body></html>");
    expect(title).toBe("T & U");
    expect(markdown).toContain("## Sec");
    expect(markdown).toContain("| a | b |");
    expect(markdown).not.toContain("x()");
  });
  it("converts files on disk", async () => {
    const dir = mkdtempSync(join(tmpdir(), "kg-"));
    writeFileSync(join(dir, "a.md"), "# Doc\n## One\nbody");
    const c = new NativeConverter();
    expect(c.supports("md")).toBe(true);
    expect(c.supports("pdf")).toBe(false);
    const doc = await c.convert(join(dir, "a.md"));
    expect(doc.title).toBe("Doc");
    expect(doc.sections).toHaveLength(1);
  });
  it("parses subtitles with speakers", async () => {
    const vtt = "WEBVTT\n\n00:00:01.000 --> 00:00:04.500\n<v Asha>We will move refunds to the ledger</v>\n\n00:01:00,000 --> 00:01:02,000\nRavi: Agreed.\n";
    const p = parseSubtitles(vtt);
    expect(p).toEqual([
      { start: 1, end: 4.5, text: "We will move refunds to the ledger", speaker: "Asha" },
      { start: 60, end: 62, text: "Agreed.", speaker: "Ravi" },
    ]);
    const dir = mkdtempSync(join(tmpdir(), "kg-"));
    writeFileSync(join(dir, "kt.vtt"), vtt);
    expect(await new SubtitleTranscriber().transcribe(join(dir, "kt.mp4"))).toHaveLength(2);
  });
});

describe("ollama vision", () => {
  it("keeps the OCR text when the model's answer is cut off", async () => {
    const server = createServer((_req, res) => {
      res.setHeader("content-type", "application/json");
      res.end(JSON.stringify({ message: { content: '{"kind":"slide","caption":"Rollout","labels":["Pune","Pune","Pu' } }));
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    try {
      const dir = mkdtempSync(join(tmpdir(), "kg-vision-"));
      writeFileSync(join(dir, "slide.png"), "not really a png");
      const media = { keyframes: async () => [], ocr: async () => "Rollout plan 1. Pune (first)", extractAudio: async (p: string) => p };
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const d = await new OllamaVision(url, "test", media as never).describe(join(dir, "slide.png"));
      expect(d.kind).toBe("other");
      expect(d.labels).toEqual([]);
      expect(d.ocrText).toContain("Pune (first)");
    } finally {
      server.close();
    }
  });
});

describe("registry", () => {
  it("loads the repository registry", () => {
    const r = loadRegistry(new URL("../../../models/registry.yaml", import.meta.url).pathname);
    expect(r.models.find((m) => m.role === "embed" && m.default)?.dimensions).toBe(768);
    expect(vectorIndexName("google/embeddinggemma-2", 768)).toBe("seg_vec_google_embeddinggemma_2_768");
  });
});
