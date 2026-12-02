import { NextRequest, NextResponse } from "next/server";
import {
  deleteAnthropicDirect,
  getAnthropicDirectStatus,
  getStoredAnthropicKey,
  listAnthropicModels,
  saveAnthropicKey,
  saveAnthropicPreferences,
} from "@/lib/ai/anthropicSettings";
import type { AnthropicModelOption } from "@/lib/ai/anthropic-types";
import { authContextErrorResponse, requirePermission, withOrgContext } from "@/lib/auth/context";

/**
 * The direct Anthropic provider (Settings, AI provider). GET is the status and,
 * when a key is stored, the models it can use; PUT stores a new key (verified
 * first); PATCH turns it on or off and picks the model; DELETE removes it.
 */

function failed(error: unknown) {
  const response = authContextErrorResponse(error);
  if (response) return response;
  throw error;
}

async function statusWithModels() {
  const status = await getAnthropicDirectStatus();
  let models: AnthropicModelOption[] = [];
  let modelsError: string | null = null;
  if (status.connected) {
    const key = await getStoredAnthropicKey();
    if (key) {
      try {
        models = await listAnthropicModels(key);
      } catch (error) {
        modelsError = error instanceof Error ? error.message : "Could not list models";
      }
    }
  }
  return { status, models, modelsError };
}

export async function GET(request: NextRequest) {
  try {
    return await withOrgContext(request, async () => NextResponse.json(await statusWithModels()));
  } catch (error) {
    return failed(error);
  }
}

export async function PUT(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      const body = await request.json().catch(() => null) as { apiKey?: unknown } | null;
      if (typeof body?.apiKey !== "string") return NextResponse.json({ error: "API key is required" }, { status: 400 });
      try {
        await saveAnthropicKey(body.apiKey);
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "Could not save that key" }, { status: 400 });
      }
      return NextResponse.json(await statusWithModels());
    });
  } catch (error) {
    return failed(error);
  }
}

export async function PATCH(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      const body = await request.json().catch(() => null) as { enabled?: unknown; defaultModel?: unknown } | null;
      if (typeof body?.enabled !== "boolean") return NextResponse.json({ error: "Invalid settings" }, { status: 400 });
      const defaultModel = typeof body.defaultModel === "string" ? body.defaultModel : null;
      try {
        await saveAnthropicPreferences({ enabled: body.enabled, defaultModel });
      } catch (error) {
        return NextResponse.json({ error: error instanceof Error ? error.message : "Could not save" }, { status: 400 });
      }
      return NextResponse.json(await statusWithModels());
    });
  } catch (error) {
    return failed(error);
  }
}

export async function DELETE(request: NextRequest) {
  try {
    return await withOrgContext(request, async (ctx) => {
      requirePermission(ctx, { integrations: ["manage"] });
      await deleteAnthropicDirect();
      return NextResponse.json(await statusWithModels());
    });
  } catch (error) {
    return failed(error);
  }
}
