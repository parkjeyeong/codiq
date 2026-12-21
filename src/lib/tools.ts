import { readFile, realpath, stat } from "node:fs/promises";
import type { ToolCall } from "../types.js";
import {
  DEFAULT_COMMAND_TIMEOUT_SECONDS,
  formatCommandResult,
  MAX_COMMAND_TIMEOUT_SECONDS,
  runShellCommand,
  type CommandResult,
} from "./command.js";
import { buildDiff, type FileDiff } from "./diff.js";
import type { AppliedEdit } from "./edits.js";
import {
  applyPlan,
  planCreate,
  planReplaceLines,
  planUpdate,
  type FilePlan,
} from "./file-operations.js";
import type { ToolDefinition } from "./llm.js";
import { isSecretFile, resolveInsideRoot } from "./paths.js";
import { buildProjectContext } from "./project-context.js";
import { findFiles, searchCode } from "./search.js";

const MAX_READ_FILE_SIZE = 5_000_000;
const MAX_READ_LINES = 600;
const MAX_READ_CHARS = 40_000;

export interface FileChange {
  type: "create" | "update";
  path: string;
}

/** 사용자에게 승인을 요청할 파일 변경. */
export interface FileChangeRequest extends FileChange {
  diff: FileDiff;
}

/** 사용자에게 승인을 요청할 명령 실행. */
export interface CommandRequest {
  type: "command";
  command: string;
  timeoutSeconds: number;
}

export type ChangeRequest = FileChangeRequest | CommandRequest;

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  /** 파일을 실제로 바꾼 뒤 호출한다. edit에는 되돌리는 데 필요한 변경 전후 내용이 들어 있다. */
  onFileChange?: (change: FileChange, edit: AppliedEdit) => void;
  onCommandResult?: (result: CommandResult) => void;
  /**
   * false를 반환하면 반영하지 않는다. 없으면 파일 변경은 승인 없이 반영하지만,
   * 명령은 무엇이든 할 수 있으므로 실행하지 않는다.
   */
  approve?: (request: ChangeRequest) => Promise<boolean>;
}

const PATH_DESCRIPTION = "작업 디렉터리 기준 상대 경로";

export const TOOLS: ToolDefinition[] = [
  defineTool("inspect_project", "프로젝트 최상위 구조와 주요 설정 파일의 앞부분을 확인한다.", {}),
  defineTool(
    "list_files",
    "파일 이름이나 경로로 프로젝트 파일을 찾는다. .gitignore에 있는 파일은 제외된다.",
    {
      pattern: optional(
        "경로에 포함된 문자열, 또는 glob 패턴(예: *.ts, src/**/*.tsx). 비우면 전체 목록",
      ),
      path: optional("이 폴더 안에서만 찾는다"),
    },
  ),
  defineTool("search_code", "파일 내용에서 문자열을 찾아 경로와 줄 번호를 알려준다.", {
    query: required("찾을 문자열"),
    path: optional("이 폴더나 파일 안에서만 찾는다"),
    regex: optional("query를 정규식으로 해석하려면 true", "boolean"),
    case_sensitive: optional("대소문자를 구분하려면 true", "boolean"),
  }),
  defineTool(
    "read_file",
    `파일을 읽는다. 각 줄 앞에 "줄 번호<탭>"이 붙어 나오며, 줄 번호는 파일 내용이 아니다. 한 번에 최대 ${MAX_READ_LINES}줄까지 읽으며, 긴 파일은 start_line으로 이어서 읽는다.`,
    {
      path: required(PATH_DESCRIPTION),
      start_line: optional("읽기 시작할 줄 번호(1부터)", "integer"),
      end_line: optional("마지막으로 읽을 줄 번호", "integer"),
    },
  ),
  defineTool(
    "create_file",
    "새 파일을 만든다. 사용자가 승인해야 반영된다. 이미 있는 파일에는 update_file을 사용한다.",
    { path: required(PATH_DESCRIPTION), content: required("파일 전체 내용") },
  ),
  defineTool(
    "update_file",
    "기존 파일의 일부를 바꾼다. 사용자가 승인해야 반영된다. 먼저 read_file로 내용을 확인한다. old_text를 찾지 못하면 replace_lines를 쓴다.",
    {
      path: required(PATH_DESCRIPTION),
      old_text: required("파일에 정확히 한 번 나오는 기존 텍스트. 줄 번호는 넣지 않는다"),
      new_text: required("바꿀 텍스트"),
    },
  ),
  defineTool(
    "replace_lines",
    "기존 파일의 start_line부터 end_line까지(둘 다 포함)를 new_text로 바꾼다. 줄 번호는 방금 read_file로 읽은 결과를 기준으로 한다. 같은 파일을 고친 뒤에는 줄 번호가 바뀌므로 다시 읽고 쓴다. 사용자가 승인해야 반영된다.",
    {
      path: required(PATH_DESCRIPTION),
      start_line: { description: "바꿀 첫 줄 번호(1부터)", type: "integer", required: true },
      end_line: {
        description:
          "바꿀 마지막 줄 번호. start_line - 1이면 아무 줄도 지우지 않고 start_line 앞에 끼워 넣는다",
        type: "integer",
        required: true,
      },
      new_text: required("넣을 텍스트. 줄 번호는 넣지 않는다. 비우면 해당 줄들을 지운다"),
    },
  ),
  defineTool(
    "run_command",
    "작업 디렉터리에서 셸 명령을 실행하고 종료 코드와 출력을 받는다. 빌드, 테스트, 린트, git status처럼 결과를 확인하는 데 쓴다. 사용자가 승인해야 실행된다. 입력을 받을 수 없으므로 대화형 명령이나 서버·감시 모드처럼 끝나지 않는 명령은 쓰지 않는다.",
    {
      command: required("실행할 명령(예: npm test)"),
      timeout_seconds: optional(
        `최대 실행 시간(초). 기본 ${DEFAULT_COMMAND_TIMEOUT_SECONDS}, 최대 ${MAX_COMMAND_TIMEOUT_SECONDS}`,
        "integer",
      ),
    },
  ),
];

