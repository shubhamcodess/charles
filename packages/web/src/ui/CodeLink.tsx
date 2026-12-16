import { Code2 } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { codeViewPath, codeWhere, distinctNames, type CodeMention } from "../lib/code";
import { urlId } from "../lib/ids";

/**
 * A code reference. Its name opens this app's code view, with everything the project knows about it; it
 * is struck through when the code is no longer in the latest scan. It never links into the code graph's
 * own UI: agents reach both products through their MCP servers.
 */
export function CodeLink({ code, showWhere }: { code: Pick<CodeMention, "symbolKey" | "name"> & Partial<CodeMention>; showWhere?: boolean }) {
  const { orgId, projectId } = useParams();
  const base = orgId && projectId ? `/o/${urlId(orgId)}/p/${urlId(projectId)}` : "";
  const gone = code.exists === false;
  const where = code.repo ? codeWhere({ repo: code.repo, path: code.path, line: code.line }) : undefined;
  const title = gone
    ? `${code.name} is no longer in the latest code scan`
    : `What the project knows about ${code.name}${where ? ` (${where})` : ""}`;
  const inner = (
    <>
      <Code2 className="i" aria-hidden />
      <span>{code.name}</span>
    </>
  );
  return (
    <span className={`codeRef${gone ? " gone" : ""}`}>
      {base ? (
        <Link className="codeName" to={codeViewPath(base, code.symbolKey)} title={title}>{inner}</Link>
      ) : (
        <span className="codeName" title={title}>{inner}</span>
      )}
      {showWhere && where && <small className="codeWhere pth" title={where}><span>{where}</span></small>}
    </span>
  );
}

/** A short row of code references, with how many more there are. */
export function CodeLinks({ code, max = 5 }: { code: CodeMention[]; max?: number }) {
  if (!code.length) return null;
  const shown = distinctNames(code).slice(0, max);
  return (
    <div className="codeRefs">
      {shown.map((c) => <CodeLink key={c.symbolKey} code={c} />)}
      {code.length > max && <span className="note">+{code.length - max} more</span>}
    </div>
  );
}
