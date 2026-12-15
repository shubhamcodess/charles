import { Hammer } from "lucide-react";
import { useSession } from "../api/session";
import { findItem } from "../shell/nav";
import { useScope } from "../shell/useScope";
import { Empty, PageHead } from "../ui/States";
import { NotFound } from "./NotFound";

/** Pages that later parts build: says what will be here and which part builds it. */
export function Placeholder() {
  const scope = useScope();
  const session = useSession();
  const item = findItem(scope.admin ? "admin" : "project", scope.page);
  if (!item || (item.operator && session.kind !== "operator")) return <NotFound />;
  return (
    <div className="page">
      <PageHead title={item.label} desc={item.summary} />
      <div className="card">
        <Empty icon={<Hammer className="i" />} title={`Coming in part ${item.part}`}>
          This page is part of the UI plan (NORTHSTAR Phase 6, part {item.part}). The shell, navigation and the API it needs are in place.
        </Empty>
      </div>
    </div>
  );
}
