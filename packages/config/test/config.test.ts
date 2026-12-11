import { describe, expect, it } from "vitest";
import { generateApiKey, hashApiKey, loadSettings, SecretBox } from "../src/index.js";

describe("settings", () => {
  it("has defaults and reads KG_ variables", () => {
    const s = loadSettings({ KG_DATA_DIR: "/tmp/kg", KG_HTTP_PORT: "9000", KG_INFERENCE_MODE: "fake" });
    expect(s.dataDir).toBe("/tmp/kg");
    expect(s.http.port).toBe(9000);
    expect(s.inference.mode).toBe("fake");
    expect(s.inference.embedDimensions).toBe(768);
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
