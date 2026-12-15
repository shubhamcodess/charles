import { useState } from "react";
import { Check, Copy as CopyIcon } from "lucide-react";

/** Copies text; says "Copied" for a moment. */
export function CopyButton({ text, label = "Copy", variant = "secondary" }: { text: string; label?: string; variant?: "secondary" | "quiet" | "primary" }) {
  const [done, setDone] = useState(false);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setDone(true);
      setTimeout(() => setDone(false), 1500);
    } catch {
      setDone(false);
    }
  };
  return (
    <button type="button" className={`btn ${variant} sm`} onClick={copy} aria-live="polite">
      {done ? <Check className="i" /> : <CopyIcon className="i" />} {done ? "Copied" : label}
    </button>
  );
}

/** A value in the mono font with a copy button beside it, for keys, addresses and ids. */
export function CopyField({ value, label, secret }: { value: string; label?: string; secret?: boolean }) {
  return (
    <div className={secret ? "copyField secret" : "copyField"}>
      <code aria-label={label}>{value}</code>
      <CopyButton text={value} />
    </div>
  );
}

/** A block of code or config with a copy button in its corner. */
export function CodeBlock({ code, label }: { code: string; label?: string }) {
  return (
    <div className="codeBlock">
      {label && <span className="label">{label}</span>}
      <pre><code>{code}</code></pre>
      <span className="cb"><CopyButton text={code} variant="quiet" /></span>
    </div>
  );
}
