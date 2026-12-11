import { canSee, type Artifact, type Decision, type Viewer } from "@kg/core";
import type { KnowledgeStore } from "@kg/store";

/**
 * Applying source permissions outside the ranker. A viewer is set only in central mode; without one,
 * everything is visible and these helpers cost nothing.
 */
export class VisibilityCheck {
  private readonly artifacts = new Map<string, Artifact | undefined>();
  private readonly segments = new Map<string, string | undefined>();

  constructor(
    private readonly store: KnowledgeStore,
    readonly viewer: Viewer | undefined,
  ) {}

  async artifactVisible(id: string): Promise<boolean> {
    if (!this.viewer) return true;
    if (!this.artifacts.has(id)) this.artifacts.set(id, await this.store.getArtifact(id));
    const a = this.artifacts.get(id);
    return !!a && canSee(a.acl, this.viewer);
  }

  /** The segment ids among `ids` whose artifact the viewer may read. Ids that are not segments pass. */
  async visibleSegments(ids: string[]): Promise<Set<string>> {
    if (!this.viewer) return new Set(ids);
    const unknown = ids.filter((id) => id.startsWith("seg_") && !this.segments.has(id));
    if (unknown.length) {
      const found = new Map((await this.store.getSegments(unknown)).map((s) => [s.id, s.artifactId]));
      for (const id of unknown) this.segments.set(id, found.get(id));
    }
    const out = new Set<string>();
    for (const id of ids) {
      if (!id.startsWith("seg_")) {
        out.add(id);
        continue;
      }
      const a = this.segments.get(id);
      if (a && (await this.artifactVisible(a))) out.add(id);
    }
    return out;
  }

  /**
   * A decision a person recorded is visible to everyone in the project. One an agent recorded is
   * visible when at least one of its evidence segments is; the evidence list keeps only those.
   */
  async decision(d: Decision): Promise<Decision | undefined> {
    if (!this.viewer) return d;
    const vis = await this.visibleSegments(d.evidence);
    const evidence = d.evidence.filter((e) => vis.has(e));
    if (d.origin !== "human" && d.evidence.length && !d.evidence.some((e) => e.startsWith("seg_") && vis.has(e))) return undefined;
    return evidence.length === d.evidence.length ? d : { ...d, evidence };
  }
}
