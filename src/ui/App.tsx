import { useEffect, useRef, useState } from 'react';
import { Box, Static, Text, useApp, useInput } from 'ink';
import { runAgent } from '../lib/agent.js';
import { resolveEndpoint } from '../lib/endpoint.js';
import type { CommandResult } from '../lib/command.js';
import type { ContextUsage } from '../lib/context.js';
import { INSTRUCTIONS_FILE, loadInstructions } from '../lib/instructions.js';
import { updateConfig } from '../lib/config.js';
import { fetchModels } from '../lib/setup.js';
import type { DiffLine, FileDiff } from '../lib/diff.js';
import { diffSession, revertEdits, type AppliedEdit } from '../lib/edits.js';
import type { ChangeRequest, FileChange } from '../lib/tools.js';
import {
  createSessionId,
  formatAgo,
  listSessions,
  loadSession,
  makeTitle,
  saveSession,
  type SessionData,
  type SessionSummary,
} from '../lib/sessions.js';
import { checkForUpdate, type UpdateInfo } from '../lib/update.js';
import type { ChatMessage, ChatRole, CliOptions } from '../types.js';
import { VERSION } from '../version.js';
import {
  getSuggestions,
  looksLikeCommand,
  parseCommand,
  SLASH_COMMANDS,
  type Suggestion,
} from './commands.js';
import { InputBox, pushHistory, type InterceptKey } from './InputBox.js';
import { renderMarkdown, renderPlain, textWidth, type Span } from './markdown.js';
import {
  createSplitState,
  describePending,
  takeCompleteLines,
  type SplitState,
} from './stream-split.js';

const HELP_TEXT = 'Enter 전송 | ↑↓ 이전 입력 | Esc 중단 | / 명령어';
const MENU_HELP = '↑↓ 선택 | Tab 완성 | Enter 실행 | Esc 취소';
/** 명령 목록에 한 번에 보여줄 항목 수 */
const MENU_SIZE = 6;
const INIT_PROMPT = `이 프로젝트를 분석해서 작업 디렉터리에 ${INSTRUCTIONS_FILE} 파일을 만들어 주세요. 이 파일은 앞으로 codiq가 매 질문마다 읽는 프로젝트 지침입니다. 먼저 프로젝트 구조와 설정 파일(package.json 등), README를 확인한 뒤, 다음 내용을 짧고 구체적으로 정리하세요: 프로젝트가 하는 일, 주요 폴더와 파일의 역할, 빌드·테스트·실행 명령, 코드 스타일과 지켜야 할 규칙. 확인하지 못한 내용은 지어내지 마세요. 파일은 한국어로 작성하세요. 이미 ${INSTRUCTIONS_FILE}가 있으면 내용을 읽고, 사용자가 쓴 규칙은 그대로 두고 빠진 정보만 보완하세요.`;
/** 이 시간 안에 Ctrl+C를 한 번 더 누르면 종료한다. */
const EXIT_CONFIRM_MS = 1000;
/** 이전 대화를 불러올 때 화면에 다시 보여 줄 최근 질문 수. 모델에는 전체 기록을 보낸다. */
const RESUMED_QUESTIONS_SHOWN = 10;
const EXIT_HINT = 'Ctrl+C를 한 번 더 누르면 종료합니다.';
const FILE_APPROVAL_HELP = 'y 적용 | n 거부 | a 이 세션의 파일 변경은 모두 적용 | Esc 중단';
const COMMAND_APPROVAL_HELP = 'y 실행 | n 거부 | a 이 세션의 명령은 모두 실행 | Esc 중단';
/** 명령 결과에서 화면에 보여줄 마지막 줄 수. 전체 출력은 모델에 전달된다. */
const COMMAND_OUTPUT_LINES = 12;
const VERSION_LABEL = `v${VERSION}`;
const FLUSH_INTERVAL_MS = 30;
const MAX_DIFF_LINES = 200;
const INPUT_PLACEHOLDER = '메시지를 입력하세요';
/** 답변 첫 줄의 표시. 이어지는 줄과 답변 안의 블록은 같은 폭만큼 들여쓴다. */
const ASSISTANT_LABEL = '● ';
/** 사용자 입력 첫 줄의 표시. 입력창의 ">"와 맞춘다. */
const USER_LABEL = '❯ ';
/** 질문 줄의 배경색 */
const USER_BACKGROUND = 'gray';
/** 끝에 이미 빈 줄이 있는 항목. 뒤에 오는 질문은 빈 줄을 더 넣지 않는다. */
const BLANK_AFTER = new Set<StaticContent['kind']>(['header', 'update', 'notice']);
/** 답변 중간에 끼는 블록. 뒤에 이어지는 답변과 한 줄 띄운다. */
const BLOCK_KINDS = new Set<StaticContent['kind']>(['diff', 'commandResult', 'decision']);
const LOGO_LINES = [
  ' ██████╗ ██████╗ ██████╗ ██╗ ██████╗',
  '██╔════╝██╔═══██╗██╔══██╗██║██╔═══██╗',
  '██║     ██║   ██║██║  ██║██║██║   ██║',
  '██║     ██║   ██║██║  ██║██║██║▄▄ ██║',
  '╚██████╗╚██████╔╝██████╔╝██║╚██████╔╝',
  ' ╚═════╝ ╚═════╝ ╚═════╝ ╚═╝ ╚══▀▀═╝',
];

interface AppProps {
  apiKey: string | null;
  options: CliOptions;
}

interface PendingApproval {
  request: ChangeRequest;
  resolve: (approved: boolean) => void;
}

/**
 * <Static>으로 한 번만 출력하는 항목. 순서가 바뀌면 안 되므로 뒤에 추가만 한다.
 * 답변은 완성된 줄 단위(reply)로 나누어 출력한다.
 */
type StaticContent =
  | { kind: 'header' }
  | { kind: 'update'; update: UpdateInfo }
  | { kind: 'user'; text: string }
  | { kind: 'reply'; text: string; isFirst: boolean }
  | { kind: 'notice'; text: string }
  | { kind: 'diff'; title: string; path: string; diff: FileDiff; color: string }
  | { kind: 'command'; command: string }
  | { kind: 'commandResult'; result: CommandResult }
  | { kind: 'decision'; text: string; color: string };
type StaticItem = StaticContent & { id: number };

interface DisplayLine {
  role: ChatRole;
  prefix: string;
  spans: Span[];
  /** 줄 전체의 배경색. 지정하면 줄 끝까지 공백으로 채워 막대처럼 보이게 한다. */
  background?: { color: string; width: number };
}

