import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { runtimeReadiness } from "../src/lib/release/readiness";

beforeEach(() => {
  vi.resetModules();
  vi.stubEnv("NODE_ENV", "test");
  vi.stubEnv("AI_PROVIDER", "mock");
  for (const key of ["OPENAI_API_KEY", "ANTHROPIC_API_KEY", "AI_GATEWAY_API_KEY", "VERCEL_OIDC_TOKEN", "VERCEL"]) {
    vi.stubEnv(key, "");
  }
});

afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs(); vi.resetModules(); });

async function provider() { return (await import("../src/lib/ai/provider")).getProvider(); }

describe("AI provider configuration", () => {
  it("rejects an unknown provider instead of returning example outputs", async () => {
    vi.stubEnv("AI_PROVIDER", "openia");
    await expect(provider()).rejects.toThrow(/provider/i);
    expect(runtimeReadiness({ NODE_ENV: "test", AI_PROVIDER: "openia" }).failed).toContain("real-ai-provider");
  });

  it.each(["openai", "anthropic", "gateway"])("rejects missing credentials for %s", async (name) => {
    vi.stubEnv("AI_PROVIDER", name);
    await expect(provider()).rejects.toThrow(/credential|key|auth/i);
  });

  it("rejects whitespace credentials", async () => {
    vi.stubEnv("AI_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "   ");
    await expect(provider()).rejects.toThrow(/credential|key/i);
  });

  it("uses the same provider normalization as the readiness gate", async () => {
    vi.stubEnv("AI_PROVIDER", " OpenAI ");
    vi.stubEnv("OPENAI_API_KEY", "example-key");
    expect((await provider()).name).toBe("openai");
    const report = runtimeReadiness({ NODE_ENV: "test", AI_PROVIDER: " OpenAI ", OPENAI_API_KEY: "example-key" });
    expect(report.failed).not.toContain("real-ai-provider");
    expect(report.failed).not.toContain("ai-credentials");
  });

  it("allows explicit mock execution for offline development", async () => {
    const selected = await provider();
    expect(selected.name).toBe("mock");
    expect(await selected.complete({ system: "", user: "" })).toBe("__MOCK__");
  });

  it.each(["mock", ""])("refuses production example output for provider %j", async (name) => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AI_PROVIDER", name);
    await expect(provider()).rejects.toThrow(/production|provider/i);
  });

  it("keeps real Gateway OIDC selection available on Vercel", async () => {
    vi.stubEnv("NODE_ENV", "production");
    vi.stubEnv("AI_PROVIDER", "gateway");
    vi.stubEnv("VERCEL", "1");
    expect((await provider()).name).toBe("gateway");
  });

  it("sends a strict model schema and applies runtime output defaults", async () => {
    vi.stubEnv("AI_PROVIDER", "openai");
    vi.stubEnv("OPENAI_API_KEY", "example-key");
    const transport = vi.fn(async (_url: string, _init: RequestInit) =>
      Response.json({ choices: [{ message: { content: '{"result":{"label":"ready"}}' } }] }),
    );
    vi.stubGlobal("fetch", transport);
    const { defineAgent } = await import("../src/lib/ai/agent");
    const agent = defineAgent({
      name: "SchemaCheck",
      description: "Schema compatibility",
      system: "Provide a result",
      inputSchema: z.object({}),
      outputSchema: z.object({ result: z.object({
        label: z.string(),
        explanation: z.string().optional(),
        notes: z.array(z.string()).default([]),
      }) }),
      example: { input: {}, output: { result: { label: "ready", notes: [] } } },
      buildUserPrompt: () => "Check the schema",
    });

    await expect(agent.run({})).resolves.toEqual({ result: { label: "ready", notes: [] } });
    expect(transport).toHaveBeenCalledTimes(1);
    const request = JSON.parse(String(transport.mock.calls[0][1].body));
    expect(request.response_format).toEqual({
      type: "json_schema",
      json_schema: {
        name: "SchemaCheckOutput",
        strict: true,
        schema: {
          title: "SchemaCheckOutput",
          type: "object",
          additionalProperties: false,
          required: ["result"],
          properties: {
            result: {
              type: "object",
              additionalProperties: false,
              required: ["label", "explanation", "notes"],
              properties: {
                label: { type: "string" },
                explanation: { anyOf: [{ type: "string" }, { type: "null" }] },
                notes: { anyOf: [{ type: "array", items: { type: "string" } }, { type: "null" }] },
              },
            },
          },
        },
      },
    });
  });
});
