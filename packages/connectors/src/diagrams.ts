import { inflateRawSync } from "node:zlib";
import type { DocumentBlock } from "./types.js";

/**
 * Diagrams as source: draw.io, PlantUML and Mermaid files are parsed exactly (no model), into nodes
 * and edges. Edges become plain sentences so that search finds them and the claim rules can check
 * them against code. Only arrows whose label says how they talk become checkable sentences
 * ("calls", HTTP, "publishes to topic x"); any other arrow is written as "connects to", which makes
 * no claim, because an arrow on its own may mean data flow, dependency or ownership.
 */

export interface DiagramNode {
  id: string;
  label: string;
}

export interface DiagramEdge {
  from: string;
  to: string;
  label?: string;
}

export interface DiagramModel {
  format: "drawio" | "plantuml" | "mermaid";
  kind: "flowchart" | "sequence" | "component" | "class" | "other";
  title?: string;
  nodes: DiagramNode[];
  edges: DiagramEdge[];
  /** Text on the diagram that is neither a node nor an edge (notes, titles, free labels). */
  notes: string[];
}

export function parseDiagram(fileName: string, content: string): DiagramModel | undefined {
  const ext = fileName.toLowerCase().split(".").pop() ?? "";
  if (ext === "drawio" || content.trimStart().startsWith("<mxfile") || content.trimStart().startsWith("<mxGraphModel")) return parseDrawio(content);
  if (ext === "puml" || ext === "plantuml" || /^\s*@startuml/m.test(content)) return parsePlantUml(content);
  if (ext === "mmd" || ext === "mermaid") return parseMermaid(content);
  return undefined;
}

// ---------------------------------------------------------------------------
// draw.io
// ---------------------------------------------------------------------------

export function parseDrawio(xml: string): DiagramModel {
  const models: string[] = [];
  // A file holds one or more <diagram> pages; each is either plain XML or deflated + base64 (+ URI-encoded).
  for (const m of xml.matchAll(/<diagram\b[^>]*>([\s\S]*?)<\/diagram>/g)) {
    const inner = m[1]!.trim();
    if (inner.startsWith("<")) models.push(inner);
    else if (inner) {
      try {
        const raw = inflateRawSync(Buffer.from(inner, "base64")).toString("utf8");
        models.push(decodeURIComponent(raw));
      } catch {
        // A page we cannot read is skipped; the rest of the file still counts.
      }
    }
  }
  if (!models.length) models.push(xml);
  const nodes = new Map<string, DiagramNode>();
  const edges: DiagramEdge[] = [];
  const edgeLabels = new Map<string, string>();
  const pending: Array<{ id: string; source?: string; target?: string; value: string }> = [];
  const notes: string[] = [];
  for (const model of models) {
    for (const m of model.matchAll(/<mxCell\b([^>]*?)(\/>|>)/g)) {
      const attrs = attributes(m[1]!);
      const id = attrs["id"];
      if (!id) continue;
      const value = cleanLabel(attrs["value"] ?? "");
      const style = attrs["style"] ?? "";
      if (attrs["edge"] === "1") pending.push({ id, source: attrs["source"], target: attrs["target"], value });
      else if (attrs["vertex"] === "1") {
        // A label attached to an edge is a vertex whose parent is that edge.
        if (/edgeLabel/.test(style) && attrs["parent"]) edgeLabels.set(attrs["parent"], value);
        else if (/^text;|shape=note|swimlane/.test(style)) {
          if (value) notes.push(value);
        } else if (value) nodes.set(id, { id, label: value });
      }
    }
  }
  for (const e of pending) {
    if (!e.source || !e.target || !nodes.has(e.source) || !nodes.has(e.target)) continue;
    const label = e.value || edgeLabels.get(e.id);
    edges.push({ from: e.source, to: e.target, ...(label ? { label } : {}) });
  }
  return { format: "drawio", kind: "other", nodes: [...nodes.values()], edges, notes };
}

function attributes(s: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of s.matchAll(/([\w:-]+)="([^"]*)"/g)) out[m[1]!] = unescapeXml(m[2]!);
  return out;
}

function unescapeXml(s: string): string {
  return s.replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&#xa;|&#10;/gi, "\n").replace(/&amp;/g, "&");
}

/** draw.io labels may hold HTML. Keep the text, one line. */
function cleanLabel(s: string): string {
  return s.replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, " ").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}

// ---------------------------------------------------------------------------
// PlantUML
// ---------------------------------------------------------------------------

const PUML_DECL = /^\s*(participant|actor|boundary|control|entity|database|collections|queue|component|node|cloud|interface|class|abstract class|enum|rectangle|package|frame|usecase|agent|storage|artifact)\s+("([^"]+)"|\[([^\]]+)\]|([\w.]+))(?:\s+as\s+("?)([\w.]+)\6)?/i;
const PUML_EDGE = /^\s*("[^"]+"|\[[^\]]+\]|[\w.]+)\s*(<?[-.=]+(?:\[[^\]]*\])?[-.=]*>?>?|<?-+>?)\s*("[^"]+"|\[[^\]]+\]|[\w.]+)\s*(?::\s*(.+))?$/;

