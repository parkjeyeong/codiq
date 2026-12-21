import { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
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

const HELP_TEXT = "Enter 전송 | Esc 답변 중단 | Ctrl+C 종료 | Ctrl+L 초기화";
const APPROVAL_HELP = "y 적용 | n 거부 | a 이번 요청은 모두 적용 | Esc 답변 중단";
const VERSION_LABEL = `v${VERSION}`;
const FLUSH_INTERVAL_MS = 30;
const INPUT_PLACEHOLDER = "메시지를 입력하세요";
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

interface DisplayLine {
  role: ChatRole;
  prefix: string;
  spans: Span[];
}

export function App({ apiKey, options }: AppProps) {
  const { exit } = useApp();
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [history, setHistory] = useState<ChatMessage[]>([]);
  const historyRef = useRef(history);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("Ready");
  const [isStreaming, setIsStreaming] = useState(false);
  const [columns, setColumns] = useState(process.stdout.columns ?? 80);
  const [pendingUserText, setPendingUserText] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const tokenBufferRef = useRef("");
  const flushTimerRef = useRef<NodeJS.Timeout | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const streamedRef = useRef("");
  const [approval, setApproval] = useState<PendingApproval | null>(null);
  const approvalRef = useRef<PendingApproval | null>(null);
  const autoApproveRef = useRef(false);
  const [usage, setUsage] = useState<ContextUsage | null>(null);
  const [update, setUpdate] = useState<UpdateInfo | null>(null);

  useEffect(() => {
    historyRef.current = history;
  }, [history]);

  // 화면을 막지 않도록 백그라운드에서 확인하고, 종료하면 요청을 끊는다.
  useEffect(() => {
    const controller = new AbortController();
    void checkForUpdate(controller.signal).then(setUpdate);
    return () => controller.abort();
  }, []);

  useEffect(() => {
    const handleResize = () => {
      setColumns(process.stdout.columns ?? 80);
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
      if (flushTimerRef.current) clearTimeout(flushTimerRef.current);
    },
    [],
  );

  /** 진행 중인 요청을 멈춘다. 승인 대기 중이면 거부로 처리한 뒤 중단한다. */
  const stop = () => {
    abortRef.current?.abort();
    const pending = approvalRef.current;
    approvalRef.current = null;
    setApproval(null);
    pending?.resolve(false);
  };

  const decide = (approved: boolean, approveAll = false) => {
    const pending = approvalRef.current;
    if (!pending) return;
    if (approveAll) autoApproveRef.current = true;
    approvalRef.current = null;
    setApproval(null);
    setStatus(approved ? "Applying..." : "Rejected");
    pending.resolve(approved);
  };

  const requestApproval = (request: ChangeRequest) => {
    if (autoApproveRef.current) return Promise.resolve(true);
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
      setMessages([]);
      setPendingUserText("");
      setStreamingText("");
      setHistory([]);
      setUsage(null);
      setStatus("Cleared");
      return;
    }
  });

  const handleSubmit = async (value: string) => {
    const userText = value.trim();
    if (!userText || isStreaming) return;

    setInput("");
    setIsStreaming(true);
    setStatus("Streaming...");
    setPendingUserText(userText);
    setStreamingText("");
    tokenBufferRef.current = "";
    streamedRef.current = "";
    autoApproveRef.current = false;
    setMessages((previous) => [...previous, { role: "user", content: userText }]);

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
          onStatus: (nextStatus) => {
            setStatus(nextStatus);
          },
          onFileChange: (change) => {
            changes.push(change);
          },
          onUsage: setUsage,
          onApprove: requestApproval,
          onToken: (token) => {
            streamedRef.current += token;
            tokenBufferRef.current += token;
            scheduleFlush();
          },
        },
        historyRef.current,
        process.cwd(),
      );

      flushTokens();
      setMessages((previous) => [
        ...previous,
        { role: "assistant", content: answer.trim() + formatChanges(changes) },
      ]);
      setHistory([
        ...historyRef.current,
        { role: "user", content: userText },
        { role: "assistant", content: answer },
      ]);
      setPendingUserText("");
      setStreamingText("");
      setStatus("Ready");
    } catch (error) {
      if (controller.signal.aborted) {
        // 중단한 답변도 화면과 대화 기록에 남겨, 이어서 질문할 때 맥락이 끊기지 않게 한다.
        const partial = streamedRef.current.trim();
        const note = "(사용자가 답변을 중단했습니다.)";
        setMessages((previous) => [
          ...previous,
          {
            role: "assistant",
            content: `${partial ? `${partial}\n\n` : ""}_(중단됨)_${formatChanges(changes)}`,
          },
        ]);
        setHistory([
          ...historyRef.current,
          { role: "user", content: userText },
          { role: "assistant", content: partial ? `${partial}\n\n${note}` : note },
        ]);
        setStatus("Stopped");
      } else {
        const errorText = `요청 실패: ${error instanceof Error ? error.message : String(error)}${formatChanges(changes)}`;
        setMessages((previous) => [...previous, { role: "assistant", content: errorText }]);
        setStatus("Error");
      }
      setPendingUserText("");
      setStreamingText("");
    } finally {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      tokenBufferRef.current = "";
      approvalRef.current = null;
      setApproval(null);
      setIsStreaming(false);
    }
  };

  // 토큰마다 다시 그리지 않도록 FLUSH_INTERVAL_MS 단위로 모아서 화면에 반영한다.
  const scheduleFlush = () => {
    if (flushTimerRef.current) return;
    flushTimerRef.current = setTimeout(() => {
      flushTimerRef.current = null;
      flushTokens();
    }, FLUSH_INTERVAL_MS);
  };

  const flushTokens = () => {
    if (!tokenBufferRef.current) return;
    const buffered = tokenBufferRef.current;
    tokenBufferRef.current = "";
    setStreamingText((previous) => previous + buffered);
  };

  const contentWidth = Math.max(columns - 4, 20);
  const messageLines = toDisplayLines(messages, contentWidth);
  const streamingLines = toDisplayLines(
    getStreamingMessages(pendingUserText, streamingText, isStreaming),
    contentWidth,
  );
  const isEmpty = messages.length === 0 && streamingLines.length === 0;
  const messageCount = messages.filter((message) => message.role !== "system").length;

  return (
    <Box flexDirection="column" position="relative">
      <Box flexDirection="column" marginY={1}>
        {LOGO_LINES.map((line, index) => (
          <Text key={`${index}-${line}`} color="cyan">
            {line}
          </Text>
        ))}
        <Text dimColor>{VERSION_LABEL}</Text>
        {update ? (
          <>
            <Text color="yellow">
              새 버전 v{update.latest}이 나왔습니다. (현재 v{update.current})
            </Text>
            <Text color="yellow">
              업데이트: <Text bold>{update.command}</Text>
            </Text>
          </>
        ) : null}
      </Box>

      <Box flexDirection="column">
        {isEmpty ? <Text color="green">AI: 질문을 입력하세요.</Text> : null}
        {messageLines.map((line, index) => (
          <DisplayRow key={index} line={line} />
        ))}
      </Box>

      <Box flexDirection="column" minHeight={1}>
        {streamingLines.length > 0
          ? streamingLines.map((line, index) => <DisplayRow key={index} line={line} />)
          : null}
      </Box>

      {approval ? <ApprovalPanel request={approval.request} width={columns} /> : null}

      <Box flexDirection="column" minHeight={4}>
        <Box borderStyle="round" borderColor={approval ? "gray" : "green"}>
          <Text color="green">{"> "}</Text>
          <TextInput
            value={input}
            onChange={(value) => {
              if (!isStreaming) setInput(value);
            }}
            onSubmit={(value) => {
              void handleSubmit(value);
            }}
            placeholder={INPUT_PLACEHOLDER}
            focus={!isStreaming}
            showCursor={!isStreaming}
          />
        </Box>
        <Box justifyContent="space-between" minHeight={1}>
          <Text dimColor>
            Codiq ({VERSION_LABEL}) | model={options.model} @{" "}
            {new URL(resolveEndpoint(options.baseUrl).url).host} | status={status}
          </Text>
          <Text dimColor>
            {usage ? <UsageLabel usage={usage} /> : null}messages=
            {messageCount + streamingLines.length}
          </Text>
        </Box>
        <Box minHeight={1}>
          <Text dimColor>{approval ? APPROVAL_HELP : HELP_TEXT}</Text>
        </Box>
      </Box>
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

/** 파일 변경 승인 창. 화면에 다 들어가지 않는 긴 변경은 앞부분만 보여준다. */
function ApprovalPanel({ request, width }: { request: ChangeRequest; width: number }) {
  const { diff } = request;
  const maxLines = Math.max(8, (process.stdout.rows ?? 30) - 16);
  const shown = diff.lines.slice(0, maxLines);
  const hidden = diff.lines.length - shown.length;
  const numberWidth = String(Math.max(...diff.lines.map((line) => line.line), 1)).length;
  const action = request.type === "create" ? "새 파일" : "파일 수정";

  return (
    <Box flexDirection="column" borderStyle="round" borderColor="yellow" paddingX={1} width={width}>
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
      <Text bold>이 변경을 적용할까요? (y/n/a)</Text>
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

function getStreamingMessages(
  _pendingUserText: string,
  streamingText: string,
  isStreaming: boolean,
): ChatMessage[] {
  const result: ChatMessage[] = [];
  if (streamingText || isStreaming) {
    result.push({ role: "assistant", content: streamingText || "..." });
  }
  return result;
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

/** AI 답변은 마크다운으로 그리고, 사용자 입력은 그대로 보여준다. */
function toDisplayLines(messages: ChatMessage[], width: number): DisplayLine[] {
  return messages.flatMap((message) => {
    const label = `${getRoleLabel(message.role)}: `;
    const indent = " ".repeat(label.length);
    const bodyWidth = Math.max(width - textWidth(label), 8);
    const rows =
      message.role === "assistant"
        ? renderMarkdown(message.content, bodyWidth)
        : renderPlain(message.content, bodyWidth);
    return rows.map((spans, index) => ({
      role: message.role,
      prefix: index === 0 ? label : indent,
      spans,
    }));
  });
}

function getRoleLabel(role: ChatRole): string {
  switch (role) {
    case "user":
      return "You";
    case "assistant":
      return "AI";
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
