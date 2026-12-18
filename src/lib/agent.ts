import type { ChatMessage } from "../types.js";
import { HttpError, streamChat, type ChatResult } from "./llm.js";
import { buildLocalFallback } from "./local-fallback.js";
import { executeTool, TOOLS, type FileChange } from "./tools.js";

const MAX_AGENT_STEPS = 20;
const MAX_EMPTY_RETRIES = 1;

const AGENT_PROMPT = [
  "프로젝트에 대한 질문은 추측하지 말고 도구로 파일을 확인한 뒤 답하세요.",
  "파일을 만들거나 고쳐 달라는 요청은 설명만 하지 말고 create_file, update_file 도구로 직접 반영하세요.",
  "사용자가 기존 파일이나 화면을 고쳐 달라고 하면 새 파일을 만들지 말고 기존 파일을 읽은 뒤 수정하세요.",
  "같은 파일을 반복해서 읽지 말고, 도구 결과로 확인되지 않은 변경을 완료했다고 말하지 마세요.",
  "경로는 작업 디렉터리 기준 상대 경로만 사용하세요.",
  "사용자는 shell에서 읽고 있으므로 최종 답변은 사용자가 쓴 언어로, 마크다운 없이 plain text로 간결하게 작성하세요.",
].join(" ");

export interface AgentOptions {
  apiKey: string | null;
  model: string;
  baseUrl: string;
  system: string;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
  onToken?: (token: string) => void;
  onFileChange?: (change: FileChange) => void;
}

/** 모델이 도구를 더 부르지 않을 때까지 반복하고, 마지막 답변을 돌려준다. */
export async function runAgent(
  userInput: string,
  options: AgentOptions,
  history: ChatMessage[],
  cwd: string,
): Promise<string> {
  const { signal, onStatus, onToken, onFileChange } = options;
  const messages: ChatMessage[] = [
    { role: "system", content: buildSystemPrompt(options.system, cwd) },
    ...history,
    { role: "user", content: userInput },
  ];

  for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
    onStatus?.(`Thinking (step ${step + 1}/${MAX_AGENT_STEPS})...`);
    const result = await requestStep(messages, options);
    signal?.throwIfAborted();

    if (result.toolCalls.length === 0) {
      if (result.content.trim()) return result.content;
      return await buildLocalFallback(userInput, cwd);
    }

    // 도구를 부르기 전에 한 말은 진행 메시지이므로 다음 내용과 줄을 나눈다.
    if (result.content.trim()) onToken?.("\n\n");
    messages.push({ role: "assistant", ...result });

    for (const call of result.toolCalls) {
      const target = typeof call.arguments?.path === "string" ? ` ${call.arguments.path}` : "";
      onStatus?.(`${call.name}${target}...`);
      messages.push({
        role: "tool",
        content: await executeTool(call, { cwd, signal, onFileChange }),
        toolCallId: call.id,
        toolName: call.name,
      });
    }
  }

  throw new Error("에이전트가 제한된 단계 안에 작업을 끝내지 못했습니다.");
}

/** 일부 모델 템플릿은 첫 system 메시지만 사용하므로, 모든 지침을 하나로 합친다. */
function buildSystemPrompt(system: string, cwd: string): string {
  return [system, `현재 작업 디렉터리는 ${cwd} 입니다.`, AGENT_PROMPT].join("\n\n");
}

async function requestStep(messages: ChatMessage[], options: AgentOptions): Promise<ChatResult> {
  const { apiKey, baseUrl, model, signal, onToken, onStatus } = options;

  for (let attempt = 0; ; attempt += 1) {
    let result: ChatResult;
    try {
      result = await streamChat({
        apiKey,
        baseUrl,
        model,
        messages,
        tools: TOOLS,
        signal,
        onToken,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw addKeyHint(error);
    }

    const isEmpty = result.toolCalls.length === 0 && !result.content.trim();
    if (!isEmpty || attempt >= MAX_EMPTY_RETRIES) return result;
    onStatus?.("Retrying empty model response...");
  }
}

function addKeyHint(error: unknown): unknown {
  if (!(error instanceof HttpError) || (error.status !== 401 && error.status !== 403)) return error;
  return new Error(
    `${error.message}\nAPI Key를 확인하세요. Ollama Cloud Key는 \`codiq clear-key\`로 삭제한 뒤 다시 입력할 수 있고, 다른 서버의 Key는 CODIQ_API_KEY 환경 변수로 지정합니다.`,
    { cause: error },
  );
}
