import { createHash, randomBytes } from 'node:crypto';
import { chmod, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { ChatMessage } from '../types.js';
import { CONFIG_DIR } from './config.js';

const SESSIONS_DIR = path.join(CONFIG_DIR, 'sessions');
/** 프로젝트마다 남겨 둘 세션 수. 넘으면 오래된 것부터 지운다. */
const MAX_SESSIONS_PER_PROJECT = 20;
const TITLE_LENGTH = 50;

/** 화면에 다시 보여 줄 질문과 최종 답변. 도구 호출 과정은 담지 않는다. */
export interface TranscriptEntry {
  question: string;
  answer: string;
}

export interface SessionData {
  version: 1;
  id: string;
  cwd: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  model: string;
  /** 모델에 이어서 보낼 대화 기록. 읽은 파일 같은 도구 결과도 들어 있다. */
  history: ChatMessage[];
  transcript: TranscriptEntry[];
  /** ↑↓로 불러오는 이전 입력 */
  inputHistory: string[];
}

export interface SessionSummary {
  id: string;
  title: string;
  updatedAt: number;
  questionCount: number;
}

export function createSessionId(): string {
  return `${Date.now().toString(36)}-${randomBytes(3).toString('hex')}`;
}

/** 첫 질문을 한 줄로 줄여 세션 제목으로 쓴다. */
export function makeTitle(question: string): string {
  const line = question.replace(/\s+/g, ' ').trim();
  return line.length > TITLE_LENGTH ? `${line.slice(0, TITLE_LENGTH)}…` : line;
}

/**
 * 세션을 저장한다. 대화 기록에는 읽은 파일 내용과 명령 출력이 들어 있으므로
 * 폴더와 파일을 내 계정만 읽을 수 있게 만든다.
 */
export async function saveSession(session: SessionData): Promise<void> {
  const dir = projectDir(session.cwd);
  await mkdir(dir, { recursive: true, mode: 0o700 });
  // mode는 새로 만드는 폴더에만 적용되므로 이미 있던 폴더의 권한도 맞춘다.
  await chmod(SESSIONS_DIR, 0o700);
  await chmod(dir, 0o700);

  // 쓰는 도중에 꺼져도 이전 내용이 깨지지 않도록 임시 파일에 쓴 뒤 바꿔 넣는다.
  const file = path.join(dir, `${session.id}.json`);
  const temp = `${file}.tmp`;
  await writeFile(temp, JSON.stringify(session), { encoding: 'utf8', mode: 0o600 });
  await rename(temp, file);
  await prune(session.cwd);
}

/** 이 폴더에서 저장한 세션을 최근 것부터 돌려준다. */
export async function listSessions(cwd: string): Promise<SessionSummary[]> {
  const sessions = await readProjectSessions(cwd);
  return sessions.map((session) => ({
    id: session.id,
    title: session.title,
    updatedAt: session.updatedAt,
    questionCount: session.transcript.length,
  }));
}

export async function loadSession(cwd: string, id: string): Promise<SessionData | null> {
  // id로 다른 폴더의 파일을 읽지 않도록 형식을 확인한다.
  if (!/^[a-z0-9-]+$/i.test(id)) return null;
  return readSession(path.join(projectDir(cwd), `${id}.json`), cwd);
}

/** "3분 전"처럼 지난 시간을 짧게 나타낸다. */
export function formatAgo(time: number, now = Date.now()): string {
  const minutes = Math.floor((now - time) / 60_000);
  if (minutes < 1) return '방금';
  if (minutes < 60) return `${minutes}분 전`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}시간 전`;
  return `${Math.floor(hours / 24)}일 전`;
}

/** 프로젝트 경로마다 폴더를 따로 두어, 목록을 볼 때 이 폴더의 세션만 읽는다. */
function projectDir(cwd: string): string {
  const key = createHash('sha256').update(path.resolve(cwd)).digest('hex').slice(0, 16);
  return path.join(SESSIONS_DIR, key);
}

async function readProjectSessions(cwd: string): Promise<SessionData[]> {
  const dir = projectDir(cwd);
  let names: string[];
  try {
    names = await readdir(dir);
  } catch {
    return [];
  }
  const sessions = await Promise.all(
    names
      .filter((name) => name.endsWith('.json'))
      .map((name) => readSession(path.join(dir, name), cwd)),
  );
  return sessions
    .filter((session): session is SessionData => session !== null)
    .sort((a, b) => b.updatedAt - a.updatedAt);
}

async function readSession(file: string, cwd: string): Promise<SessionData | null> {
  try {
    const data = JSON.parse(await readFile(file, 'utf8')) as Partial<SessionData>;
    const valid =
      data.version === 1 &&
      typeof data.id === 'string' &&
      data.cwd === path.resolve(cwd) &&
      Array.isArray(data.history) &&
      Array.isArray(data.transcript);
    if (!valid) return null;
    return {
      ...data,
      inputHistory: Array.isArray(data.inputHistory) ? data.inputHistory : [],
    } as SessionData;
  } catch {
    return null;
  }
}

async function prune(cwd: string): Promise<void> {
  const sessions = await readProjectSessions(cwd);
  const dir = projectDir(cwd);
  await Promise.all(
    sessions
      .slice(MAX_SESSIONS_PER_PROJECT)
      .map((session) => rm(path.join(dir, `${session.id}.json`), { force: true })),
  );
}