export function App({ apiKey, options }: AppProps) {
  const { exit } = useApp();
  const [messageCount, setMessageCount] = useState(0);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const historyRef = useRef(history);
  const [input, setInput] = useState('');
  const [status, setStatus] = useState('Ready');
  const [isStreaming, setIsStreaming] = useState(false);
  const [columns, setColumns] = useState(process.stdout.columns ?? 80);
  const [rows, setRows] = useState(process.stdout.rows ?? 24);
  /** 아직 출력하지 않은, 작성 중인 답변의 마지막 부분 */
  const [pendingText, setPendingText] = useState('');
  const flushTimerRef = useRef<NodeJS.Timeout | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** 이번 요청에서 받은 답변 전체와, 그중 이미 출력한 길이 */
  const streamedRef = useRef('');
  const committedRef = useRef(0);
  const hasRepliedRef = useRef(false);
  const splitRef = useRef<SplitState>(createSplitState());
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const approvalRef = useRef<PendingApproval | null>(null);
  /**
   * a를 누르면 codiq를 끄거나 /clear 하기 전까지 같은 종류의 승인을 더 묻지 않는다.
   * 파일 변경과 명령은 따로 정한다. 상태줄에 보여 주려고 state에도 같은 값을 둔다.
   */
  const autoApproveRef = useRef({ file: false, command: false });
  const [autoApprove, setAutoApprove] = useState(autoApproveRef.current);
  const [inputHistory, setInputHistory] = useState<string[]>([]);
  const inputHistoryRef = useRef(inputHistory);
  /** 지금 이어가는 대화. 첫 질문을 마칠 때 만들고, /clear 하면 새로 시작한다. */
  const sessionRef = useRef<SessionData | null>(null);
  /** /resume 목록에 보여 줄 이 폴더의 저장된 대화 */
  const [sessions, setSessions] = useState<SessionSummary[]>([]);
  /** 첫 Ctrl+C를 누른 시각과, 종료 안내를 보여주는지 여부 */
  const lastCtrlCRef = useRef(0);
  const exitHintTimerRef = useRef<NodeJS.Timeout | null>(null);
  const [showExitHint, setShowExitHint] = useState(false);
  /** /model로 바꿀 수 있으므로 상태로 둔다. 바꾼 모델은 이번 실행에만 적용된다. */
  const [model, setModel] = useState(options.model);
  /** /model 뒤에 보여줄 서버의 모델 목록. 처음 필요할 때 한 번 불러온다. */
  const [models, setModels] = useState<string[]>([]);
  const modelsRequestedRef = useRef(false);
  const [menuIndex, setMenuIndex] = useState(0);
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [staticItems, setStaticItems] = useState<StaticItem[]>([{ id: 0, kind: 'header' }]);
  const [staticKey, setStaticKey] = useState(0);
  const nextStaticId = useRef(1);
  const updateRef = useRef<UpdateInfo | null>(null);
  /** 요청별로 codiq가 반영한 파일 변경. /undo는 마지막 요청부터 되돌린다. */
  const undoStackRef = useRef<AppliedEdit[][]>([]);
  /** 이번 세션에서 반영한 모든 파일 변경. /diff가 처음 상태와 비교하는 데 쓴다. */
  const sessionEditsRef = useRef<AppliedEdit[]>([]);
  /** 다음 질문과 함께 모델에 알려줄 내용(예: /undo로 되돌린 파일) */
  const modelNotesRef = useRef<string[]>([]);
  /** 모델이 지금 생각하는 내용과, 요청을 보낸 시각 */
  const reasoningRef = useRef('');
  const [reasoningTail, setReasoningTail] = useState('');
  const requestStartRef = useRef(0);
  /** 모델이 답을 쓰는 중이면 true. 도구를 쓰거나 다음 단계를 생각하기 시작하면 false로 돌아간다. */
  const answeringRef = useRef(false);
  const [isAnswering, setIsAnswering] = useState(false);
  const [now, setNow] = useState(Date.now());

  const appendStatic = (item: StaticContent) => {
    const next: StaticItem = { ...item, id: nextStaticId.current++ };
    setStaticItems((previous) => [...previous, next]);
  };

  /** 답변의 한 부분을 출력한다. 처음 그려지는 줄에만 "●"를 붙인다. */
  const appendReply = (text: string) => {
    if (renderMarkdown(text, 80).length === 0) return;
    appendStatic({ kind: 'reply', text, isFirst: !hasRepliedRef.current });
    hasRepliedRef.current = true;
  };

  /**
   * 받은 답변에서 완성된 줄을 출력하고, 쓰는 중인 마지막 줄만 다시 그린다.
   * 다시 그리는 부분이 크면 답변이 끝나 줄어들 때 화면 아래에 빈 공간이 남는다.
   * final이면 줄이 끝나지 않았어도 모두 출력한다(승인 창을 띄우기 전, 답변을 마칠 때).
   */
  const flushTokens = (final = false) => {
    const rest = streamedRef.current.slice(committedRef.current);
    const result = takeCompleteLines(rest, splitRef.current, final);
    splitRef.current = result.state;
    committedRef.current += result.consumed;
    for (const piece of result.pieces) appendReply(piece);
    setPendingText(streamedRef.current.slice(committedRef.current));
    setReasoningTail(lastLine(reasoningRef.current));
    setIsAnswering(answeringRef.current);
  };

  // 토큰마다 다시 그리지 않도록 FLUSH_INTERVAL_MS 단위로 모아서 화면에 반영한다.
  const scheduleFlush = () => {
    if (flushTimerRef.current) return;
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      flushTokens();
    }, FLUSH_INTERVAL_MS);
  };

  const cancelFlush = () => {
    if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
    flushTimerRef.current = null;
  };

  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  useEffect(() => {
    inputHistoryRef.current = inputHistory;
  }, [inputHistory]);

  // codiq --resume으로 시작하면 바로 이전 대화 목록을 연다.
  useEffect(() => {
    if (options.resume) void openResumeList();
  }, []);

  // 생각하는 동안 경과 시간을 1초마다 갱신한다.
  useEffect(() => {
    if (!isStreaming) return;
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [isStreaming]);

  // 지침 파일이 있으면 적용 중이라고 알린다. 내용은 질문할 때마다 다시 읽는다.
  useEffect(() => {
    void loadInstructions(process.cwd()).then((sources) => {
      if (sources.length === 0) return;
      const labels = sources
        .map((source) => `${source.label}${source.truncated ? '(앞부분만)' : ''}`)
        .join(', ');
      appendStatic({ kind: 'notice', text: `지침 적용: ${labels}` });
    });
  }, []);

  // 화면을 막지 않도록 백그라운드에서 확인하고, 종료하면 요청을 끊는다.
  useEffect(() => {
    const controller = new AbortController();
    void checkForUpdate(controller.signal).then((update) => {
      if (!update) return;
      updateRef.current = update;
      appendStatic({ kind: 'update', update });
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const handleResize = () => {
      setColumns(process.stdout.columns ?? 80);
      setRows(process.stdout.rows ?? 24);
    };
    process.stdout.on('resize', handleResize);
    return () => {
      process.stdout.off('resize', handleResize);
    };
  }, []);

  useEffect(
    () => () => {
      // 종료한 뒤에 에이전트가 계속 파일을 바꾸지 않도록 중단한다.
      abortRef.current?.abort();
      cancelFlush();
    },
    [],
  );

  /** 진행 중인 요청을 멈춘다. 승인 대기 중이면 거부로 처리한 뒤 중단한다. */
  const stop = () => {
    abortRef.current?.abort();
    const pending = approvalRef.current;
    approvalRef.current = null;
    setApproval(null);
    if (pending) {
      appendStatic({ kind: 'decision', text: '■ 중단했습니다', color: 'yellow' });
      pending.resolve(false);
    }
  };

  const decide = (approved: boolean, approveAll = false) => {
    const pending = approvalRef.current;
    if (!pending) return;
    const isCommand = pending.request.type === 'command';
    if (approveAll) {
      autoApproveRef.current = {
        ...autoApproveRef.current,
        [isCommand ? 'command' : 'file']: true,
      };
      setAutoApprove(autoApproveRef.current);
    }
    approvalRef.current = null;
    setApproval(null);
    setStatus(approved ? (isCommand ? 'Running...' : 'Applying...') : 'Rejected');
    const verb = isCommand ? '실행' : '적용';
    appendStatic(
      approved
        ? {
            kind: 'decision',
            text: approveAll
              ? `✔ ${verb} (이 세션의 ${isCommand ? '명령' : '파일 변경'}은 이제 자동으로 ${verb}, /clear로 해제)`
              : `✔ ${verb}`,
            color: 'green',
          }
        : { kind: 'decision', text: '✘ 거부', color: 'red' },
    );
    pending.resolve(approved);
  };

  /** 변경 내용은 기록으로 남기고, 다시 그리는 부분에는 묻는 줄만 둔다. */
  const requestApproval = (request: ChangeRequest) => {
    cancelFlush();
    flushTokens(true);
    // 승인 뒤 이어지는 답변이 이전 코드 블록 안으로 이어지지 않도록 새로 시작한다.
    splitRef.current = { ...createSplitState(), started: splitRef.current.started };
    const isCommand = request.type === 'command';
    appendStatic(
      isCommand
        ? { kind: 'command', command: request.command }
        : {
            kind: 'diff',
            title: request.type === 'create' ? '새 파일' : '파일 수정',
            path: request.path,
            diff: request.diff,
            color: 'yellow',
          },
    );
    if (autoApproveRef.current[isCommand ? 'command' : 'file']) {
      appendStatic({
        kind: 'decision',
        text: `✔ ${isCommand ? '실행' : '적용'} (자동)`,
        color: 'green',
      });
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const pending = { request, resolve };
      approvalRef.current = pending;
      setApproval(pending);
      setStatus('승인 대기 중');
    });
  };

  useInput((char, key) => {
    if (key.ctrl && char === 'c') {
      const now = Date.now();
      if (now - lastCtrlCRef.current <= EXIT_CONFIRM_MS) {
        exit();
        return;
      }
      lastCtrlCRef.current = now;
      setShowExitHint(true);
      if (exitHintTimerRef.current) clearTimeout(exitHintTimerRef.current);
      exitHintTimerRef.current = setTimeout(() => {
        exitHintTimerRef.current = null;
        setShowExitHint(false);
      }, EXIT_CONFIRM_MS);
      return;
    }

    if (approvalRef.current) {
      // 한글 자판 상태에서도 누를 수 있도록 같은 자리의 자모도 받는다.
      const answer = char.toLowerCase();
      if (key.escape) stop();
      else if (answer === 'y' || answer === 'ㅛ') decide(true);
      else if (answer === 'n' || answer === 'ㅜ') decide(false);
      else if (answer === 'a' || answer === 'ㅁ') decide(true, true);
      return;
    }

    if (key.escape && isStreaming) {
      stop();
      return;
    }
  });

  /** 대화를 지우고 화면을 처음 상태로 되돌린다. */
  const clearConversation = () => {
    // 이미 출력한 내용은 지울 수 없으므로 화면을 비우고 로고부터 다시 출력한다.
    process.stdout.write('\x1b[2J\x1b[H');
    const update = updateRef.current;
    setStaticItems([
      { id: nextStaticId.current++, kind: 'header' },
      ...(update ? [{ id: nextStaticId.current++, kind: 'update' as const, update }] : []),
    ]);
    setStaticKey((key) => key + 1);
    setMessageCount(0);
    setPendingText('');
    setHistory([]);
    setUsage(null);
    autoApproveRef.current = { file: false, command: false };
    setAutoApprove(autoApproveRef.current);
    sessionRef.current = null;
    setStatus('Cleared');
  };

  /** 질문 하나를 마칠 때마다 대화를 저장한다. 터미널을 그냥 닫아도 이어갈 수 있게 한다. */
  const saveCurrentSession = (question: string, answer: string, nextHistory: ChatMessage[]) => {
    const now = Date.now();
    const previous = sessionRef.current;
    const session: SessionData = {
      version: 1,
      id: previous?.id ?? createSessionId(),
      cwd: process.cwd(),
      title: previous?.title ?? makeTitle(question),
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
      model,
      history: nextHistory,
      transcript: [...(previous?.transcript ?? []), { question, answer }],
      inputHistory: pushHistory(inputHistoryRef.current, question),
    };
    sessionRef.current = session;
    saveSession(session).catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      showNotice(`대화를 저장하지 못했습니다: ${message}`);
    });
  };

  /** 이 폴더의 저장된 대화 목록을 연다. 고르면 /resume <id>가 실행된다. */
  const openResumeList = async () => {
    const list = await listSessions(process.cwd()).catch(() => []);
    if (list.length === 0) {
      showNotice('이 폴더에서 저장된 이전 대화가 없습니다.');
      return;
    }
    setSessions(list);
    setInput('/resume ');
  };

  /** 저장된 대화를 불러와 화면을 다시 그리고, 모델에 보낼 기록도 이어 붙인다. */
  const resumeSession = async (id: string) => {
    const session = await loadSession(process.cwd(), id);
    if (!session) {
      showNotice(`대화를 찾을 수 없습니다: ${id}. /resume으로 목록을 확인하세요.`);
      return;
    }

    process.stdout.write('\x1b[2J\x1b[H');
    const update = updateRef.current;
    const shown = session.transcript.slice(-RESUMED_QUESTIONS_SHOWN);
    const hidden = session.transcript.length - shown.length;
    const modelNote =
      session.model && session.model !== model
        ? `\n그때 모델은 ${session.model}이었고, 지금은 ${model}로 이어갑니다.`
        : '';
    const items: StaticContent[] = [
      { kind: 'header' },
      ...(update ? [{ kind: 'update' as const, update }] : []),
      ...(hidden > 0 ? [{ kind: 'notice' as const, text: `… 이전 질문 ${hidden}개 생략` }] : []),
      ...shown.flatMap((entry): StaticContent[] => [
        { kind: 'user', text: entry.question },
        { kind: 'reply', text: entry.answer || '(답변이 비어 있습니다.)', isFirst: true },
      ]),
      {
        kind: 'notice',
        text: `이전 대화를 불러왔습니다. (질문 ${session.transcript.length}개, ${formatAgo(session.updatedAt)})${modelNote}`,
      },
    ];
    setStaticItems(items.map((item) => ({ ...item, id: nextStaticId.current++ })));
    setStaticKey((key) => key + 1);
    setMessageCount(session.transcript.length * 2);
    setPendingText('');
    setHistory(session.history);
    setInputHistory(session.inputHistory);
    setUsage(null);
    autoApproveRef.current = { file: false, command: false };
    setAutoApprove(autoApproveRef.current);
    modelNotesRef.current = [];
    sessionRef.current = session;
    setStatus('Resumed');
  };

  // /resume 목록을 열 때마다 저장된 대화를 다시 읽는다.
  const isResumeInput = /^\/resume\s/i.test(input);
  useEffect(() => {
    if (!isResumeInput) return;
    void listSessions(process.cwd())
      .then(setSessions)
      .catch(() => setSessions([]));
  }, [isResumeInput]);

  // /model 목록을 쓰기 시작하면 서버의 모델 목록을 불러온다.
  useEffect(() => {
    if (modelsRequestedRef.current || !/^\/model\b/i.test(input)) return;
    modelsRequestedRef.current = true;
    void fetchModels(options.baseUrl)
      .then(setModels)
      .catch(() => setModels([]));
  }, [input, options.baseUrl]);

  const suggestions: Suggestion[] = isStreaming
    ? []
    : getSuggestions(input, {
        models,
        currentModel: model,
        sessions,
        currentSessionId: sessionRef.current?.id ?? null,
      });
  const selectedIndex = Math.min(menuIndex, Math.max(suggestions.length - 1, 0));

  // 입력이 바뀌면 목록의 첫 항목부터 고른다.
  useEffect(() => {
    setMenuIndex(0);
  }, [input]);

  /** 명령 목록이 떠 있으면 입력창 대신 목록을 조작한다. */
  const interceptKey = (key: InterceptKey): boolean => {
    if (suggestions.length === 0) return false;
    const selected = suggestions[selectedIndex];
    switch (key) {
      case 'up':
        setMenuIndex((selectedIndex - 1 + suggestions.length) % suggestions.length);
        return true;
      case 'down':
        setMenuIndex((selectedIndex + 1) % suggestions.length);
        return true;
      case 'tab':
        setInput(selected.completion);
        return true;
      case 'enter':
        void handleSubmit(selected.value);
        return true;
      case 'escape':
        setInput('');
        return true;
    }
  };

  const showNotice = (text: string) => appendStatic({ kind: 'notice', text });

  /** /로 시작하는 명령을 실행한다. 명령으로 처리했으면 true. */
  const runCommand = (value: string): boolean => {
    const parsed = parseCommand(value);
    if (!parsed) {
      if (!looksLikeCommand(value)) return false;
      setInput('');
      showNotice(`알 수 없는 명령입니다: ${value.trim()}. /help로 명령 목록을 확인하세요.`);
      return true;
    }

    setInput('');
    const { command, args } = parsed;
    // /resume <id>는 목록에서 고른 값이라 이전 입력으로 남기지 않는다.
    if (command.name !== 'resume') {
      setInputHistory((previous) => pushHistory(previous, value.trim()));
    }
    switch (command.name) {
      case 'clear':
        clearConversation();
        return true;
      case 'exit':
        exit();
        return true;
      case 'help':
        appendStatic({ kind: 'user', text: value.trim() });
        showNotice(buildHelpText());
        return true;
      case 'model':
        appendStatic({ kind: 'user', text: value.trim() });
        void changeModel(args);
        return true;
      case 'init':
        void submitMessage(value.trim(), INIT_PROMPT);
        return true;
      case 'resume':
        void (args.trim() ? resumeSession(args.trim()) : openResumeList());
        return true;
      case 'undo':
        appendStatic({ kind: 'user', text: value.trim() });
        void undoLastChange();
        return true;
      case 'diff':
        appendStatic({ kind: 'user', text: value.trim() });
        void showSessionDiff();
        return true;
      default:
        return false;
    }
  };

  /** 직전 요청에서 반영한 파일 변경을 되돌리고, 모델에도 다음 질문 때 알린다. */
  const undoLastChange = async () => {
    const edits = undoStackRef.current.pop();
    if (!edits) {
      showNotice('되돌릴 파일 변경이 없습니다.');
      return;
    }
    const results = await revertEdits(edits);
    const lines = results.map((result) => {
      switch (result.outcome) {
        case 'restored':
          return `  ✔ ${result.path} 변경 전 내용으로 복원`;
        case 'deleted':
          return `  ✔ ${result.path} 삭제 (새로 만든 파일)`;
        default:
          return `  ✘ ${result.path} 건너뜀: ${result.detail}`;
      }
    });
    const reverted = results.filter((r) => r.outcome === 'restored' || r.outcome === 'deleted');
    const remaining = undoStackRef.current.length;
    showNotice(
      [
        reverted.length > 0 ? '직전 요청의 파일 변경을 되돌렸습니다.' : '되돌리지 못했습니다.',
        ...lines,
        ...(remaining > 0
          ? [`/undo를 다시 입력하면 그 이전 요청(${remaining}개 남음)도 되돌립니다.`]
          : []),
      ].join('\n'),
    );
    if (reverted.length > 0) {
      modelNotesRef.current.push(
        `[codiq 알림] 사용자가 /undo로 직전 요청에서 codiq가 바꾼 파일을 되돌렸습니다: ${reverted
          .map((r) => `${r.path}(${r.outcome === 'deleted' ? '삭제됨' : '변경 전 내용으로 복원'})`)
          .join(', ')}. 이 파일들을 다시 다룰 때는 먼저 다시 읽으세요.`,
      );
    }
  };

  /** 이번 세션에서 바꾼 파일을 처음 상태와 비교해 보여준다. */
  const showSessionDiff = async () => {
    const diffs = await diffSession(sessionEditsRef.current);
    if (diffs.length === 0) {
      showNotice(
        sessionEditsRef.current.length > 0
          ? 'codiq가 바꾼 파일이 모두 처음 상태와 같습니다.'
          : '이번 세션에서 codiq가 바꾼 파일이 없습니다.',
      );
      return;
    }
    const titles = { created: '새 파일', modified: '수정됨', deleted: '삭제됨' } as const;
    for (const item of diffs) {
      appendStatic({
        kind: 'diff',
        title: titles[item.status],
        path: item.path,
        diff: item.diff,
        color: 'cyan',
      });
    }
    const added = diffs.reduce((sum, item) => sum + item.diff.added, 0);
    const removed = diffs.reduce((sum, item) => sum + item.diff.removed, 0);
    showNotice(
      `이번 세션에서 바꾼 파일 ${diffs.length}개, +${added} -${removed}. codiq가 처음 바꾸기 전 내용과 지금 내용을 비교했습니다.`,
    );
  };

  /** /model [이름] [--save]. --save면 다음 실행부터도 쓰도록 설정에 저장한다. */
  const changeModel = async (args: string) => {
    const words = args.split(/\s+/).filter(Boolean);
    const save = words.includes('--save');
    const name = words.filter((word) => word !== '--save').join(' ') || (save ? model : '');
    const host = new URL(resolveEndpoint(options.baseUrl).url).host;
    if (!name) {
      const list = models.length > 0 ? `\n사용 가능한 모델: ${models.join(', ')}` : '';
      showNotice(
        `현재 모델: ${model} @ ${host}${list}\n바꾸려면 /model <모델 이름>, 기본값으로 저장하려면 뒤에 --save를 붙이세요.`,
      );
      return;
    }

    const lines: string[] = [];
    if (name === model) {
      lines.push(`${model} 모델을 사용 중입니다.`);
    } else {
      setModel(name);
      setUsage(null);
      lines.push(`모델을 ${name}(으)로 바꿨습니다.`);
      if (models.length > 0 && !models.includes(name)) {
        lines.push(
          '서버의 모델 목록에 없는 이름입니다. 요청이 실패하면 /model로 목록을 확인하세요.',
        );
      }
    }
    if (save) {
      try {
        await updateConfig({ model: name });
        lines.push('다음 실행부터도 이 모델을 쓰도록 저장했습니다.');
      } catch (error) {
        lines.push(
          `설정을 저장하지 못했습니다: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    } else if (name !== model) {
      lines.push(`이번 실행에만 적용됩니다. 계속 쓰려면 /model ${name} --save를 입력하세요.`);
    }
    showNotice(lines.join('\n'));
  };

  /** 남은 답변을 모두 출력하고, 마지막 문구(파일 목록, 오류 등)를 덧붙여 답변을 마친다. */
  const finishReply = (ending: string) => {
    cancelFlush();
    flushTokens(true);
    const tail = ending.trim();
    if (tail) appendReply(hasRepliedRef.current ? `\n${tail}` : tail);
    else if (!hasRepliedRef.current) appendReply('(답변이 비어 있습니다.)');
    setPendingText('');
    setMessageCount((count) => count + 1);
  };

  const handleSubmit = async (value: string) => {
    if (!value.trim() || isStreaming) return;
    if (runCommand(value)) return;
    await submitMessage(value.trim());
  };

  /** 질문을 보낸다. prompt를 주면 화면에는 text를 보여주고 모델에는 prompt를 보낸다(/init 등). */
  const submitMessage = async (text: string, prompt = text) => {
    if (isStreaming) return;

    setInput('');
    setIsStreaming(true);
    setStatus('Streaming...');
    setPendingText('');
    streamedRef.current = '';
    committedRef.current = 0;
    hasRepliedRef.current = false;
    splitRef.current = createSplitState();
    setInputHistory((previous) => pushHistory(previous, text));
    appendStatic({ kind: 'user', text });
    setMessageCount((count) => count + 1);

    const changes: FileChange[] = [];
    const edits: AppliedEdit[] = [];
    reasoningRef.current = '';
    setReasoningTail('');
    answeringRef.current = false;
    setIsAnswering(false);
    requestStartRef.current = Date.now();
    setNow(Date.now());
    // /undo 같은 알림은 화면에는 보이지 않고 이번 질문과 함께 모델에만 전달한다.
    const notes = modelNotesRef.current.splice(0);
    const modelPrompt = notes.length > 0 ? `${notes.join('\n')}\n\n${prompt}` : prompt;
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const { answer, history: nextHistory } = await runAgent(
        modelPrompt,
        {
          apiKey,
          model,
          baseUrl: options.baseUrl,
          system: options.system,
          contextSize: options.contextSize,
          signal: controller.signal,
          onStatus: (next) => {
            // 새 단계를 시작하거나 도구를 쓰면 다시 생각하는 중으로 보여준다.
            answeringRef.current = false;
            setIsAnswering(false);
            setStatus(next);
          },
          onFileChange: (change, edit) => {
            changes.push(change);
            edits.push(edit);
            sessionEditsRef.current.push(edit);
          },
          onReasoning: (text) => {
            reasoningRef.current += text;
            scheduleFlush();
          },
          onCommandResult: (result) => {
            appendStatic({ kind: 'commandResult', result });
          },
          onUsage: setUsage,
          onApprove: requestApproval,
          onToken: (token) => {
            // 답을 쓰기 시작하면 지난 생각은 보여주지 않는다.
            reasoningRef.current = '';
            answeringRef.current = true;
            streamedRef.current += token;
            scheduleFlush();
          },
        },
        historyRef.current,
        process.cwd(),
      );

      // 로컬 안내처럼 스트리밍되지 않은 답변은 따로 붙인다.
      const streamed = streamedRef.current.trimEnd();
      const isStreamedAnswer = streamed.length > 0 && streamed.endsWith(answer.trim());
      const ending = `${isStreamedAnswer ? '' : answer}${formatChanges(changes)}`;
      finishReply(ending);
      // 읽은 파일 같은 도구 결과까지 남겨, 이어지는 질문에서 다시 읽지 않게 한다.
      setHistory(nextHistory);
      saveCurrentSession(text, joinAnswer(streamed, ending), nextHistory);
      setStatus('Ready');
    } catch (error) {
      if (controller.signal.aborted) {
        // 중단한 답변도 화면과 대화 기록에 남겨, 이어서 질문할 때 맥락이 끊기지 않게 한다.
        const partial = streamedRef.current.trim();
        const note = '(사용자가 답변을 중단했습니다.)';
        const ending = `_(중단됨)_${formatChanges(changes)}`;
        finishReply(ending);
        const nextHistory: ChatMessage[] = [
          ...historyRef.current,
          { role: 'user', content: modelPrompt },
          { role: 'assistant', content: partial ? `${partial}\n\n${note}` : note },
        ];
        setHistory(nextHistory);
        saveCurrentSession(text, joinAnswer(partial, ending), nextHistory);
        setStatus('Stopped');
      } else {
        const message = error instanceof Error ? error.message : String(error);
        finishReply(`요청 실패: ${message}${formatChanges(changes)}`);
        setStatus('Error');
      }
    } finally {
      // 중단하거나 실패해도 이미 반영한 변경은 되돌릴 수 있게 남긴다.
      if (edits.length > 0) undoStackRef.current.push(edits);
      reasoningRef.current = '';
      setReasoningTail('');
      cancelFlush();
      approvalRef.current = null;
      setApproval(null);
      setIsStreaming(false);
    }
  };

  const contentWidth = Math.max(columns - 4, 20);
  const pending = describePending(pendingText, splitRef.current);
  const pendingSource =
    'tableRows' in pending ? `_(표를 받는 중... ${pending.tableRows}행)_` : pending.markdown;
  const pendingLines =
    isStreaming && pendingSource
      ? replyLines(pendingSource, contentWidth, !hasRepliedRef.current)
      : [];
  // 답을 쓰는 중이 아니면 생각하고 있다는 표시와 경과 시간, 최근 생각 한 줄을 보여준다.
  const showThinking = isStreaming && !isAnswering && !pendingSource && !approval;
  const elapsedSeconds = Math.max(Math.floor((now - requestStartRef.current) / 1000), 0);
  // 다시 그리는 부분이 화면 높이를 넘으면 위쪽이 지워지지 않으므로, 아주 긴 줄은 마지막 부분만 보여준다.
  // Ink는 높이가 화면 이상이면 화면 전체를 지우고 다시 쓰므로(출력 끝의 줄바꿈 포함) 여유를 둔다.
  // 입력창 3줄, 상태 표시 2줄, 생략 안내 1줄, 줄바꿈과 여유 3줄을 뺀다.
  const pendingRoom = Math.max(rows - 9, 3);
  const hiddenPendingLines = Math.max(pendingLines.length - pendingRoom, 0);
  const visiblePendingLines = pendingLines.slice(hiddenPendingLines);
  const isEmpty = messageCount === 0 && !isStreaming;

  return (
    <Box flexDirection="column">
      {/* 끝난 내용은 한 번만 출력한다. 매번 다시 그리면 화면 높이를 넘었을 때 위쪽이 중복으로 쌓인다. */}
      <Static key={staticKey} items={staticItems}>
        {(item, index) => (
          <StaticBlock
            key={item.id}
            item={item}
            previous={staticItems[index - 1]?.kind}
            width={contentWidth}
          />
        )}
      </Static>

      {isEmpty ? <Text color="green">{ASSISTANT_LABEL}질문을 입력하세요.</Text> : null}
      {hiddenPendingLines > 0 ? (
        <Text dimColor>... 위 {hiddenPendingLines}줄은 줄이 끝나면 함께 표시됩니다.</Text>
      ) : null}
      {visiblePendingLines.map((line, index) => (
        <DisplayRow key={index} line={line} />
      ))}
      {showThinking ? (
        <Text dimColor wrap="truncate-end">
          <Text color="magenta">✻ </Text>
          생각 중 {formatElapsed(elapsedSeconds)}
          {reasoningTail ? ` · ${reasoningTail}` : ''}
        </Text>
      ) : null}
      {approval ? (
        <Text bold color="yellow">
          {approval.request.type === 'command'
            ? '이 명령을 실행할까요? (y/n/a)'
            : `${approval.request.path} 변경을 적용할까요? (y/n/a)`}
        </Text>
      ) : null}

      <Box flexDirection="column" minHeight={4}>
        <InputBox
          value={input}
          onChange={(value) => {
            if (!isStreaming) setInput(value);
          }}
          onSubmit={(value) => {
            void handleSubmit(value);
          }}
          history={inputHistory}
          onIntercept={interceptKey}
          focus={!isStreaming}
          placeholder={INPUT_PLACEHOLDER}
          borderColor={approval ? 'gray' : 'green'}
          maxLines={Math.min(10, Math.max(rows - 12, 3))}
        />
        {suggestions.length > 0 ? (
          <CommandMenu suggestions={suggestions} selected={selectedIndex} />
        ) : null}
        {/* 줄이 넘어가면 다시 그리는 높이가 바뀌므로, 좁은 화면에서는 왼쪽을 잘라 한 줄로 유지한다. */}
        <Box minHeight={1}>
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor wrap="truncate-end">
              {model} @ {new URL(resolveEndpoint(options.baseUrl).url).host} | {status}
              {formatAutoApprove(autoApprove)}
            </Text>
          </Box>
          <Box flexShrink={0} marginLeft={1}>
            <Text dimColor>
              {usage ? <UsageLabel usage={usage} /> : null}messages={messageCount}
            </Text>
          </Box>
        </Box>
        <Box minHeight={1}>
          <Text dimColor wrap="truncate-end">
            {showExitHint
              ? EXIT_HINT
              : approval
                ? approval.request.type === 'command'
                  ? COMMAND_APPROVAL_HELP
                  : FILE_APPROVAL_HELP
                : suggestions.length > 0
                  ? MENU_HELP
                  : HELP_TEXT}
          </Text>
        </Box>
      </Box>
    </Box>
  );
}

function StaticBlock({
  item,
  previous,
  width,
}: {
  item: StaticItem;
  /** 바로 앞 항목의 종류. 질문 앞 빈 줄이 겹치지 않게 한다. */
  previous?: StaticContent['kind'];
  width: number;
}) {
  switch (item.kind) {
    case 'header':
      return (
        <Box flexDirection="column" marginY={1}>
          {LOGO_LINES.map((line, index) => (
            <Text key={index} color="cyan">
              {line}
            </Text>
          ))}
          <Text dimColor>{VERSION_LABEL}</Text>
        </Box>
      );
    case 'update':
      return (
        <Box flexDirection="column" marginBottom={1}>
          <Text color="yellow">
            새 버전 v{item.update.latest}이 나왔습니다. (현재 v{item.update.current})
          </Text>
          <Text color="yellow">
            업데이트: <Text bold>{item.update.command}</Text>
          </Text>
        </Box>
      );
    case 'user':
      // 질문 앞뒤에 빈 줄을 두어 대화를 구분한다. 로고 바로 뒤에는 이미 빈 줄이 있다.
      return (
        <Box
          flexDirection="column"
          marginTop={previous && BLANK_AFTER.has(previous) ? 0 : 1}
          marginBottom={1}
        >
          <Lines lines={userLines(item.text, width)} />
        </Box>
      );
    case 'reply':
      // 명령 결과나 승인 결과 바로 뒤에 이어지는 답변은 한 줄 띄워 구분한다.
      return (
        <Box flexDirection="column" marginTop={previous && BLOCK_KINDS.has(previous) ? 1 : 0}>
          <Lines lines={replyLines(item.text, width, item.isFirst)} />
        </Box>
      );
    case 'notice':
      // 답변 바로 뒤에 오는 안내(불러온 대화 끝 등)는 답변과 붙지 않게 띄운다.
      return (
        <Box marginTop={previous === 'reply' ? 1 : 0} marginBottom={1}>
          <Text dimColor>{item.text}</Text>
        </Box>
      );
    case 'diff':
      return (
        <DiffBlock
          title={item.title}
          path={item.path}
          diff={item.diff}
          color={item.color}
          width={width}
        />
      );
    case 'command':
      return <CommandBlock command={item.command} width={width} />;
    case 'commandResult':
      return <CommandResultBlock result={item.result} />;
    case 'decision':
      return (
        <Box marginLeft={ASSISTANT_LABEL.length}>
          <Text color={item.color}>{item.text}</Text>
        </Box>
      );
  }
}

function Lines({ lines }: { lines: DisplayLine[] }) {
  return (
    <Box flexDirection="column">
      {lines.map((line, index) => (
        <DisplayRow key={index} line={line} />
      ))}
    </Box>
  );
}

/** 컨텍스트 사용량. 80%를 넘으면 노란색으로 알린다. 서버가 알려주지 않으면 추정치(~)다. */
function UsageLabel({ usage }: { usage: ContextUsage }) {
  const ratio = usage.used / usage.limit;
  const text = `ctx ${usage.estimated ? '~' : ''}${formatTokens(usage.used)}/${formatTokens(usage.limit)} (${Math.round(ratio * 100)}%) | `;
  return ratio >= 0.8 ? <Text color="yellow">{text}</Text> : <Text>{text}</Text>;
}

/** 생각 내용의 마지막 줄. 한 줄로 보여주므로 공백을 줄인다. */
function lastLine(text: string): string {
  const lines = text.split('\n').map((line) => line.replace(/\s+/g, ' ').trim());
  return lines.filter(Boolean).at(-1) ?? '';
}

function formatElapsed(seconds: number): string {
  return seconds < 60 ? `${seconds}초` : `${Math.floor(seconds / 60)}분 ${seconds % 60}초`;
}

function formatTokens(tokens: number): string {
  // 컨텍스트 크기는 보통 2의 거듭제곱(32768 = 32K)이므로 1024 단위로 표시한다.
  if (tokens < 1024) return String(tokens);
  const kilo = tokens / 1024;
  return `${kilo < 10 ? kilo.toFixed(1).replace(/\.0$/, '') : Math.round(kilo)}K`;
}

const DIFF_STYLES: Record<DiffLine['kind'], { mark: string; color?: string }> = {
  add: { mark: '+', color: 'green' },
  remove: { mark: '-', color: 'red' },
  context: { mark: ' ' },
  gap: { mark: '⋯' },
};

/** 파일 변경 내용(승인 요청, /diff). 대화 기록으로 남도록 한 번만 출력한다. */
function DiffBlock({
  title,
  path,
  diff,
  color,
  width,
}: {
  title: string;
  path: string;
  diff: FileDiff;
  color: string;
  width: number;
}) {
  const shown = diff.lines.slice(0, MAX_DIFF_LINES);
  const hidden = diff.lines.length - shown.length;
  const numberWidth = String(Math.max(...diff.lines.map((line) => line.line), 1)).length;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={color}
      paddingX={1}
      marginLeft={ASSISTANT_LABEL.length}
      width={Math.max(width - ASSISTANT_LABEL.length, 20)}
    >
      <Text>
        <Text bold color={color}>
          {title}: {path}
        </Text>
        <Text color="green"> +{diff.added}</Text>
        <Text color="red"> -{diff.removed}</Text>
      </Text>
      {shown.map((line, index) => {
        const style = DIFF_STYLES[line.kind];
        if (line.kind === 'gap') {
          return (
            <Text key={index} dimColor>
              {' '.repeat(numberWidth)} {style.mark}
            </Text>
          );
        }
        return (
          <Text
            key={index}
            color={style.color}
            dimColor={line.kind === 'context'}
            wrap="truncate-end"
          >
            {String(line.line).padStart(numberWidth)} {style.mark} {line.text}
          </Text>
        );
      })}
      {hidden > 0 ? <Text dimColor>... 외 {hidden}줄</Text> : null}
    </Box>
  );
}

/** /를 입력하면 보여주는 명령 목록. 선택한 항목 주변만 보여준다. */
function CommandMenu({ suggestions, selected }: { suggestions: Suggestion[]; selected: number }) {
  const first = Math.min(
    Math.max(selected - Math.floor(MENU_SIZE / 2), 0),
    Math.max(suggestions.length - MENU_SIZE, 0),
  );
  const visible = suggestions.slice(first, first + MENU_SIZE);
  const labelWidth = Math.max(...visible.map((item) => textWidth(item.label)));

  return (
    <Box flexDirection="column" paddingX={1}>
      {visible.map((item, offset) => {
        const isSelected = first + offset === selected;
        return (
          <Text key={item.value} wrap="truncate-end">
            <Text color={isSelected ? 'cyan' : undefined} bold={isSelected}>
              {isSelected ? '❯ ' : '  '}
              {item.label}
              {' '.repeat(labelWidth - textWidth(item.label))}
            </Text>
            <Text dimColor>
              {'  '}
              {item.description}
            </Text>
          </Text>
        );
      })}
      {suggestions.length > visible.length ? (
        <Text dimColor>
          {'  '}
          {selected + 1}/{suggestions.length}
        </Text>
      ) : null}
    </Box>
  );
}

function buildHelpText(): string {
  const labels = SLASH_COMMANDS.map(
    (item) => `/${item.name}${item.argument ? ` ${item.argument}` : ''}`,
  );
  // 한글은 두 칸을 차지하므로 글자 수가 아니라 화면 폭으로 맞춘다.
  const width = Math.max(...labels.map(textWidth));
  const commands = SLASH_COMMANDS.map(
    (item, index) =>
      `  ${labels[index]}${' '.repeat(width - textWidth(labels[index]) + 2)}${item.description}`,
  );
  return [
    '명령어',
    ...commands,
    '',
    '키',
    '  Enter 전송, Shift+Enter 줄바꿈(안 되면 Ctrl+J), ↑↓ 이전 입력',
    '  Esc 답변 중단, Ctrl+C 두 번 종료',
    '  승인할 때 y 적용, n 거부, a 이 세션의 같은 종류는 모두 자동 적용(/clear로 해제)',
    '',
    `지침: ~/.codiq/${INSTRUCTIONS_FILE}, 프로젝트(git 최상위부터 현재 폴더까지)의 ${INSTRUCTIONS_FILE}`,
    '  /init으로 현재 폴더에 만들 수 있습니다',
  ].join('\n');
}

/** 승인을 요청한 명령. */
function CommandBlock({ command, width }: { command: string; width: number }) {
  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      marginLeft={ASSISTANT_LABEL.length}
      width={Math.max(width - ASSISTANT_LABEL.length, 20)}
    >
      <Text bold color="yellow">
        명령 실행
      </Text>
      <Text>$ {command}</Text>
    </Box>
  );
}

/** 명령 결과. 화면에는 마지막 몇 줄만 보여주고, 전체 출력은 모델에 전달한다. */
function CommandResultBlock({ result }: { result: CommandResult }) {
  const lines = result.output
    .trimEnd()
    .split('\n')
    .filter((line, index, all) => line || index < all.length - 1);
  const shown = lines.slice(-COMMAND_OUTPUT_LINES);
  const hidden = lines.length - shown.length;
  const seconds = (result.durationMs / 1000).toFixed(1);
  const ok = result.exitCode === 0 && !result.timedOut;
  const status = result.timedOut
    ? '시간 초과로 종료'
    : result.exitCode === null
      ? '신호로 종료'
      : `종료 코드 ${result.exitCode}`;

  return (
    <Box flexDirection="column" marginLeft={ASSISTANT_LABEL.length}>
      {hidden > 0 ? <Text dimColor> ... 앞의 {hidden}줄 생략</Text> : null}
      {result.output.trim()
        ? shown.map((line, index) => (
            <Text key={index} dimColor wrap="truncate-end">
              {'  '}
              {line}
            </Text>
          ))
        : null}
      <Text color={ok ? 'green' : 'red'}>
        {ok ? '✔' : '✘'} {status} ({seconds}초)
      </Text>
    </Box>
  );
}

/** 모델의 설명과 별개로, 실제로 바뀐 파일 목록을 답변 아래에 붙인다. */
function formatChanges(changes: FileChange[]): string {
  const created = new Set(changes.filter((c) => c.type === 'create').map((c) => c.path));
  const updated = new Set(
    changes.filter((c) => c.type === 'update' && !created.has(c.path)).map((c) => c.path),
  );
  const lines: string[] = [];
  if (created.size > 0) lines.push(`생성한 파일: ${[...created].join(', ')}`);
  if (updated.size > 0) lines.push(`수정한 파일: ${[...updated].join(', ')}`);
  return lines.length > 0 ? `\n\n${lines.join('\n')}` : '';
}

function DisplayRow({ line }: { line: DisplayLine }) {
  const used =
    textWidth(line.prefix) + line.spans.reduce((sum, span) => sum + textWidth(span.text), 0);
  const padding = line.background ? ' '.repeat(Math.max(line.background.width - used, 0)) : '';
  return (
    <Text backgroundColor={line.background?.color}>
      <Text color={getRoleColor(line.role)}>{line.prefix}</Text>
      {line.spans.map((span, index) => (
        <Text
          key={index}
          bold={span.bold}
          italic={span.italic}
          underline={span.underline}
          strikethrough={span.strikethrough}
          dimColor={span.dim}
          color={span.color}
        >
          {span.text}
        </Text>
      ))}
      {padding}
    </Text>
  );
}

/** 답변은 마크다운으로 그린다. 이어지는 부분은 "●" 대신 같은 폭만큼 들여쓴다. */
function replyLines(text: string, width: number, isFirst: boolean): DisplayLine[] {
  const indent = ' '.repeat(ASSISTANT_LABEL.length);
  const rows = renderMarkdown(text, Math.max(width - textWidth(ASSISTANT_LABEL), 8));
  return rows.map((spans, index) => ({
    role: 'assistant',
    prefix: index === 0 && isFirst ? ASSISTANT_LABEL : indent,
    spans,
  }));
}

/** 사용자 입력은 서식 없이, 회색 배경에 흰 글씨로 보여준다. */
function userLines(text: string, width: number): DisplayLine[] {
  const rows = renderPlain(text, Math.max(width - textWidth(USER_LABEL), 8));
  return rows.map((spans, index) => ({
    role: 'user',
    prefix: index === 0 ? USER_LABEL : ' '.repeat(USER_LABEL.length),
    spans: spans.map((span) => ({ ...span, color: 'whiteBright' })),
    background: { color: USER_BACKGROUND, width },
  }));
}

function getRoleColor(role: ChatRole): string {
  switch (role) {
    case 'user':
      return 'whiteBright';
    case 'assistant':
      return 'green';
    default:
      return 'cyan';
  }
}

/** 화면에 나눠 출력한 답변을 저장용으로 하나로 합친다. */
function joinAnswer(streamed: string, ending: string): string {
  return [streamed.trim(), ending.trim()].filter(Boolean).join('\n');
}

/** 자동 승인 중인 종류를 상태줄에 붙일 문구로 만든다. */
function formatAutoApprove(auto: { file: boolean; command: boolean }): string {
  const kinds = [auto.file ? '파일' : '', auto.command ? '명령' : ''].filter(Boolean);
  return kinds.length > 0 ? ` | 자동 승인: ${kinds.join('·')}` : '';
}
