import { KeyFetchError } from "../models/KeyFetchError";
import { KeyResponse } from "../models/KeyResponse";
import { envLogger, LogLevel } from "../common/Logger";

const MAX_KEY_AGE_MS = 24 * 60 * 60 * 1000;
const REFRESH_COOLDOWN_MS = 60 * 1000;
const DEFAULT_FETCH_TIMEOUT_MS = 1500;

interface TenantKeys {
  /** Certificate chains by key ID, from the last successful download */
  certificates?: Map<string, string>;
  fetchedAt: number;
  /** When the last download started, whether or not it succeeded */
  lastAttemptAt: number;
  lastAttemptFailed: boolean;
  /** The download in progress, shared by parallel callers */
  inFlight?: Promise<Map<string, string>>;
}

const cache: Map<string, TenantKeys> = new Map();

export const getCertificateChain = async (tenantId: string, keyId: string): Promise<string> => {
  const tenant = getTenant(tenantId);
  const isFresh = tenant.certificates !== undefined && Date.now() - tenant.fetchedAt < MAX_KEY_AGE_MS;

  envLogger(LogLevel.DEBUG, `Cache ${isFresh ? "hit" : "not hit"}`);

  // Keys that are too old are never used, even if the download fails, because one of them may have been withdrawn
  let certificates = isFresh ? tenant.certificates! : await refreshKeys(tenantId, tenant);

  // The key may be newer than our copy. The cooldown stops callers forcing a download per request with made-up key IDs
  if (!certificates.has(keyId) && Date.now() - tenant.lastAttemptAt >= REFRESH_COOLDOWN_MS) {
    certificates = await refreshKeys(tenantId, tenant);
  }

  envLogger(LogLevel.DEBUG, "Public keys read");

  const certificateChain = certificates.get(keyId);

  if (!certificateChain) {
    if (tenant.lastAttemptFailed) {
      // We could not check for newer keys, so we do not know that this key is invalid
      throw new KeyFetchError(`unable to check for key ID '${keyId}' under tenant ${tenantId}, as the last key download failed`);
    }
    throw new Error(`no public key with ID '${keyId}' under tenant ${tenantId}`);
  }

  return certificateChain;
};

/**
 * Download the keys ahead of the first request. Rejects if the download fails, and the first request then tries again.
 */
export const warmKeys = async (tenantId: string | undefined): Promise<void> => {
  if (tenantId) {
    await refreshKeys(tenantId, getTenant(tenantId));
  }
};

const getTenant = (tenantId: string): TenantKeys => {
  let tenant = cache.get(tenantId);

  if (!tenant) {
    tenant = { fetchedAt: 0, lastAttemptAt: 0, lastAttemptFailed: false };
    cache.set(tenantId, tenant);
  }

  return tenant;
};

const refreshKeys = (tenantId: string, tenant: TenantKeys): Promise<Map<string, string>> => {
  if (!tenant.inFlight) {
    tenant.lastAttemptAt = Date.now();
    tenant.inFlight = getKeys(tenantId)
      .then((certificates) => {
        tenant.certificates = certificates;
        tenant.fetchedAt = Date.now();
        tenant.lastAttemptFailed = false;
        return certificates;
      })
      .catch((error) => {
        tenant.lastAttemptFailed = true;
        throw error;
      })
      .finally(() => {
        tenant.inFlight = undefined;
      });
  }

  return tenant.inFlight;
};

const getKeys = async (tenantId: string): Promise<Map<string, string>> => {
  let body: KeyResponse;

  try {
    const response = await fetchKeys(tenantId);

    if (!response.ok) {
      throw new Error(`HTTP status ${response.status}`);
    }

    body = await response.json();
  } catch (error: any) {
    throw new KeyFetchError(`failed to download keys for tenant ${tenantId}: ${error?.message}`, { cause: error });
  }

  if (!Array.isArray(body?.keys)) {
    throw new KeyFetchError(`key download for tenant ${tenantId} has no list of keys`);
  }

  const map: Map<string, string> = new Map();

  for (const key of body.keys) {
    if (key?.kid && key.x5c?.[0]) {
      map.set(key.kid, `-----BEGIN CERTIFICATE-----\n${key.x5c[0]}\n-----END CERTIFICATE-----`);
    }
  }

  if (map.size === 0) {
    throw new KeyFetchError(`key download for tenant ${tenantId} has no usable keys`);
  }

  envLogger(LogLevel.DEBUG, "Key Map Created");
  return map;
};

const getFetchTimeout = (): number => {
  const timeout = Number(process.env.KEY_FETCH_TIMEOUT_MS);
  return Number.isInteger(timeout) && timeout > 0 ? timeout : DEFAULT_FETCH_TIMEOUT_MS;
};

export const fetchKeys = (tenantId: string) => {
  envLogger(LogLevel.DEBUG, `Fetching keys from https://login.microsoftonline.com/${tenantId}/discovery/keys`);
  return fetch(`https://login.microsoftonline.com/${tenantId}/discovery/keys`, { signal: AbortSignal.timeout(getFetchTimeout()) });
};
