import { access, readFile } from 'node:fs/promises';
import path from 'node:path';
import { CONFIG_DIR } from './config.js';

export const INSTRUCTIONS_FILE = 'CODIQ.md';
/** 지침 파일 하나에서 읽는 최대 길이. 컨텍스트를 지나치게 차지하지 않게 한다. */
const MAX_INSTRUCTIONS_CHARS = 16_000;

export interface InstructionSource {
  /** 화면에 보여줄 경로 */
  label: string;
  content: string;
  truncated: boolean;
}

/**
 * 사용자 지침을 읽는다. 모든 프로젝트에 적용할 ~/.codiq/CODIQ.md를 먼저 넣고,
 * git 저장소 안이면 저장소 최상위부터 실행한 폴더까지 각 폴더의 CODIQ.md를 차례로 넣는다.
 * 하위 폴더의 지침이 뒤에 오므로 더 구체적인 지침이 우선한다.
 * 요청할 때마다 다시 읽으므로, 실행 중에 고쳐도 다음 질문부터 반영된다.
 */
export async function loadInstructions(cwd: string): Promise<InstructionSource[]> {
  const projectDirs = await findProjectDirs(path.resolve(cwd));
  const candidates = [
    { file: path.join(CONFIG_DIR, INSTRUCTIONS_FILE), label: `~/.codiq/${INSTRUCTIONS_FILE}` },
    ...projectDirs.map((dir) => {
      const file = path.join(dir, INSTRUCTIONS_FILE);
      const relative = path.relative(cwd, file);
      return { file, label: relative.startsWith('..') ? relative : `./${relative}` };
    }),
  ];
  const sources: InstructionSource[] = [];
  const seen = new Set<string>();

  for (const { file, label } of candidates) {
    // 홈 폴더의 .codiq 안에서 실행한 경우 같은 파일을 두 번 넣지 않는다.
    if (seen.has(path.resolve(file))) continue;
    seen.add(path.resolve(file));
    let content: string;
    try {
      content = await readFile(file, 'utf8');
    } catch {
      continue;
    }
    content = content.trim();
    if (!content) continue;
    const truncated = content.length > MAX_INSTRUCTIONS_CHARS;
    sources.push({
      label,
      content: truncated ? content.slice(0, MAX_INSTRUCTIONS_CHARS) : content,
      truncated,
    });
  }
  return sources;
}

/**
 * 지침을 찾을 폴더 목록. git 저장소 안이면 저장소 최상위부터 cwd까지, 아니면 cwd만이다.
 * 저장소가 아닌 곳에서 상위 폴더를 뒤지면 관계없는 지침이 섞일 수 있어 올라가지 않는다.
 */
async function findProjectDirs(cwd: string): Promise<string[]> {
  const dirs: string[] = [];
  for (let dir = cwd; ; dir = path.dirname(dir)) {
    dirs.unshift(dir);
    if (await exists(path.join(dir, '.git'))) return dirs;
    if (path.dirname(dir) === dir) return [cwd];
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await access(file);
    return true;
  } catch {
    return false;
  }
}

/** 시스템 프롬프트에 넣을 지침 부분. 지침이 없으면 빈 문자열. */
export function formatInstructions(sources: InstructionSource[]): string {
  if (sources.length === 0) return '';
  return [
    '## 사용자 지침',
    `아래는 사용자가 ${INSTRUCTIONS_FILE}에 적어 둔 지침입니다. 답변 방식과 작업 방법은 기본 규칙보다 이 지침을 우선해 따르세요. 단, 승인 절차와 비밀 파일 보호 같은 안전 규칙은 바꿀 수 없습니다.`,
    ...sources.map(
      (source) =>
        `### ${source.label}${source.truncated ? ' (너무 길어 앞부분만 넣었습니다)' : ''}\n${source.content}`,
    ),
  ].join('\n\n');
}
