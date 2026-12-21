import type { ChatMessage, ToolCall } from '../types.js';
import { resolveEndpoint, type ApiKind, type Endpoint } from './endpoint.js';

export interface ToolDefinition {
  name: string;
  description: string;
  /** JSON Schema */
  parameters: Record<string, unknown>;
}

export interface ChatRequest {
  apiKey: string | null;
  baseUrl: string;
  model: string;
  messages: ChatMessage[];
  tools: ToolDefinition[];
  /** true면 도구를 호출하지 못하게 해 답변만 받는다. */
  disableTools?: boolean;
  /** 로컬 Ollama에 지정할 컨텍스트 크기 */
  numCtx?: number;
  signal?: AbortSignal;
  onToken?: (token: string) => void;
  /** 추론 모델이 답하기 전에 생각하는 내용 */
  onReasoning?: (text: string) => void;
}

export interface ChatResult {
  content: string;
  reasoning: string;
  toolCalls: ToolCall[];
  /** 서버가 알려준 토큰 사용량 */
  usage?: TokenUsage;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
}

export class HttpError extends Error {
  constructor(
    readonly status: number,
    body: string,
  ) {
    super(`HTTP ${status}: ${body}`);
  }
}

interface PartialToolCall {
  id?: string;
  name: string;
  arguments: unknown;
}

const MAX_RETRIES = 2;
const RETRY_DELAY_MS = 250;

/** 응답을 스트리밍으로 받으면서, 본문은 onToken으로 흘려보내고 도구 호출은 모아서 돌려준다. */
export async function streamChat(request: ChatRequest): Promise<ChatResult> {
  const endpoint = resolveEndpoint(request.baseUrl);
  const response = await openStream(endpoint, request);
  if (!response.body) throw new Error('응답 스트림이 없습니다.');

  let content = '';
  let reasoning = '';
  let usage: TokenUsage | undefined;
  const partials = new Map<number, PartialToolCall>();

  for await (const data of readEvents(response.body)) {
    if (data.error) {
      throw new Error(`모델 서버 오류: ${data.error.message ?? JSON.stringify(data.error)}`);
    }

    usage = readUsage(data) ?? usage;
    const message =
      endpoint.kind === 'ollama'
        ? data.message
        : (data.choices?.[0]?.delta ?? data.choices?.[0]?.message);
    if (!message) continue;

    const thought = message.thinking ?? message.reasoning_content ?? message.reasoning;
    if (typeof thought === 'string' && thought) {
      reasoning += thought;
      request.onReasoning?.(thought);
    }
    if (typeof message.content === 'string' && message.content) {
      content += message.content;
      request.onToken?.(message.content);
    }
    if (Array.isArray(message.tool_calls)) {
      for (const call of message.tool_calls) mergeToolCall(partials, call, endpoint.kind);
    }
  }

  const toolCalls = [...partials.values()].map((partial, index) => ({
    id: partial.id || `call_${Date.now()}_${index}`,
    name: partial.name,
    arguments: parseArguments(partial.arguments),
  }));
  return { content, reasoning, toolCalls, usage };
}

/** 연결 실패와 5xx는 재시도한다. 응답을 받기 시작한 뒤에는 재시도하지 않는다. */
async function openStream(endpoint: Endpoint, request: ChatRequest): Promise<Response> {
  const headers: Record<string, string> = { 'Content-Type': 'application/json' };
  if (request.apiKey) headers.Authorization = `Bearer ${request.apiKey}`;
  const payload: Record<string, unknown> = {
    model: request.model,
    messages: request.messages.map((message) => toWireMessage(message, endpoint.kind)),
    stream: true,
  };
  // OpenAI 호환 API는 도구 목록을 보여 주되 호출만 막을 수 있다. Ollama는 이 옵션이 없어 목록을 뺀다.
  const sendTools =
    request.tools.length > 0 && !(request.disableTools && endpoint.kind === 'ollama');
  if (sendTools) {
    payload.tools = request.tools.map((tool) => ({ type: 'function', function: tool }));
    if (request.disableTools) payload.tool_choice = 'none';
  }
  if (endpoint.kind === 'openai') payload.stream_options = { include_usage: true };
  if (endpoint.kind === 'ollama' && !endpoint.isCloud && request.numCtx) {
    payload.options = { num_ctx: request.numCtx };
  }

  for (let attempt = 0; ; attempt += 1) {
    const canRetry = attempt < MAX_RETRIES;
    let response: Response | null = null;
    try {
      response = await fetch(endpoint.url, {
        method: 'POST',
        headers,
        body: JSON.stringify(payload),
        signal: request.signal,
      });
    } catch (error) {
      request.signal?.throwIfAborted();
      if (!canRetry) {
        const cause = (error as { cause?: { code?: string } }).cause?.code ?? String(error);
        throw new Error(`모델 서버에 연결할 수 없습니다: ${endpoint.url} (${cause})`, {
          cause: error,
        });
      }
    }

    if (response?.ok) return response;
    if (response) {
      const errorText = await response.text();
      // stream_options를 모르는 서버도 있으므로 한 번은 빼고 다시 보낸다.
      if (response.status === 400 && payload.stream_options && /stream_options/.test(errorText)) {
        delete payload.stream_options;
        continue;
      }
      if (response.status < 500 || !canRetry) throw new HttpError(response.status, errorText);
    }
    await new Promise((resolve) => setTimeout(resolve, RETRY_DELAY_MS * (attempt + 1)));
  }
}

