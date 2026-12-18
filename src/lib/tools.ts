import { readFile, realpath, stat } from "node:fs/promises";
import type { ToolCall } from "../types.js";
import { createFile, updateFile } from "./file-operations.js";
import type { ToolDefinition } from "./llm.js";
import { isSecretFile, resolveInsideRoot } from "./paths.js";
import { buildProjectContext } from "./project-context.js";

const MAX_READ_FILE_SIZE = 48_000;

export interface FileChange {
  type: "create" | "update";
  path: string;
}

export interface ToolContext {
  cwd: string;
  signal?: AbortSignal;
  onFileChange?: (change: FileChange) => void;
}

export const TOOLS: ToolDefinition[] = [
  defineTool("inspect_project", "프로젝트의 파일 목록과 주요 파일의 앞부분을 확인한다.", {}),
  defineTool("read_file", "프로젝트 안의 파일 하나를 읽는다.", {
    path: "작업 디렉터리 기준 상대 경로",
  }),
  defineTool("create_file", "새 파일을 만든다. 이미 있는 파일에는 update_file을 사용한다.", {
    path: "작업 디렉터리 기준 상대 경로",
    content: "파일 전체 내용",
  }),
  defineTool("update_file", "기존 파일의 일부를 바꾼다. 먼저 read_file로 내용을 확인한다.", {
    path: "작업 디렉터리 기준 상대 경로",
    old_text: "파일에 정확히 한 번 나오는 기존 텍스트",
    new_text: "바꿀 텍스트",
  }),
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
  const { cwd, signal, onFileChange } = context;
  if (!call.arguments) throw new Error("도구 인자가 올바른 JSON 객체가 아닙니다.");

  switch (call.name) {
    case "inspect_project":
      return await buildProjectContext(cwd);
    case "read_file":
      return await readProjectFile(cwd, getPath(call));
    case "create_file": {
      const path = getPath(call);
      const created = await createFile(cwd, path, getText(call, "content"), signal);
      if (!created) return `${path} 파일이 이미 같은 내용으로 존재합니다.`;
      onFileChange?.({ type: "create", path });
      return `${path} 파일을 생성했습니다.`;
    }
    case "update_file": {
      const path = getPath(call);
      await updateFile(cwd, path, getText(call, "old_text"), getText(call, "new_text"), signal);
      onFileChange?.({ type: "update", path });
      return `${path} 파일을 수정했습니다.`;
    }
    default:
      throw new Error(
        `없는 도구입니다: ${call.name}. 사용할 수 있는 도구: ${TOOLS.map((tool) => tool.name).join(", ")}`,
      );
  }
}

async function readProjectFile(cwd: string, filePath: string): Promise<string> {
  const resolved = await resolveInsideRoot(cwd, filePath);
  if (isSecretFile(resolved) || isSecretFile(await realpath(resolved))) {
    throw new Error(`비밀 값이 들어 있을 수 있는 파일은 읽을 수 없습니다: ${filePath}`);
  }

  const info = await stat(resolved);
  if (!info.isFile()) throw new Error(`파일이 아닙니다: ${filePath}`);
  if (info.size > MAX_READ_FILE_SIZE) {
    throw new Error(`파일이 너무 커서 읽을 수 없습니다: ${filePath} (${info.size} bytes)`);
  }
  return (await readFile(resolved, "utf8")) || "(빈 파일)";
}

function getText(call: ToolCall, name: string): string {
  const value = call.arguments?.[name];
  if (typeof value !== "string")
    throw new Error(`${call.name}에는 문자열 ${name}이(가) 필요합니다.`);
  return value;
}

function getPath(call: ToolCall): string {
  const value = getText(call, "path").trim();
  if (!value) throw new Error("path가 비어 있습니다.");
  return value;
}

function defineTool(
  name: string,
  description: string,
  params: Record<string, string>,
): ToolDefinition {
  return {
    name,
    description,
    parameters: {
      type: "object",
      properties: Object.fromEntries(
        Object.entries(params).map(([key, text]) => [key, { type: "string", description: text }]),
      ),
      required: Object.keys(params),
    },
  };
}
