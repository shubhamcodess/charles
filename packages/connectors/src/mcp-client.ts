import { createServer } from "node:http";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { UnauthorizedError, type OAuthClientProvider } from "@modelcontextprotocol/sdk/client/auth.js";
import type { OAuthClientInformationMixed, OAuthClientMetadata, OAuthTokens } from "@modelcontextprotocol/sdk/shared/auth.js";

/** What the OAuth provider persists, encrypted, in the source's credential. */
export interface OAuthState {
  clientInformation?: OAuthClientInformationMixed;
  tokens?: OAuthTokens;
  codeVerifier?: string;
}

export class SignInRequiredError extends Error {
  constructor(readonly authorizationUrl?: string) {
    super("This source needs a sign-in. Run `kg source auth <source-id>` to sign in through your browser.");
  }
}

/**
 * MCP authorization (OAuth 2.1 + PKCE, dynamic client registration) with state kept in an encrypted
 * credential. During a sync nobody is there to sign in, so a missing or expired refresh token raises
 * SignInRequiredError; the CLI runs the browser flow with `onAuthorize`.
 */
export class StoredOAuthProvider implements OAuthClientProvider {
  private stored: OAuthState;

  constructor(
    initial: string | undefined,
    private readonly persist: (json: string) => Promise<void>,
    private readonly redirect: string,
    private readonly onAuthorize?: (url: URL) => void | Promise<void>,
  ) {
    this.stored = initial ? (JSON.parse(initial) as OAuthState) : {};
  }

  get redirectUrl(): string {
    return this.redirect;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: "knowledge-layer (local)",
      redirect_uris: [this.redirect],
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      token_endpoint_auth_method: "none",
    };
  }

  clientInformation() {
    return this.stored.clientInformation;
  }
  async saveClientInformation(info: OAuthClientInformationMixed) {
    this.stored.clientInformation = info;
    await this.persist(JSON.stringify(this.stored));
  }
  tokens() {
    return this.stored.tokens;
  }
  async saveTokens(tokens: OAuthTokens) {
    this.stored.tokens = tokens;
    await this.persist(JSON.stringify(this.stored));
  }
  async redirectToAuthorization(url: URL) {
    if (!this.onAuthorize) throw new SignInRequiredError(url.toString());
    await this.onAuthorize(url);
  }
  async saveCodeVerifier(v: string) {
    this.stored.codeVerifier = v;
    await this.persist(JSON.stringify(this.stored));
  }
  codeVerifier() {
    if (!this.stored.codeVerifier) throw new Error("no PKCE verifier saved");
    return this.stored.codeVerifier;
  }
  async invalidateCredentials(scope: "all" | "client" | "tokens" | "verifier" | "discovery") {
    if (scope === "all" || scope === "tokens") delete this.stored.tokens;
    if (scope === "all" || scope === "client") delete this.stored.clientInformation;
    if (scope === "all" || scope === "verifier") delete this.stored.codeVerifier;
    await this.persist(JSON.stringify(this.stored));
  }
}

export interface ToolSession {
  call(tool: string, args: Record<string, unknown>): Promise<unknown>;
  listTools(): Promise<string[]>;
  close(): Promise<void>;
}

/** Parse a tool result: structured content, else JSON text, else raw text. Tool errors throw. */
export function toolResult(r: { isError?: boolean; structuredContent?: unknown; content?: unknown }): unknown {
  const content = (r.content ?? []) as Array<{ type: string; text?: string }>;
  const text = content.filter((c) => c.type === "text").map((c) => c.text ?? "").join("\n");
  if (r.isError) throw new Error(`MCP tool error: ${text.slice(0, 300)}`);
  if (r.structuredContent !== undefined) return r.structuredContent;
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

export async function connectMcp(url: string, opts: { authProvider?: OAuthClientProvider; headers?: Record<string, string> }): Promise<ToolSession> {
  const client = new Client({ name: "knowledge-layer", version: "0.1.0" });
  const transport = new StreamableHTTPClientTransport(new URL(url), { authProvider: opts.authProvider, requestInit: { headers: opts.headers ?? {} } });
  try {
    await client.connect(transport);
  } catch (e) {
    if (e instanceof UnauthorizedError) throw new SignInRequiredError();
    throw e;
  }
  return {
    async call(tool, args) {
      return toolResult((await client.callTool({ name: tool, arguments: args })) as Parameters<typeof toolResult>[0]);
    },
    async listTools() {
      return (await client.listTools()).tools.map((t) => t.name);
    },
    close: () => client.close(),
  };
}

/**
 * Interactive sign-in: opens a loopback listener, lets the SDK start the authorization flow, waits
 * for the browser redirect with the code, and finishes the token exchange. Tokens land in the
 * provider's encrypted store.
 */
export async function signInWithBrowser(opts: {
  url: string;
  initialState: string | undefined;
  persist: (json: string) => Promise<void>;
  open: (authorizationUrl: URL) => void | Promise<void>;
  port?: number;
  timeoutMs?: number;
}): Promise<string[]> {
  const port = opts.port ?? 8791;
  const redirect = `http://127.0.0.1:${port}/callback`;
  const provider = new StoredOAuthProvider(opts.initialState, opts.persist, redirect, opts.open);
  const code = new Promise<string>((resolve, reject) => {
    const server = createServer((req, res) => {
      const u = new URL(req.url ?? "/", redirect);
      if (u.pathname !== "/callback") return void res.writeHead(404).end();
      const c = u.searchParams.get("code");
      res.writeHead(c ? 200 : 400, { "Content-Type": "text/plain" }).end(c ? "Signed in. You can close this tab." : "Sign-in failed.");
      server.close();
      c ? resolve(c) : reject(new Error(u.searchParams.get("error") ?? "no code in redirect"));
    });
    server.listen(port, "127.0.0.1");
    setTimeout(() => { server.close(); reject(new Error("sign-in timed out")); }, opts.timeoutMs ?? 5 * 60_000).unref();
  });
  const transport = new StreamableHTTPClientTransport(new URL(opts.url), { authProvider: provider });
  const client = new Client({ name: "knowledge-layer", version: "0.1.0" });
  try {
    await client.connect(transport);
  } catch (e) {
    if (!(e instanceof UnauthorizedError)) throw e;
    await transport.finishAuth(await code);
    const again = new Client({ name: "knowledge-layer", version: "0.1.0" });
    await again.connect(new StreamableHTTPClientTransport(new URL(opts.url), { authProvider: provider }));
    const tools = (await again.listTools()).tools.map((t) => t.name);
    await again.close();
    return tools;
  }
  const tools = (await client.listTools()).tools.map((t) => t.name);
  await client.close();
  return tools;
}
