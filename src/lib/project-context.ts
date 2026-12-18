import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import type { ChatMessage } from "../types.js";

const IGNORED_DIRS = new Set([
  ".git",
  "node_modules",
  "dist",
  "build",
  ".next",
  ".turbo",
  "coverage",
  ".idea",
  ".vscode",
]);
const IGNORED_FILE_PREFIXES = [".env"];
const KEY_FILES = new Set([
  "package.json",
  "package-lock.json",
  "tsconfig.json",
  "README.md",
  "README",
  "pyproject.toml",
  "requirements.txt",
  "Cargo.toml",
  "go.mod",
  "Dockerfile",
  "docker-compose.yml",
]);
const MAX_DEPTH = 3;
const MAX_FILES = 60;
const MAX_FILE_SIZE = 32_000;
const MAX_SNIPPETS = 8;
const MAX_SNIPPET_LENGTH = 1200;

interface ScanResult {
  keyFiles: string[];
  sourceFiles: string[];
  fileSnippets: string[];
}

export function createBaseMessages(systemPrompt: string, cwd: string): ChatMessage[] {
  return [
    { role: "system", content: systemPrompt },
    {
      role: "system",
      content: `현재 사용자가 CLI를 실행한 작업 디렉터리는 ${cwd} 입니다. 사용자가 현재 프로젝트, 파일 구조, 코드 수정, 리팩토링, 특정 파일 동작을 묻는 경우 이 디렉터리를 기준으로 답변하세요.`,
    },
  ];
}

export async function buildProjectContext(rootDir: string): Promise<string> {
  const scan = await scanDirectory(rootDir, 0, []);
  const topLevelEntries = await listTopLevelEntries(rootDir);
  const lines: string[] = [];

  lines.push(`root: ${rootDir}`);
  lines.push(`top-level entries: ${topLevelEntries.slice(0, 20).join(", ") || "(empty)"}`);

  if (scan.keyFiles.length > 0) {
    lines.push(`key files: ${scan.keyFiles.join(", ")}`);
  }
  if (scan.sourceFiles.length > 0) {
    lines.push(`source files(sample): ${scan.sourceFiles.slice(0, 20).join(", ")}`);
  }
  if (scan.fileSnippets.length > 0) {
    lines.push("file snippets:");
    lines.push(...scan.fileSnippets.map((snippet) => `- ${snippet}`));
  }

  return lines.join("\n");
}

/** `visited`는 재귀 호출 사이에 공유되며, 전체 스캔 파일 수를 MAX_FILES로 제한한다. */
async function scanDirectory(dir: string, depth: number, visited: string[]): Promise<ScanResult> {
  const result: ScanResult = { keyFiles: [], sourceFiles: [], fileSnippets: [] };
  if (depth > MAX_DEPTH || visited.length >= MAX_FILES) return result;

  const entries = await readdir(dir, { withFileTypes: true });
  for (const entry of entries) {
    if (visited.length >= MAX_FILES) break;

    if (entry.isDirectory()) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const nested = await scanDirectory(path.join(dir, entry.name), depth + 1, visited);
      result.keyFiles.push(...nested.keyFiles);
      result.sourceFiles.push(...nested.sourceFiles);
      result.fileSnippets.push(...nested.fileSnippets);
      continue;
    }

    if (!entry.isFile()) continue;
    if (IGNORED_FILE_PREFIXES.some((prefix) => entry.name.startsWith(prefix))) continue;

    const fullPath = path.join(dir, entry.name);
    const relativePath = path.relative(process.cwd(), fullPath) || entry.name;
    visited.push(relativePath);

    if (KEY_FILES.has(entry.name)) result.keyFiles.push(relativePath);
    if (isSourceFile(entry.name)) result.sourceFiles.push(relativePath);

    if (
      result.fileSnippets.length < MAX_SNIPPETS &&
      (KEY_FILES.has(entry.name) || isSourceFile(entry.name))
    ) {
      const snippet = await readSnippet(fullPath, relativePath);
      if (snippet) result.fileSnippets.push(snippet);
    }
  }

  return result;
}

async function readSnippet(fullPath: string, relativePath: string): Promise<string | null> {
  try {
    const info = await stat(fullPath);
    if (info.size > MAX_FILE_SIZE) return `${relativePath}: skipped, too large`;

    const content = await readFile(fullPath, "utf8");
    const snippet = content.replace(/\s+/g, " ").trim().slice(0, MAX_SNIPPET_LENGTH);
    return snippet ? `${relativePath}: ${snippet}` : null;
  } catch {
    return null;
  }
}

function isSourceFile(fileName: string): boolean {
  return /\.(ts|tsx|js|jsx|json|md|py|rs|go|java|kt|rb|php|toml|yaml|yml|sh)$/.test(fileName);
}

async function listTopLevelEntries(rootDir: string): Promise<string[]> {
  try {
    const entries = await readdir(rootDir);
    return entries.sort();
  } catch {
    return [];
  }
}
