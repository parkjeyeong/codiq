import { execFile } from 'node:child_process';
import { lstat, open, readdir } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';
import { isSecretFile } from './paths.js';

const IGNORED_DIRS = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.turbo',
  'coverage',
  '.idea',
  '.vscode',
  '__pycache__',
  '.venv',
  'venv',
  'target',
]);
const MAX_FILES = 20_000;
const MAX_LISTED_FILES = 200;
const MAX_MATCHES = 100;
const MAX_MATCHES_PER_FILE = 20;
const MAX_SEARCH_FILE_SIZE = 1_000_000;
const MAX_LINE_LENGTH = 200;

const execFileAsync = promisify(execFile);

/**
 * 프로젝트 파일의 상대 경로 목록. git 저장소면 .gitignore를 따르고, 아니면 흔한 빌드 폴더를 뺀다.
 * 작업 디렉터리 밖을 가리킬 수 있는 심볼릭 링크는 제외한다.
 */
export async function listProjectFiles(rootDir: string): Promise<string[]> {
  const candidates = (await listGitFiles(rootDir)) ?? (await walk(rootDir, ''));
  const files: string[] = [];
  for (const file of candidates) {
    try {
      if ((await lstat(path.join(rootDir, file))).isFile()) files.push(file);
    } catch {
      // git에는 있지만 지워진 파일
    }
  }
  return files.sort();
}

/** 경로나 glob 패턴(`*`, `**`, `?`)으로 파일을 찾는다. */
export async function findFiles(rootDir: string, pattern = '', directory = ''): Promise<string> {
  const files = filterByDirectory(await listProjectFiles(rootDir), directory);
  const matcher = toMatcher(pattern);
  const matched = files.filter(matcher);

  if (matched.length === 0) return `일치하는 파일이 없습니다. (검색한 파일 ${files.length}개)`;
  const shown = matched.slice(0, MAX_LISTED_FILES);
  const more =
    matched.length > shown.length
      ? `\n... 외 ${matched.length - shown.length}개. pattern이나 path로 범위를 좁히세요.`
      : '';
  return `${matched.length}개 파일\n${shown.join('\n')}${more}`;
}

export interface SearchOptions {
  directory?: string;
  regex?: boolean;
  caseSensitive?: boolean;
  signal?: AbortSignal;
}

/** 파일 내용에서 문자열이나 정규식을 찾아 `경로:줄: 내용` 형식으로 돌려준다. */
export async function searchCode(
  rootDir: string,
  query: string,
  options: SearchOptions = {},
): Promise<string> {
  if (!query) throw new Error('query가 비어 있습니다.');
  const flags = options.caseSensitive ? '' : 'i';
  let pattern: RegExp;
  try {
    pattern = new RegExp(options.regex ? query : escapeRegExp(query), flags);
  } catch (error) {
    throw new Error(`정규식이 올바르지 않습니다: ${(error as Error).message}`);
  }

  const files = filterByDirectory(await listProjectFiles(rootDir), options.directory ?? '');
  const results: string[] = [];
  let matchedFiles = 0;
  let truncated = false;

  for (const file of files) {
    options.signal?.throwIfAborted();
    if (isSecretFile(file)) continue;
    const content = await readTextFile(path.join(rootDir, file));
    if (content === null) continue;

    let fileMatches = 0;
    const lines = content.split('\n');
    for (let index = 0; index < lines.length; index += 1) {
      if (!pattern.test(lines[index])) continue;
      if (results.length >= MAX_MATCHES || fileMatches >= MAX_MATCHES_PER_FILE) {
        truncated = true;
        break;
      }
      if (fileMatches === 0) matchedFiles += 1;
      fileMatches += 1;
      results.push(`${file}:${index + 1}: ${clip(lines[index].trim())}`);
    }
    if (results.length >= MAX_MATCHES) break;
  }

  if (results.length === 0)
    return `"${query}"와 일치하는 내용이 없습니다. (검색한 파일 ${files.length}개)`;
  const note = truncated
    ? '\n... 결과가 많아 일부만 보여줍니다. path나 query로 범위를 좁히세요.'
    : '';
  return `${matchedFiles}개 파일에서 ${results.length}건\n${results.join('\n')}${note}`;
}

async function listGitFiles(rootDir: string): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['ls-files', '-z', '--cached', '--others', '--exclude-standard'],
      { cwd: rootDir, maxBuffer: 64 * 1024 * 1024 },
    );
    return [...new Set(stdout.split('\0').filter(Boolean))].slice(0, MAX_FILES);
  } catch {
    return null;
  }
}

async function walk(rootDir: string, relativeDir: string, found: string[] = []): Promise<string[]> {
  let entries;
  try {
    entries = await readdir(path.join(rootDir, relativeDir), { withFileTypes: true });
  } catch {
    return found;
  }
  for (const entry of entries) {
    if (found.length >= MAX_FILES) break;
    const relative = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      if (
        IGNORED_DIRS.has(entry.name) ||
        (entry.name.startsWith('.') && entry.name !== '.github')
      ) {
        continue;
      }
      await walk(rootDir, relative, found);
    } else if (entry.isFile()) {
      found.push(relative);
    }
  }
  return found;
}

function filterByDirectory(files: string[], directory: string): string[] {
  if (!directory.trim()) return files;
  const normalized = path.posix.normalize(directory.trim().replace(/\\/g, '/')).replace(/\/$/, '');
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error(`작업 디렉터리 밖의 경로는 사용할 수 없습니다: ${directory}`);
  }
  if (normalized === '.') return files;
  return files.filter((file) => file === normalized || file.startsWith(`${normalized}/`));
}

/** glob 문자가 없으면 경로에 포함되는지로, 있으면 glob으로 비교한다. `/`가 없는 glob은 파일 이름에도 맞춰 본다. */
function toMatcher(pattern: string): (file: string) => boolean {
  const trimmed = pattern.trim();
  if (!trimmed) return () => true;
  if (!/[*?]/.test(trimmed)) {
    const needle = trimmed.toLowerCase();
    return (file) => file.toLowerCase().includes(needle);
  }

  const source = trimmed
    .split(/(\*\*\/|\*\*|\*|\?)/)
    .map((part) =>
      part === '**/'
        ? '(?:.*/)?'
        : part === '**'
          ? '.*'
          : part === '*'
            ? '[^/]*'
            : part === '?'
              ? '[^/]'
              : escapeRegExp(part),
    )
    .join('');
  const regex = new RegExp(`^${source}$`, 'i');
  const matchName = !trimmed.includes('/');
  return (file) => regex.test(file) || (matchName && regex.test(path.posix.basename(file)));
}

/** 텍스트 파일만 읽는다. 크거나 바이너리로 보이면 null. */
async function readTextFile(filePath: string): Promise<string | null> {
  let handle;
  try {
    handle = await open(filePath, 'r');
    const info = await handle.stat();
    if (info.size > MAX_SEARCH_FILE_SIZE) return null;
    const buffer = await handle.readFile();
    if (buffer.subarray(0, 8000).includes(0)) return null;
    return buffer.toString('utf8');
  } catch {
    return null;
  } finally {
    await handle?.close();
  }
}

function clip(text: string): string {
  return text.length > MAX_LINE_LENGTH ? `${text.slice(0, MAX_LINE_LENGTH)}...` : text;
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
