import { formatAgo, type SessionSummary } from '../lib/sessions.js';

/** 입력창에서 /로 시작해 실행하는 명령. */
export interface SlashCommand {
  name: string;
  description: string;
  /** 인자를 받는 명령이면 화면에 보여줄 인자 설명 */
  argument?: string;
}

export const SLASH_COMMANDS: SlashCommand[] = [
  { name: 'clear', description: '대화 내용과 자동 승인을 지우고 새로 시작합니다' },
  {
    name: 'model',
    description: '모델을 확인하거나 바꿉니다. --save를 붙이면 기본값으로 저장합니다',
    argument: '[모델] [--save]',
  },
  {
    name: 'resume',
    description: '이 폴더에서 나눈 이전 대화를 골라 이어갑니다',
    argument: '[대화]',
  },
  { name: 'undo', description: '직전 요청에서 codiq가 바꾼 파일을 되돌립니다' },
  { name: 'diff', description: '이번 세션에서 codiq가 바꾼 파일의 변경 내용을 봅니다' },
  { name: 'init', description: '프로젝트를 분석해 CODIQ.md 지침 파일을 만듭니다' },
  { name: 'help', description: '사용법과 명령 목록을 봅니다' },
  { name: 'exit', description: 'codiq를 종료합니다' },
];

export interface Suggestion {
  /** 목록에 보여줄 이름 */
  label: string;
  description: string;
  /** 선택하면 실행할 입력 */
  value: string;
  /** Tab으로 완성할 입력. 인자를 더 받을 수 있으면 끝에 공백을 둔다. */
  completion: string;
}

export interface ParsedCommand {
  command: SlashCommand;
  args: string;
}

/**
 * 입력이 명령이면 해석한다. 아는 명령이 아니면 null이다.
 * 여러 줄 입력은 명령으로 보지 않는다.
 */
export function parseCommand(input: string): ParsedCommand | null {
  const text = input.trim();
  if (!text.startsWith('/') || text.includes('\n')) return null;
  const [name, ...rest] = text.slice(1).split(/\s+/);
  const command = SLASH_COMMANDS.find((item) => item.name === name.toLowerCase());
  return command ? { command, args: rest.join(' ') } : null;
}

/** /로 시작하는 한 단어인지. 아는 명령이 아니면 메시지로 보내지 않고 알려 준다. */
export function looksLikeCommand(input: string): boolean {
  return /^\/[^\s/]*$/.test(input.trim());
}

/** 지금 입력에 맞는 명령이나 인자 목록. 없으면 빈 배열이다. */
export function getSuggestions(
  input: string,
  context: {
    models: string[];
    currentModel: string;
    sessions: SessionSummary[];
    currentSessionId: string | null;
  },
): Suggestion[] {
  if (!input.startsWith('/') || input.includes('\n')) return [];

  const resumeArgument = /^\/resume\s+(.*)$/i.exec(input);
  if (resumeArgument) {
    const query = resumeArgument[1].trim().toLowerCase();
    return rank(context.sessions, query, (session) => session.title).map((session) => {
      const current = session.id === context.currentSessionId ? ' · 지금 대화' : '';
      return {
        label: session.title || '(제목 없음)',
        description: `${formatAgo(session.updatedAt)} · 질문 ${session.questionCount}개${current}`,
        value: `/resume ${session.id}`,
        completion: `/resume ${session.id}`,
      };
    });
  }

  const modelArgument = /^\/model\s+(.*)$/i.exec(input);
  if (modelArgument) {
    const query = modelArgument[1].trim().toLowerCase();
    return rank(context.models, query, (model) => model).map((model) => ({
      label: model,
      description: model === context.currentModel ? '사용 중' : '',
      value: `/model ${model}`,
      completion: `/model ${model}`,
    }));
  }

  if (/\s/.test(input)) return [];
  const query = input.slice(1).toLowerCase();
  return rank(SLASH_COMMANDS, query, (command) => command.name).map((command) => ({
    label: `/${command.name}${command.argument ? ` ${command.argument}` : ''}`,
    description: command.description,
    value: `/${command.name}`,
    completion: `/${command.name}${command.argument ? ' ' : ''}`,
  }));
}

/** 앞부분이 일치하는 것을 먼저, 그다음 중간에 포함된 것을 보여준다. */
function rank<T>(items: T[], query: string, key: (item: T) => string): T[] {
  if (!query) return items;
  const prefix = items.filter((item) => key(item).toLowerCase().startsWith(query));
  const contains = items.filter(
    (item) => !prefix.includes(item) && key(item).toLowerCase().includes(query),
  );
  return [...prefix, ...contains];
}
