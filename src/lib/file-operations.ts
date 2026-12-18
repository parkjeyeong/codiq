import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";

export interface Replacement {
  old_text: string;
  new_text: string;
}

export interface CreateOperation {
  type: "create";
  path: string;
  content: string;
}

export interface UpdateOperation {
  type: "update";
  path: string;
  replacements: Replacement[];
}

export type FileOperation = CreateOperation | UpdateOperation;

export interface FileOperationPayload {
  assistant_message: string;
  operations: FileOperation[];
}

export interface FileOperationResult {
  message: string;
  createdFiles: string[];
  updatedFiles: string[];
}

export async function applyFileOperations(
  rootDir: string,
  rawResponse: string,
): Promise<FileOperationResult> {
  const payload = parsePayload(rawResponse);
  return await executeOperations(rootDir, payload);
}

/** 파일을 건드리지 않고 형식만 검증한다. 형식이 잘못되면 예외를 던진다. */
export function validateFileOperations(rawResponse: string): FileOperationPayload {
  return parsePayload(rawResponse);
}

async function executeOperations(
  rootDir: string,
  payload: FileOperationPayload,
): Promise<FileOperationResult> {
  const createdFiles: string[] = [];
  const updatedFiles: string[] = [];

  for (const operation of payload.operations) {
    const targetPath = resolveInsideRoot(rootDir, operation.path);
    await mkdir(path.dirname(targetPath), { recursive: true });

    if (operation.type === "create") {
      const existing = await readIfExists(targetPath);
      if (existing !== null) {
        if (existing === operation.content) continue;
        throw new Error(
          `${operation.path} 파일이 이미 존재합니다. 새 파일을 만들지 말고 기존 파일을 update로 수정해야 합니다.`,
        );
      }

      await writeFile(targetPath, operation.content, { encoding: "utf8", flag: "wx" });
      createdFiles.push(path.relative(rootDir, targetPath) || path.basename(targetPath));
      continue;
    }

    const original = await readFile(targetPath, "utf8");
    const updated = applyReplacements(original, operation.path, operation.replacements);
    await writeFile(targetPath, updated, { encoding: "utf8" });
    updatedFiles.push(path.relative(rootDir, targetPath) || path.basename(targetPath));
  }

  const summary: string[] = [];
  if (createdFiles.length > 0) summary.push(`생성한 파일: ${createdFiles.join(", ")}`);
  if (updatedFiles.length > 0) summary.push(`수정한 파일: ${updatedFiles.join(", ")}`);

  const suffix = summary.length > 0 ? `\n\n${summary.join("\n")}` : "";
  return {
    message: `${payload.assistant_message}${suffix}`.trim(),
    createdFiles,
    updatedFiles,
  };
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    await stat(filePath);
    return await readFile(filePath, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw error;
  }
}

function applyReplacements(
  original: string,
  filePath: string,
  replacements: Replacement[],
): string {
  let result = original;

  for (const replacement of replacements) {
    const matches = result.split(replacement.old_text).length - 1;
    if (matches === 0) {
      throw new Error(
        `${filePath}에서 old_text를 찾지 못했습니다. 정확한 기존 텍스트를 기준으로 다시 시도해야 합니다.`,
      );
    }
    if (matches > 1) {
      throw new Error(
        `${filePath}에서 old_text가 여러 번 발견되었습니다. 더 구체적인 범위를 사용해야 합니다.`,
      );
    }
    result = result.replace(replacement.old_text, replacement.new_text);
  }

  return result;
}

function parsePayload(rawResponse: string): FileOperationPayload {
  const text = unwrapQuotedJson(stripCodeFence(rawResponse).trim());
  const parsed = JSON.parse(text);
  // 구버전 응답 형식인 files 배열도 create 작업으로 받아들인다.
  const operations: unknown[] | null = Array.isArray(parsed.operations)
    ? parsed.operations
    : Array.isArray(parsed.files)
      ? parsed.files.map((file: object) => ({ ...file, type: "create" }))
      : null;

  if (!parsed || typeof parsed.assistant_message !== "string" || !Array.isArray(operations)) {
    throw new Error("파일 작업 응답 형식이 올바르지 않습니다.");
  }

  const normalized = operations.map((operation) => parseOperation(flattenOperation(operation)));
  return { assistant_message: parsed.assistant_message.trim(), operations: normalized };
}

function parseOperation(operation: any): FileOperation {
  const type = operation.type;
  const filePath = operation.path;

  if (
    !operation ||
    (type !== "create" && type !== "update") ||
    typeof filePath !== "string" ||
    !filePath.trim()
  ) {
    throw new Error("파일 작업 항목 형식이 올바르지 않습니다.");
  }

  if (type === "create") {
    if (typeof operation.content !== "string") {
      throw new Error("파일 생성 항목에는 content가 필요합니다.");
    }
    return { type, path: filePath.trim(), content: operation.content };
  }

  if (!Array.isArray(operation.replacements) || operation.replacements.length === 0) {
    throw new Error("파일 수정 항목에는 replacements가 필요합니다.");
  }
  return {
    type,
    path: filePath.trim(),
    replacements: operation.replacements.map((item: unknown) => parseReplacement(item)),
  };
}

/** `{ create: {...} }` 처럼 중첩된 작업을 `{ type: "create", ... }` 형태로 편다. */
function flattenOperation(operation: any): any {
  if (operation && typeof operation === "object") {
    if (operation.create && typeof operation.create === "object") {
      return { ...operation.create, type: "create" };
    }
    if (operation.update && typeof operation.update === "object") {
      return { ...operation.update, type: "update" };
    }
  }
  return operation;
}

function parseReplacement(item: any): Replacement {
  if (
    !item ||
    typeof item.old_text !== "string" ||
    item.old_text.length === 0 ||
    typeof item.new_text !== "string"
  ) {
    throw new Error("파일 수정 replacements 형식이 올바르지 않습니다.");
  }
  return { old_text: item.old_text, new_text: item.new_text };
}

function stripCodeFence(text: string): string {
  const trimmed = text.trim();
  if (!trimmed.startsWith("```")) return trimmed;
  return trimmed
    .replace(/^```[a-zA-Z0-9_-]*\n?/, "")
    .replace(/\n?```$/, "")
    .trim();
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

function resolveInsideRoot(rootDir: string, filePath: string): string {
  const resolved = path.resolve(rootDir, filePath);
  const relative = path.relative(rootDir, resolved);
  if (path.isAbsolute(filePath) || relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new Error(`작업 디렉터리 밖에는 파일을 만들 수 없습니다: ${filePath}`);
  }
  return resolved;
}
