import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { ConfigError } from "@kg/core";

const IV_BYTES = 12;
const TAG_BYTES = 16;

/** Encrypts and decrypts stored credentials with AES-256-GCM and a master key from the environment. */
export class SecretBox {
  private readonly key: Buffer;

  constructor(masterKeyBase64: string | undefined) {
    if (!masterKeyBase64) {
      throw new ConfigError("KG_MASTER_KEY is not set. Generate one with: openssl rand -base64 32");
    }
    const key = Buffer.from(masterKeyBase64, "base64");
    if (key.length !== 32) throw new ConfigError("KG_MASTER_KEY must be 32 bytes, base64-encoded");
    this.key = key;
  }

  static generateKey(): string {
    return randomBytes(32).toString("base64");
  }

  encrypt(plaintext: string): string {
    const iv = randomBytes(IV_BYTES);
    const cipher = createCipheriv("aes-256-gcm", this.key, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]).toString("base64");
  }

  decrypt(payload: string): string {
    const buf = Buffer.from(payload, "base64");
    const iv = buf.subarray(0, IV_BYTES);
    const tag = buf.subarray(IV_BYTES, IV_BYTES + TAG_BYTES);
    const ct = buf.subarray(IV_BYTES + TAG_BYTES);
    const decipher = createDecipheriv("aes-256-gcm", this.key, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  }
}

/** API keys: `kgp_<random>`. Only the SHA-256 hash is stored. */
export function generateApiKey(prefix = "kgp"): { key: string; hash: string; prefix: string } {
  const key = `${prefix}_${randomBytes(24).toString("base64url")}`;
  return { key, hash: hashApiKey(key), prefix: key.slice(0, prefix.length + 7) };
}

export function hashApiKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}
