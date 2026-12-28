import sodium from "libsodium-wrappers-sumo";
import {
  apiTokenScopeSchema,
  apiTokenWrapContext,
  encryptedSchema,
  integrationContext,
  infraBillingConfigSchema,
  uuid,
  type ApiTokenScope,
  type Encrypted,
  type InfraBillingConfig,
} from "./schemas.ts";
import {
  decode,
  decryptBytes,
  decryptJson,
  encode,
  encryptBytes,
  encryptJson,
  erase,
  randomKey,
} from "./crypto.ts";

const TOKEN_PATTERN =
  /^cst_([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\.([A-Za-z0-9_-]{43})$/i;

export function deriveApiTokenVerifier(
  secret: Uint8Array,
  tokenId: string,
): string {
  if (secret.length !== 32) throw new Error("Некорректный секрет API-токена.");
  const digest = sodium.crypto_generichash(
    32,
    sodium.from_string(`custodian:api-token-auth:v1:${tokenId.toLowerCase()}`),
    secret,
  );
  try {
    return encode(digest);
  } finally {
    erase(digest);
  }
}

function deriveApiTokenWrapKey(
  secret: Uint8Array,
  vaultId: string,
  tokenId: string,
  epoch: number,
): Uint8Array {
  if (secret.length !== 32) throw new Error("Некорректный секрет API-токена.");
  return sodium.crypto_generichash(
    32,
    sodium.from_string(
      `custodian:api-token-wrap:v1:${vaultId}:${tokenId.toLowerCase()}:${epoch}`,
    ),
    secret,
  );
}

export function createApiTokenMaterial({
  vaultKey,
  vaultId,
  epoch,
  name,
  scope = "read",
  id = crypto.randomUUID(),
}: {
  vaultKey: Uint8Array;
  vaultId: string;
  epoch: number;
  name: string;
  scope?: ApiTokenScope;
  id?: string;
}): {
  rawToken: string;
  registration: {
    id: string;
    name: string;
    prefix: string;
    scope: ApiTokenScope;
    epoch: number;
    verifier: string;
    box: Encrypted;
  };
} {
  if (vaultKey.length !== 32)
    throw new Error("Недействительный ключ хранилища.");
  const normalizedId = uuid.parse(id).toLowerCase();
  const parsedScope = apiTokenScopeSchema.parse(scope);
  const trimmedName = name.trim();
  if (!trimmedName || trimmedName.length > 80)
    throw new Error("Название токена должно содержать от 1 до 80 символов.");

  const secret = randomKey();
  let wrapKey: Uint8Array | null = null;
  try {
    const secretB64 = encode(secret);
    const verifier = deriveApiTokenVerifier(secret, normalizedId);
    wrapKey = deriveApiTokenWrapKey(secret, vaultId, normalizedId, epoch);
    const box = encryptBytes(
      vaultKey,
      wrapKey,
      apiTokenWrapContext(vaultId, normalizedId, epoch),
    );
    const prefix = `cst_${normalizedId.slice(0, 8)}_${secretB64.slice(0, 4)}`;
    return {
      rawToken: `cst_${normalizedId}.${secretB64}`,
      registration: {
        id: normalizedId,
        name: trimmedName,
        prefix,
        scope: parsedScope,
        epoch,
        verifier,
        box,
      },
    };
  } finally {
    erase(secret);
    erase(wrapKey);
  }
}

export function parseApiToken(raw: string): {
  id: string;
  secret: Uint8Array;
} | null {
  const match = TOKEN_PATTERN.exec(raw.trim());
  if (!match) return null;
  const id = match[1]!.toLowerCase();
  try {
    const secret = decode(match[2]!);
    if (secret.length !== 32) {
      erase(secret);
      return null;
    }
    return { id, secret };
  } catch {
    return null;
  }
}

export function openApiTokenVaultKey({
  secret,
  box,
  vaultId,
  tokenId,
  epoch,
}: {
  secret: Uint8Array;
  box: Encrypted;
  vaultId: string;
  tokenId: string;
  epoch: number;
}): Uint8Array {
  encryptedSchema.parse(box);
  const wrapKey = deriveApiTokenWrapKey(secret, vaultId, tokenId, epoch);
  try {
    const key = decryptBytes(
      box,
      wrapKey,
      apiTokenWrapContext(vaultId, tokenId.toLowerCase(), epoch),
    );
    if (key.length !== 32) {
      erase(key);
      throw new Error("Некорректный ключ хранилища.");
    }
    return key;
  } finally {
    erase(wrapKey);
  }
}

export function stripTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return end === value.length ? value : value.slice(0, end);
}

export function normalizeInfraBillingBaseUrl(value: string): string {
  const trimmed = stripTrailingSlashes(value.trim());
  try {
    const parsed = new URL(trimmed);
    if (
      (parsed.protocol !== "http:" && parsed.protocol !== "https:") ||
      parsed.username ||
      parsed.password ||
      parsed.search ||
      parsed.hash
    ) {
      return trimmed;
    }
    const path = stripTrailingSlashes(parsed.pathname);
    const lowerPath = path.toLowerCase();
    const normalizedPath =
      lowerPath === "/api"
        ? ""
        : lowerPath.endsWith("/api")
          ? stripTrailingSlashes(path.slice(0, -4))
          : path;
    return `${parsed.origin}${normalizedPath}`;
  } catch {
    return trimmed;
  }
}

export function normalizeInfraBillingToken(value: string): string {
  const trimmed = value.trim();
  if (trimmed.slice(0, 7).toLowerCase() === "bearer ") {
    const stripped = trimmed.slice(7).trim();
    if (stripped) return stripped;
  }
  return trimmed;
}

export function deriveInfraBillingKey(
  vaultKey: Uint8Array,
  vaultId: string,
  epoch: number,
): Uint8Array {
  if (vaultKey.length !== 32) {
    throw new Error("Недействительный ключ хранилища.");
  }
  return sodium.crypto_generichash(
    32,
    sodium.from_string(
      `custodian:integration-subkey:v1:infra-billing:${vaultId}:${epoch}`,
    ),
    vaultKey,
  );
}

export function sealInfraBillingConfig(
  config: InfraBillingConfig,
  vaultKey: Uint8Array,
  vaultId: string,
  epoch: number,
): Encrypted {
  const parsed = infraBillingConfigSchema.parse({
    baseUrl: normalizeInfraBillingBaseUrl(config.baseUrl),
    apiToken: normalizeInfraBillingToken(config.apiToken),
  });
  const subkey = deriveInfraBillingKey(vaultKey, vaultId, epoch);
  try {
    return encryptJson(
      parsed,
      subkey,
      integrationContext(vaultId, "infra-billing", epoch),
    );
  } finally {
    erase(subkey);
  }
}

export function openInfraBillingConfigWithSubkey(
  box: Encrypted,
  subkey: Uint8Array,
  vaultId: string,
  epoch: number,
): InfraBillingConfig {
  if (subkey.length !== 32) {
    throw new Error("Недействительный ключ интеграции.");
  }
  return infraBillingConfigSchema.parse(
    decryptJson(
      box,
      subkey,
      integrationContext(vaultId, "infra-billing", epoch),
    ),
  );
}

export function openInfraBillingConfig(
  box: Encrypted,
  vaultKey: Uint8Array,
  vaultId: string,
  epoch: number,
): InfraBillingConfig {
  const subkey = deriveInfraBillingKey(vaultKey, vaultId, epoch);
  try {
    return openInfraBillingConfigWithSubkey(box, subkey, vaultId, epoch);
  } finally {
    erase(subkey);
  }
}
