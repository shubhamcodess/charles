import { createContext, useCallback, useContext, useRef, useState, type ReactNode } from "react";
import { ErrorText } from "./ErrorText";
import { CheckCircle2, AlertTriangle, X } from "lucide-react";

type Toast = { id: number; text: string; tone: "ok" | "bad" };
const Ctx = createContext<(text: string, tone?: "ok" | "bad") => void>(() => {});

/** One-line notices, bottom-right. They hide after 5 s; errors stay until closed. */
export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Toast[]>([]);
  const next = useRef(1);
  const close = useCallback((id: number) => setItems((l) => l.filter((t) => t.id !== id)), []);
  const show = useCallback((text: string, tone: "ok" | "bad" = "ok") => {
    const id = next.current++;
    setItems((l) => [...l.slice(-2), { id, text, tone }]);
    if (tone === "ok") setTimeout(() => close(id), 5000);
  }, [close]);
  return (
    <Ctx.Provider value={show}>
      {children}
      <div className="toasts" role="status" aria-live="polite">
        {items.map((t) => (
          <div key={t.id} className={`toast ${t.tone}`}>
            {t.tone === "ok" ? <CheckCircle2 className="i" /> : <AlertTriangle className="i" />}
            <span>{t.tone === "bad" ? <ErrorText error={t.text} /> : t.text}</span>
            <button className="btn quiet sm icon" aria-label="Dismiss" onClick={() => close(t.id)}><X className="i" /></button>
          </div>
        ))}
      </div>
    </Ctx.Provider>
  );
}

export const useToast = () => useContext(Ctx);
