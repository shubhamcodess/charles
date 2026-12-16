/**
 * Short ids for addresses and labels. An id here is a prefix and 32 hex characters (`prj_3f9a…`); an address and
 * a label carry only the first 8 hex characters, and the page finds the full id again: organizations, projects and
 * sources among the ones it has loaded, everything else through /resolve. A full id in an old link still opens, and
 * the address switches to the short form. Ids that are not of that shape (such as the demo's `prj_shop`) stay as
 * they are.
 */
export const SHORT = 8;

const LONG = /^([a-z]+)_([0-9a-f]{16,})$/;
const HEX = /^[0-9a-f]{6,32}$/;

/** The id as an address or a label shows it. */
export function shortId(id?: string | null): string {
  if (!id) return "";
  const m = LONG.exec(id);
  return m ? m[2]!.slice(0, SHORT) : id;
}

/** An id ready to put in a path or a query: short, and encoded. */
export const urlId = (id?: string | null) => encodeURIComponent(shortId(id));

/** Whether a key from an address is already a full id (or an id of another shape), so it needs no lookup. */
export const isFullId = (key: string) => !HEX.test(key.toLowerCase());

/** The full id in `ids` that a short or full id from an address stands for; undefined when none or more than one fit. */
export function fullId(key: string | undefined, ids: ReadonlyArray<string | undefined | null>): string | undefined {
  if (!key) return undefined;
  const k = key.toLowerCase();
  const all = ids.filter((id): id is string => !!id);
  const exact = all.find((id) => id.toLowerCase() === k);
  if (exact) return exact;
  if (!HEX.test(k)) return undefined;
  const hits = all.filter((id) => {
    const m = LONG.exec(id.toLowerCase());
    return !!m && m[2]!.startsWith(k);
  });
  return hits.length === 1 ? hits[0] : undefined;
}

/** The address with every full id in its path and query shortened, or undefined when it has none. */
export function shortenAddress(pathname: string, search: string): string | undefined {
  let changed = false;
  const path = pathname.split("/").map((p) => {
    const d = safeDecode(p);
    if (!LONG.test(d)) return p;
    changed = true;
    return shortId(d);
  }).join("/");
  const q = new URLSearchParams(search);
  for (const [k, v] of [...q.entries()]) if (k !== "key" && k !== "q" && LONG.test(v)) { q.set(k, shortId(v)); changed = true; }
  if (!changed) return undefined;
  const qs = q.toString();
  return path + (qs ? `?${qs}` : "");
}

function safeDecode(s: string) {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}