/** 도구를 실행하고 모델에 돌려줄 결과를 만든다. 중단을 제외한 실패는 결과로 알려준다. */
export async function executeTool(call: ToolCall, context: ToolContext): Promise<string> {
  context.signal?.throwIfAborted();
  try {
    return await runTool(call, context);
  } catch (error) {
    context.signal?.throwIfAborted();
    return `오류: ${error instanceof Error ? error.message : String(error)}`;
  }
}

async function runTool(call: ToolCall, context: ToolContext): Promise<string> {
  const { cwd, signal } = context;
  if (!call.arguments) throw new Error("도구 인자가 올바른 JSON 객체가 아닙니다.");

  switch (call.name) {
    case "inspect_project":
      return await buildProjectContext(cwd);
    case "list_files":
      return await findFiles(cwd, getOptionalText(call, "pattern"), getOptionalText(call, "path"));
    case "search_code":
      return await searchCode(cwd, getText(call, "query"), {
        directory: getOptionalText(call, "path"),
        regex: getBoolean(call, "regex"),
        caseSensitive: getBoolean(call, "case_sensitive"),
        signal,
      });
    case "read_file":
      return await readProjectFile(
        cwd,
        getPath(call),
        getInteger(call, "start_line"),
        getInteger(call, "end_line"),
      );
    case "create_file": {
      const path = getPath(call);
      const plan = await planCreate(cwd, path, getText(call, "content"));
      if (!plan) return `${path} 파일이 이미 같은 내용으로 존재합니다.`;
      return await applyWithApproval(plan, context);
    }
    case "update_file": {
      const plan = await planUpdate(
        cwd,
        getPath(call),
        getText(call, "old_text"),
        getText(call, "new_text"),
      );
      return await applyWithApproval(plan, context);
    }
    case "replace_lines": {
      const start = getInteger(call, "start_line");
      const end = getInteger(call, "end_line");
      if (start === undefined || end === undefined) {
        throw new Error("replace_lines에는 start_line과 end_line이 필요합니다.");
      }
      const plan = await planReplaceLines(
        cwd,
        getPath(call),
        start,
        end,
        getText(call, "new_text"),
      );
      return await applyWithApproval(plan, context);
    }
    case "run_command":
      return await runCommandWithApproval(
        getText(call, "command").trim(),
        getInteger(call, "timeout_seconds"),
        context,
      );
    default:
      throw new Error(
        `없는 도구입니다: ${call.name}. 사용할 수 있는 도구: ${TOOLS.map((tool) => tool.name).join(", ")}`,
      );
  }
}

async function applyWithApproval(plan: FilePlan, context: ToolContext): Promise<string> {
  const change: FileChange = { type: plan.type, path: plan.path };
  if (plan.original === plan.updated) return `${plan.path} 파일의 내용이 바뀌지 않습니다.`;

  if (context.approve) {
    const approved = await context.approve({
      ...change,
      diff: buildDiff(plan.original ?? "", plan.updated),
    });
    context.signal?.throwIfAborted();
    if (!approved) {
      return `사용자가 ${plan.path} 변경을 거부해 적용하지 않았습니다. 같은 변경을 다시 시도하거나 승인을 다시 요청하지 말고, 적용하지 않았다는 사실을 알린 뒤 다른 방향이 필요한지 물어보세요.`;
    }
  }

  const absolutePath = await applyPlan(context.cwd, plan, context.signal);
  context.onFileChange?.(change, {
    path: plan.path,
    absolutePath,
    before: plan.original,
    after: plan.updated,
  });
  return `${plan.path} 파일을 ${plan.type === "create" ? "생성" : "수정"}했습니다.`;
}

