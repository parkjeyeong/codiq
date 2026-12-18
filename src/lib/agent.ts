import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ChatMessage } from "../types.js";
import { requestChat, streamChat } from "./ollama.js";
import { applyFileOperations, validateFileOperations } from "./file-operations.js";
import { buildProjectContext } from "./project-context.js";

const MAX_AGENT_STEPS = 10;
const MAX_MODEL_RETRIES = 1;
const MAX_ACTION_REPAIRS = 2;
const MAX_FILE_OPERATION_REPAIRS = 2;
const MAX_READ_FILE_SIZE = 48_000;
const MAX_RELATED_FILES = 5;
const MAX_SEARCH_DEPTH = 3;
const MAX_PREVIEW_FILE_SIZE = 16_000;

const AGENT_PROMPT = [
  "당신은 codiq의 에이전트 루프에서 동작하는 코딩 에이전트입니다.",
  "반드시 JSON 객체 하나만 출력하세요. 코드 펜스, 설명 문장, 마크다운을 절대 출력하지 마세요.",
  "JSON은 반드시 JSON.parse 가능한 유효한 단일 객체여야 합니다.",
  '응답 전체를 문자열로 감싸지 마세요. 예를 들어 "{...}" 같은 문자열 JSON은 금지입니다.',
  "사용자 요청을 해결하기 위해 아래 액션 중 하나를 선택하세요.",
  '1) {"type":"progress","message":"지금 무엇을 하고 있는지 짧게 설명","reason":"이 진행 상황을 알려야 하는 이유"}',
  '2) {"type":"inspect_project","reason":"프로젝트 구조를 더 봐야 하는 이유"}',
  '3) {"type":"read_file","path":"상대경로","reason":"이 파일을 읽어야 하는 이유"}',
  '4) {"type":"file_operation","assistant_message":"사용자에게 보여줄 짧은 설명","operations":[...],"reason":"이 변경이 필요한 이유"}',
  '5) {"type":"finish","message":"사용자에게 보여줄 최종 답변","reason":"이제 종료 가능한 이유"}',
  "file_operation의 operations 형식은 평평한 create/update JSON 포맷만 허용됩니다.",
  "사용자가 기존 파일, 기존 페이지, 기존 폴더 안의 화면을 수정해 달라고 하면 새 파일 생성보다 기존 파일 update를 우선하세요.",
  "사용자가 기존 폴더나 기존 페이지를 언급하면 가능하면 먼저 read_file로 현재 HTML/CSS/JS를 확인한 뒤 수정하세요.",
  '허용 예시: {"type":"file_operation","assistant_message":"...","operations":[{"type":"create","path":"login/index.html","content":"..."},{"type":"update","path":"src/app.ts","replacements":[{"old_text":"a","new_text":"b"}]}],"reason":"..."}',
  '금지 예시: {"operations":[{"create":{"path":"a","content":"..."}}]}',
  '금지 예시: {"operations":"[...]"}',
  "금지 예시: 응답 앞뒤에 따옴표를 붙인 문자열 JSON",
  "content 안의 줄바꿈은 반드시 \\n 으로 이스케이프하세요.",
  'operations, content, old_text, new_text 값에서 내부 따옴표는 반드시 \\" 로 이스케이프하세요.',
  "update는 반드시 현재 파일에 실제로 존재하는 old_text를 사용하세요.",
  "복잡한 작업에서는 finish 전에 progress를 사용해 현재 진행 상황을 한두 문장으로 알리세요.",
  "가능하면 먼저 inspect_project 또는 read_file로 근거를 확보한 뒤 수정하세요.",
  "같은 파일을 반복해서 읽지 말고, 충분한 정보가 있으면 바로 file_operation 또는 finish로 진행하세요.",
  "작업 디렉터리 밖의 경로는 사용하지 마세요.",
].join(" ");

const FINAL_ANSWER_PROMPT = [
  "이제 사용자에게 보여줄 최종 답변만 작성하세요.",
  "더 이상 JSON을 출력하지 마세요.",
  "지금까지의 tool 결과와 대화 맥락을 반영해 자연스럽고 완결된 답변을 작성하세요.",
  "사용자는 shell에서 읽고 있으므로 plain text로 간결하게 답하세요.",
].join(" ");

