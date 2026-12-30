import path from 'node:path';
import type { ChatMessage, ToolCall } from '../types.js';
import { VERSION } from '../version.js';
import {
  calibrate,
  detectContextSize,
  fitToContext,
  isCleared,
  type ContextUsage,
  type TrimResult,
} from './context.js';
import type { CommandResult } from './command.js';
import { resolveEndpoint } from './endpoint.js';
import { formatInstructions, INSTRUCTIONS_FILE, loadInstructions } from './instructions.js';
import { HttpError, streamChat, type ChatResult } from './llm.js';
import { executeTool, TOOLS, type ChangeRequest, type ToolContext } from './tools.js';

const MAX_AGENT_STEPS = 25;
const MAX_EMPTY_RETRIES = 1;
const EMPTY_ANSWER =
  '모델이 빈 응답을 보냈습니다. 다시 시도하거나, 질문을 바꿔 보세요. 계속되면 /model로 다른 모델을 써 보세요.';
/** 비운 내용을 다시 요청한 횟수가 이만큼이면 더 읽지 않고 답하게 한다. */
const MAX_BLOCKED_REREADS = 2;
const FINAL_ANSWER_NOTE =
  '[codiq] 더 이상 파일을 읽거나 도구를 사용할 수 없습니다. 추가 확인 없이, 지금까지 확인한 내용만으로 처음 요청에 대한 최종 답변을 바로 작성하세요. 확인하지 못한 부분은 확인하지 못했다고 밝히세요.';
const CONTEXT_FULL_NOTE =
  '이 내용은 이미 한 번 확인했지만 컨텍스트 공간이 부족해 비웠습니다. 다시 읽어도 담을 수 없으니, 지금까지 파악한 내용으로 답하거나 start_line, end_line으로 꼭 필요한 부분만 읽으세요.';

const AGENT_PROMPT = [
  '프로젝트에 대한 질문은 추측하지 말고 도구로 파일을 확인한 뒤 답하세요.',
  '파일 위치를 모르면 list_files로 이름을, search_code로 내용을 먼저 찾으세요.',
  '파일을 만들거나 고쳐 달라는 요청은 설명만 하지 말고 create_file, update_file, replace_lines 도구로 직접 반영하세요. update_file이 old_text를 찾지 못하면 같은 시도를 반복하지 말고 파일을 다시 읽은 뒤 replace_lines로 줄 번호를 지정해 바꾸세요. 변경은 사용자가 승인해야 반영됩니다.',
  '사용자가 기존 파일이나 화면을 고쳐 달라고 하면 새 파일을 만들지 말고 기존 파일을 읽은 뒤 수정하세요.',
  '사용자가 변경을 거부하면 같은 변경을 반복하지 말고 원하는 방향을 물어보세요.',
  '같은 파일을 반복해서 읽지 말고, 도구 결과로 확인되지 않은 변경을 완료했다고 말하지 마세요.',
  '이전 질문에서 읽은 파일 내용은 대화 기록에 남아 있으니 다시 읽지 말고 활용하세요. 다만 그 뒤에 파일이 바뀌었을 수 있으므로, 파일을 수정하기 전이나 내용이 맞지 않으면 다시 읽으세요.',
  '코드를 고친 뒤 프로젝트에 빌드·테스트·타입 검사 명령이 있으면 run_command로 실행해 확인할 수 있습니다. 명령도 사용자가 승인해야 실행되므로 꼭 필요한 명령만 요청하고, 파일 내용 확인이나 검색은 명령 대신 전용 도구를 쓰세요. 비밀 파일을 출력하는 명령은 실행하지 마세요.',
  `사용자가 앞으로 지킬 규칙이나 프로젝트 정보를 기억해 달라고 하면, 작업 디렉터리의 ${INSTRUCTIONS_FILE}에 추가하세요(없으면 만드세요). 다음 질문부터 지침으로 적용됩니다.`,
  '경로는 작업 디렉터리 기준 상대 경로만 사용하세요.',
  '사용자는 shell에서 읽고 있으므로 최종 답변은 사용자가 쓴 언어로 간결하게 작성하세요. 마크다운을 쓸 수 있지만 화면 폭이 좁으므로 표는 꼭 필요할 때만 쓰세요.',
].join(' ');

