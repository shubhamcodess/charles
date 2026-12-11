import { InputError, now, stableId, type Link, type LinkType } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";
import type { Ranker } from "@kg/ranking";

export interface LinkInput {
  /** A segment (seg_) or decision (dec_) id. */
  from: string;
  /** A code-graph node id or symbol key, or an artifact, segment or decision id. */
  to: string;
  author: string;
  /** Why the two belong together, shown to agents as "why linked". */
  note?: string;
}

export interface LinkOutcome {
  links: Link[];
  /** What `to` resolved to. */
  resolved: { kind: "code" | "artifact" | "segment" | "decision"; ids: string[] };
}

/**
 * A link added by a person or agent. Code targets go through the same resolution as context_for_code,
 * so a class id links the class. Both ends must belong to the project.
 */
export async function recordLink(store: KnowledgeStore, ranker: Ranker, projectId: string, input: LinkInput): Promise<LinkOutcome> {
  const fromKind = input.from.startsWith("seg_") ? "segment" : input.from.startsWith("dec_") ? "decision" : undefined;
  if (!fromKind) throw new InputError("from must be a segment id (seg_...) or a decision id (dec_...)");
  const fromOk = fromKind === "segment" ? (await store.getSegments([input.from]))[0]?.projectId === projectId : (await store.getDecision(input.from))?.projectId === projectId;
  if (!fromOk) throw new InputError(`${input.from} is not in this project`);

  let resolved: LinkOutcome["resolved"];
  let type: LinkType;
  const to = input.to.trim();
  if (to.startsWith("art_")) {
    if ((await store.getArtifact(to))?.projectId !== projectId) throw new InputError(`${to} is not in this project`);
    resolved = { kind: "artifact", ids: [to] };
    type = "LINKS_TO";
  } else if (to.startsWith("seg_")) {
    if ((await store.getSegments([to]))[0]?.projectId !== projectId) throw new InputError(`${to} is not in this project`);
    resolved = { kind: "segment", ids: [to] };
    type = "LINKS_TO";
  } else if (to.startsWith("dec_")) {
    if ((await store.getDecision(to))?.projectId !== projectId) throw new InputError(`${to} is not in this project`);
    resolved = { kind: "decision", ids: [to] };
    type = "LINKS_TO";
  } else {
    let refs = await ranker.resolveCode(projectId, { nodeId: to });
    if (!refs.length) refs = await ranker.resolveCode(projectId, { symbolKey: to });
    if (!refs.length) throw new InputError(`no code symbol matches ${to}; pass a code-graph node id or symbol key`);
    // A class resolves to itself and its members; link the closest match only.
    refs = refs.slice(0, 1);
    resolved = { kind: "code", ids: refs.map((r) => r.id) };
    type = fromKind === "decision" ? "AFFECTS" : "MENTIONS";
  }
  const at = now();
  const evidence = `${input.note?.trim() || "linked by hand"} (${input.author})`.slice(0, 300);
  const links: Link[] = resolved.ids.map((id) => ({ id: stableId("lnk", projectId, type, input.from, id), projectId, type, from: input.from, to: id, method: "manual", confidence: 1, createdAt: at, evidence }));
  await store.upsertLinks(links);
  ranker.invalidate(projectId);
  return { links, resolved };
}
