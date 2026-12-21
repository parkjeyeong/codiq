import { useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import { runAgent } from "../lib/agent.js";
import { resolveEndpoint } from "../lib/endpoint.js";
import type { CommandResult } from "../lib/command.js";
import type { ContextUsage } from "../lib/context.js";
import { INSTRUCTIONS_FILE, loadInstructions } from "../lib/instructions.js";
import { fetchModels } from "../lib/setup.js";
import type { DiffLine } from "../lib/diff.js";
import type { ChangeRequest, FileChange, FileChangeRequest } from "../lib/tools.js";
import { checkForUpdate, type UpdateInfo } from "../lib/update.js";
import type { ChatMessage, ChatRole, CliOptions } from "../types.js";
import { VERSION } from "../version.js";
import {
  getSuggestions,
  looksLikeCommand,
  parseCommand,
  SLASH_COMMANDS,
  type Suggestion,
} from "./commands.js";
import { InputBox, pushHistory, type InterceptKey } from "./InputBox.js";
import { renderMarkdown, renderPlain, textWidth, type Span } from "./markdown.js";
import {
  createSplitState,
  describePending,
  takeCompleteLines,
  type SplitState,
} from "./stream-split.js";

const HELP_TEXT = "Enter 전송 | ↑↓ 이전 입력 | Esc 중단 | / 명령어";
const MENU_HELP = "↑↓ 선택 | Tab 완성 | Enter 실행 | Esc 취소";
/** 명령 목록에 한 번에 보여줄 항목 수 */
const MENU_SIZE = 6;
const INIT_PROMPT = `이 프로젝트를 분석해서 작업 디렉터리에 ${INSTRUCTIONS_FILE} 파일을 만들어 주세요. 이 파일은 앞으로 codiq가 매 질문마다 읽는 프로젝트 지침입니다. 먼저 프로젝트 구조와 설정 파일(package.json 등), README를 확인한 뒤, 다음 내용을 짧고 구체적으로 정리하세요: 프로젝트가 하는 일, 주요 폴더와 파일의 역할, 빌드·테스트·실행 명령, 코드 스타일과 지켜야 할 규칙. 확인하지 못한 내용은 지어내지 마세요. 파일은 한국어로 작성하세요. 이미 ${INSTRUCTIONS_FILE}가 있으면 내용을 읽고, 사용자가 쓴 규칙은 그대로 두고 빠진 정보만 보완하세요.`;
/** 이 시간 안에 Ctrl+C를 한 번 더 누르면 종료한다. */
const EXIT_CONFIRM_MS = 1000;
const EXIT_HINT = "Ctrl+C를 한 번 더 누르면 종료합니다.";
const FILE_APPROVAL_HELP = "y 적용 | n 거부 | a 이번 요청의 파일 변경은 모두 적용 | Esc 중단";
const COMMAND_APPROVAL_HELP = "y 실행 | n 거부 | a 이번 요청의 명령은 모두 실행 | Esc 중단";
/** 명령 결과에서 화면에 보여줄 마지막 줄 수. 전체 출력은 모델에 전달된다. */
const COMMAND_OUTPUT_LINES = 12;
const VERSION_LABEL = `v${VERSION}`;
const FLUSH_INTERVAL_MS = 30;
const MAX_DIFF_LINES = 200;
const INPUT_PLACEHOLDER = "메시지를 입력하세요";
const ASSISTANT_LABEL = "Codiq: ";
const LOGO_LINES = [
  " ██████╗ ██████╗ ██████╗ ██╗ ██████╗",
  "██╔════╝██╔═══██╗██╔══██╗██║██╔═══██╗",
  "██║     ██║   ██║██║  ██║██║██║   ██║",
  "██║     ██║   ██║██║  ██║██║██║▄▄ ██║",
  "╚██████╗╚██████╔╝██████╔╝██║╚██████╔╝",
  " ╚═════╝ ╚═════╝ ╚═════╝ ╚═╝ ╚══▀▀═╝",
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
  | { kind: "header" }
  | { kind: "update"; update: UpdateInfo }
  | { kind: "user"; text: string }
  | { kind: "reply"; text: string; isFirst: boolean }
  | { kind: "notice"; text: string }
  | { kind: "diff"; request: FileChangeRequest }
  | { kind: "command"; command: string }
  | { kind: "commandResult"; result: CommandResult }
  | { kind: "decision"; text: string; color: string };
type StaticItem = StaticContent & { id: number };

interface DisplayLine {
  role: ChatRole;
  prefix: string;
  spans: Span[];
}

export function App({ apiKey, options }: AppProps) {
  const { exit } = useApp();
  const [messageCount, setMessageCount] = useState(0);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const historyRef = useRef(history);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("Ready");
  const [isStreaming, setIsStreaming] = useState(false);
  const [columns, setColumns] = useState(process.stdout.columns ?? 80);
  const [rows, setRows] = useState(process.stdout.rows ?? 24);
  /** 아직 출력하지 않은, 작성 중인 답변의 마지막 부분 */
  const [pendingText, setPendingText] = useState("");
  const flushTimerRef = useRef<NodeJS.Timeout | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  /** 이번 요청에서 받은 답변 전체와, 그중 이미 출력한 길이 */
  const streamedRef = useRef("");
  const committedRef = useRef(0);
  const hasRepliedRef = useRef(false);
  const splitRef = useRef<SplitState>(createSplitState());
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const approvalRef = useRef<PendingApproval | null>(null);
  /** a를 누르면 이번 요청에서 같은 종류의 승인을 더 묻지 않는다. 파일 변경과 명령은 따로 정한다. */
  const autoApproveRef = useRef({ file: false, command: false });
  const [inputHistory, setInputHistory] = useState<string[]>([]);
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
  const [staticItems, setStaticItems] = useState<StaticItem[]>([{ id: 0, kind: "header" }]);
  const [staticKey, setStaticKey] = useState(0);
  const nextStaticId = useRef(1);
  const updateRef = useRef<UpdateInfo | null>(null);

  const appendStatic = (item: StaticContent) => {
    const next: StaticItem = { ...item, id: nextStaticId.current++ };
    setStaticItems((previous) => [...previous, next]);
  };

  /** 답변의 한 부분을 출력한다. 처음 그려지는 줄에만 "Codiq:"를 붙인다. */
  const appendReply = (text: string) => {
    if (renderMarkdown(text, 80).length === 0) return;
    appendStatic({ kind: "reply", text, isFirst: !hasRepliedRef.current });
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

  // 지침 파일이 있으면 적용 중이라고 알린다. 내용은 질문할 때마다 다시 읽는다.
  useEffect(() => {
    void loadInstructions(process.cwd()).then((sources) => {
      if (sources.length === 0) return;
      const labels = sources
        .map((source) => `${source.label}${source.truncated ? "(앞부분만)" : ""}`)
        .join(", ");
      appendStatic({ kind: "notice", text: `지침 적용: ${labels}` });
    });
  }, []);

  // 화면을 막지 않도록 백그라운드에서 확인하고, 종료하면 요청을 끊는다.
  useEffect(() => {
    const controller = new AbortController();
    void checkForUpdate(controller.signal).then((update) => {
      if (!update) return;
      updateRef.current = update;
      appendStatic({ kind: "update", update });
    });
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const handleResize = () => {
      setColumns(process.stdout.columns ?? 80);
      setRows(process.stdout.rows ?? 24);
    };
    process.stdout.on("resize", handleResize);
    return () => {
      process.stdout.off("resize", handleResize);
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
      appendStatic({ kind: "decision", text: "■ 중단했습니다", color: "yellow" });
      pending.resolve(false);
    }
  };

  const decide = (approved: boolean, approveAll = false) => {
    const pending = approvalRef.current;
    if (!pending) return;
    const isCommand = pending.request.type === "command";
    if (approveAll) autoApproveRef.current[isCommand ? "command" : "file"] = true;
    approvalRef.current = null;
    setApproval(null);
    setStatus(approved ? (isCommand ? "Running..." : "Applying...") : "Rejected");
    const verb = isCommand ? "실행" : "적용";
    appendStatic(
      approved
        ? {
            kind: "decision",
            text: approveAll
              ? `✔ ${verb} (이번 요청의 나머지 ${isCommand ? "명령" : "파일 변경"}도 ${verb})`
              : `✔ ${verb}`,
            color: "green",
          }
        : { kind: "decision", text: "✘ 거부", color: "red" },
    );
    pending.resolve(approved);
  };

  /** 변경 내용은 기록으로 남기고, 다시 그리는 부분에는 묻는 줄만 둔다. */
  const requestApproval = (request: ChangeRequest) => {
    cancelFlush();
    flushTokens(true);
    // 승인 뒤 이어지는 답변이 이전 코드 블록 안으로 이어지지 않도록 새로 시작한다.
    splitRef.current = { ...createSplitState(), started: splitRef.current.started };
    const isCommand = request.type === "command";
    appendStatic(
      isCommand ? { kind: "command", command: request.command } : { kind: "diff", request },
    );
    if (autoApproveRef.current[isCommand ? "command" : "file"]) {
      appendStatic({
        kind: "decision",
        text: `✔ ${isCommand ? "실행" : "적용"} (자동)`,
        color: "green",
      });
      return Promise.resolve(true);
    }
    return new Promise<boolean>((resolve) => {
      const pending = { request, resolve };
      approvalRef.current = pending;
      setApproval(pending);
      setStatus("승인 대기 중");
    });
  };

  useInput((char, key) => {
    if (key.ctrl && char === "c") {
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
      else if (answer === "y" || answer === "ㅛ") decide(true);
      else if (answer === "n" || answer === "ㅜ") decide(false);
      else if (answer === "a" || answer === "ㅁ") decide(true, true);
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
    process.stdout.write("\x1b[2J\x1b[H");
    const update = updateRef.current;
    setStaticItems([
      { id: nextStaticId.current++, kind: "header" },
      ...(update ? [{ id: nextStaticId.current++, kind: "update" as const, update }] : []),
    ]);
    setStaticKey((key) => key + 1);
    setMessageCount(0);
    setPendingText("");
    setHistory([]);
    setUsage(null);
    setStatus("Cleared");
  };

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
    : getSuggestions(input, { models, currentModel: model });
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
      case "up":
        setMenuIndex((selectedIndex - 1 + suggestions.length) % suggestions.length);
        return true;
      case "down":
        setMenuIndex((selectedIndex + 1) % suggestions.length);
        return true;
      case "tab":
        setInput(selected.completion);
        return true;
      case "enter":
        void handleSubmit(selected.value);
        return true;
      case "escape":
        setInput("");
        return true;
    }
  };

  const showNotice = (text: string) => appendStatic({ kind: "notice", text });

  /** /로 시작하는 명령을 실행한다. 명령으로 처리했으면 true. */
  const runCommand = (value: string): boolean => {
    const parsed = parseCommand(value);
    if (!parsed) {
      if (!looksLikeCommand(value)) return false;
      setInput("");
      showNotice(`알 수 없는 명령입니다: ${value.trim()}. /help로 명령 목록을 확인하세요.`);
      return true;
    }

    setInput("");
    setInputHistory((previous) => pushHistory(previous, value.trim()));
    const { command, args } = parsed;
    switch (command.name) {
      case "clear":
        clearConversation();
        return true;
      case "exit":
        exit();
        return true;
      case "help":
        appendStatic({ kind: "user", text: value.trim() });
        showNotice(buildHelpText());
        return true;
      case "model":
        appendStatic({ kind: "user", text: value.trim() });
        changeModel(args);
        return true;
      case "init":
        void submitMessage(value.trim(), INIT_PROMPT);
        return true;
      default:
        return false;
    }
  };

  const changeModel = (name: string) => {
    const host = new URL(resolveEndpoint(options.baseUrl).url).host;
    if (!name) {
      const list = models.length > 0 ? `\n사용 가능한 모델: ${models.join(", ")}` : "";
      showNotice(`현재 모델: ${model} @ ${host}${list}\n바꾸려면 /model <모델 이름>을 입력하세요.`);
      return;
    }
    if (name === model) {
      showNotice(`이미 ${model} 모델을 사용 중입니다.`);
      return;
    }
    const unknown = models.length > 0 && !models.includes(name);
    setModel(name);
    setUsage(null);
    showNotice(
      `모델을 ${name}(으)로 바꿨습니다. 이번 실행에만 적용되며, 계속 쓰려면 \`codiq config --model ${name}\`으로 저장하세요.${
        unknown
          ? `\n서버의 모델 목록에 없는 이름입니다. 요청이 실패하면 /model로 목록을 확인하세요.`
          : ""
      }`,
    );
  };

  /** 남은 답변을 모두 출력하고, 마지막 문구(파일 목록, 오류 등)를 덧붙여 답변을 마친다. */
  const finishReply = (ending: string) => {
    cancelFlush();
    flushTokens(true);
    const tail = ending.trim();
    if (tail) appendReply(hasRepliedRef.current ? `\n${tail}` : tail);
    else if (!hasRepliedRef.current) appendReply("(답변이 비어 있습니다.)");
    setPendingText("");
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

    setInput("");
    setIsStreaming(true);
    setStatus("Streaming...");
    setPendingText("");
    streamedRef.current = "";
    committedRef.current = 0;
    hasRepliedRef.current = false;
    splitRef.current = createSplitState();
    autoApproveRef.current = { file: false, command: false };
    setInputHistory((previous) => pushHistory(previous, text));
    appendStatic({ kind: "user", text });
    setMessageCount((count) => count + 1);

    const changes: FileChange[] = [];
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const { answer, history: nextHistory } = await runAgent(
        prompt,
        {
          apiKey,
          model,
          baseUrl: options.baseUrl,
          system: options.system,
          contextSize: options.contextSize,
          signal: controller.signal,
          onStatus: setStatus,
          onFileChange: (change) => {
            changes.push(change);
          },
          onCommandResult: (result) => {
            appendStatic({ kind: "commandResult", result });
          },
          onUsage: setUsage,
          onApprove: requestApproval,
          onToken: (token) => {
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
      finishReply(`${isStreamedAnswer ? "" : answer}${formatChanges(changes)}`);
      // 읽은 파일 같은 도구 결과까지 남겨, 이어지는 질문에서 다시 읽지 않게 한다.
      setHistory(nextHistory);
      setStatus("Ready");
    } catch (error) {
      if (controller.signal.aborted) {
        // 중단한 답변도 화면과 대화 기록에 남겨, 이어서 질문할 때 맥락이 끊기지 않게 한다.
        const partial = streamedRef.current.trim();
        const note = "(사용자가 답변을 중단했습니다.)";
        finishReply(`_(중단됨)_${formatChanges(changes)}`);
        setHistory([
          ...historyRef.current,
          { role: "user", content: prompt },
          { role: "assistant", content: partial ? `${partial}\n\n${note}` : note },
        ]);
        setStatus("Stopped");
      } else {
        const message = error instanceof Error ? error.message : String(error);
        finishReply(`요청 실패: ${message}${formatChanges(changes)}`);
        setStatus("Error");
      }
    } finally {
      cancelFlush();
      approvalRef.current = null;
      setApproval(null);
      setIsStreaming(false);
    }
  };

  const contentWidth = Math.max(columns - 4, 20);
  const pending = describePending(pendingText, splitRef.current);
  const pendingSource =
    "tableRows" in pending ? `_(표를 받는 중... ${pending.tableRows}행)_` : pending.markdown;
  const pendingLines = isStreaming
    ? replyLines(
        pendingSource || (hasRepliedRef.current ? "" : "..."),
        contentWidth,
        !hasRepliedRef.current,
      )
    : [];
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
        {(item) => <StaticBlock key={item.id} item={item} width={contentWidth} />}
      </Static>

      {isEmpty ? <Text color="green">Codiq: 질문을 입력하세요.</Text> : null}
      {hiddenPendingLines > 0 ? (
        <Text dimColor>... 위 {hiddenPendingLines}줄은 줄이 끝나면 함께 표시됩니다.</Text>
      ) : null}
      {visiblePendingLines.map((line, index) => (
        <DisplayRow key={index} line={line} />
      ))}
      {approval ? (
        <Text bold color="yellow">
          {approval.request.type === "command"
            ? "이 명령을 실행할까요? (y/n/a)"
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
          borderColor={approval ? "gray" : "green"}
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
                ? approval.request.type === "command"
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

function StaticBlock({ item, width }: { item: StaticItem; width: number }) {
  switch (item.kind) {
    case "header":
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
    case "update":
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
    case "user":
      return <Lines lines={userLines(item.text, width)} />;
    case "reply":
      return <Lines lines={replyLines(item.text, width, item.isFirst)} />;
    case "notice":
      return (
        <Box marginBottom={1}>
          <Text dimColor>{item.text}</Text>
        </Box>
      );
    case "diff":
      return <DiffBlock request={item.request} width={width} />;
    case "command":
      return <CommandBlock command={item.command} width={width} />;
    case "commandResult":
      return <CommandResultBlock result={item.result} />;
    case "decision":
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
  const text = `ctx ${usage.estimated ? "~" : ""}${formatTokens(usage.used)}/${formatTokens(usage.limit)} (${Math.round(ratio * 100)}%) | `;
  return ratio >= 0.8 ? <Text color="yellow">{text}</Text> : <Text>{text}</Text>;
}

function formatTokens(tokens: number): string {
  // 컨텍스트 크기는 보통 2의 거듭제곱(32768 = 32K)이므로 1024 단위로 표시한다.
  if (tokens < 1024) return String(tokens);
  const kilo = tokens / 1024;
  return `${kilo < 10 ? kilo.toFixed(1).replace(/\.0$/, "") : Math.round(kilo)}K`;
}

const DIFF_STYLES: Record<DiffLine["kind"], { mark: string; color?: string }> = {
  add: { mark: "+", color: "green" },
  remove: { mark: "-", color: "red" },
  context: { mark: " " },
};

/** 승인을 요청한 파일 변경. 대화 기록으로 남도록 한 번만 출력한다. */
function DiffBlock({ request, width }: { request: FileChangeRequest; width: number }) {
  const { diff } = request;
  const shown = diff.lines.slice(0, MAX_DIFF_LINES);
  const hidden = diff.lines.length - shown.length;
  const numberWidth = String(Math.max(...diff.lines.map((line) => line.line), 1)).length;
  const action = request.type === "create" ? "새 파일" : "파일 수정";

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor="yellow"
      paddingX={1}
      marginLeft={ASSISTANT_LABEL.length}
      width={Math.max(width - ASSISTANT_LABEL.length, 20)}
    >
      <Text>
        <Text bold color="yellow">
          {action}: {request.path}
        </Text>
        <Text color="green"> +{diff.added}</Text>
        <Text color="red"> -{diff.removed}</Text>
      </Text>
      {shown.map((line, index) => {
        const style = DIFF_STYLES[line.kind];
        return (
          <Text
            key={index}
            color={style.color}
            dimColor={line.kind === "context"}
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
            <Text color={isSelected ? "cyan" : undefined} bold={isSelected}>
              {isSelected ? "❯ " : "  "}
              {item.label}
              {" ".repeat(labelWidth - textWidth(item.label))}
            </Text>
            <Text dimColor>
              {"  "}
              {item.description}
            </Text>
          </Text>
        );
      })}
      {suggestions.length > visible.length ? (
        <Text dimColor>
          {"  "}
          {selected + 1}/{suggestions.length}
        </Text>
      ) : null}
    </Box>
  );
}

function buildHelpText(): string {
  const labels = SLASH_COMMANDS.map(
    (item) => `/${item.name}${item.argument ? ` ${item.argument}` : ""}`,
  );
  // 한글은 두 칸을 차지하므로 글자 수가 아니라 화면 폭으로 맞춘다.
  const width = Math.max(...labels.map(textWidth));
  const commands = SLASH_COMMANDS.map(
    (item, index) =>
      `  ${labels[index]}${" ".repeat(width - textWidth(labels[index]) + 2)}${item.description}`,
  );
  return [
    "명령어",
    ...commands,
    "",
    "키",
    "  Enter 전송, Shift+Enter 줄바꿈(안 되면 Ctrl+J), ↑↓ 이전 입력",
    "  Esc 답변 중단, Ctrl+C 두 번 종료",
    "  승인할 때 y 적용, n 거부, a 이번 요청의 같은 종류는 모두 적용",
    "",
    `지침: ./${INSTRUCTIONS_FILE}, ~/.codiq/${INSTRUCTIONS_FILE} (/init으로 만들 수 있습니다)`,
  ].join("\n");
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
    .split("\n")
    .filter((line, index, all) => line || index < all.length - 1);
  const shown = lines.slice(-COMMAND_OUTPUT_LINES);
  const hidden = lines.length - shown.length;
  const seconds = (result.durationMs / 1000).toFixed(1);
  const ok = result.exitCode === 0 && !result.timedOut;
  const status = result.timedOut
    ? "시간 초과로 종료"
    : result.exitCode === null
      ? "신호로 종료"
      : `종료 코드 ${result.exitCode}`;

  return (
    <Box flexDirection="column" marginLeft={ASSISTANT_LABEL.length}>
      {hidden > 0 ? <Text dimColor> ... 앞의 {hidden}줄 생략</Text> : null}
      {result.output.trim()
        ? shown.map((line, index) => (
            <Text key={index} dimColor wrap="truncate-end">
              {"  "}
              {line}
            </Text>
          ))
        : null}
      <Text color={ok ? "green" : "red"}>
        {ok ? "✔" : "✘"} {status} ({seconds}초)
      </Text>
    </Box>
  );
}

/** 모델의 설명과 별개로, 실제로 바뀐 파일 목록을 답변 아래에 붙인다. */
function formatChanges(changes: FileChange[]): string {
  const created = new Set(changes.filter((c) => c.type === "create").map((c) => c.path));
  const updated = new Set(
    changes.filter((c) => c.type === "update" && !created.has(c.path)).map((c) => c.path),
  );
  const lines: string[] = [];
  if (created.size > 0) lines.push(`생성한 파일: ${[...created].join(", ")}`);
  if (updated.size > 0) lines.push(`수정한 파일: ${[...updated].join(", ")}`);
  return lines.length > 0 ? `\n\n${lines.join("\n")}` : "";
}

function DisplayRow({ line }: { line: DisplayLine }) {
  return (
    <Text>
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
    </Text>
  );
}

/** 답변은 마크다운으로 그린다. 이어지는 부분은 "Codiq:" 대신 같은 폭만큼 들여쓴다. */
function replyLines(text: string, width: number, isFirst: boolean): DisplayLine[] {
  const indent = " ".repeat(ASSISTANT_LABEL.length);
  const rows = renderMarkdown(text, Math.max(width - textWidth(ASSISTANT_LABEL), 8));
  return rows.map((spans, index) => ({
    role: "assistant",
    prefix: index === 0 && isFirst ? ASSISTANT_LABEL : indent,
    spans,
  }));
}

/** 사용자 입력은 서식 없이 그대로 보여준다. */
function userLines(text: string, width: number): DisplayLine[] {
  const label = `${getRoleLabel("user")}: `;
  const rows = renderPlain(text, Math.max(width - textWidth(label), 8));
  return rows.map((spans, index) => ({
    role: "user",
    prefix: index === 0 ? label : " ".repeat(label.length),
    spans,
  }));
}

function getRoleLabel(role: ChatRole): string {
  switch (role) {
    case "user":
      return "You";
    case "assistant":
      return "Codiq";
    default:
      return "System";
  }
}

function getRoleColor(role: ChatRole): string {
  switch (role) {
    case "user":
      return "yellow";
    case "assistant":
      return "green";
    default:
      return "cyan";
  }
}