export interface AgentOptions {
  apiKey: string | null;
  model: string;
  baseUrl: string;
  system: string;
  /** 지정하지 않으면 서버에 물어 알아낸다. */
  contextSize?: number;
  signal?: AbortSignal;
  onStatus?: (status: string) => void;
  onToken?: (token: string) => void;
  onReasoning?: (text: string) => void;
  onFileChange?: ToolContext['onFileChange'];
  onCommandResult?: (result: CommandResult) => void;
  onUsage?: (usage: ContextUsage) => void;
  /** 없으면 파일 변경은 승인 없이 반영하고, 명령은 실행하지 않는다. */
  onApprove?: (request: ChangeRequest) => Promise<boolean>;
}

export interface AgentResult {
  answer: string;
  /**
   * 다음 질문에 넘길 대화 기록. 이번 질문에서 읽은 파일 같은 도구 결과도 들어 있어
   * 이어지는 질문에서 다시 읽지 않아도 된다. 컨텍스트에 맞추느라 정리한 상태 그대로다.
   */
  history: ChatMessage[];
}

const detectedContextSizes = new Map<string, Promise<number>>();

/** 모델이 도구를 더 부르지 않을 때까지 반복하고, 마지막 답변과 대화 기록을 돌려준다. */
export async function runAgent(
  userInput: string,
  options: AgentOptions,
  history: ChatMessage[],
  cwd: string,
): Promise<AgentResult> {
  const { signal, onStatus, onToken, onFileChange, onCommandResult, onUsage, onApprove } = options;
  const key = `${options.baseUrl}\n${options.model}`;
  const [limit, instructions] = await Promise.all([
    getContextSize(options, key),
    loadInstructions(cwd),
  ]);
  // 정리할 때 내용을 직접 바꾸므로, 화면의 대화 기록과 공유하지 않도록 복사한다.
  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: buildSystemPrompt(options, cwd, limit, formatInstructions(instructions)),
    },
    ...history.map((message) => ({ ...message })),
    { role: 'user', content: userInput },
  ];
  let turnStart = messages.length - 1;
  const finish = (answer: string): AgentResult => ({
    answer,
    history: [
      ...messages
        .slice(1)
        // 단계 제한 안내는 이번 질문에만 쓰는 지시이고, 추론 내용은 다음 질문에 필요 없다.
        .filter((message) => message.content !== FINAL_ANSWER_NOTE)
        .map(({ reasoning: _reasoning, ...message }) => message),
      { role: 'assistant', content: answer },
    ],
  });
  // 같은 도구 호출의 마지막 결과. 비워진 결과를 다시 요청하면 다시 실행하지 않는다.
  const previousResults = new Map<string, ChatMessage>();
  let hasTrimmed = false;
  let blockedRereads = 0;

  for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
    // 마지막 단계이거나 같은 내용을 계속 다시 읽으려 하면, 도구 없이 지금까지의 내용으로 답하게 한다.
    const isFinal = step === MAX_AGENT_STEPS - 1 || blockedRereads >= MAX_BLOCKED_REREADS;
    // 도구 결과 안의 안내는 잘 따르지 않아, 사용자 메시지로 분명하게 지시한다.
    if (isFinal) messages.push({ role: 'user', content: FINAL_ANSWER_NOTE });

    const trim = fitToContext(messages, TOOLS, limit, key, turnStart);
    turnStart -= trim.droppedMessages;
    hasTrimmed ||= trim.clearedResults + trim.droppedMessages + trim.truncatedResults > 0;
    onStatus?.(`Thinking (step ${step + 1}/${MAX_AGENT_STEPS})${describeTrim(trim)}...`);

    const result = await requestStep(messages, options, limit, isFinal);
    signal?.throwIfAborted();
    reportUsage(result, trim, limit, key, onUsage);

    if (result.toolCalls.length === 0 || isFinal) {
      if (result.content.trim()) return finish(result.content);
      if (isFinal) break;
      return finish(EMPTY_ANSWER);
    }

    // 도구를 부르기 전에 한 말은 진행 메시지이므로 다음 내용과 줄을 나눈다.
    if (result.content.trim()) onToken?.('\n\n');
    messages.push({ role: 'assistant', ...result });

    for (const call of result.toolCalls) {
      const target =
        typeof call.arguments?.command === 'string'
          ? ` ${call.arguments.command}`
          : typeof call.arguments?.path === 'string'
            ? ` ${call.arguments.path}`
            : '';
      onStatus?.(`${call.name}${target}...`);
      const signature = getCallSignature(call);
      const previous = previousResults.get(signature);
      // 공간이 부족해 비운 내용을 다시 읽으면 다른 내용이 비워지는 일이 반복되므로 막는다.
      const isBlocked = previous !== undefined && isCleared(previous);
      if (isBlocked) blockedRereads += 1;
      const content = isBlocked
        ? CONTEXT_FULL_NOTE
        : await executeTool(call, {
            cwd,
            signal,
            onFileChange,
            onCommandResult,
            approve: onApprove,
          });
      const result: ChatMessage = {
        role: 'tool',
        content,
        toolCallId: call.id,
        toolName: call.name,
      };
      previousResults.set(signature, result);
      messages.push(result);
    }
  }

  const limitMessage = '에이전트가 제한된 단계 안에 작업을 끝내지 못했습니다.';
  throw new Error(
    hasTrimmed
      ? `${limitMessage}\n컨텍스트(${limit}토큰)가 작아 필요한 내용을 한꺼번에 담지 못했을 수 있습니다. 요청을 나누거나, 서버의 컨텍스트를 늘린 뒤 \`codiq config --context-size <토큰 수>\`로 지정하세요.`
      : limitMessage,
  );
}

