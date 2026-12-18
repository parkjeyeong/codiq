import { readdir, readFile, stat } from "node:fs/promises";
import path from "node:path";
import { buildProjectContext } from "./project-context.js";

const MAX_RELATED_FILES = 5;
const MAX_SEARCH_DEPTH = 3;
const MAX_PREVIEW_FILE_SIZE = 16_000;

interface FilePreview {
  path: string;
  preview: string;
}

/** 모델이 계속 빈 응답을 줄 때, 로컬 파일 검색 결과로 답변을 대신한다. */
export async function buildLocalFallback(userInput: string, cwd: string): Promise<string> {
  const context = await buildProjectContext(cwd);
  const relatedFiles = await findRelatedFiles(cwd, userInput);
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
