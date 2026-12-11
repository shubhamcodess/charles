import type { CodeGraph, CodeSymbol } from "./code-graph.js";
import { codeSymbol } from "./code-graph.js";

export interface SourceFile {
  repo: string;
  path: string;
  content: string;
  commit?: string;
}

const BRACE_LANGS = new Set(["java", "kt", "kts", "ts", "tsx", "js", "jsx", "scala", "cs", "go"]);
const CLASS_RE = /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|internal|abstract|final|sealed|open|data|static|export|default|enum|annotation|inner)\s+)*(class|interface|enum|object|record|trait)\s+([A-Z]\w*)/;
const JAVA_METHOD_RE =
  /^\s*(?:@\w+(?:\([^)]*\))?\s+)*(?:(?:public|private|protected|static|final|abstract|synchronized|native|default|override|suspend|open|internal|async)\s+)*(?:fun\s+(?:<[^>]+>\s+)?|[\w<>\[\],.? ]+\s+)?([a-z_]\w*)\s*\(([^)]*)\)\s*(?::\s*[\w<>?, .]+)?\s*(?:throws [\w., ]+)?\s*[{=]/;
const NOT_METHODS = new Set(["if", "for", "while", "switch", "catch", "return", "new", "else", "synchronized", "try", "do"]);
const PACKAGE_RE = /^\s*package\s+([\w.]+)/m;
const PY_CLASS_RE = /^class\s+([A-Z]\w*)/;
const PY_DEF_RE = /^\s+def\s+([a-z_]\w*)\s*\(/;

function extension(path: string): string {
  return path.split(".").pop()?.toLowerCase() ?? "";
}

/** Erase parameter names and generics: "String id, List<Long> xs" -> "String,List". */
function erasedParams(params: string): string {
  return params
    .split(",")
    .map((p) => p.trim().replace(/@\w+(\([^)]*\))?\s*/g, "").replace(/\bfinal\s+/, ""))
    .filter(Boolean)
    .map((p) => {
      if (p.includes(":")) return p.split(":")[1]!.trim().replace(/<.*>/, "").replace(/\?$/, ""); // Kotlin/TS "name: Type"
      const parts = p.replace(/<.*>/, "").split(/\s+/);
      return parts.length > 1 ? parts.slice(0, -1).join(" ") : parts[0]!;
    })
    .join(",");
}

/**
 * Finds classes and methods in source text by declaration patterns and brace depth. Approximate by
 * design: it gives a thin lexicon and line ranges for mapping diff hunks to methods when no code graph
 * is paired. Supports Java, Kotlin, Scala, C#, Go-like and TypeScript/JavaScript brace languages, and Python.
 */
export function scanSource(file: SourceFile): CodeSymbol[] {
  const ext = extension(file.path);
  const lines = file.content.split("\n");
  const out: CodeSymbol[] = [];
  const pkg = PACKAGE_RE.exec(file.content)?.[1];
  const qualify = (name: string) => (pkg ? `${pkg}.${name}` : `${file.path.replace(/\.[^.]+$/, "").replace(/\//g, ".")}.${name}`);

  if (ext === "py") {
    let cls: CodeSymbol | undefined;
    lines.forEach((line, i) => {
      const c = PY_CLASS_RE.exec(line);
      if (c) {
        cls = codeSymbol({ repo: file.repo, commit: file.commit, kind: "class", fqn: qualify(c[1]!), name: c[1]!, path: file.path, lineStart: i + 1, lineEnd: lines.length });
        out.push(cls);
        return;
      }
      const d = PY_DEF_RE.exec(line);
      if (d && cls) out.push(codeSymbol({ repo: file.repo, commit: file.commit, kind: "method", fqn: cls.fqn, name: d[1]!, member: d[1]!, params: "", path: file.path, lineStart: i + 1, lineEnd: i + 1 }));
    });
    return out;
  }
  if (!BRACE_LANGS.has(ext)) return out;

  interface Open { sym: CodeSymbol; depth: number }
  const stack: Open[] = [];
  const classStack: CodeSymbol[] = [];
  let depth = 0;
  let inBlockComment = false;
  lines.forEach((rawLine, i) => {
    let line = rawLine;
    if (inBlockComment) {
      const end = line.indexOf("*/");
      if (end < 0) return;
      line = line.slice(end + 2);
      inBlockComment = false;
    }
    line = line.replace(/\/\*.*?\*\//g, "").replace(/\/\/.*$/, "").replace(/"(?:\\.|[^"\\])*"/g, '""');
    if (line.includes("/*")) {
      inBlockComment = true;
      line = line.slice(0, line.indexOf("/*"));
    }
    const c = CLASS_RE.exec(line);
    if (c) {
      const outer = classStack[classStack.length - 1];
      const name = c[2]!;
      const fqn = outer ? `${outer.fqn}.${name}` : qualify(name);
      const kind = c[1] === "interface" || c[1] === "trait" ? "interface" : c[1] === "enum" ? "enum" : "class";
      const sym = codeSymbol({ repo: file.repo, commit: file.commit, kind, fqn, name, path: file.path, lineStart: i + 1, lineEnd: i + 1 });
      out.push(sym);
      stack.push({ sym, depth });
      classStack.push(sym);
    } else {
      const m = JAVA_METHOD_RE.exec(line);
      const cls = classStack[classStack.length - 1];
      if (m && cls && !NOT_METHODS.has(m[1]!) && stack[stack.length - 1]?.sym === cls) {
        const sym = codeSymbol({
          repo: file.repo, commit: file.commit, kind: "method", fqn: cls.fqn, name: m[1]!, member: m[1]!, params: erasedParams(m[2]!),
          path: file.path, lineStart: i + 1, lineEnd: i + 1,
        });
        out.push(sym);
        if (line.includes("{")) stack.push({ sym, depth });
      }
    }
    for (const ch of line) {
      if (ch === "{") depth++;
      else if (ch === "}") {
        depth--;
        while (stack.length && depth <= stack[stack.length - 1]!.depth) {
          const done = stack.pop()!;
          done.sym.lineEnd = i + 1;
          if (classStack[classStack.length - 1] === done.sym) classStack.pop();
        }
      }
    }
  });
  for (const open of stack) open.sym.lineEnd = lines.length;
  return out;
}

/** A code graph built by scanning source files (from a git mirror or a folder). */
export class SourceScanCodeGraph implements CodeGraph {
  readonly name = "source-scan";
  constructor(private readonly files: () => AsyncIterable<SourceFile>) {}

  async repositories() {
    const seen = new Map<string, string | undefined>();
    for await (const f of this.files()) if (!seen.has(f.repo)) seen.set(f.repo, f.commit);
    return [...seen].map(([repo, commit]) => ({ repo, commit }));
  }

  async *symbols(): AsyncIterable<CodeSymbol> {
    for await (const f of this.files()) {
      // A file is also a linkable symbol, by path.
      yield { ...codeSymbol({ repo: f.repo, commit: f.commit, kind: "file", fqn: f.path, name: f.path, path: f.path }), aliases: [] };
      yield* scanSource(f);
    }
  }
}
