import type { Artifact } from "./model.js";

/**
 * Source permissions. An artifact may carry the principals its source system lets read it
 * (`user:<id>`, `group:<name>`, `security:<level>`). With no list, everyone in the project may read it.
 *
 * A viewer is who is asking, as the principals their API key speaks for. Without a viewer there is
 * no filtering, which is the single-person laptop case. In central mode every caller is a viewer; a
 * key with no principals sees only unrestricted content, and the principal "*" sees everything.
 */
export interface Viewer {
  principals: string[];
}

export const ALL_PRINCIPALS = "*";
const PRINCIPAL = /^(\*|(user|group|security|role):[^\s,]{1,200})$/;

export function isPrincipal(p: string): boolean {
  return PRINCIPAL.test(p);
}

type AccessRecord = Pick<Artifact, "acl" | "visibility" | "metadata">;

export function canSee(input: readonly string[] | AccessRecord | undefined, viewer: Viewer | undefined): boolean {
  if (!viewer) return true;
  if (input && !("length" in input)) {
    const partial = input.metadata?.partialFields;
    if (input.visibility === "unknown" || (Array.isArray(partial) && partial.includes("restrictions"))) return false;
    if (input.visibility === "restricted" && !input.acl?.length) return false;
    return canSee(input.acl, viewer);
  }
  const acl = input;
  if (!acl?.length) return true;
  if (viewer.principals.includes(ALL_PRINCIPALS)) return true;
  return acl.some((a) => viewer.principals.includes(a));
}