export interface AgentOptions {
  apiKey: string;
  model: string;
  baseUrl: string;
  system: string;
  onStatus?: (status: string) => void;
  onProgress?: (message: string) => void;
  onFinalStart?: () => void;
  onToken?: (token: string) => void;
}

type AgentAction =
  | { type: "progress"; message: string; reason?: string }
  | { type: "inspect_project"; reason?: string }
  | { type: "read_file"; path: string; reason?: string }
  | { type: "file_operation"; assistant_message: string; operations: unknown[]; reason?: string }
  | { type: "finish"; message: string; reason?: string };

interface FilePreview {
  path: string;
  preview: string;
}

export async function runAgent(
  userInput: string,
  options: AgentOptions,
  history: ChatMessage[],
  cwd: string,
): Promise<string> {
  const needsFileChange = isFileChangeRequest(userInput);
  let hasAppliedChange = false;
  let lastChangeMessage: string | null = null;
  const messages: ChatMessage[] = [
    ...history,
    { role: "system", content: AGENT_PROMPT },
    { role: "user", content: userInput },
  ];

  for (let step = 0; step < MAX_AGENT_STEPS; step += 1) {
    options.onStatus?.(`Planning step ${step + 1}/${MAX_AGENT_STEPS}...`);
    const response = await requestAction(messages, options, cwd);
    const action = parseAction(response);
    messages.push({ role: "assistant", content: JSON.stringify(action) });

    if (action.type === "progress") {
      options.onStatus?.("Reporting progress...");
      const visibleMessage = formatProgressMessage(action.message);
      if (visibleMessage) options.onProgress?.(visibleMessage);
      messages.push({
        role: "system",
        content: `TOOL progress RESULT\nUSER_VISIBLE_MESSAGE: ${visibleMessage ?? "(suppressed)"}\n진행 메시지를 보냈습니다. 이제 반드시 다음 액션을 JSON으로 이어서 결정하거나, 작업이 끝났다면 finish 액션을 출력하세요.`,
      });
      continue;
    }

    if (action.type === "inspect_project") {
      options.onStatus?.("Inspecting project...");
      const context = await buildProjectContext(cwd);
      messages.push({ role: "system", content: `TOOL inspect_project RESULT\n${context}` });
      continue;
    }

    if (action.type === "read_file") {
      options.onStatus?.(`Reading ${action.path}...`);
      const content = await readProjectFile(cwd, action.path);
      messages.push({
        role: "system",
        content: `TOOL read_file RESULT\nPATH: ${action.path}\n${content}`,
      });
      continue;
    }

    if (action.type === "file_operation") {
      options.onStatus?.("Applying changes...");
      try {
        const result = await applyFileOperations(
          cwd,
          JSON.stringify({
            assistant_message: action.assistant_message,
            operations: action.operations,
          }),
        );
        messages.push({
          role: "system",
          content: `TOOL file_operation RESULT\n${result.message}`,
        });
        hasAppliedChange = true;
        lastChangeMessage = result.message;

        if (needsFileChange) {
          options.onStatus?.("Streaming final answer...");
          options.onFinalStart?.();
          return await streamFinalAnswer(messages, result.message, options);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        messages.push({
          role: "system",
          content: `TOOL file_operation ERROR\n${message}\n일부 작업이 이미 반영되었을 수 있습니다. 필요하면 read_file로 현재 상태를 다시 확인한 뒤 update 작업으로 수정하세요.`,
        });
      }
      continue;
    }

    if (needsFileChange && !hasAppliedChange) {
      messages.push({
        role: "system",
        content:
          "이번 요청은 실제 파일 수정/생성이 필요한 작업입니다. 아직 성공한 file_operation RESULT가 없습니다. 변경이 완료됐다고 말하지 말고 read_file 또는 file_operation 액션으로 계속 진행하세요.",
      });
      continue;
    }

    options.onStatus?.("Streaming final answer...");
    options.onFinalStart?.();
    return await streamFinalAnswer(messages, action.message, options);
  }

  throw new Error("에이전트가 제한된 단계 안에 작업을 끝내지 못했습니다.");
}

/** 다음 액션을 요청한다. 실패·빈 응답은 재시도하고, 형식 오류는 모델에게 교정을 요청한다. */
async function requestAction(
  messages: ChatMessage[],
  options: AgentOptions,
  cwd: string,
): Promise<string> {
  for (let attempt = 0; attempt <= MAX_MODEL_RETRIES; attempt += 1) {
    let response = "";
    try {
      response = await requestChat({
        apiKey: options.apiKey,
        baseUrl: options.baseUrl,
        model: options.model,
        messages,
      });
    } catch (error) {
      if (attempt < MAX_MODEL_RETRIES) {
        options.onStatus?.("Retrying failed model response...");
        continue;
      }
      return describeRequestFailure(messages, error);
    }

    if (response.trim()) {
      response = await repairAction(response, messages, options);
      response = await repairFileOperation(response, messages, options);
      return response;
    }

    if (attempt < MAX_MODEL_RETRIES) {
      options.onStatus?.("Retrying empty model response...");
      messages.push({
        role: "system",
        content:
          "직전 응답이 비어 있었습니다. 다음에는 반드시 비어 있지 않은 JSON 액션 또는 일반 텍스트 답변을 출력하세요.",
      });
    }
  }

  return await buildLocalFallback(messages, cwd);
}

async function repairAction(
  initialResponse: string,
  messages: ChatMessage[],
  options: AgentOptions,
): Promise<string> {
  let response = initialResponse;

  for (let attempt = 0; attempt <= MAX_ACTION_REPAIRS; attempt += 1) {
    const validationError = getActionError(response);
    if (!validationError) return response;

    if (attempt === MAX_ACTION_REPAIRS) {
      return JSON.stringify({
        type: "finish",
        message:
          "에이전트 액션 형식이 계속 잘못되어 요청을 안전하게 처리하지 못했습니다. 다시 시도해 주세요.",
        reason: validationError,
      });
    }

    options.onStatus?.("Repairing invalid agent action...");
    const repairMessages: ChatMessage[] = [
      ...messages,
      {
        role: "system",
        content:
          "직전 응답이 유효한 에이전트 액션 형식이 아니었습니다. 설명 없이 반드시 유효한 JSON 객체 하나만 다시 출력하세요. 허용되는 최상위 type은 progress, inspect_project, read_file, file_operation, finish 중 하나뿐입니다. 임의의 파일 내용, package.json 객체, 코드 조각, 설명 문장을 그대로 출력하지 마세요.",
      },
      { role: "system", content: `검증 오류: ${validationError}` },
      { role: "system", content: `잘못된 응답 원문:\n${response}` },
    ];
    response = await requestChat({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model: options.model,
      messages: repairMessages,
    });
  }

  return response;
}

async function repairFileOperation(
  initialResponse: string,
  messages: ChatMessage[],
  options: AgentOptions,
): Promise<string> {
  if (!looksLikeFileOperation(initialResponse)) return initialResponse;

  let response = initialResponse;

  for (let attempt = 0; attempt <= MAX_FILE_OPERATION_REPAIRS; attempt += 1) {
    const validationError = getFileOperationError(response);
    if (!validationError) return response;
    if (attempt === MAX_FILE_OPERATION_REPAIRS) return response;

    options.onStatus?.("Repairing invalid file operation JSON...");
    const repairMessages: ChatMessage[] = [
      ...messages,
      {
        role: "system",
        content:
          '직전 file_operation 응답이 유효한 JSON이 아니거나 스키마가 잘못되었습니다. 설명 없이 반드시 유효한 JSON 객체 하나만 다시 출력하세요. 최상위 형식은 {"type":"file_operation","assistant_message":"...","operations":[...],"reason":"..."} 입니다. operations의 각 항목은 반드시 {"type":"create","path":"...","content":"..."} 또는 {"type":"update","path":"...","replacements":[{"old_text":"...","new_text":"..."}]} 형태여야 합니다. operations 안에 create/update 중첩 객체를 넣지 마세요. JSON 문자열 전체를 따옴표로 감싸지 마세요.',
      },
      { role: "system", content: `검증 오류: ${validationError}` },
      { role: "system", content: `잘못된 응답 원문:\n${response}` },
    ];
    response = await requestChat({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model: options.model,
      messages: repairMessages,
    });
  }

  return response;
}

/** 최종 답변을 스트리밍한다. 실패하거나 비어 있으면 초안을 그대로 출력한다. */
async function streamFinalAnswer(
  messages: ChatMessage[],
  draft: string,
  options: AgentOptions,
): Promise<string> {
  const finalMessages: ChatMessage[] = [
    ...messages,
    { role: "system", content: FINAL_ANSWER_PROMPT },
    { role: "assistant", content: `최종 답변에 반영할 초안 또는 핵심 요약:\n${draft}` },
  ];

  try {
    const answer = await streamChat({
      apiKey: options.apiKey,
      baseUrl: options.baseUrl,
      model: options.model,
      messages: finalMessages,
      onToken: options.onToken,
    });
    if (answer.trim()) return answer;
  } catch {
    // 아래에서 초안으로 대체한다.
  }

  await emitInChunks(draft, options.onToken);
  return draft;
}

function parseAction(rawResponse: string): AgentAction {
  const stripped = stripCodeFence(rawResponse).trim();
  const text = unwrapQuotedJson(extractActionJson(stripped) ?? stripped);

  if (!text) {
    throw new Error("모델이 빈 응답을 반환했습니다.");
  }

  if (!text.startsWith("{")) {
    if (looksLikePlanningText(text)) return { type: "progress", message: text };
    return { type: "finish", message: text };
  }

  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
    return { type: "finish", message: text };
  }

  if (!parsed || typeof parsed.type !== "string") {
    return { type: "finish", message: pickMessage(parsed, text) };
  }

  if (parsed.type === "progress") {
    if (typeof parsed.message !== "string" || !parsed.message.trim()) {
      return { type: "finish", message: pickMessage(parsed, text) };
    }
    return {
      type: "progress",
      message: parsed.message.trim(),
      reason: toOptionalString(parsed.reason),
    };
  }

  if (parsed.type === "inspect_project") {
    return { type: "inspect_project", reason: toOptionalString(parsed.reason) };
  }

  if (parsed.type === "read_file") {
    if (typeof parsed.path !== "string" || !parsed.path.trim()) {
      return { type: "finish", message: pickMessage(parsed, text) };
    }
    return {
      type: "read_file",
      path: parsed.path.trim(),
      reason: toOptionalString(parsed.reason),
    };
  }

  if (parsed.type === "file_operation") {
    if (
      typeof parsed.assistant_message !== "string" ||
      !parsed.assistant_message.trim() ||
      !Array.isArray(parsed.operations) ||
      parsed.operations.length === 0
    ) {
      return { type: "finish", message: pickMessage(parsed, text) };
    }
    return {
      type: "file_operation",
      assistant_message: parsed.assistant_message.trim(),
      operations: parsed.operations,
      reason: toOptionalString(parsed.reason),
    };
  }

  if (parsed.type === "finish") {
    if (typeof parsed.message !== "string" || !parsed.message.trim()) {
      return { type: "finish", message: pickMessage(parsed, text) };
    }
    return {
      type: "finish",
      message: parsed.message.trim(),
      reason: toOptionalString(parsed.reason),
    };
  }

  return { type: "finish", message: pickMessage(parsed, text) };
}

