/**
 * Client-safe shapes for the direct Anthropic provider: an organization's own
 * Claude API key, used instead of OpenRouter for structured completions.
 */

/** What the settings page sees. The key itself never leaves the server. */
export type AnthropicDirectStatus = {
  /** True when AI features should call Anthropic instead of OpenRouter. */
  enabled: boolean;
  /** A verified key is stored. */
  connected: boolean;
  /** The key's last four characters, to tell keys apart. */
  keyHint: string | null;
  /** Model id the Messages API accepts, e.g. "claude-sonnet-5-5". */
  defaultModel: string | null;
  verifiedAt: string | null;
};

export type AnthropicModelOption = {
  id: string;
  name: string;
};

/** Recommended when the organization has not picked one. */
export const ANTHROPIC_RECOMMENDED_MODEL = "claude-sonnet-5-5";

/**
 * Models that accept the server-side refusal fallback (`fallbacks: "default"`).
 * Others (Haiku, older generations) would reject the parameter.
 */
export function supportsServerSideFallback(modelId: string): boolean {
  return /^claude-(fable-5|opus-5|sonnet-5-5)/.test(modelId);
}

/** Model ids the picker offers: Claude chat models, newest first as the API lists them. */
export function isPickableAnthropicModel(modelId: string): boolean {
  return /^claude-/.test(modelId);
}
