import { ArrowUpRight, Code2, ScanSearch } from "lucide-react";
import { Link, useParams } from "react-router-dom";
import { useWhoami } from "../api/queries";
import { codeGraphNodeUrl, codeViewPath, codeWhere, distinctNames, type CodeMention } from "../lib/code";
import { Tip } from "../shell/Header";

/** The project's code-graph pairing, or null when it has none. */
export function usePairing(projectId?: string) {
  return useWhoami(projectId).data?.codeGraph ?? null;
}

/**
 * A code reference. On a paired project its name opens the node in the code graph's UI; on one that is
 * not paired it is plain text. Beside it, a small button opens what this project knows about it.
 */
export function CodeLink({ code, showWhere }: { code: Pick<CodeMention, "symbolKey" | "name"> & Partial<CodeMention>; showWhere?: boolean }) {
  const { orgId, projectId } = useParams();
  const pairing = usePairing(projectId);
  const base = orgId && projectId ? `/o/${encodeURIComponent(orgId)}/p/${encodeURIComponent(projectId)}` : "";
  const gone = code.exists === false;
  const node = gone ? undefined : codeGraphNodeUrl(pairing, code.symbolKey);
  const where = code.repo ? codeWhere({ repo: code.repo, path: code.path, line: code.line }) : undefined;
  const title = gone ? `${code.name} is no longer in the latest code scan` : node ? `Open ${code.name} in the code graph${where ? ` (${where})` : ""}` : where ?? code.name;
  return (
    <span className={`codeRef${gone ? " gone" : ""}`}>
      {node ? (
        <a className="codeName" href={node} target="_blank" rel="noopener noreferrer" title={title}>
          <Code2 className="i" aria-hidden />
          <span>{code.name}</span>
          <ArrowUpRight className="i arrow" aria-hidden />
        </a>
      ) : (
        <span className="codeName" title={title}>
          <Code2 className="i" aria-hidden />
          <span>{code.name}</span>
        </span>
      )}
      {showWhere && where && <small className="codeWhere">{where}</small>}
      {base && (
        <Tip label={`What the project knows about ${code.name}`}>
          <Link className="codeKnown" to={codeViewPath(base, code.symbolKey)} aria-label={`What the project knows about ${code.name}`}>
            <ScanSearch className="i" />
          </Link>
        </Tip>
      )}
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
