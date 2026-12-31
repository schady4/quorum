// One HTTP path shared by every OpenAI-compatible vendor: OpenAI itself, most
// hosted-Llama endpoints, Kimi/Moonshot, and local servers (Ollama, vLLM,
// llama.cpp, LM Studio). They all speak POST {baseUrl}/chat/completions with a
// Bearer key, so an adapter is just "which base URL, which credential keys" —
// the wire call lives here once.

import type { GenerateRequest, GenerateResult } from "./types.js";

function parseInput(json: string): unknown {
  try {
    return JSON.parse(json || "{}");
  } catch {
    return undefined;
  }
}

export async function openaiCompatibleGenerate(
  baseUrl: string,
  apiKey: string | undefined,
  req: GenerateRequest,
): Promise<GenerateResult> {
  const messages: unknown[] = [];
  if (req.system) messages.push({ role: "system", content: req.system });
  for (const m of req.messages) {
    if (m.raw) messages.push(m.raw);
    else if (m.toolResults) for (const r of m.toolResults) messages.push({ role: "tool", tool_call_id: r.id, content: r.isError ? `Error: ${r.content}` : r.content });
    else messages.push({ role: m.role, content: m.content });
  }

  const res = await fetch(`${baseUrl.replace(/\/$/, "")}/chat/completions`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      ...(apiKey ? { authorization: `Bearer ${apiKey}` } : {}),
    },
    body: JSON.stringify({ model: req.model, max_tokens: req.maxTokens ?? 400, messages, tools: req.tools?.length ? req.tools.map((t) => ({ type: "function", function: { name: t.name, description: t.description, parameters: t.inputSchema } })) : undefined }),
    signal: req.signal,
  });

  if (!res.ok) {
    const body = (await res.json().catch(() => null)) as { error?: { message?: string } } | null;
    throw new Error(body?.error?.message || `API error (${res.status})`);
  }

  const data = (await res.json()) as {
    choices?: { finish_reason?: string; message?: { content?: string | null; tool_calls?: { id: string; function: { name: string; arguments: string } }[] } }[];
    usage?: { prompt_tokens?: number; completion_tokens?: number };
  };
  const choice = data.choices?.[0];
  // Some servers report "stop" alongside calls, so refuse only a cut-off turn.
  const calls = choice?.finish_reason === "length" ? [] : choice?.message?.tool_calls ?? [];
  return {
    text: choice?.message?.content ?? "",
    ...(calls.length ? { toolCalls: calls.map((c) => ({ id: c.id, name: c.function.name, input: parseInput(c.function.arguments) })), raw: choice!.message } : {}),
    usage: { inputTokens: data.usage?.prompt_tokens, outputTokens: data.usage?.completion_tokens },
  };
}
