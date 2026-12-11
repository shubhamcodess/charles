import { readFileSync } from "node:fs";
import { parse } from "yaml";

export type ModelRole = "embed" | "rerank" | "rerank-visual" | "decide" | "vision" | "extract" | "transcribe" | "convert";

export interface RegisteredModel {
  id: string;
  role: ModelRole;
  version: string;
  runtime: "worker" | "ollama" | "llama.cpp";
  license: string;
  dimensions?: number;
  /** Pinned hash of the downloaded weights. Filled on first real download (see NORTHSTAR open items). */
  sha256?: string;
  notes?: string;
  default?: boolean;
}

export interface ModelRegistry {
  models: RegisteredModel[];
}

export function loadRegistry(path: string): ModelRegistry {
  const doc = parse(readFileSync(path, "utf8")) as ModelRegistry;
  if (!doc || !Array.isArray(doc.models)) throw new Error(`${path}: expected a "models" list`);
  for (const m of doc.models) {
    if (!m.id || !m.role || !m.runtime) throw new Error(`${path}: model entries need id, role and runtime`);
  }
  return doc;
}

export function defaultModel(registry: ModelRegistry, role: ModelRole): RegisteredModel | undefined {
  return registry.models.find((m) => m.role === role && m.default) ?? registry.models.find((m) => m.role === role);
}

export { vectorIndexName } from "@kg/core";
