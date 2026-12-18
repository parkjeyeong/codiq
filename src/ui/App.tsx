import { useEffect, useRef, useState } from "react";
import { Box, Text, useApp, useInput } from "ink";
import TextInput from "ink-text-input";
import { runAgent } from "../lib/agent.js";
import { createBaseMessages } from "../lib/project-context.js";
import type { ChatMessage, ChatRole, CliOptions } from "../types.js";

const HELP_TEXT = "Enter 전송 | Ctrl+C 종료 | Ctrl+L 초기화";
const VERSION_LABEL = "v0.0.15";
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
  apiKey: string;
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
  const [history, setHistory] = useState<ChatMessage[]>([
    ...createBaseMessages(options.system, process.cwd()),
  ]);
  const historyRef = useRef(history);
  const [input, setInput] = useState("");
  const [status, setStatus] = useState("Ready");
  const [isStreaming, setIsStreaming] = useState(false);
  const [columns, setColumns] = useState(process.stdout.columns ?? 80);
  const [pendingUserText, setPendingUserText] = useState("");
  const [streamingText, setStreamingText] = useState("");
  const tokenBufferRef = useRef("");
  const flushTimerRef = useRef<NodeJS.Timeout | null>(null);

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
      setHistory(createBaseMessages(options.system, process.cwd()));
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

    try {
      const answer = await runAgent(
        userText,
        {
          apiKey,
          model: options.model,
          baseUrl: options.baseUrl,
          system: options.system,
          onStatus: (nextStatus) => {
            setStatus(nextStatus);
          },
          onProgress: (message) => {
            tokenBufferRef.current += `${message}\n\n`;
            scheduleFlush();
          },
          onFinalStart: () => {
            tokenBufferRef.current = "";
            setStreamingText("");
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
      setStreamingText(answer);
      setMessages((previous) => [...previous, { role: "assistant", content: answer }]);
      setHistory([
        ...historyRef.current,
        { role: "user", content: userText },
        { role: "assistant", content: answer },
      ]);
      setPendingUserText("");
      setStreamingText("");
      setStatus("Ready");
    } catch (error) {
      flushTokens();
      const errorText = `요청 실패: ${error instanceof Error ? error.message : String(error)}`;
      setStreamingText(errorText);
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
            Codiq ({VERSION_LABEL}) | model={options.model} | status={status}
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

function wrapText(text: string, width: number): string[] {
  const lines = text.split("\n");
  const wrapped: string[] = [];

  for (const line of lines) {
    if (line.length === 0) {
      wrapped.push("");
      continue;
    }

    let rest = line;
    while (rest.length > width) {
      wrapped.push(rest.slice(0, width));
      rest = rest.slice(width);
    }
    wrapped.push(rest);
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
