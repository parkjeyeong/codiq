import type { ChatMessage } from "../types.js";
import { resolveEndpoint } from "./endpoint.js";
import type { ToolDefinition } from "./llm.js";

/** 크기를 알 수 없을 때 가정하는 컨텍스트 크기. 작게 잡아야 넘치지 않는다. */
const FALLBACK_CONTEXT_SIZE = 8192;
const DETECT_TIMEOUT_MS = 3_000;
const CLEARED_NOTE = "(컨텍스트를 아끼기 위해 내용을 비웠습니다. 필요하면 도구를 다시 호출하세요.)";
const MIN_TRUNCATED_LENGTH = 400;

export interface ContextUsage {
  used: number;
  limit: number;
  /** 서버가 사용량을 알려주지 않아 추정한 값인지 여부. */
  estimated: boolean;
}

export interface TrimResult {
  /** 정리 후 예상 토큰 수 */
  estimate: number;
  clearedResults: number;
  droppedMessages: number;
  truncatedResults: number;
}

/** 서버가 알려준 실제 토큰 수와 추정치의 비율. 서버와 모델별로 기억해 다음 추정에 반영한다. */
const calibration = new Map<string, number>();

export function calibrate(key: string, estimated: number, actual: number): void {
  if (estimated <= 0 || actual <= 0) return;
  const ratio = actual / estimated;
  // 캐시된 토큰을 빼고 알려주는 서버도 있으므로, 터무니없는 값은 무시한다.
  if (ratio >= 0.4 && ratio <= 2.5) calibration.set(key, ratio);
}

/** 토큰 수를 글자 수로 추정한다. 영문은 약 3.5자에 1토큰, 한글 등은 거의 글자마다 1토큰으로 센다. */
export function estimateTokens(text: string): number {
  let ascii = 0;
  let other = 0;
  for (const char of text) {
    if (char.charCodeAt(0) < 128) ascii += 1;
    else other += 1;
  }
  return Math.ceil(ascii / 3.5 + other * 0.9);
}

export function estimateRequest(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  key: string,
): number {
  let total = estimateTokens(JSON.stringify(tools));
  for (const message of messages) total += estimateMessage(message);
  return Math.ceil(total * (calibration.get(key) ?? 1));
}

/** fitToContext가 내용을 비운 도구 결과인지 확인한다. */
export function isCleared(message: ChatMessage): boolean {
  return message.role === "tool" && message.content === CLEARED_NOTE;
}

/**
 * 요청이 컨텍스트에 들어가도록 messages를 직접 줄인다. 덜 중요한 것부터 정리한다.
 * 1. 오래된 도구 결과 2. 이전 대화 3. 마지막 단계가 아닌 추론 내용 4. 가장 큰 도구 결과의 뒷부분
 * 추론 내용에는 모델이 읽은 파일을 정리한 내용이 남아 있으므로 원문보다 나중에 지운다.
 *
 * turnStart는 이번 질문(user 메시지)의 위치다. 이전 대화는 질문 단위로 통째로 지운다.
 * 도구 호출과 그 결과 중 하나만 남으면 서버가 요청을 거부하기 때문이다.
 * 지운 메시지 수만큼 turnStart가 앞당겨지므로, 호출한 쪽은 droppedMessages를 빼서 갱신한다.
 */
export function fitToContext(
  messages: ChatMessage[],
  tools: ToolDefinition[],
  limit: number,
  key: string,
  turnStart: number,
): TrimResult {
  const budget = limit - reservedForOutput(limit);
  const result: TrimResult = {
    estimate: 0,
    clearedResults: 0,
    droppedMessages: 0,
    truncatedResults: 0,
  };
  const fits = () => (result.estimate = estimateRequest(messages, tools, key)) <= budget;
  if (fits()) return result;

  const lastAssistant = findLastIndex(messages, (message) => message.role === "assistant");
  for (let index = 0; index < lastAssistant; index += 1) {
    const message = messages[index];
    if (message.role !== "tool" || message.content.length <= CLEARED_NOTE.length) continue;
    message.content = CLEARED_NOTE;
    result.clearedResults += 1;
    if (fits()) return result;
  }

  // 맨 앞의 system 메시지 다음부터 이번 질문 전까지가 이전 대화다. 가장 오래된 질문부터 지운다.
  let currentTurn = turnStart;
  while (currentTurn > 1) {
    let next = 2;
    while (next < currentTurn && messages[next].role !== "user") next += 1;
    const count = next - 1;
    messages.splice(1, count);
    currentTurn -= count;
    result.droppedMessages += count;
    if (fits()) return result;
  }

  const latest = messages[findLastIndex(messages, (message) => message.role === "assistant")];
  for (const message of messages) {
    if (message !== latest) delete message.reasoning;
  }
  if (fits()) return result;

  while (true) {
    const largest = findLargestToolResult(messages);
    if (!largest || largest.content.length <= MIN_TRUNCATED_LENGTH) return result;
    const keep = Math.floor(largest.content.length / 2);
    largest.content = `${largest.content.slice(0, keep)}\n... (컨텍스트가 부족해 뒤의 ${largest.content.length - keep}자를 생략했습니다. 필요하면 범위를 좁혀 다시 읽으세요.)`;
    result.truncatedResults += 1;
    if (fits()) return result;
  }
}

