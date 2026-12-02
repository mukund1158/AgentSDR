import "server-only";

import { and, eq } from "drizzle-orm";
import Anthropic from "@anthropic-ai/sdk";
import { db } from "@/lib/db";
import {
  decryptIntegrationCredentials,
  encryptIntegrationCredentials,
} from "@/lib/integrations/credentials";
import { gridProviderCredentials, gridProviders } from "@/lib/grid/schema";
import { currentOrganizationId, inOrg } from "@/lib/tenancy/scope";
import { isPickableAnthropicModel, type AnthropicDirectStatus, type AnthropicModelOption } from "./anthropic-types";

/**
 * The direct Anthropic provider, one row per organization in grid_providers
 * (key `anthropic-direct`) with the key encrypted in grid_provider_credentials,
 * the same storage every other integration uses. It is kept out of the AI
 * catalog on purpose: the catalog feeds the Tables AI column picker, and this
 * provider serves structured completions (CRM classification and drafts) only.
 */

const KEY = "anthropic-direct";
const VERIFY_TIMEOUT_MS = 15_000;

type StoredConfig = {
  enabled?: boolean;
  defaultModel?: string | null;
  keyHint?: string | null;
  verifiedAt?: string | null;
};

async function readRow() {
  const [row] = await db
    .select({ provider: gridProviders, encryptedPayload: gridProviderCredentials.encryptedPayload })
    .from(gridProviders)
    .leftJoin(gridProviderCredentials, eq(gridProviderCredentials.providerId, gridProviders.id))
    .where(and(inOrg(gridProviders), eq(gridProviders.key, KEY)))
    .limit(1);
  return row ?? null;
}

function toStatus(config: StoredConfig, hasKey: boolean): AnthropicDirectStatus {
  const connected = hasKey && Boolean(config.verifiedAt);
  return {
    enabled: connected && Boolean(config.enabled) && Boolean(config.defaultModel),
    connected,
    keyHint: config.keyHint ?? null,
    defaultModel: config.defaultModel ?? null,
    verifiedAt: config.verifiedAt ?? null,
  };
}

export async function getAnthropicDirectStatus(): Promise<AnthropicDirectStatus> {
  const row = await readRow();
  if (!row) return toStatus({}, false);
  return toStatus(row.provider.config as StoredConfig, Boolean(row.encryptedPayload));
}

/**
 * The key and model when this organization has switched AI to Anthropic,
 * otherwise null (callers then use OpenRouter). Decrypted only here,
 * immediately before a call.
 */
export async function getActiveAnthropicDirect(): Promise<{ apiKey: string; model: string } | null> {
  const row = await readRow();
  if (!row?.encryptedPayload) return null;
  const status = toStatus(row.provider.config as StoredConfig, true);
  if (!status.enabled || !status.defaultModel) return null;
  const credentials = decryptIntegrationCredentials(row.encryptedPayload);
  const apiKey = credentials.apiKey?.trim();
  return apiKey ? { apiKey, model: status.defaultModel } : null;
}

export function createAnthropicClient(apiKey: string, timeoutMs: number) {
  // Retries are ours (structuredCompletion counts attempts), so the SDK's are off.
  return new Anthropic({ apiKey, timeout: timeoutMs, maxRetries: 0 });
}

/** Lists the models the key can use; doubles as the key check (free, no generation). */
export async function listAnthropicModels(apiKey: string): Promise<AnthropicModelOption[]> {
  const client = new Anthropic({ apiKey, timeout: VERIFY_TIMEOUT_MS, maxRetries: 1 });
  const models: AnthropicModelOption[] = [];
  try {
    for await (const model of client.models.list({ limit: 100 })) {
      if (isPickableAnthropicModel(model.id)) models.push({ id: model.id, name: model.display_name || model.id });
    }
  } catch (cause) {
    if (cause instanceof Anthropic.AuthenticationError) throw new Error("Anthropic rejected this API key");
    if (cause instanceof Anthropic.PermissionDeniedError) throw new Error("This Anthropic key is not allowed to list models");
    throw new Error(cause instanceof Error ? cause.message : "Could not reach Anthropic");
  }
  if (!models.length) throw new Error("This Anthropic key has no Claude models available");
  return models;
}

/** The stored key, for listing models on the settings page. */
export async function getStoredAnthropicKey(): Promise<string | null> {
  const row = await readRow();
  if (!row?.encryptedPayload) return null;
  return decryptIntegrationCredentials(row.encryptedPayload).apiKey?.trim() || null;
}

/** Verifies and stores a new key. Keeps the current model and switch. */
export async function saveAnthropicKey(apiKey: string): Promise<AnthropicDirectStatus> {
  const key = apiKey.trim();
  if (!key) throw new Error("API key is required");
  if (key.length > 4096) throw new Error("That API key is too long");
  await listAnthropicModels(key);

  const existing = await readRow();
  const previous = (existing?.provider.config ?? {}) as StoredConfig;
  const config: StoredConfig = {
    ...previous,
    keyHint: key.slice(-4),
    verifiedAt: new Date().toISOString(),
  };
  const encryptedPayload = encryptIntegrationCredentials({ apiKey: key });

  await db.transaction(async (tx) => {
    const [row] = await tx
      .insert(gridProviders)
      .values({ organizationId: currentOrganizationId(), key: KEY, name: "Anthropic (direct)", config, enabled: true })
      .onConflictDoUpdate({
        target: [gridProviders.organizationId, gridProviders.key],
        set: { config, enabled: true, updatedAt: new Date() },
      })
      .returning({ id: gridProviders.id });
    await tx
      .insert(gridProviderCredentials)
      .values({ providerId: row.id, encryptedPayload })
      .onConflictDoUpdate({
        target: gridProviderCredentials.providerId,
        set: { encryptedPayload, updatedAt: new Date() },
      });
  });
  return getAnthropicDirectStatus();
}

/** Turns direct Anthropic on or off and sets the model. Needs a stored key. */
export async function saveAnthropicPreferences(input: { enabled: boolean; defaultModel: string | null }): Promise<AnthropicDirectStatus> {
  const row = await readRow();
  if (!row?.encryptedPayload) throw new Error("Add your Anthropic API key first");
  const model = input.defaultModel?.trim() || null;
  if (input.enabled && !model) throw new Error("Choose a model");
  if (model) {
    const apiKey = decryptIntegrationCredentials(row.encryptedPayload).apiKey ?? "";
    const available = await listAnthropicModels(apiKey);
    if (!available.some((option) => option.id === model)) throw new Error(`${model} is not available to this key`);
  }
  const config: StoredConfig = { ...(row.provider.config as StoredConfig), enabled: input.enabled, defaultModel: model };
  await db
    .update(gridProviders)
    .set({ config, updatedAt: new Date() })
    .where(and(inOrg(gridProviders), eq(gridProviders.id, row.provider.id)));
  return getAnthropicDirectStatus();
}

/** Removes the key; AI goes back to OpenRouter. */
export async function deleteAnthropicDirect(): Promise<void> {
  await db.delete(gridProviders).where(and(inOrg(gridProviders), eq(gridProviders.key, KEY)));
}
