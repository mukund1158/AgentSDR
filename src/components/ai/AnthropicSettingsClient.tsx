"use client";

import { useEffect, useState } from "react";
import { RiDeleteBinLine, RiExternalLinkLine, RiKey2Line, RiLoader4Line } from "@remixicon/react";
import * as Badge from "@/components/alignui/badge";
import * as Button from "@/components/alignui/button";
import * as Input from "@/components/alignui/input";
import * as Select from "@/components/alignui/select";
import { Frame, FramePanel } from "@/components/analytics/kit/Frame";
import { Callout, Field } from "@/components/settings/SettingsKit";
import {
  ANTHROPIC_RECOMMENDED_MODEL,
  type AnthropicDirectStatus,
  type AnthropicModelOption,
} from "@/lib/ai/anthropic-types";

type Payload = { status: AnthropicDirectStatus; models: AnthropicModelOption[]; modelsError: string | null };

const KEYS_URL = "https://console.anthropic.com/settings/keys";
const ENDPOINT = "/api/ai/anthropic";

/**
 * Settings, AI provider: use the organization's own Claude API key instead of
 * OpenRouter. When on, CRM reply classification, drafts and the Tables formula
 * helper call Anthropic directly; transcription and Tables AI columns stay on
 * OpenRouter.
 */
export default function AnthropicSettingsClient() {
  const [data, setData] = useState<Payload | null>(null);
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState("");
  const [busy, setBusy] = useState<null | "key" | "save" | "delete">(null);
  const [error, setError] = useState<string | null>(null);
  const [success, setSuccess] = useState<string | null>(null);

  function apply(next: Payload) {
    setData(next);
    const stored = next.status.defaultModel;
    const fallback = next.models.find((option) => option.id === ANTHROPIC_RECOMMENDED_MODEL)?.id ?? next.models[0]?.id ?? "";
    setModel(stored && next.models.some((option) => option.id === stored) ? stored : fallback);
  }

  useEffect(() => {
    let cancelled = false;
    fetch(ENDPOINT)
      .then(async (response) => {
        const body = await response.json();
        if (!response.ok) throw new Error(body.error ?? "Could not load Anthropic settings");
        if (!cancelled) apply(body);
      })
      .catch((cause) => { if (!cancelled) setError(cause instanceof Error ? cause.message : String(cause)); });
    return () => { cancelled = true; };
  }, []);

  async function send(method: "PUT" | "PATCH" | "DELETE", body: unknown, kind: "key" | "save" | "delete", done: string) {
    setBusy(kind);
    setError(null);
    setSuccess(null);
    try {
      const response = await fetch(ENDPOINT, {
        method,
        headers: { "Content-Type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error ?? "Request failed");
      apply(result);
      setSuccess(done);
      return true;
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : String(cause));
      return false;
    } finally {
      setBusy(null);
    }
  }

  if (!data && !error) {
    return <Frame><FramePanel className="text-paragraph-sm text-text-sub-600">Loading Anthropic settings…</FramePanel></Frame>;
  }

  const status = data?.status;
  const models = data?.models ?? [];

  return (
    <Frame>
      <header className="flex flex-col gap-1 px-4 pb-3 pt-3">
        <div className="flex flex-wrap items-center gap-2">
          <h3 className="text-label-sm text-text-strong-950">Anthropic (direct)</h3>
          <Badge.Root size="medium" variant="lighter" color={status?.enabled ? "green" : status?.connected ? "blue" : "gray"}>
            {status?.enabled ? "In use" : status?.connected ? "Key saved, off" : "Not connected"}
          </Badge.Root>
        </div>
        <p className="max-w-2xl text-paragraph-xs text-text-sub-600">
          Use your own Claude API key instead of OpenRouter. When this is on, CRM reply classification, reply drafts and the Tables formula helper call Anthropic directly and are billed on your Anthropic account. Call transcription and Tables AI columns still use OpenRouter.
        </p>
      </header>
      <FramePanel className="space-y-4">
        {error && <Callout tone="error">{error}</Callout>}
        {success && <Callout tone="success">{success}</Callout>}

        <Field
          label={status?.connected ? `API key (saved, ends in ${status.keyHint ?? "????"})` : "API key"}
          htmlFor="anthropic-key"
          description={<a href={KEYS_URL} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 underline underline-offset-2">Create a key in the Anthropic Console<RiExternalLinkLine className="size-3.5" aria-hidden="true" /></a>}
        >
          <div className="flex flex-col gap-2 sm:flex-row">
            <Input.Root size="small" className="min-w-0 flex-1">
              <Input.Wrapper>
                <Input.Input
                  id="anthropic-key"
                  type="password"
                  autoComplete="off"
                  placeholder={status?.connected ? "Paste a new key to replace it" : "sk-ant-..."}
                  value={apiKey}
                  onChange={(event) => setApiKey(event.target.value)}
                />
              </Input.Wrapper>
            </Input.Root>
            <Button.Root
              type="button"
              variant="primary"
              mode="filled"
              size="small"
              disabled={!apiKey.trim() || busy !== null}
              onClick={async () => { if (await send("PUT", { apiKey }, "key", "Key verified and saved. Pick a model and turn it on below.")) setApiKey(""); }}
            >
              <Button.Icon as={busy === "key" ? RiLoader4Line : RiKey2Line} className={busy === "key" ? "animate-spin" : undefined} />
              {status?.connected ? "Replace key" : "Verify and save"}
            </Button.Root>
          </div>
        </Field>

        {status?.connected && (
          <>
            {data?.modelsError && <Callout tone="warning">{data.modelsError}</Callout>}
            <Field label="Model" htmlFor="anthropic-model" description="Claude Sonnet 5.5 is a good default for replies. Claude Haiku 5.5 is cheaper and faster.">
              <Select.Root size="small" value={model} onValueChange={setModel} disabled={!models.length}>
                <Select.Trigger id="anthropic-model" aria-label="Anthropic model">
                  <Select.Value placeholder="Select a model" />
                </Select.Trigger>
                <Select.Content>
                  {models.map((option) => (
                    <Select.Item key={option.id} value={option.id}>{option.name} · {option.id}</Select.Item>
                  ))}
                </Select.Content>
              </Select.Root>
            </Field>
            <div className="flex flex-wrap items-center gap-2">
              <Button.Root
                type="button"
                variant="primary"
                mode="filled"
                size="small"
                disabled={!model || busy !== null}
                onClick={() => void send("PATCH", { enabled: true, defaultModel: model }, "save", "AI now runs on your Anthropic key.")}
              >
                {busy === "save" && <Button.Icon as={RiLoader4Line} className="animate-spin" />}
                {status.enabled ? "Save model" : "Use Anthropic for AI"}
              </Button.Root>
              {status.enabled && (
                <Button.Root
                  type="button"
                  variant="neutral"
                  mode="stroke"
                  size="small"
                  disabled={busy !== null}
                  onClick={() => void send("PATCH", { enabled: false, defaultModel: status.defaultModel }, "save", "AI is back on OpenRouter. Your key is kept.")}
                >
                  Switch back to OpenRouter
                </Button.Root>
              )}
              <Button.Root
                type="button"
                variant="error"
                mode="ghost"
                size="small"
                className="ml-auto"
                disabled={busy !== null}
                onClick={() => void send("DELETE", undefined, "delete", "Anthropic key removed. AI uses OpenRouter.")}
              >
                <Button.Icon as={RiDeleteBinLine} />
                Remove key
              </Button.Root>
            </div>
          </>
        )}
      </FramePanel>
    </Frame>
  );
}