/** 답변을 쓸 자리를 남겨 둔다. 추론 모델은 답 전에 생각하는 데도 토큰을 쓴다. */
function reservedForOutput(limit: number): number {
  return Math.min(8192, Math.floor(limit * 0.25));
}

export interface ContextSizeOptions {
  baseUrl: string;
  model: string;
  apiKey: string | null;
}

/**
 * 서버에 물어 컨텍스트 크기를 알아낸다. llama.cpp는 /props, Ollama는 /api/show를 사용하고,
 * 알 수 없으면 작은 값을 가정한다. 로컬 Ollama는 codiq가 이 값을 num_ctx로 지정한다.
 */
export async function detectContextSize(options: ContextSizeOptions): Promise<number> {
  const endpoint = resolveEndpoint(options.baseUrl);
  const headers: Record<string, string> = { "Content-Type": "application/json" };
  if (options.apiKey) headers.Authorization = `Bearer ${options.apiKey}`;
  const get = async (url: string, body?: unknown): Promise<any> => {
    const response = await fetch(url, {
      method: body ? "POST" : "GET",
      headers,
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(DETECT_TIMEOUT_MS),
    });
    return response.ok ? await response.json() : null;
  };
  const positive = (value: unknown) =>
    typeof value === "number" && Number.isFinite(value) && value > 0 ? value : null;

  try {
    if (endpoint.kind === "ollama") {
      const info = await get(endpoint.url.replace(/\/api\/chat$/, "/api/show"), {
        model: options.model,
      });
      const numCtx = /num_ctx\s+(\d+)/.exec(String(info?.parameters ?? ""))?.[1];
      if (numCtx) return Number(numCtx);
      if (!endpoint.isCloud) return FALLBACK_CONTEXT_SIZE;
      const lengthKey = Object.keys(info?.model_info ?? {}).find((name) =>
        name.endsWith(".context_length"),
      );
      return positive(lengthKey && info.model_info[lengthKey]) ?? FALLBACK_CONTEXT_SIZE;
    }

    const root = endpoint.url.replace(/(\/v1)?\/chat\/completions$/, "");
    const props = await get(`${root}/props`).catch(() => null);
    const fromProps = positive(props?.default_generation_settings?.n_ctx);
    if (fromProps) return fromProps;

    const list = await get(endpoint.url.replace(/\/chat\/completions$/, "/models"));
    const entries: any[] = Array.isArray(list?.data) ? list.data : [];
    const entry = entries.find((item) => item?.id === options.model) ?? entries[0];
    return (
      positive(entry?.meta?.n_ctx) ??
      positive(entry?.max_model_len) ??
      positive(entry?.context_length) ??
      positive(entry?.max_context_length) ??
      FALLBACK_CONTEXT_SIZE
    );
  } catch {
    return FALLBACK_CONTEXT_SIZE;
  }
}

function estimateMessage(message: ChatMessage): number {
  let total = 6 + estimateTokens(message.content);
  if (message.reasoning) total += estimateTokens(message.reasoning);
  for (const call of message.toolCalls ?? []) {
    total += 10 + estimateTokens(call.name) + estimateTokens(JSON.stringify(call.arguments ?? {}));
  }
  return total;
}

function findLargestToolResult(messages: ChatMessage[]): ChatMessage | null {
  let largest: ChatMessage | null = null;
  for (const message of messages) {
    if (message.role === "tool" && (!largest || message.content.length > largest.content.length)) {
      largest = message;
    }
  }
  return largest;
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) return index;
  }
  return -1;
}
