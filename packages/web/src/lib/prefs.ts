import { useCallback, useEffect, useState } from "react";

/** A value kept in localStorage, shared by key. */
export function useStored<T>(key: string, initial: T): [T, (v: T) => void] {
  const [value, setValue] = useState<T>(() => {
    try {
      const raw = localStorage.getItem(key);
      return raw === null ? initial : (JSON.parse(raw) as T);
    } catch {
      return initial;
    }
  });
  const set = useCallback(
    (v: T) => {
      setValue(v);
      localStorage.setItem(key, JSON.stringify(v));
    },
    [key],
  );
  return [value, set];
}

export type Theme = "light" | "dark";

const systemTheme = (): Theme => (matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");

/** Theme on <html data-theme>; follows the system until the user picks one. Same key as the code graph's UI. */
export function useTheme(): [Theme, () => void] {
  const [stored, setStored] = useState<Theme | null>(() => {
    const t = localStorage.getItem("theme");
    return t === "light" || t === "dark" ? t : null;
  });
  const [sys, setSys] = useState<Theme>(systemTheme);
  useEffect(() => {
    const m = matchMedia("(prefers-color-scheme: dark)");
    const on = () => setSys(systemTheme());
    m.addEventListener("change", on);
    return () => m.removeEventListener("change", on);
  }, []);
  const theme = stored ?? sys;
  useEffect(() => {
    if (stored) document.documentElement.dataset.theme = stored;
    else delete document.documentElement.dataset.theme;
  }, [stored]);
  const toggle = useCallback(() => {
    const next: Theme = theme === "dark" ? "light" : "dark";
    localStorage.setItem("theme", next);
    setStored(next);
  }, [theme]);
  return [theme, toggle];
}

/** Last organization and project the user worked in, so admin pages keep the switchers. */
export interface Scope { orgId?: string; projectId?: string }
const SCOPE_KEY = "kg.lastScope";
export const loadScope = (): Scope => {
  try {
    const s = JSON.parse(localStorage.getItem(SCOPE_KEY) ?? "{}") as Scope;
    return typeof s === "object" && s ? s : {};
  } catch {
    return {};
  }
};
export const saveScope = (s: Scope) => localStorage.setItem(SCOPE_KEY, JSON.stringify(s));
