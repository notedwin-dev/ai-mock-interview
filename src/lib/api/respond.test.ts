import { describe, expect, it } from "vitest";

import { LlmError } from "@/lib/ai/llm";
import { llmErrorProviderResponse } from "./respond";

async function bodyOf(error: LlmError) {
  const response = llmErrorProviderResponse(error);
  return { status: response.status, body: (await response.json()) as { error: { code: string; message: string } } };
}

describe("llmErrorProviderResponse", () => {
  it("tells the candidate a transient provider failure is worth retrying", async () => {
    const { status, body } = await bodyOf(new LlmError("generation_failed", "upstream exploded"));
    expect(status).toBe(502);
    expect(body.error.code).toBe("provider_failed");
    expect(body.error.message).toBe("The AI provider did not answer just now. Try again in a moment.");
  });

  it("does not blame the candidate's configuration for a transient failure", async () => {
    const { body } = await bodyOf(new LlmError("generation_failed", "upstream exploded"));
    expect(body.error.message.toLowerCase()).not.toContain("configuration");
  });

  it("distinguishes an unusable provider response from a transport failure", async () => {
    const { status, body } = await bodyOf(new LlmError("invalid_output", "bad json"));
    expect(status).toBe(502);
    expect(body.error.code).toBe("provider_invalid_output");
    expect(body.error.message).toBe(
      "The AI provider returned a response that could not be used. Try again, and if it repeats check the model in AI configuration.",
    );
  });

  it("names the fix when the provider does not support the request", async () => {
    const { status, body } = await bodyOf(new LlmError("unsupported", "no wire"));
    expect(status).toBe(502);
    expect(body.error.code).toBe("provider_failed");
    expect(body.error.message).toBe(
      "This AI provider does not support this request. Choose a supported model in AI configuration.",
    );
  });

  it("never forwards the provider's own error text", async () => {
    const { body } = await bodyOf(new LlmError("generation_failed", "secret https://x.test/?key=abc"));
    expect(body.error.message).not.toContain("secret");
    expect(body.error.message).not.toContain("key=abc");
  });
});
