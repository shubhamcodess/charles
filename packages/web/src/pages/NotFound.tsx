import { Compass } from "lucide-react";
import { Empty, PageLink } from "../ui/States";

export function NotFound() {
  return (
    <div className="page">
      <div className="card">
        <Empty icon={<Compass className="i" />} title="Page not found" action={<PageLink to="/" variant="secondary">Go to overview</PageLink>}>
          There is nothing at this address.
        </Empty>
      </div>
    </div>
  );
}