function getFileOperationError(rawResponse: string): string | null {
  try {
    const stripped = stripCodeFence(rawResponse).trim();
    const text = unwrapQuotedJson(extractActionJson(stripped) ?? stripped);
    const parsed = JSON.parse(text);

    if (parsed?.type !== "file_operation") {
      return "최상위 type이 file_operation이 아닙니다.";
    }

    validateFileOperations(
      JSON.stringify({
        assistant_message: parsed.assistant_message,
        operations: parsed.operations,
      }),
    );
    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

/** 액션 JSON이 아예 없으면(일반 텍스트 답변) 오류로 보지 않는다. */
function getActionError(rawResponse: string): string | null {
  const stripped = stripCodeFence(rawResponse).trim();
  const actionJson = extractActionJson(stripped);
  if (!actionJson) return null;

  try {
    const text = unwrapQuotedJson(actionJson);
    const parsed = JSON.parse(text);

    if (typeof parsed?.type !== "string") {
      return "최상위 type 필드가 없습니다.";
    }

    if (
      parsed.type !== "progress" &&
      parsed.type !== "inspect_project" &&
      parsed.type !== "read_file" &&
      parsed.type !== "file_operation" &&
      parsed.type !== "finish"
    ) {
      return `지원하지 않는 type입니다: ${parsed.type}`;
    }

    if (parsed.type === "progress" || parsed.type === "finish") {
      return typeof parsed.message === "string" && parsed.message.trim()
        ? null
        : `${parsed.type} 액션에는 message가 필요합니다.`;
    }

    if (parsed.type === "read_file") {
      return typeof parsed.path === "string" && parsed.path.trim()
        ? null
        : "read_file 액션에는 path가 필요합니다.";
    }

    if (parsed.type === "file_operation") {
      return getFileOperationError(text);
    }

    return null;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function looksLikeFileOperation(rawResponse: string): boolean {
  const stripped = stripCodeFence(rawResponse).trim();
  const text = unwrapQuotedJson(extractActionJson(stripped) ?? stripped);
  return (
    text.includes('"type":"file_operation"') ||
    text.includes('"type": "file_operation"') ||
    (text.includes('"assistant_message"') && text.includes('"operations"'))
  );
}

function isFileChangeRequest(userInput: string): boolean {
  const text = userInput.toLowerCase();
  const hasChangeVerb = [
    /수정/,
    /바꿔/,
    /변경/,
    /고쳐/,
    /추가/,
    /제거/,
    /만들어/,
    /생성/,
    /작성/,
    /update/,
    /change/,
    /modify/,
    /edit/,
    /create/,
    /make/,
    /add/,
    /remove/,
  ].some((pattern) => pattern.test(text));
  const hasFileTarget = [
    /파일/,
    /폴더/,
    /페이지/,
    /버튼/,
    /스타일/,
    /css/,
    /html/,
    /js\b/,
    /tsx?\b/,
    /jsx?\b/,
    /screen/,
    /page/,
    /button/,
    /style/,
  ].some((pattern) => pattern.test(text));

  return hasChangeVerb && hasFileTarget;
}

async function readProjectFile(cwd: string, filePath: string): Promise<string> {
  const resolved = resolveInsideCwd(cwd, filePath);
  const info = await stat(resolved);

  if (!info.isFile()) {
    throw new Error(`파일이 아닙니다: ${filePath}`);
  }
  if (info.size > MAX_READ_FILE_SIZE) {
    return `(too large to inline, ${info.size} bytes)`;
  }

  return await readFile(resolved, "utf8");
}

function resolveInsideCwd(cwd: string, filePath: string): string {
  const resolved = path.resolve(cwd, filePath);
  const relative = path.relative(cwd, resolved);
  if (path.isAbsolute(filePath) || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`작업 디렉터리 밖의 경로는 읽을 수 없습니다: ${filePath}`);
  }
  return resolved;
}

function toOptionalString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

async function emitInChunks(text: string, onToken?: (token: string) => void): Promise<void> {
  if (!onToken || !text) return;

  const chunkSize = 8;
  for (let index = 0; index < text.length; index += chunkSize) {
    onToken(text.slice(index, index + chunkSize));
    await new Promise((resolve) => setTimeout(resolve, 12));
  }
}

function pickMessage(parsed: any, fallback: string): string {
  const message =
    toOptionalString(parsed?.message) ??
    toOptionalString(parsed?.answer) ??
    toOptionalString(parsed?.content) ??
    toOptionalString(parsed?.response);
  if (message) return message;
  return fallback;
}

function describeRequestFailure(messages: ChatMessage[], error: unknown): string {
  const lastUserInput = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
  const errorMessage = error instanceof Error ? error.message : String(error);
  const isServerError = /HTTP 5\d\d:/.test(errorMessage);
  const isCreateRequest =
    /만들어줘/.test(lastUserInput) ||
    /생성해줘/.test(lastUserInput) ||
    /작성해줘/.test(lastUserInput) ||
    /\bcreate\b/i.test(lastUserInput);

  if (isServerError && isCreateRequest) {
    return [
      "지금 모델 서버가 5xx 오류를 반환해서 파일 생성 작업을 시작하지 못했습니다.",
      "애플리케이션 로직 오류라기보다 API 쪽 실패입니다.",
      `서버 응답: ${errorMessage}`,
    ].join("\n\n");
  }

  return `모델 요청 실패: ${errorMessage}`;
}

/** 모델이 계속 빈 응답을 줄 때, 로컬 파일 검색 결과로 답변을 대신한다. */
async function buildLocalFallback(messages: ChatMessage[], cwd: string): Promise<string> {
  const lastUserInput = messages.filter((message) => message.role === "user").at(-1)?.content ?? "";
  const context = await buildProjectContext(cwd);
  const relatedFiles = await findRelatedFiles(cwd, lastUserInput);
  const sections = ["현재 모델이 빈 응답을 반환해서, 로컬 코드베이스 기준으로 안내합니다."];

  if (relatedFiles.length > 0) {
    sections.push("질문과 관련 있어 보이는 파일은 아래와 같습니다.");
    sections.push(
      ...relatedFiles.map(
        (file) => `${file.path}: ${file.preview || "관련 키워드가 파일 경로나 내용에 나타납니다."}`,
      ),
    );
  }

  sections.push("프로젝트 요약:");
  sections.push(context);
  return sections.join("\n\n");
}

async function findRelatedFiles(cwd: string, query: string): Promise<FilePreview[]> {
  const keywords = extractKeywords(query);
  if (keywords.length === 0) return [];

  const files = await collectFilePreviews(cwd, cwd, 0);
  return files
    .map((file) => ({ ...file, score: scoreFile(file.path, file.preview, keywords) }))
    .filter((file) => file.score > 0)
    .sort((a, b) => b.score - a.score)
    .slice(0, MAX_RELATED_FILES)
    .map(({ path, preview }) => ({ path, preview }));
}

async function collectFilePreviews(
  rootDir: string,
  dir: string,
  depth: number,
): Promise<FilePreview[]> {
  if (depth > MAX_SEARCH_DEPTH) return [];

  const entries = await readdir(dir, { withFileTypes: true });
  const files: FilePreview[] = [];

  for (const entry of entries) {
    if (entry.name.startsWith(".") && entry.name !== ".github") continue;

    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (["node_modules", "dist", "build", "coverage"].includes(entry.name)) continue;
      files.push(...(await collectFilePreviews(rootDir, fullPath, depth + 1)));
      continue;
    }

    if (!entry.isFile()) continue;

    const relativePath = path.relative(rootDir, fullPath) || entry.name;
    const preview = await readPreview(fullPath);
    files.push({ path: relativePath, preview });
  }

  return files;
}

async function readPreview(fullPath: string): Promise<string> {
  try {
    const info = await stat(fullPath);
    if (info.size > MAX_PREVIEW_FILE_SIZE) return "파일이 커서 미리보기는 생략됩니다.";

    const content = await readFile(fullPath, "utf8");
    return content.replace(/\s+/g, " ").trim().slice(0, 220);
  } catch {
    return "";
  }
}

function extractKeywords(query: string): string[] {
  const keywords =
    query
      .toLowerCase()
      .match(/[a-z][a-z0-9_.-]{1,}|[가-힣]{2,}/g)
      ?.filter((word) => !STOP_WORDS.has(word)) ?? [];
  return [...new Set(keywords)].slice(0, 12);
}

/** 경로에 키워드가 있으면 3점, 내용에만 있으면 1점. */
function scoreFile(filePath: string, preview: string, keywords: string[]): number {
  const haystack = `${filePath}\n${preview}`.toLowerCase();
  let score = 0;

  for (const keyword of keywords) {
    if (haystack.includes(keyword)) {
      score += filePath.toLowerCase().includes(keyword) ? 3 : 1;
    }
  }

  return score;
}

const STOP_WORDS = new Set([
  "지금",
  "현재",
  "프로젝트",
  "기준",
  "여기",
  "이",
  "그",
  "저",
  "부분",
  "정도",
  "구현",
  "되어",
  "있어",
  "있나요",
  "있는",
  "액션",
  "수가",
  "정해져",
  "정해져있어",
  "where",
  "what",
  "does",
  "have",
  "this",
  "that",
  "the",
  "and",
  "for",
  "with",
  "from",
]);

/** JSON이 아닌 응답이 최종 답변이 아니라 "먼저 확인해 보겠다" 류의 계획인지 추정한다. */
function looksLikePlanningText(text: string): boolean {
  const trimmed = text.trim();
  return [
    /inspect/i,
    /check/i,
    /look at/i,
    /analy[sz]e/i,
    /we should/i,
    /i should/i,
    /let me/i,
    /먼저/,
    /확인/,
    /살펴/,
    /분석/,
    /봐야/,
  ].some((pattern) => pattern.test(trimmed));
}

function formatProgressMessage(message: string): string | null {
  const trimmed = message.trim();
  if (!trimmed) return null;
  if (looksLikeCode(trimmed) || trimmed.length > 240) {
    return "관련 파일과 컨텍스트를 확인하는 중입니다.";
  }

  const singleLine = trimmed.replace(/\s+/g, " ").trim();
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}...` : singleLine;
}

function looksLikeCode(text: string): boolean {
  const lineCount = text.split("\n").length;
  return (
    text.includes("import ") ||
    text.includes("export ") ||
    text.includes("function ") ||
    text.includes("const ") ||
    text.includes("return (") ||
    text.includes("```") ||
    lineCount > 6
  );
}

