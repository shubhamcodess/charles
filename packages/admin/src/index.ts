import {
  ConfigError, ConflictError, ForbiddenError, InputError, NotFoundError, isPrincipal, newId, now,
  type AccessRoute, type ApiKey, type Viewer, type CodeGraphPairing, type Credential, type KeyScope, type Organization, type Project,
  type Source, type SourceKind,
} from "@kg/core";
import { SecretBox, generateApiKey, hashApiKey } from "@kg/config";
import type { KnowledgeStore } from "@kg/store";

/** Which routes each source kind accepts. */
export const ROUTES: Record<SourceKind, AccessRoute[]> = {
  git: ["rest-token", "local"],
  github: ["rest-token"],
  confluence: ["rest-token", "mcp-oauth", "export-upload"],
  jira: ["rest-token", "mcp-oauth", "export-upload"],
  folder: ["local"],
  upload: ["export-upload", "local"],
  channel: ["local"],
};

export interface AuthContext {
  key: ApiKey;
  projectId: string;
  /** Set in central mode: what this caller may read. */
  viewer?: Viewer;
}

/**
 * Administration of the hierarchy and access: organizations, projects, sources, encrypted
 * credentials and per-project API keys. Secrets are encrypted on the way in and only ever
 * decrypted for a connector or the code-graph client, never returned to a caller.
 */
export class Admin {
  constructor(
    private readonly store: KnowledgeStore,
    private readonly secrets?: SecretBox,
    private readonly opts: { enforcePermissions?: boolean } = {},
  ) {}

  // organizations and projects -------------------------------------------------------------

  async createOrganization(name: string): Promise<Organization> {
    const org: Organization = { id: newId("org"), name: name.trim(), createdAt: now() };
    if (!org.name) throw new ConfigError("organization name is empty");
    await this.store.upsertOrganization(org);
    return org;
  }

  async createProject(organizationId: string, name: string, description?: string): Promise<Project> {
    const orgs = await this.store.listOrganizations();
    if (!orgs.some((o) => o.id === organizationId)) throw new NotFoundError("organization", organizationId);
    const p: Project = { id: newId("prj"), organizationId, name: name.trim(), description, createdAt: now() };
    await this.store.upsertProject(p);
    return p;
  }

  /** Deletes an organization that has no projects left; projects are deleted one by one, on purpose. */
  async deleteOrganization(id: string): Promise<void> {
    if (!(await this.store.listOrganizations()).some((o) => o.id === id)) throw new NotFoundError("organization", id);
    const projects = await this.store.listProjects(id);
    if (projects.length) throw new ConflictError(`organization ${id} still has ${projects.length} project(s); delete them first`);
    await this.store.deleteOrganization(id);
  }

  /** Deletes a project and everything in it: sources, content, keys, credentials, jobs and logs. */
  async deleteProject(id: string): Promise<void> {
    await this.project(id);
    await this.store.deleteProject(id);
  }

  async project(id: string): Promise<Project> {
    const p = await this.store.getProject(id);
    if (!p) throw new NotFoundError("project", id);
    return p;
  }

