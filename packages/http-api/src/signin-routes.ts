import { randomBytes } from "node:crypto";
import type { IncomingMessage } from "node:http";
import { finishSignIn as finishFlow, mcpServerUrl, startSignIn as startFlow } from "@kg/connectors";
import { ownSource } from "./content-routes.js";
import { HANDLED, HttpError, route, sendHtml, type Route } from "./router.js";
import type { HttpApiDeps } from "./server.js";

/** A sign-in the person has not finished yet is forgotten after this long. */
export const SIGNIN_TTL_MS = 10 * 60_000;

export interface SignInStatus {
  state: "pending" | "signed-in" | "failed";
  at: string;
  tools?: string[];
  error?: string;
}

interface Pending {
  projectId: string;
  sourceId: string;
  url: string;
  credentialId: string;
  redirectUrl: string;
  startedAt: number;
}

const esc = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);
const page = (title: string, line: string) =>
  `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>${esc(title)}</title></head><body style="font-family: system-ui, sans-serif; margin: 3rem"><h1 style="font-size: 1.2rem">${esc(title)}</h1><p>${esc(line)}</p></body></html>`;

const LOOPBACK_HOST = /^(localhost|127\.\d+\.\d+\.\d+|\[::1\])(:\d+)?$/i;

/**
 * MCP sign-in (OAuth) for Atlassian sources without the command line: the API hands back the
 * provider's address, the provider sends the browser back to this port, and the refresh token is
 * stored encrypted in the source's credential exactly as the command-line flow does.
 */
export function signInRoutes(deps: HttpApiDeps): Route[] {
  const { store, admin } = deps;
  const pending = new Map<string, Pending>();
  const status = new Map<string, SignInStatus>();
  const flows = { start: deps.signInFlows?.start ?? startFlow, finish: deps.signInFlows?.finish ?? finishFlow };

  const sweep = () => {
    const cutoff = Date.now() - SIGNIN_TTL_MS;
    for (const [k, p] of pending) {
      if (p.startedAt >= cutoff) continue;
      pending.delete(k);
      if (status.get(p.sourceId)?.state === "pending") status.set(p.sourceId, { state: "failed", at: new Date().toISOString(), error: "the sign-in was not finished in time" });
    }
  };

  // The provider must send the browser back to an address only this server answers. Without a
  // configured public address that is the loopback address the request came in on.
  const redirectFor = (req: IncomingMessage) => {
    if (deps.publicUrl) return `${deps.publicUrl.replace(/\/+$/, "")}/api/v1/signin/callback`;
    const host = req.headers.host ?? "";
    if (!LOOPBACK_HOST.test(host)) throw new HttpError(400, "set KG_PUBLIC_URL to the address people open this server at, so the sign-in can come back to it");
    return `http://${host}/api/v1/signin/callback`;
  };

  return [
    route(
      "POST",
      "/api/v1/sources/:id/signin",
      "admin",
      { tag: "Sources", summary: "Start the MCP sign-in for a source on the mcp-oauth route; open the returned authorizationUrl in a browser" },
      async ({ req, projectId, params }) => {
        sweep();
        const s = await ownSource(deps, projectId, params.id!);
        if (s.route !== "mcp-oauth") throw new HttpError(400, `source ${s.id} uses the ${s.route} route; sign-in is for mcp-oauth`);
        const url = mcpServerUrl(s.root);
        if (!url) throw new HttpError(400, "the source has no MCP server address (root.mcpUrl)");
        let credentialId = s.credentialId;
        if (!credentialId) {
          credentialId = (await admin.putSecret(s.projectId, "mcp-oauth", `${s.name} sign-in`, "{}")).id;
          const { encryptedBackfill: _checkpoint, lastInventoryAt: _inventory, ...rest } = s;
          await store.upsertSource({ ...rest, credentialId });
        }
        const initial = await admin.revealSecret(credentialId);
        const redirectUrl = redirectFor(req);
        const state = randomBytes(24).toString("base64url");
        const r = await flows.start({
          url,
          initialState: initial === "{}" ? undefined : initial,
          persist: (json) => admin.updateSecret(credentialId!, json),
          redirectUrl,
          state,
        });
        if ("tools" in r) {
          const done: SignInStatus = { state: "signed-in", at: new Date().toISOString(), tools: r.tools };
          status.set(s.id, done);
          return done;
        }
        for (const [k, p] of pending) if (p.sourceId === s.id) pending.delete(k);
        pending.set(state, { projectId, sourceId: s.id, url, credentialId, redirectUrl, startedAt: Date.now() });
        status.set(s.id, { state: "pending", at: new Date().toISOString() });
        return { state: "pending", authorizationUrl: r.authorizationUrl, expiresAt: new Date(Date.now() + SIGNIN_TTL_MS).toISOString() };
      },
    ),
    route("GET", "/api/v1/sources/:id/signin", "read", { tag: "Sources", summary: "Where the last sign-in for a source stands: pending, signed-in or failed" }, async ({ projectId, params }) => {
      sweep();
      const s = await ownSource(deps, projectId, params.id!);
      return status.get(s.id) ?? { state: "none" };
    }),
    route(
      "GET",
      "/api/v1/signin/callback",
      "public",
      { tag: "Sources", summary: "Where the sign-in provider sends the browser back (checked by its one-time state)", query: { code: "string", state: "*string", error: "string" }, produces: "a short HTML page" },
      async ({ res, query }) => {
        sweep();
        const key = query.get("state") ?? "";
        const p = pending.get(key);
        if (!p) {
          sendHtml(res, 400, page("Sign-in not recognised", "This sign-in link is unknown or has run out. Start the sign-in again."));
          return HANDLED;
        }
        pending.delete(key);
        const source = await store.getSource(p.sourceId);
        const name = source?.name ?? p.sourceId;
        const code = query.get("code");
        if (!code) {
          const error = query.get("error") ?? "the provider sent no code";
          status.set(p.sourceId, { state: "failed", at: new Date().toISOString(), error });
          sendHtml(res, 400, page("Sign-in failed", `${name}: ${error}`));
          return HANDLED;
        }
        try {
          const tools = await flows.finish({
            url: p.url,
            initialState: await admin.revealSecret(p.credentialId),
            persist: (json) => admin.updateSecret(p.credentialId, json),
            redirectUrl: p.redirectUrl,
            code,
          });
          status.set(p.sourceId, { state: "signed-in", at: new Date().toISOString(), tools });
          sendHtml(res, 200, page("Signed in", `${name} is signed in. You can close this tab.`));
        } catch (e) {
          status.set(p.sourceId, { state: "failed", at: new Date().toISOString(), error: String((e as Error).message ?? e).slice(0, 300) });
          sendHtml(res, 502, page("Sign-in failed", `${name}: the provider did not accept the sign-in. Start it again.`));
        }
        return HANDLED;
      },
    ),
  ];
}
