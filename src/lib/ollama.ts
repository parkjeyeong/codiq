import { type ChatMessage } from "../types.js";

export interface ChatRequest {
  apiKey: string;
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
}

export interface StreamChatRequest extends ChatRequest {
  onToken?: (token: string) => void;
}

/** Ollama 응답 외에 OpenAI 호환 형태의 응답도 받아들인다. */
interface ChatResponse {
  message?: { content?: unknown; content_parts?: unknown };
  response?: unknown;
  content?: unknown;
  output_text?: unknown;
  choices?: unknown;
}

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 250;

export async function requestChat(request: ChatRequest): Promise<string> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const response = await fetch(request.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: false,
      }),
    });

    if (response.ok) {
      const data = (await response.json()) as ChatResponse;
      return extractContent(data);
    }

    const errorText = await response.text();
    if (attempt < MAX_RETRIES && isRetryableStatus(response.status)) {
      await delay(RETRY_DELAY_MS * (attempt + 1));
      continue;
    }

    throw new Error(`HTTP ${response.status}: ${errorText}`);
  }

  throw new Error("알 수 없는 요청 실패");
}

export async function streamChat(request: StreamChatRequest): Promise<string> {
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt += 1) {
    const response = await fetch(request.baseUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${request.apiKey}`,
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: true,
      }),
    });

    if (!response.ok) {
      const errorText = await response.text();
      if (attempt < MAX_RETRIES && isRetryableStatus(response.status)) {
        await delay(RETRY_DELAY_MS * (attempt + 1));
        continue;
      }

      throw new Error(`HTTP ${response.status}: ${errorText}`);
    }

    if (!response.body) {
      throw new Error("응답 스트림이 없습니다.");
    }

    const decoder = new TextDecoder();
    let buffer = "";
    let fullText = "";

    for await (const chunk of response.body) {
      buffer += decoder.decode(chunk, { stream: true });
      const lines = buffer.split("\n");
      buffer = lines.pop() ?? "";

      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;

        let data: ChatResponse;
        try {
          data = JSON.parse(trimmed) as ChatResponse;
        } catch {
          throw new Error(`스트림 파싱 실패: ${trimmed}`);
        }

        const token = extractContent(data);
        if (token) {
          fullText += token;
          request.onToken?.(token);
        }
      }
    }

    buffer += decoder.decode();
    const rest = buffer.trim();
    if (!rest) return fullText;

    const data = JSON.parse(rest) as ChatResponse;
    const token = extractContent(data);
    if (token) {
      fullText += token;
      request.onToken?.(token);
    }
    return fullText;
  }

  throw new Error("알 수 없는 스트리밍 요청 실패");
}

function extractContent(data: ChatResponse): string {
  return (
    asNonEmptyString(data.message?.content) ??
    asNonEmptyString(data.response) ??
    asNonEmptyString(data.content) ??
    asNonEmptyString(data.output_text) ??
    extractFromChoices(data.choices) ??
    extractFromParts(data.message?.content_parts) ??
    ""
  );
}

function extractFromChoices(choices: unknown): string | undefined {
  if (!Array.isArray(choices) || choices.length === 0) return undefined;

  const first = choices[0];
  return (
    asNonEmptyString(first?.message?.content) ??
    asNonEmptyString(first?.text) ??
    extractFromParts(first?.message?.content_parts)
  );
}

function extractFromParts(parts: unknown): string | undefined {
  if (!Array.isArray(parts)) return undefined;

  const text = parts
    .map((part) => {
      if (typeof part === "string") return part;
      if (part && typeof part === "object" && "text" in part) {
        return asNonEmptyString(part.text) ?? "";
      }
      return "";
    })
    .join("")
    .trim();

  return text || undefined;
}

function asNonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function isRetryableStatus(status: number): boolean {
  return status >= 500 && status < 600;
}

async function delay(ms: number): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}
