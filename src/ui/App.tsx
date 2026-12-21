import { useEffect, useRef, useState } from "react";
import { Box, Static, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { runAgent } from "../lib/agent.js";
import { resolveEndpoint } from "../lib/endpoint.js";
import type { ContextUsage } from "../lib/context.js";
import type { DiffLine } from "../lib/diff.js";
import type { ChangeRequest, FileChange } from "../lib/tools.js";
import { checkForUpdate, type UpdateInfo } from "../lib/update.js";
import type { ChatMessage, ChatRole, CliOptions } from "../types.js";
import { VERSION } from "../version.js";
import { renderMarkdown, renderPlain, textWidth, type Span } from "./markdown.js";
import {
  createSplitState,
  describePending,
  takeCompleteLines,
  type SplitState,
} from "./stream-split.js";

const HELP_TEXT = "Enter 전송 | Esc 답변 중단 | Ctrl+C 종료 | Ctrl+L 초기화";
const APPROVAL_HELP = "y 적용 | n 거부 | a 이번 요청은 모두 적용 | Esc 답변 중단";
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
  | { kind: "diff"; request: ChangeRequest }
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
  const autoApproveRef = useRef(false);
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [staticItems, setStaticItems] = useState<StaticItem[]>([{ id: 0, kind: "header" }]);
  const [staticKey, setStaticKey] = useState(0);
  const nextStaticId = useRef(1);
  const updateRef = useRef<UpdateInfo | null>(null);
  // 입력창은 Ctrl+L의 "l"도 글자로 받는다. 같은 키 입력에서 생긴 변경을 무시하기 위한 표시.
  const ignoreInputChangeRef = useRef(false);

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
    if (approveAll) autoApproveRef.current = true;
    approvalRef.current = null;
    setApproval(null);
    setStatus(approved ? "Applying..." : "Rejected");
    appendStatic(
      approved
        ? {
            kind: "decision",
            text: approveAll ? "✔ 적용 (이번 요청의 나머지 변경도 적용)" : "✔ 적용",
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
    appendStatic({ kind: "diff", request });
    if (autoApproveRef.current) {
      appendStatic({ kind: "decision", text: "✔ 적용 (자동)", color: "green" });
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
      exit();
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

    if (key.ctrl && char === "l" && !isStreaming) {
      // 이미 출력한 내용은 지울 수 없으므로 화면을 비우고 로고부터 다시 출력한다.
      process.stdout.write("\x1b[2J\x1b[H");
      const update = updateRef.current;
      setStaticItems([
        { id: nextStaticId.current++, kind: "header" },
        ...(update ? [{ id: nextStaticId.current++, kind: "update" as const, update }] : []),
      ]);
      setStaticKey((key) => key + 1);
      setMessageCount(0);
      // 입력창이 먼저 처리했든 나중에 처리하든 "l"이 남지 않게 한다.
      setInput("");
      ignoreInputChangeRef.current = true;
      setImmediate(() => {
        ignoreInputChangeRef.current = false;
      });
      setPendingText("");
      setHistory([]);
      setUsage(null);
      setStatus("Cleared");
    }
  });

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
    const userText = value.trim();
    if (!userText || isStreaming) return;

    setInput("");
    setIsStreaming(true);
    setStatus("Streaming...");
    setPendingText("");
    streamedRef.current = "";
    committedRef.current = 0;
    hasRepliedRef.current = false;
    splitRef.current = createSplitState();
    autoApproveRef.current = false;
    appendStatic({ kind: "user", text: userText });
    setMessageCount((count) => count + 1);

    const changes: FileChange[] = [];
    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const answer = await runAgent(
        userText,
        {
          apiKey,
          model: options.model,
          baseUrl: options.baseUrl,
          system: options.system,
          contextSize: options.contextSize,
          signal: controller.signal,
          onStatus: setStatus,
          onFileChange: (change) => {
            changes.push(change);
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
      setHistory([
        ...historyRef.current,
        { role: "user", content: userText },
        { role: "assistant", content: answer },
      ]);
      setStatus("Ready");
    } catch (error) {
      if (controller.signal.aborted) {
        // 중단한 답변도 화면과 대화 기록에 남겨, 이어서 질문할 때 맥락이 끊기지 않게 한다.
        const partial = streamedRef.current.trim();
        const note = "(사용자가 답변을 중단했습니다.)";
        finishReply(`_(중단됨)_${formatChanges(changes)}`);
        setHistory([
          ...historyRef.current,
          { role: "user", content: userText },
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
          {approval.request.path} 변경을 적용할까요? (y/n/a)
        </Text>
      ) : null}

      <Box flexDirection="column" minHeight={4}>
        <Box borderStyle="round" borderColor={approval ? "gray" : "green"}>
          <Text color="green">{"> "}</Text>
          <TextInput
            value={input}
            onChange={(value) => {
              if (!isStreaming && !ignoreInputChangeRef.current) setInput(value);
            }}
            onSubmit={(value) => {
              void handleSubmit(value);
            }}
            placeholder={INPUT_PLACEHOLDER}
            focus={!isStreaming}
            showCursor={!isStreaming}
          />
        </Box>
        {/* 줄이 넘어가면 다시 그리는 높이가 바뀌므로, 좁은 화면에서는 왼쪽을 잘라 한 줄로 유지한다. */}
        <Box minHeight={1}>
          <Box flexGrow={1} flexShrink={1}>
            <Text dimColor wrap="truncate-end">
              {options.model} @ {new URL(resolveEndpoint(options.baseUrl).url).host} | {status}
            </Text>
          </Box>
          <Box flexShrink={0} marginLeft={1}>
            <Text dimColor>
              {usage ? <UsageLabel usage={usage} /> : null}messages={messageCount}
            </Text>
          </Box>
        </Box>
        <Box minHeight={1}>
          <Text dimColor>{approval ? APPROVAL_HELP : HELP_TEXT}</Text>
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
    case "diff":
      return <DiffBlock request={item.request} width={width} />;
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
function DiffBlock({ request, width }: { request: ChangeRequest; width: number }) {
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