function readUsage(data: any): TokenUsage | undefined {
  if (typeof data?.usage?.prompt_tokens === 'number') {
    return {
      promptTokens: data.usage.prompt_tokens,
      completionTokens: Number(data.usage.completion_tokens) || 0,
    };
  }
  if (typeof data?.prompt_eval_count === 'number') {
    return { promptTokens: data.prompt_eval_count, completionTokens: Number(data.eval_count) || 0 };
  }
  return undefined;
}

/** Ollama의 줄 단위 JSON과 OpenAI 호환 API의 SSE(`data: {...}`)를 모두 읽는다. */
async function* readEvents(body: AsyncIterable<Uint8Array>): AsyncGenerator<any> {
  const decoder = new TextDecoder();
  let buffer = '';

  for await (const chunk of body) {
    buffer += decoder.decode(chunk, { stream: true });
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) yield* parseLine(line);
  }
  yield* parseLine(buffer + decoder.decode());
}

function* parseLine(line: string): Generator<any> {
  const trimmed = line.trim();
  if (!trimmed || /^(:|event:|id:|retry:)/.test(trimmed)) return;

  const text = trimmed.replace(/^data:\s*/, '');
  if (!text || text === '[DONE]') return;
  try {
    yield JSON.parse(text);
  } catch {
    throw new Error(`스트림 파싱 실패: ${text.slice(0, 200)}`);
  }
}

/** Ollama는 호출을 통째로, OpenAI 호환 API는 index별로 인자를 조각내어 보낸다. */
function mergeToolCall(partials: Map<number, PartialToolCall>, call: any, kind: ApiKind): void {
  const index = kind === 'openai' && typeof call.index === 'number' ? call.index : partials.size;
  const partial = partials.get(index) ?? { name: '', arguments: '' };
  partials.set(index, partial);

  if (call.id) partial.id = call.id;
  if (call.function?.name) partial.name += call.function.name;
  const args = call.function?.arguments;
  if (typeof args === 'string') partial.arguments = `${partial.arguments}${args}`;
  else if (args) partial.arguments = args;
}

function parseArguments(value: unknown): Record<string, unknown> | null {
  let parsed = value;
  if (typeof value === 'string') {
    if (!value.trim()) return {};
    try {
      parsed = JSON.parse(value);
    } catch {
      return null;
    }
  }
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : null;
}

function toWireMessage(message: ChatMessage, kind: ApiKind): Record<string, unknown> {
  const { role, content, reasoning, toolCalls, toolCallId, toolName } = message;

  if (kind === 'ollama') {
    return {
      role,
      content,
      ...(reasoning && { thinking: reasoning }),
      ...(toolCalls?.length && {
        tool_calls: toolCalls.map((call) => ({
          function: { name: call.name, arguments: call.arguments ?? {} },
        })),
      }),
      ...(role === 'tool' && { tool_name: toolName }),
    };
  }

  return {
    role,
    content,
    ...(reasoning && { reasoning_content: reasoning }),
    ...(toolCalls?.length && {
      tool_calls: toolCalls.map((call) => ({
        id: call.id,
        type: 'function',
        function: { name: call.name, arguments: JSON.stringify(call.arguments ?? {}) },
      })),
    }),
    ...(role === 'tool' && { tool_call_id: toolCallId }),
  };
}
