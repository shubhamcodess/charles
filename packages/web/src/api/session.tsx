import { createContext, useContext, type ReactNode } from "react";
import type { Session } from "./client";

const Ctx = createContext<Session | undefined>(undefined);

export function SessionProvider({ session, children }: { session: Session; children: ReactNode }) {
  return <Ctx.Provider value={session}>{children}</Ctx.Provider>;
}

/** Who is signed in. Only used inside the shell, which renders after sign-in. */
export function useSession(): Session {
  const s = useContext(Ctx);
  if (!s) throw new Error("useSession outside the signed-in app");
  return s;
}

export const isOperator = (s: Session) => s.kind === "operator";