  /** Pair a project with a code-graph project over MCP. The key is stored encrypted. */
  async pairCodeGraph(projectId: string, url: string, apiKey: string, remoteProjectId?: string): Promise<Project> {
    const p = await this.project(projectId);
    let parsed: URL;
    try {
      parsed = new URL(url);
    } catch {
      throw new ConfigError(`not a URL: ${url}`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") throw new ConfigError("the code graph's MCP URL must be http or https");
    if (!apiKey.trim()) throw new ConfigError("the code graph's API key is empty");
    const cred = await this.putSecret(projectId, "code-graph-key", `code graph at ${new URL(url).host}`, apiKey);
    if (p.codeGraph?.credentialId) await this.store.deleteCredential(p.codeGraph.credentialId);
    const pairing: CodeGraphPairing = { url, credentialId: cred.id, ...(remoteProjectId ? { remoteProjectId } : {}) };
    const next = { ...p, codeGraph: pairing };
    await this.store.upsertProject(next);
    return next;
  }

  async unpairCodeGraph(projectId: string): Promise<Project> {
    const p = await this.project(projectId);
    if (p.codeGraph?.credentialId) await this.store.deleteCredential(p.codeGraph.credentialId);
    const { codeGraph: _drop, ...rest } = p;
    await this.store.upsertProject(rest);
    return rest;
  }

  // credentials ----------------------------------------------------------------------------

  async putSecret(projectId: string, kind: Credential["kind"], label: string, plaintext: string): Promise<Credential> {
    if (!this.secrets) throw new ConfigError("KG_MASTER_KEY is not set, so credentials cannot be stored");
    const c: Credential = { id: newId("cred"), projectId, kind, label, ciphertext: this.secrets.encrypt(plaintext), createdAt: now() };
    await this.store.putCredential(c);
    return c;
  }

  /**
   * A project's credentials without their values, each with what uses it: a source or the code-graph
   * pairing. An unused one is left over (a source removed elsewhere) and can be deleted.
   */
  async listCredentials(projectId: string): Promise<PublicCredential[]> {
    const p = await this.project(projectId);
    const sources = await this.store.listSources(projectId);
    return (await this.store.listCredentials(projectId)).map((c) => {
      const usedBy: PublicCredential["usedBy"] = sources.filter((s) => s.credentialId === c.id).map((s) => ({ type: "source" as const, id: s.id, name: s.name }));
      if (p.codeGraph?.credentialId === c.id) usedBy.push({ type: "code-graph", id: p.id, name: p.codeGraph.url });
      return { id: c.id, kind: c.kind, label: c.label, createdAt: c.createdAt, usedBy };
    });
  }

  /** Deletes a credential nothing uses any more. One in use is removed with its source or by unpairing. */
  async deleteCredential(projectId: string, credentialId: string): Promise<void> {
    const c = (await this.listCredentials(projectId)).find((x) => x.id === credentialId);
    if (!c) throw new NotFoundError("credential", credentialId);
    if (c.usedBy.length) throw new ConflictError(`credential ${credentialId} is used by ${c.usedBy.map((u) => `${u.type} ${u.name}`).join(", ")}`);
    await this.store.deleteCredential(credentialId);
  }

  /** Decrypts a credential for internal use (connectors, code-graph client). */
  async revealSecret(credentialId: string): Promise<string> {
    if (!this.secrets) throw new ConfigError("KG_MASTER_KEY is not set, so credentials cannot be read");
    const c = await this.store.getCredential(credentialId);
    if (!c) throw new NotFoundError("credential", credentialId);
    return this.secrets.decrypt(c.ciphertext);
  }

  /** Replace the plaintext of a credential in place (e.g. a refreshed OAuth token). */
  async updateSecret(credentialId: string, plaintext: string): Promise<void> {
    if (!this.secrets) throw new ConfigError("KG_MASTER_KEY is not set");
    const c = await this.store.getCredential(credentialId);
    if (!c) throw new NotFoundError("credential", credentialId);
    await this.store.putCredential({ ...c, ciphertext: this.secrets.encrypt(plaintext) });
  }

  // sources --------------------------------------------------------------------------------

  async addSource(input: {
    projectId: string;
    kind: SourceKind;
    name: string;
    route?: AccessRoute;
    root: Record<string, string>;
    secret?: { kind: Credential["kind"]; value: string };
    schedule?: string;
  }): Promise<Source> {
    await this.project(input.projectId);
    const route = input.route ?? ROUTES[input.kind][0]!;
    if (!ROUTES[input.kind].includes(route)) throw new ConfigError(`${input.kind} sources cannot use the ${route} route`);
    const atlassian = input.kind === "jira" || input.kind === "confluence";
    if (atlassian && input.root.siteId !== undefined && !/^[A-Za-z0-9._-]{1,128}$/.test(input.root.siteId)) throw new ConfigError("Invalid site id");
    let credentialId: string | undefined;
    if (input.secret) credentialId = (await this.putSecret(input.projectId, input.secret.kind, `${input.kind}: ${input.name}`, input.secret.value)).id;
    const s: Source = {
      id: newId("src"), projectId: input.projectId, kind: input.kind, name: input.name, route, root: input.root,
      ...(atlassian ? { scopeGeneration: 1 } : {}),
      schedule: input.schedule ?? "manual", createdAt: now(), ...(credentialId ? { credentialId } : {}),
    };
    await this.store.upsertSource(s);
    return s;
  }

  /** Switch a source to another route without losing what it ingested (artifacts keep their ids). */
  async switchRoute(sourceId: string, route: AccessRoute, secret?: { kind: Credential["kind"]; value: string }, root: Record<string, string> = {}): Promise<Source> {
    const s = await this.store.getSource(sourceId);
    if (!s) throw new NotFoundError("source", sourceId);
    if (!ROUTES[s.kind].includes(route)) throw new ConfigError(`${s.kind} sources cannot use the ${route} route`);
    const atlassian = s.kind === "jira" || s.kind === "confluence";
    if (atlassian && root.siteId !== undefined && root.siteId !== s.root.siteId) throw new ConfigError("Changing the site id requires an explicit migration");
    if (s.kind === "confluence" && (s.root.scopeMode === "single" || root.scopeMode === "single")) {
      if (route === "export-upload" || ["scopeMode", "pageId", "space", "baseUrl", "cloudId"].some((field) => root[field] !== undefined && root[field] !== s.root[field])) {
        throw new ConfigError("Use a separate source for a different single-page scope");
      }
    }
    let credentialId = s.credentialId;
    // A token belongs to its route (an API token is no MCP sign-in), so a new route drops the old one;
    // the same route with a new token replaces it.
    if (credentialId && (secret || route !== s.route)) {
      await this.store.deleteCredential(credentialId);
      credentialId = undefined;
    }
    if (secret) credentialId = (await this.putSecret(s.projectId, secret.kind, `${s.kind}: ${s.name}`, secret.value)).id;
    // A new route reads differently, so its cursor starts over; content hashes keep the re-run cheap.
    const { cursor: _c, partialFields: _p, credentialId: _k, encryptedBackfill: _checkpoint, ...rest } = s;
    // Root values the new route needs (an MCP address, say) are added; the rest of the root stays.
    const next: Source = { ...rest, route, root: { ...s.root, ...root }, ...(credentialId ? { credentialId } : {}) };
    if (atlassian) {
      next.scopeGeneration = (s.scopeGeneration ?? 0) + 1;
      delete next.lastRun;
      delete next.lastInventoryAt;
      delete next.processingFingerprint;
      delete next.lastSyncAt;
      delete next.lastError;
    }
    await this.store.upsertSource(next);
    return next;
  }

  /**
   * Edit what a source was given when it was added: its name, schedule and root fields. `root` values are
   * set or changed, `clear` removes fields. A changed root can point at other content, so the cursor starts
   * over (content hashes keep the re-read cheap); a rename or new schedule keeps it. The token is untouched.
   */
  async updateSource(sourceId: string, patch: { name?: string; schedule?: string; root?: Record<string, string>; clear?: string[] }): Promise<Source> {
    const s = await this.store.getSource(sourceId);
    if (!s) throw new NotFoundError("source", sourceId);
    if (patch.name !== undefined && !patch.name.trim()) throw new InputError("a source needs a name");
    if (patch.schedule !== undefined && !/^(manual|hourly|daily|every \d+[mhd])$/.test(patch.schedule.trim())) throw new InputError('schedule must be manual, hourly, daily or "every N" with m, h or d');
    const root = { ...s.root, ...(patch.root ?? {}) };
    for (const k of patch.clear ?? []) delete root[k];
    const rootChanged = JSON.stringify(root) !== JSON.stringify(s.root);
    const atlassian = s.kind === "jira" || s.kind === "confluence";
    // The same guards as a route switch (D-108, D-110): the site id is part of every record id, and a
    // single-page pilot is bound to its page, so both need a new source rather than an edit.
    if (atlassian && root.siteId !== s.root.siteId) throw new ConfigError("Changing the site id requires an explicit migration");
    if (s.kind === "confluence" && (s.root.scopeMode === "single" || root.scopeMode === "single") &&
        ["scopeMode", "pageId", "space", "baseUrl", "cloudId"].some((field) => root[field] !== s.root[field])) {
      throw new ConfigError("Use a separate source for a different single-page scope");
    }
    const { cursor: _c, partialFields: _p, encryptedBackfill: _b, lastRun: _r, lastInventoryAt: _i, lastError: _e, ...rest } = s;
    const next: Source = {
      ...(rootChanged ? rest : s),
      ...(rootChanged && atlassian ? { scopeGeneration: (s.scopeGeneration ?? 0) + 1 } : {}),
      name: patch.name?.trim() ?? s.name,
      schedule: patch.schedule?.trim() ?? s.schedule,
      root,
    };
    await this.store.upsertSource(next);
    return next;
  }

  async removeSource(sourceId: string): Promise<{ artifacts: number; segments: number }> {
    const s = await this.store.getSource(sourceId);
    if (!s) throw new NotFoundError("source", sourceId);
    const r = await this.store.purgeSource(sourceId);
    if (s.credentialId) await this.store.deleteCredential(s.credentialId);
    return r;
  }

  // API keys -------------------------------------------------------------------------------

  /** Creates a project key. The returned `key` is shown once; only its hash is stored. */
  async createApiKey(projectId: string, name: string, scopes: KeyScope[] = ["read"], principals: string[] = []): Promise<{ key: string; record: ApiKey }> {
    await this.project(projectId);
    const bad = principals.filter((p) => !isPrincipal(p));
    if (bad.length) throw new InputError(`not a principal: ${bad.join(", ")} (use user:<id>, group:<name>, security:<level>, role:<name> or *)`);
    const g = generateApiKey();
    const record: ApiKey = { id: newId("key"), projectId, name, hash: g.hash, prefix: g.prefix, scopes: [...new Set(scopes)], ...(principals.length ? { principals: [...new Set(principals)] } : {}), createdAt: now() };
    await this.store.putApiKey(record);
    return { key: g.key, record };
  }

  async revokeApiKey(projectId: string, keyId: string): Promise<void> {
    const k = (await this.store.listApiKeys(projectId)).find((x) => x.id === keyId);
    if (!k) throw new NotFoundError("key", keyId);
    await this.store.putApiKey({ ...k, revoked: true });
  }

  /** Resolve a presented key to its project, checking the scope. Throws ForbiddenError otherwise. */
  async authenticate(presented: string | undefined, needed: KeyScope = "read"): Promise<AuthContext> {
    if (!presented) throw new ForbiddenError("missing API key");
    const key = await this.store.findApiKeyByHash(hashApiKey(presented.replace(/^Bearer\s+/i, "").trim()));
    if (!key || key.revoked) throw new ForbiddenError("invalid API key");
    if (!hasScope(key.scopes, needed)) throw new ForbiddenError(`key lacks the ${needed} scope`);
    await this.store.touchApiKey(key.id, now());
    return { key, projectId: key.projectId, ...(this.opts.enforcePermissions ? { viewer: { principals: key.principals ?? [] } } : {}) };
  }
}

/** A credential as callers see it: never the value, only what it is and what uses it. */
export interface PublicCredential {
  id: string;
  kind: Credential["kind"];
  label: string;
  createdAt: string;
  usedBy: Array<{ type: "source" | "code-graph"; id: string; name: string }>;
}

/** An API key as callers see it: no hash. The plaintext exists only in the create response. */
export function publicApiKey(k: ApiKey): Omit<ApiKey, "hash"> {
  const { hash: _h, ...rest } = k;
  return rest;
}

/** A project as callers see it: the pairing says whether a key is stored, never which credential. */
export function publicProject(p: Project): Omit<Project, "codeGraph"> & { codeGraph?: { url: string; remoteProjectId?: string; hasKey: boolean } } {
  const { codeGraph, ...rest } = p;
  return { ...rest, ...(codeGraph ? { codeGraph: { url: codeGraph.url, ...(codeGraph.remoteProjectId ? { remoteProjectId: codeGraph.remoteProjectId } : {}), hasKey: !!codeGraph.credentialId } } : {}) };
}

/** admin ⊃ write ⊃ read. */
export function hasScope(scopes: KeyScope[], needed: KeyScope): boolean {
  const rank: Record<KeyScope, number> = { read: 0, write: 1, admin: 2 };
  return scopes.some((s) => rank[s] >= rank[needed]);
}
