import type { Source } from "@kg/core";
import type { Connector } from "./types.js";
import type { Packs } from "./packs.js";
import { FolderConnector } from "./folder.js";
import { GitConnector } from "./git.js";
import { GitHubConnector } from "./github.js";
import { ConfluenceRestConnector } from "./confluence.js";
import { JiraRestConnector } from "./jira.js";
import { ExportUploadConnector } from "./export.js";
import { AtlassianMcpConnector } from "./atlassian-mcp.js";

/** Pick the connector for a source by its kind and access route. */
export function createConnector(source: Source, packs: Packs): Connector {
  switch (source.kind) {
    case "folder":
      return new FolderConnector();
    case "git":
      return new GitConnector();
    case "github":
      return new GitHubConnector();
    case "confluence":
    case "jira": {
      if (source.route === "export-upload") return new ExportUploadConnector(source.kind);
      if (source.route === "mcp-oauth") {
        const packName = source.root.pack ?? "rovo";
        const tools = packs.atlassianMcp(packName);
        if (!tools) throw new Error(`no atlassian-mcp pack named ${packName} in packs/`);
        return new AtlassianMcpConnector(source.kind, tools);
      }
      return source.kind === "confluence" ? new ConfluenceRestConnector() : new JiraRestConnector();
    }
    case "upload":
      return source.root.product === "jira" ? new ExportUploadConnector("jira") : source.root.product === "confluence" ? new ExportUploadConnector("confluence") : new FolderConnector();
    case "channel":
      throw new Error("the interview channel is written through the channel API, not synced");
  }
}