export function parsePlantUml(src: string): DiagramModel {
  const nodes = new Map<string, DiagramNode>();
  const edges: DiagramEdge[] = [];
  const notes: string[] = [];
  let title: string | undefined;
  let sequence = false;
  let classes = false;
  const node = (raw: string) => {
    const name = raw.replace(/^["[]|["\]]$/g, "").trim();
    if (!nodes.has(name)) nodes.set(name, { id: name, label: name });
    return name;
  };
  let inNote = false;
  for (const line of src.split("\n")) {
    const l = line.trim();
    if (!l || l.startsWith("'") || /^@(start|end)uml/i.test(l) || /^skinparam|^!|^hide |^show |^left to right|^top to bottom/i.test(l)) continue;
    if (inNote) {
      if (/^end\s*note/i.test(l)) inNote = false;
      else notes.push(l);
      continue;
    }
    const t = /^title\s+(.+)$/i.exec(l);
    if (t) {
      title = t[1]!.trim();
      continue;
    }
    const note = /^note\b[^:]*(?::\s*(.+))?$/i.exec(l);
    if (note) {
      if (note[1]) notes.push(note[1].trim());
      else inNote = true;
      continue;
    }
    const d = PUML_DECL.exec(l);
    if (d) {
      const kw = d[1]!.toLowerCase();
      if (["participant", "actor", "boundary", "control", "entity", "collections"].includes(kw)) sequence = true;
      if (["class", "abstract class", "enum", "interface"].includes(kw)) classes = true;
      const label = d[3] ?? d[4] ?? d[5]!;
      const alias = d[7];
      const id = alias ?? label;
      nodes.set(id, { id, label });
      continue;
    }
    const e = PUML_EDGE.exec(l);
    if (e && /[->]/.test(e[2]!)) {
      // Direction: "A <- B" points from B to A.
      const backward = e[2]!.startsWith("<") && !e[2]!.endsWith(">");
      const a = node(e[1]!);
      const b = node(e[3]!);
      const label = e[4]?.trim();
      edges.push({ from: backward ? b : a, to: backward ? a : b, ...(label ? { label } : {}) });
    }
  }
  const kind: DiagramModel["kind"] = sequence ? "sequence" : classes ? "class" : edges.length ? "component" : "other";
  return { format: "plantuml", kind, ...(title ? { title } : {}), nodes: [...nodes.values()], edges, notes };
}

// ---------------------------------------------------------------------------
// Mermaid
// ---------------------------------------------------------------------------

/** `A[Label]`, `A(Label)`, `A{Label}`, `A((Label))`, `A>Label]`, or a bare id. */
const MM_NODE = /([A-Za-z_][\w.-]*)\s*(?:\[\[?\(?"?([^\]")]*)"?\)?\]?\]|\(\(?"?([^)"]*)"?\)?\)|\{"?([^}"]*)"?\}|>"?([^\]"]*)"?\])?/;
const MM_ARROW = /\s*(-->|---|-\.->|==>|--x|--o|-->>|->>|-->|->|-\)|--\))\s*(?:\|([^|]*)\|)?\s*/;

export function parseMermaid(src: string): DiagramModel {
  const lines = src.split("\n").map((l) => l.trim()).filter((l) => l && !l.startsWith("%%"));
  const head = lines[0] ?? "";
  if (/^sequenceDiagram/.test(head)) return parseMermaidSequence(lines.slice(1));
  const nodes = new Map<string, DiagramNode>();
  const edges: DiagramEdge[] = [];
  const notes: string[] = [];
  const kind: DiagramModel["kind"] = /^classDiagram/.test(head) ? "class" : /^(graph|flowchart)\b/.test(head) ? "flowchart" : "other";
  const take = (s: string): { id: string; rest: string } | undefined => {
    const m = MM_NODE.exec(s);
    if (!m || m.index !== 0) return undefined;
    const id = m[1]!;
    const label = (m[2] ?? m[3] ?? m[4] ?? m[5] ?? "").trim();
    const prev = nodes.get(id);
    if (!prev || (label && prev.label === id)) nodes.set(id, { id, label: label || prev?.label || id });
    return { id, rest: s.slice(m[0].length) };
  };
  for (const raw of lines.slice(1)) {
    if (/^(subgraph|end|style|classDef|class |linkStyle|click|direction)\b/.test(raw)) {
      const sub = /^subgraph\s+(.+)$/.exec(raw);
      if (sub) notes.push(sub[1]!.replace(/^[\w-]+\s*\[(.+)\]$/, "$1").trim());
      continue;
    }
    // A chain: A --> B -->|label| C
    let cur = take(raw);
    if (!cur) continue;
    for (;;) {
      const a = MM_ARROW.exec(cur.rest);
      if (!a || a.index !== 0) break;
      // `A -- text --> B` puts the label inside the arrow.
      const next = take(cur.rest.slice(a[0].length));
      if (!next) break;
      const label = a[2]?.trim();
      edges.push({ from: cur.id, to: next.id, ...(label ? { label } : {}) });
      cur = next;
    }
    const inline = /^\s*--\s*([^-]+?)\s*-->\s*(.+)$/.exec(cur.rest);
    if (inline) {
      const next = take(inline[2]!.trim());
      if (next) edges.push({ from: cur.id, to: next.id, label: inline[1]!.trim() });
    }
  }
  return { format: "mermaid", kind, nodes: [...nodes.values()], edges, notes };
}

