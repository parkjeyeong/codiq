import { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { runAgent } from "../lib/agent.js";
import { resolveEndpoint } from "../lib/endpoint.js";
import type { FileChange } from "../lib/tools.js";
import type { ChatMessage, ChatRole, CliOptions } from "../types.js";
import { VERSION } from "../version.js";

const HELP_TEXT = "Enter 전송 | Ctrl+C 종료 | Ctrl+L 초기화";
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

interface DisplayLine {
  role: ChatRole;
  prefix: string;
  text: string;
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

  useEffect(() => {
    historyRef.current = history;
  }, [history]);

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

  useInput((char, key) => {
    if (key.ctrl && char === "c") {
      exit();
      return;
    }

    if (key.ctrl && char === "l" && !isStreaming) {
      setMessages([]);
      setPendingUserText("");
      setStreamingText("");
      setHistory([]);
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
          signal: controller.signal,
          onStatus: (nextStatus) => {
            setStatus(nextStatus);
          },
          onFileChange: (change) => {
            changes.push(change);
          },
          onToken: (token) => {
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
      if (controller.signal.aborted) return;
      flushTokens();
      const errorText = `요청 실패: ${error instanceof Error ? error.message : String(error)}${formatChanges(changes)}`;
      setMessages((previous) => [...previous, { role: "assistant", content: errorText }]);
      setPendingUserText("");
      setStreamingText("");
      setStatus("Error");
    } finally {
      if (flushTimerRef.current) {
        clearTimeout(flushTimerRef.current);
        flushTimerRef.current = null;
      }
      tokenBufferRef.current = "";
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
      </Box>

      <Box flexDirection="column">
        {isEmpty ? <Text color="green">AI: 질문을 입력하세요.</Text> : null}
        {messageLines.map((line, index) => (
          <Text key={`${index}-${line.role}-${line.prefix}-${line.text}`}>
            <Text color={getRoleColor(line.role)}>{line.prefix}</Text>
            {line.text}
          </Text>
        ))}
      </Box>

      <Box flexDirection="column" minHeight={1}>
        {streamingLines.length > 0
          ? streamingLines.map((line, index) => (
              <Text key={`${index}-${line.role}-${line.prefix}`}>
                <Text color={getRoleColor(line.role)}>{line.prefix}</Text>
                {line.text}
              </Text>
            ))
          : null}
      </Box>

      <Box flexDirection="column" minHeight={4}>
        <Box borderStyle="round" borderColor="green">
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
            showCursor={!isStreaming}
          />
        </Box>
        <Box justifyContent="space-between" minHeight={1}>
          <Text dimColor>
            Codiq ({VERSION_LABEL}) | model={options.model} @{" "}
            {new URL(resolveEndpoint(options.baseUrl).url).host} | status={status}
          </Text>
          <Text dimColor>messages={messageCount + streamingLines.length}</Text>
        </Box>
        <Box minHeight={1}>
          <Text dimColor>{HELP_TEXT}</Text>
        </Box>
      </Box>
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

function toDisplayLines(messages: ChatMessage[], width: number): DisplayLine[] {
  return messages.flatMap((message) => {
    const label = `${getRoleLabel(message.role)}: `;
    const indent = " ".repeat(label.length);
    return wrapText(message.content, Math.max(width - label.length, 8)).map((text, index) => ({
      role: message.role,
      prefix: index === 0 ? label : indent,
      text,
    }));
  });
}

/** 터미널에서 두 칸을 차지하는 한글, 한자, 가나, 전각 문자와 이모지. */
const WIDE_CHAR =
  /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u;

function wrapText(text: string, width: number): string[] {
  const lines = text.split("\n");
  const wrapped: string[] = [];

  for (const line of lines) {
    if (line.length === 0) {
      wrapped.push("");
      continue;
    }

    let current = "";
    let currentWidth = 0;
    for (const char of line) {
      const charWidth = WIDE_CHAR.test(char) ? 2 : 1;
      if (currentWidth + charWidth > width) {
        wrapped.push(current);
        current = "";
        currentWidth = 0;
      }
      current += char;
      currentWidth += charWidth;
    }
    wrapped.push(current);
  }

  return wrapped.length > 0 ? wrapped : [""];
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