/** 표기만 다른 같은 요청(예: start_line 1을 붙이거나 뺀 read_file)을 같은 것으로 본다. */
function getCallSignature(call: ToolCall): string {
  const args = call.arguments ?? {};
  if (call.name === 'read_file' && typeof args.path === 'string') {
    const start = Number(args.start_line) || 1;
    const end = Number(args.end_line) || 'end';
    return `read_file\n${path.normalize(args.path)}\n${start}\n${end}`;
  }
  const sorted = Object.fromEntries(Object.entries(args).sort(([a], [b]) => a.localeCompare(b)));
  return `${call.name}\n${JSON.stringify(sorted)}`;
}

function getContextSize(options: AgentOptions, key: string): Promise<number> {
  if (options.contextSize) return Promise.resolve(options.contextSize);
  let size = detectedContextSizes.get(key);
  if (!size) {
    size = detectContextSize(options);
    detectedContextSizes.set(key, size);
  }
  return size;
}

function reportUsage(
  result: ChatResult,
  trim: TrimResult,
  limit: number,
  key: string,
  onUsage: AgentOptions['onUsage'],
): void {
  if (result.usage) {
    calibrate(key, trim.estimate, result.usage.promptTokens);
    const used = result.usage.promptTokens + result.usage.completionTokens;
    onUsage?.({ used, limit, estimated: false });
    return;
  }
  onUsage?.({ used: trim.estimate, limit, estimated: true });
}

function describeTrim(trim: TrimResult): string {
  const parts: string[] = [];
  if (trim.clearedResults) parts.push(`도구 결과 ${trim.clearedResults}개 비움`);
  if (trim.droppedMessages) parts.push(`이전 대화 ${trim.droppedMessages}개 제외`);
  if (trim.truncatedResults) parts.push(`긴 결과 ${trim.truncatedResults}번 줄임`);
  return parts.length > 0 ? ` · 컨텍스트 정리: ${parts.join(', ')}` : '';
}

/** 일부 모델 템플릿은 첫 system 메시지만 사용하므로, 모든 지침을 하나로 합친다. */
function buildSystemPrompt(
  options: AgentOptions,
  cwd: string,
  limit: number,
  instructions: string,
): string {
  return [
    buildIdentity(options, limit),
    options.system,
    `현재 작업 디렉터리는 ${cwd} 입니다.`,
    AGENT_PROMPT,
    // 사용자 지침은 기본 규칙 뒤에 두어 우선하게 한다.
    instructions,
  ]
    .filter(Boolean)
    .join('\n\n');
}

/**
 * 자기소개에 쓸 정보. 모델은 자신이 어떤 앱 안에서 어떤 설정으로 동작하는지 모르므로 알려 준다.
 * 이게 없으면 다른 제품이라고 소개하거나, 설정을 알아내려고 작업 중인 프로젝트 파일을 뒤진다.
 */
