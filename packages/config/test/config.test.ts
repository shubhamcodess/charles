import { describe, expect, it } from "vitest";
import { generateApiKey, hashApiKey, loadSettings, SecretBox } from "../src/index.js";

describe("settings", () => {
  it("has defaults and reads KG_ variables", () => {
    const s = loadSettings({ KG_DATA_DIR: "/tmp/kg", KG_HTTP_PORT: "9000", KG_INFERENCE_MODE: "fake" });
    expect(s.dataDir).toBe("/tmp/kg");
    expect(s.http.port).toBe(9000);
    expect(s.inference.mode).toBe("fake");
    expect(s.inference.embedDimensions).toBe(768);
    expect(s.mode).toBe("local");
    expect(loadSettings({ KG_MODE: "central" }).mode).toBe("central");
    expect(() => loadSettings({ KG_MODE: "shared" })).toThrow(/KG_MODE/);
    expect(s.vectors).toEqual({ backend: "store", url: "http://127.0.0.1:6333" });
    expect(loadSettings({ KG_VECTOR_BACKEND: "qdrant", KG_QDRANT_URL: "http://q:6333", KG_QDRANT_API_KEY: "k" }).vectors).toEqual({ backend: "qdrant", url: "http://q:6333", apiKey: "k" });
    expect(() => loadSettings({ KG_VECTOR_BACKEND: "lancedb" })).toThrow(/KG_VECTOR_BACKEND/);
  });
  it("reads the operator token and public address, and never echoes a short token", () => {
    const token = "x".repeat(32);
    const s = loadSettings({ KG_ADMIN_TOKEN: token, KG_PUBLIC_URL: "https://kg.example.com/some/path" });
    expect(s.http.adminToken).toBe(token);
    expect(s.http.publicUrl).toBe("https://kg.example.com");
    expect(loadSettings({}).http.adminToken).toBeUndefined();
    let message = "";
    try {
      loadSettings({ KG_ADMIN_TOKEN: "short-secret" });
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toMatch(/at least 24/);
    expect(message).not.toContain("short-secret");
    expect(() => loadSettings({ KG_PUBLIC_URL: "ftp://x" })).toThrow(/KG_PUBLIC_URL/);
  });
  it("rejects bad numbers", () => {
    expect(() => loadSettings({ KG_HTTP_PORT: "abc" })).toThrow(/number/);
  });
});

describe("secrets", () => {
  it("round-trips and detects tampering", () => {
    const box = new SecretBox(SecretBox.generateKey());
    const ct = box.encrypt("ghp_secret");
    expect(ct).not.toContain("ghp_secret");
    expect(box.decrypt(ct)).toBe("ghp_secret");
    const bad = Buffer.from(ct, "base64");
    bad[bad.length - 1] ^= 1;
    expect(() => box.decrypt(bad.toString("base64"))).toThrow();
  });
  it("requires a master key", () => {
    expect(() => new SecretBox(undefined)).toThrow(/KG_MASTER_KEY/);
  });
  it("stores only the hash of api keys", () => {
    const k = generateApiKey();
    expect(k.key.startsWith("kgp_")).toBe(true);
    expect(hashApiKey(k.key)).toBe(k.hash);
  });
});
