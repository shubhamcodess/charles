import { existsSync, readFileSync, statSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_WEIGHTS, type LearnReport, type RankWeights } from "@kg/ranking";

export interface AppliedWeights {
  weights: RankWeights;
  appliedAt: string;
  pairs: number;
  queries: number;
  heldOut: LearnReport["heldOut"];
}

/**
 * Learned ranking weights per project, one JSON file each under <data>/ranking. The server re-reads a
 * file when it changes, so `kg rank learn --apply` in another process takes effect without a restart.
 */
export class WeightsFiles {
  private readonly cache = new Map<string, { mtimeMs: number; checkedAt: number; value?: AppliedWeights }>();

  constructor(
    private readonly dir: string,
    private readonly recheckMs = 5000,
  ) {}

  private file(projectId: string): string {
    if (!/^[\w-]+$/.test(projectId)) throw new Error(`bad project id: ${projectId}`);
    return join(this.dir, `${projectId}.json`);
  }

  get(projectId: string): AppliedWeights | undefined {
    const f = this.file(projectId);
    const c = this.cache.get(projectId);
    const t = Date.now();
    if (c && t - c.checkedAt < this.recheckMs) return c.value;
    if (!existsSync(f)) {
      this.cache.set(projectId, { mtimeMs: 0, checkedAt: t });
      return undefined;
    }
    const mtimeMs = statSync(f).mtimeMs;
    if (c && c.mtimeMs === mtimeMs) {
      c.checkedAt = t;
      return c.value;
    }
    let value: AppliedWeights | undefined;
    try {
      const raw = JSON.parse(readFileSync(f, "utf8")) as AppliedWeights;
      // Only known keys with finite numbers; anything else falls back to the defaults.
      const w = Object.fromEntries(Object.keys(DEFAULT_WEIGHTS).map((k) => [k, Number((raw.weights as unknown as Record<string, unknown>)?.[k])])) as unknown as RankWeights;
      value = Object.values(w).every((x) => Number.isFinite(x) && x >= 0) ? { ...raw, weights: w } : undefined;
    } catch {
      value = undefined;
    }
    this.cache.set(projectId, { mtimeMs, checkedAt: t, ...(value ? { value } : {}) });
    return value;
  }

  weights(projectId: string): RankWeights | undefined {
    return this.get(projectId)?.weights;
  }

  async apply(projectId: string, r: LearnReport): Promise<AppliedWeights> {
    const value: AppliedWeights = { weights: r.proposed, appliedAt: new Date().toISOString(), pairs: r.pairs, queries: r.queries, heldOut: r.heldOut };
    await writeFile(this.file(projectId), `${JSON.stringify(value, null, 2)}\n`);
    this.cache.delete(projectId);
    return value;
  }

  async reset(projectId: string): Promise<void> {
    await rm(this.file(projectId), { force: true });
    this.cache.delete(projectId);
  }
}