function parseMermaidSequence(lines: string[]): DiagramModel {
  const nodes = new Map<string, DiagramNode>();
  const edges: DiagramEdge[] = [];
  const notes: string[] = [];
  const node = (id: string) => {
    if (!nodes.has(id)) nodes.set(id, { id, label: id });
    return id;
  };
  for (const l of lines) {
    const p = /^(participant|actor)\s+([\w.-]+)(?:\s+as\s+(.+))?$/.exec(l);
    if (p) {
      nodes.set(p[2]!, { id: p[2]!, label: (p[3] ?? p[2]!).trim() });
      continue;
    }
    const n = /^Note\s+[^:]+:\s*(.+)$/i.exec(l);
    if (n) {
      notes.push(n[1]!.trim());
      continue;
    }
    const m = /^([\w.-]+)\s*(-{1,2}>>|-{1,2}>|-{1,2}x|-{1,2}\))\s*([+-]?)([\w.-]+)\s*:\s*(.*)$/.exec(l);
    if (m) edges.push({ from: node(m[1]!), to: node(m[4]!), ...(m[5]!.trim() ? { label: m[5]!.trim() } : {}) });
  }
  return { format: "mermaid", kind: "sequence", nodes: [...nodes.values()], edges, notes };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

const HTTP = /\b(GET|POST|PUT|PATCH|DELETE)\s+\/\S*/;
const CALLISH = /\b(calls?|invokes?|rest|http|https|grpc|rpc|request|api)\b/i;
const PUBLISH = /\b(publish(?:es)?|emits?|produces?|sends? events?)\b/i;
const CONSUME = /\b(consumes?|subscribes?|listens?)\b/i;

/** One edge as a sentence. Only arrows whose label says how they talk become checkable claims. */
export function edgeSentence(from: string, to: string, label?: string): string {
  const l = label?.trim();
  if (!l) return `${from} connects to ${to}.`;
  const route = HTTP.exec(l);
  if (route) return `${from} calls ${to} with ${route[0]}.`;
  const topic = /\b(?:topic|queue)\s+`?([a-z][\w.-]*[a-z0-9])`?/i.exec(l) ?? /`([a-z][\w.-]+)`/.exec(l);
  if (PUBLISH.test(l) && topic) return `${from} publishes to topic ${topic[1]} on ${to}.`;
  if (CONSUME.test(l) && topic) return `${from} consumes from topic ${topic[1]} on ${to}.`;
  if (CALLISH.test(l)) return `${from} calls ${to} (${l}).`;
  return `${from} connects to ${to} (${l}).`;
}

/** Blocks for a parsed diagram: what is on it, then one sentence per arrow, then the notes. */
export function diagramBlocks(model: DiagramModel, title: string): DocumentBlock[] {
  const label = new Map(model.nodes.map((n) => [n.id, n.label]));
  const name = (id: string) => label.get(id) ?? id;
  const blocks: DocumentBlock[] = [];
  const heading = [model.title ?? title];
  if (model.nodes.length) blocks.push({ headingPath: heading, text: `${kindName(model.kind)} with ${model.nodes.map((n) => n.label).join(", ")}.`, modality: "text" });
  const lines = model.edges.map((e) => (model.kind === "sequence" ? `${name(e.from)} to ${name(e.to)}: ${e.label ?? "message"}.` : edgeSentence(name(e.from), name(e.to), e.label)));
  // Sequence steps keep their order; group them so a flow reads as one segment.
  if (lines.length) blocks.push({ headingPath: [...heading, model.kind === "sequence" ? "Steps" : "Connections"], text: lines.join("\n"), modality: "text" });
  if (model.notes.length) blocks.push({ headingPath: [...heading, "Notes"], text: model.notes.join("\n"), modality: "text" });
  return blocks;
}

function kindName(k: DiagramModel["kind"]): string {
  return { flowchart: "Flowchart", sequence: "Sequence diagram", component: "Component diagram", class: "Class diagram", other: "Diagram" }[k];
}