function buildIdentity(options: AgentOptions, limit: number): string {
  const endpoint = resolveEndpoint(options.baseUrl);
  const host = new URL(endpoint.url).host;
  const server = endpoint.isCloud
    ? 'Ollama Cloud'
    : endpoint.kind === 'ollama'
      ? `Ollama 서버(${host})`
      : `OpenAI 호환 서버(${host}, llama.cpp·LM Studio·vLLM 등)`;

  return [
    '## 당신에 대한 정보',
    `당신은 터미널에서 동작하는 코딩 도우미 codiq(v${VERSION})입니다. codiq는 사용자가 실행한 폴더의 프로젝트를 분석하고, 질문에 답하고, 승인을 받아 파일을 만들거나 고칩니다.`,
    `codiq는 앱이고, 답변은 연결된 LLM이 생성합니다. 지금 연결: 모델 ${options.model}, 서버 ${server}, 컨텍스트 ${limit.toLocaleString('en-US')}토큰.`,
    '할 수 있는 일: 프로젝트 구조 파악, 파일 이름·코드 내용 검색, 파일 읽기와 코드 설명, 버그 원인 분석, 파일 생성·수정과 빌드·테스트 같은 명령 실행(내용을 보여주고 승인을 받은 뒤 반영), 켜 둔 동안 이전 질문과 읽은 파일 기억.',
    '할 수 없는 일: 인터넷 검색, 작업 폴더 밖의 파일 접근, .env 같은 비밀 파일 읽기, 종료 후 대화 기억, 입력이 필요한 대화형 명령 실행.',
    `사용법: Enter 전송, Shift+Enter 줄바꿈(터미널이 지원하지 않으면 Ctrl+J), ↑↓ 이전 입력 불러오기, Esc 답변 중단, Ctrl+C 두 번 종료. 입력창에 /를 치면 명령 목록이 나옵니다: /clear 대화 초기화, /model 모델 확인·변경(--save를 붙이면 저장), /resume 이 폴더의 이전 대화 불러오기(codiq --resume으로 시작해도 됨), /undo 직전 요청의 파일 변경 되돌리기, /diff 이번 세션에서 바꾼 파일 보기, /init 프로젝트를 분석해 ${INSTRUCTIONS_FILE} 생성, /help 사용법, /exit 종료. 승인은 y 적용, n 거부, a 이 세션의 같은 종류(파일 변경 또는 명령)는 이후 자동 적용(/clear로 해제). 프로젝트 폴더의 ${INSTRUCTIONS_FILE}(모든 프로젝트 공통은 ~/.codiq/${INSTRUCTIONS_FILE})에 지침을 적어 두면 매 질문에 적용됩니다. 서버와 모델은 \`codiq setup\`이나 \`codiq config\`로 바꿉니다.`,
    '사용자가 당신이 누구인지, 무엇을 할 수 있는지, 어떤 모델이나 설정을 쓰는지 물으면 도구를 쓰지 말고 이 정보로 친근하게 소개하세요. 내부 도구 이름 대신 쉬운 말로 설명하세요.',
    '자신을 ChatGPT나 다른 제품이라고 소개하지 마세요. 모델을 만든 곳을 물으면 확실히 아는 경우에만 답하세요.',
  ].join('\n');
}

async function requestStep(
  messages: ChatMessage[],
  options: AgentOptions,
  limit: number,
  disableTools: boolean,
): Promise<ChatResult> {
  const { apiKey, baseUrl, model, signal, onToken, onReasoning, onStatus } = options;

  for (let attempt = 0; ; attempt += 1) {
    let result: ChatResult;
    try {
      result = await streamChat({
        apiKey,
        baseUrl,
        model,
        messages,
        tools: TOOLS,
        disableTools,
        numCtx: limit,
        signal,
        onToken,
        onReasoning,
      });
    } catch (error) {
      signal?.throwIfAborted();
      throw addHint(error);
    }

    const isEmpty = result.toolCalls.length === 0 && !result.content.trim();
    if (!isEmpty || attempt >= MAX_EMPTY_RETRIES) return result;
    onStatus?.('Retrying empty model response...');
  }
}

function addHint(error: unknown): unknown {
  if (!(error instanceof HttpError)) return error;
  if (error.status === 401 || error.status === 403) {
    return new Error(
      `${error.message}\nAPI Key를 확인하세요. Ollama Cloud Key는 \`codiq clear-key\`로 삭제한 뒤 다시 입력할 수 있고, 다른 서버의 Key는 CODIQ_API_KEY 환경 변수로 지정합니다.`,
      { cause: error },
    );
  }
  if (error.status === 400 && /context|n_ctx|too long|maximum|exceed/i.test(error.message)) {
    return new Error(
      `${error.message}\n대화가 서버의 컨텍스트 크기를 넘었습니다. /clear로 대화를 초기화하거나, \`codiq config --context-size <토큰 수>\`로 서버에 맞는 크기를 지정하세요.`,
      { cause: error },
    );
  }
  return error;
}