function unwrapQuotedJson(text: string): string {
  const trimmed = text.trim();
  if (
    (trimmed.startsWith('"{"') && trimmed.endsWith('}"')) ||
    (trimmed.startsWith("'{") && trimmed.endsWith("}'"))
  ) {
    try {
      const parsed = JSON.parse(trimmed);
      return typeof parsed === "string" ? parsed.trim() : trimmed;
    } catch {
      return trimmed;
    }
  }
  return trimmed;
}

/** 텍스트에서 최상위 `{...}` 블록을 모두 찾고, 뒤에서부터 액션으로 볼 수 있는 첫 JSON을 고른다. */
function extractActionJson(text: string): string | null {
  const candidates: string[] = [];
  let start = -1;
  let depth = 0;
  let inString = false;
  let isEscaped = false;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];

    if (isEscaped) {
      isEscaped = false;
      continue;
    }
    if (char === "\\") {
      isEscaped = true;
      continue;
    }
    if (char === '"') {
      inString = !inString;
      continue;
    }
    if (inString) continue;

    if (char === "{") {
      if (depth === 0) start = index;
      depth += 1;
      continue;
    }
    if (char === "}") {
      if (depth === 0) continue;
      depth -= 1;
      if (depth === 0 && start >= 0) {
        candidates.push(text.slice(start, index + 1));
        start = -1;
      }
    }
  }

  for (let index = candidates.length - 1; index >= 0; index -= 1) {
    const candidate = unwrapQuotedJson(candidates[index].trim());
    try {
      const parsed = JSON.parse(candidate);
      if (
        typeof parsed?.type === "string" ||
        (typeof parsed?.assistant_message === "string" && Array.isArray(parsed?.operations))
      ) {
        return candidate;
      }
    } catch {
      continue;
    }
  }

  return null;
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
}