async function runCommandWithApproval(
  command: string,
  requestedTimeout: number | undefined,
  context: ToolContext,
): Promise<string> {
  if (!command) throw new Error("command가 비어 있습니다.");
  const timeoutSeconds = Math.min(
    Math.max(requestedTimeout ?? DEFAULT_COMMAND_TIMEOUT_SECONDS, 1),
    MAX_COMMAND_TIMEOUT_SECONDS,
  );
  if (!context.approve) throw new Error("이 환경에서는 명령을 실행할 수 없습니다.");

  const approved = await context.approve({ type: "command", command, timeoutSeconds });
  context.signal?.throwIfAborted();
  if (!approved) {
    return `사용자가 \`${command}\` 실행을 거부했습니다. 같은 명령을 다시 요청하지 말고, 실행하지 않았다는 사실을 알린 뒤 필요하면 다른 방법을 물어보세요.`;
  }

  const result = await runShellCommand(command, {
    cwd: context.cwd,
    timeoutSeconds,
    signal: context.signal,
  });
  context.onCommandResult?.(result);
  return formatCommandResult(result, timeoutSeconds);
}

async function readProjectFile(
  cwd: string,
  filePath: string,
  startLine?: number,
  endLine?: number,
): Promise<string> {
  const resolved = await resolveInsideRoot(cwd, filePath);
  if (isSecretFile(resolved) || isSecretFile(await realpath(resolved))) {
    throw new Error(`비밀 값이 들어 있을 수 있는 파일은 읽을 수 없습니다: ${filePath}`);
  }

  const info = await stat(resolved);
  if (!info.isFile()) throw new Error(`파일이 아닙니다: ${filePath}`);
  if (info.size > MAX_READ_FILE_SIZE) {
    throw new Error(`파일이 너무 커서 읽을 수 없습니다: ${filePath} (${info.size} bytes)`);
  }

  const content = await readFile(resolved, "utf8");
  if (!content) return "(빈 파일)";
  const lines = content.split("\n");
  if (lines.at(-1) === "") lines.pop();

  const start = Math.max(startLine ?? 1, 1);
  if (start > lines.length)
    throw new Error(`파일은 ${lines.length}줄입니다. start_line이 너무 큽니다.`);
  let end = Math.min(endLine ?? lines.length, lines.length, start + MAX_READ_LINES - 1);
  if (end < start) throw new Error("end_line이 start_line보다 작습니다.");

  let text = lines.slice(start - 1, end).join("\n");
  if (text.length > MAX_READ_CHARS) {
    // 줄이 아주 긴 파일은 글자 수로 끊고, 끊긴 줄까지만 읽은 것으로 알린다.
    text = text.slice(0, MAX_READ_CHARS);
    end = start + text.split("\n").length - 1;
  }
  // replace_lines에 쓸 수 있도록 줄 번호를 붙인다.
  text = text
    .split("\n")
    .map((line, index) => `${start + index}\t${line}`)
    .join("\n");

  const isWholeFile = start === 1 && end === lines.length;
  if (isWholeFile) return text;
  const next = end < lines.length ? ` 이어서 읽으려면 start_line=${end + 1}을 지정하세요.` : "";
  return `(전체 ${lines.length}줄 중 ${start}-${end}줄입니다.${next})\n${text}`;
}

function getText(call: ToolCall, name: string): string {
  const value = call.arguments?.[name];
  if (typeof value !== "string") {
    throw new Error(`${call.name}에는 문자열 ${name}이(가) 필요합니다.`);
  }
  return value;
}

function getOptionalText(call: ToolCall, name: string): string {
  const value = call.arguments?.[name];
  return typeof value === "string" ? value : "";
}

/** 모델이 true 대신 "true"를 보내는 경우도 받아들인다. */
function getBoolean(call: ToolCall, name: string): boolean {
  const value = call.arguments?.[name];
  return value === true || value === "true";
}

function getInteger(call: ToolCall, name: string): number | undefined {
  const value = call.arguments?.[name];
  if (value === undefined || value === null || value === "") return undefined;
  const number = Number(value);
  if (!Number.isInteger(number)) throw new Error(`${name}은(는) 정수여야 합니다.`);
  return number;
}

function getPath(call: ToolCall): string {
  const value = getText(call, "path").trim();
  if (!value) throw new Error("path가 비어 있습니다.");
  return value;
}

interface Param {
  description: string;
  type: "string" | "boolean" | "integer";
  required: boolean;
}

function required(description: string): Param {
  return { description, type: "string", required: true };
}

function optional(description: string, type: Param["type"] = "string"): Param {
  return { description, type, required: false };
}

function defineTool(
  name: string,
  description: string,
  params: Record<string, Param>,
): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(params).map(([key, param]) => [
          key,
          { type: param.type, description: param.description },
        ]),
      ),
      required: Object.entries(params)
        .filter(([, param]) => param.required)
        .map(([key]) => key),
    },
  };
}
