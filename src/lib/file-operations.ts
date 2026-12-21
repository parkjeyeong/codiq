import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { isNotFound, resolveInsideRoot } from './paths.js';

/** 승인을 받기 전에 계산해 둔 파일 변경. applyPlan으로 실제로 반영한다. */
export interface FilePlan {
  type: 'create' | 'update';
  path: string;
  /** update일 때 계획을 세운 시점의 내용. 승인을 기다리는 동안 바뀌었는지 확인하는 데 쓴다. */
  original: string | null;
  updated: string;
}

/** 새 파일을 만드는 계획. 내용이 같은 파일이 이미 있으면 null을 반환한다. */
export async function planCreate(
  rootDir: string,
  filePath: string,
  content: string,
): Promise<FilePlan | null> {
  const existing = await readIfExists(await resolveInsideRoot(rootDir, filePath));
  if (existing === content) return null;
  if (existing !== null) {
    throw new Error(
      `${filePath} 파일이 이미 존재합니다. read_file로 내용을 확인한 뒤 update_file로 수정하세요.`,
    );
  }
  return { type: 'create', path: filePath, original: null, updated: content };
}

/** 파일에 정확히 한 번 나오는 oldText를 newText로 바꾸는 계획. */
export async function planUpdate(
  rootDir: string,
  filePath: string,
  oldText: string,
  newText: string,
): Promise<FilePlan> {
  if (!oldText) throw new Error('old_text가 비어 있습니다.');

  const original = await readFile(await resolveInsideRoot(rootDir, filePath), 'utf8');
  let matches = original.split(oldText).length - 1;
  // read_file 결과의 줄 번호까지 그대로 옮겨 적는 모델이 있어, 찾지 못하면 줄 번호를 빼고 다시 찾는다.
  if (matches === 0) {
    const stripped = stripLineNumbers(oldText);
    if (stripped !== null && original.split(stripped).length - 1 > 0) {
      oldText = stripped;
      newText = stripLineNumbers(newText) ?? newText;
      matches = original.split(oldText).length - 1;
    }
  }
  if (matches === 0) {
    throw new Error(
      `${filePath}에서 old_text를 찾지 못했습니다. read_file로 현재 내용을 확인하고 정확한 텍스트를 사용하세요.`,
    );
  }
  if (matches > 1) {
    throw new Error(
      `${filePath}에서 old_text가 여러 번 발견되었습니다. 앞뒤 줄을 포함해 더 구체적으로 지정하세요.`,
    );
  }

  // 문자열을 그대로 넘기면 newText 안의 $&, $$ 등이 치환 패턴으로 해석된다.
  const updated = original.replace(oldText, () => newText);
  return { type: 'update', path: filePath, original, updated };
}

/**
 * start_line부터 end_line까지(둘 다 포함)를 newText로 바꾸는 계획. newText가 비어 있으면 그 줄들을 지운다.
 * end_line이 start_line - 1이면 아무 줄도 지우지 않고 start_line 앞에 끼워 넣는다.
 */
export async function planReplaceLines(
  rootDir: string,
  filePath: string,
  startLine: number,
  endLine: number,
  newText: string,
): Promise<FilePlan> {
  const original = await readFile(await resolveInsideRoot(rootDir, filePath), 'utf8');
  const eol = original.includes('\r\n') ? '\r\n' : '\n';
  const endsWithNewline = original.endsWith('\n');
  const lines = original ? original.split(/\r?\n/) : [];
  if (endsWithNewline) lines.pop();

  if (startLine < 1 || startLine > lines.length + 1) {
    throw new Error(
      `${filePath}은(는) ${lines.length}줄입니다. start_line은 1~${lines.length + 1}이어야 합니다.`,
    );
  }
  if (endLine < startLine - 1 || endLine > lines.length) {
    throw new Error(
      `end_line은 ${startLine - 1}~${lines.length} 사이여야 합니다. (start_line - 1이면 start_line 앞에 끼워 넣습니다)`,
    );
  }

  const text = stripLineNumbers(newText) ?? newText;
  const inserted = text === '' ? [] : text.replace(/\r?\n$/, '').split(/\r?\n/);
  const result = [...lines.slice(0, startLine - 1), ...inserted, ...lines.slice(endLine)];
  // 원래 파일의 줄바꿈 방식과 마지막 줄바꿈 여부를 유지한다. 빈 파일에 쓰면 마지막 줄바꿈을 붙인다.
  const trailing = result.length > 0 && (endsWithNewline || !original) ? eol : '';
  const updated = result.join(eol) + trailing;
  return { type: 'update', path: filePath, original, updated };
}

/**
 * 모든 줄이 read_file이 붙인 줄 번호("12\t")로 시작하면 줄 번호를 뺀 텍스트를, 아니면 null을 돌려준다.
 */
export function stripLineNumbers(text: string): string | null {
  const lines = text.split('\n');
  const numbered = lines.filter((line) => line !== '');
  if (numbered.length === 0 || !numbered.every((line) => /^\s*\d+\t/.test(line))) return null;
  return lines.map((line) => line.replace(/^\s*\d+\t/, '')).join('\n');
}

/** 계획을 반영하고 실제로 쓴 파일의 절대 경로를 돌려준다. 승인을 기다리는 동안 파일이 바뀌었으면 덮어쓰지 않는다. */
export async function applyPlan(
  rootDir: string,
  plan: FilePlan,
  signal?: AbortSignal,
): Promise<string> {
  signal?.throwIfAborted();
  // 승인을 기다리는 동안 경로가 링크로 바뀌었을 수 있으므로 다시 확인한다.
  const targetPath = await resolveInsideRoot(rootDir, plan.path);

  if (plan.type === 'create') {
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await writeFile(targetPath, plan.updated, { encoding: 'utf8', flag: 'wx' });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
      throw new Error(`${plan.path} 파일이 그 사이에 생성되었습니다. 다시 확인하세요.`);
    }
    return targetPath;
  }

  const current = await readFile(targetPath, 'utf8');
  if (current !== plan.original) {
    throw new Error(`${plan.path} 파일이 그 사이에 바뀌었습니다. 다시 읽은 뒤 수정하세요.`);
  }
  await writeFile(targetPath, plan.updated, 'utf8');
  return targetPath;
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, 'utf8');
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
