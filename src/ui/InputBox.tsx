import { useEffect, useRef, useState } from "react";
import { Box, Text, useStdin } from "ink";
import { CURSOR_MARKER } from "./ime-cursor.js";

const PASTE_START = "\x1b[200~";

/** 부모가 먼저 처리할 수 있는 키(명령 목록 조작 등). */
export type InterceptKey = "up" | "down" | "tab" | "enter" | "escape";
const INTERCEPT_KEYS: Record<string, InterceptKey> = {
  "\x1b[A": "up",
  "\x1bOA": "up",
  "\x1b[B": "down",
  "\x1bOB": "down",
  "\t": "tab",
  "\r": "enter",
  "\x1b": "escape",
};
const PASTE_END = "\x1b[201~";
const MAX_HISTORY = 100;

interface InputBoxProps {
  value: string;
  onChange: (value: string) => void;
  onSubmit: (value: string) => void;
  /** 이전에 보낸 입력. 오래된 것부터 */
  history: string[];
  focus: boolean;
  /** true를 반환하면 그 키는 입력창에서 처리하지 않는다. */
  onIntercept?: (key: InterceptKey) => boolean;
  placeholder: string;
  borderColor: string;
  /** 입력창에 보여줄 최대 줄 수. 넘으면 커서 주변만 보여준다. */
  maxLines: number;
}

/**
 * 여러 줄 입력창.
 * - Enter 전송, Shift+Enter 줄바꿈
 *   대부분의 터미널은 Shift+Enter를 Enter와 같은 신호로 보내므로, 구분해서 보내는 터미널에서만 동작한다.
 *   (kitty 키보드 프로토콜의 CSI 13;2u, xterm modifyOtherKeys의 CSI 27;2;13~)
 *   그런 터미널이 아니면 Ctrl+J, Alt+Enter, 줄 끝의 \ 다음 Enter로도 줄을 바꿀 수 있다.
 * - 붙여넣은 여러 줄은 전송하지 않고 그대로 넣는다
 * - ↑↓: 여러 줄이면 줄 사이를 이동하고, 첫 줄·마지막 줄에서는 이전 입력을 불러온다
 * - ←→, Home/End(Ctrl+A/E), Backspace/Delete, Ctrl+U/K(줄 앞/뒤 지우기), Ctrl+W(단어 지우기)
 *
 * Ink의 키 해석은 Enter와 Shift+Enter, 붙여넣기를 구분하지 못하므로 입력을 직접 읽는다.
 */
export function InputBox(props: InputBoxProps) {
  const { value, onChange, onSubmit, history, focus } = props;
  const { internal_eventEmitter: events, setRawMode } = useStdin() as ReturnType<
    typeof useStdin
  > & { internal_eventEmitter?: NodeJS.EventEmitter };
  /** 글자 단위 커서 위치. 한글이나 이모지가 반으로 나뉘지 않도록 코드 포인트로 센다. */
  const [cursor, setCursor] = useState(Array.from(value).length);
  /** 불러온 이전 입력의 위치. null이면 지금 쓰는 입력 */
  const [historyIndex, setHistoryIndex] = useState<number | null>(null);
  const draftRef = useRef("");
  const pasteRef = useRef<string | null>(null);

  // 이벤트 처리기가 항상 최신 값을 보도록 ref에 담는다.
  const state = useRef({
    value,
    cursor,
    historyIndex,
    history,
    onChange,
    onSubmit,
    onIntercept: props.onIntercept,
  });
  state.current = {
    value,
    cursor,
    historyIndex,
    history,
    onChange,
    onSubmit,
    onIntercept: props.onIntercept,
  };

  // 밖에서 값을 바꾸면(전송 후 비우기, 명령 이름 완성 등) 커서를 끝으로 옮긴다.
  const lastValueRef = useRef(value);
  useEffect(() => {
    if (value !== lastValueRef.current) {
      lastValueRef.current = value;
      const end = Array.from(value).length;
      setCursor(end);
      // 다음 렌더링 전에 들어오는 키도 새 위치를 쓰도록 바로 반영한다.
      state.current.cursor = end;
      if (value === "") setHistoryIndex(null);
    }
  }, [value]);

  useEffect(() => {
    if (!focus) return;
    setRawMode(true);
    // 붙여넣은 내용을 키 입력과 구분할 수 있도록 bracketed paste 모드를 켠다.
    process.stdout.write("\x1b[?2004h");
    return () => {
      process.stdout.write("\x1b[?2004l");
      setRawMode(false);
    };
  }, [focus, setRawMode]);

  useEffect(() => {
    if (!focus || !events) return;
    const handle = (data: Buffer | string) => {
      handleChunk(String(data));
    };
    events.on("input", handle);
    return () => {
      events.removeListener("input", handle);
    };
  }, [focus, events]);

  // 종료할 때 터미널의 붙여넣기 모드를 되돌린다.
  useEffect(() => {
    const reset = () => process.stdout.write("\x1b[?2004l");
    process.once("exit", reset);
    return () => {
      process.removeListener("exit", reset);
    };
  }, []);

  const update = (chars: string[], nextCursor: number) => {
    const next = chars.join("");
    lastValueRef.current = next;
    setCursor(nextCursor);
    state.current.value = next;
    state.current.cursor = nextCursor;
    state.current.onChange(next);
  };

  const insert = (text: string) => {
    const { value, cursor } = state.current;
    const chars = Array.from(value);
    const added = Array.from(text.replace(/\r\n?/g, "\n").replace(/\t/g, "  "));
    chars.splice(cursor, 0, ...added);
    update(chars, cursor + added.length);
  };

  const loadHistory = (index: number | null) => {
    const { history } = state.current;
    if (state.current.historyIndex === null) draftRef.current = state.current.value;
    const text = index === null ? draftRef.current : history[index];
    setHistoryIndex(index);
    state.current.historyIndex = index;
    update(Array.from(text), Array.from(text).length);
  };

  const handleKey = (key: string) => {
    const intercept = INTERCEPT_KEYS[key];
    if (intercept && state.current.onIntercept?.(intercept)) return;
    const { value, cursor, historyIndex, history } = state.current;
    const chars = Array.from(value);
    const lineStart = chars.lastIndexOf("\n", cursor - 1) + 1;
    let lineEnd = chars.indexOf("\n", cursor);
    if (lineEnd === -1) lineEnd = chars.length;

    switch (key) {
      case "\r": {
        // 줄 끝의 \는 줄바꿈으로 바꾼다. 여러 줄을 쓰는 가장 쉬운 방법이다.
        if (cursor === lineEnd && chars[cursor - 1] === "\\") {
          chars.splice(cursor - 1, 1, "\n");
          update(chars, cursor);
          return;
        }
        if (value.trim()) state.current.onSubmit(value);
        return;
      }
      case "\x1b[13;2u":
      case "\x1b[27;2;13~":
      case "\x1b[13;2~":
      case "\n":
      case "\x1b\r":
      case "\x1b\n":
        insert("\n");
        return;
      case "\x7f":
      case "\b":
        if (cursor > 0) {
          chars.splice(cursor - 1, 1);
          update(chars, cursor - 1);
        }
        return;
      case "\x1b[3~":
        if (cursor < chars.length) {
          chars.splice(cursor, 1);
          update(chars, cursor);
        }
        return;
      case "\x1b[D":
      case "\x1bOD":
        update(chars, Math.max(cursor - 1, 0));
        return;
      case "\x1b[C":
      case "\x1bOC":
        update(chars, Math.min(cursor + 1, chars.length));
        return;
      case "\x01":
      case "\x1b[H":
      case "\x1bOH":
      case "\x1b[1~":
      case "\x1b[7~":
        update(chars, lineStart);
        return;
      case "\x05":
      case "\x1b[F":
      case "\x1bOF":
      case "\x1b[4~":
      case "\x1b[8~":
        update(chars, lineEnd);
        return;
      case "\x15":
        chars.splice(lineStart, cursor - lineStart);
        update(chars, lineStart);
        return;
      case "\x0b":
        chars.splice(cursor, lineEnd - cursor);
        update(chars, cursor);
        return;
      case "\x17": {
        let start = cursor;
        while (start > lineStart && /\s/.test(chars[start - 1])) start -= 1;
        while (start > lineStart && !/\s/.test(chars[start - 1])) start -= 1;
        chars.splice(start, cursor - start);
        update(chars, start);
        return;
      }
      case "\x1b[A":
      case "\x1bOA": {
        if (lineStart > 0) {
          // 윗줄의 같은 칸으로 옮긴다.
          const column = cursor - lineStart;
          const previousStart = chars.lastIndexOf("\n", lineStart - 2) + 1;
          update(chars, Math.min(previousStart + column, lineStart - 1));
          return;
        }
        if (history.length === 0) return;
        const next = historyIndex === null ? history.length - 1 : Math.max(historyIndex - 1, 0);
        if (next !== historyIndex) loadHistory(next);
        return;
      }
      case "\x1b[B":
      case "\x1bOB": {
        if (lineEnd < chars.length) {
          const column = cursor - lineStart;
          let nextEnd = chars.indexOf("\n", lineEnd + 1);
          if (nextEnd === -1) nextEnd = chars.length;
          update(chars, Math.min(lineEnd + 1 + column, nextEnd));
          return;
        }
        if (historyIndex === null) return;
        loadHistory(historyIndex + 1 < history.length ? historyIndex + 1 : null);
        return;
      }
      default:
        // 그 밖의 제어 키(Esc, Ctrl+C 등)는 App이 처리하고, 입력창에는 넣지 않는다.
        return;
    }
  };

  const handleChunk = (data: string) => {
    let rest = data;
    while (rest) {
      if (pasteRef.current !== null) {
        const end = rest.indexOf(PASTE_END);
        if (end === -1) {
          pasteRef.current += rest;
          return;
        }
        insert(pasteRef.current + rest.slice(0, end));
        pasteRef.current = null;
        rest = rest.slice(end + PASTE_END.length);
        continue;
      }
      if (rest.startsWith(PASTE_START)) {
        pasteRef.current = "";
        rest = rest.slice(PASTE_START.length);
        continue;
      }

      // bracketed paste를 지원하지 않는 터미널에서는, 글자와 줄바꿈이 한꺼번에 들어오면 붙여넣기로 본다.
      if (/[\r\n]/.test(rest) && /[^\r\n]/.test(rest) && !rest.startsWith("\x1b")) {
        const plain = rest.replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
        if (!/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(plain.replace(/\t/g, ""))) {
          insert(plain);
          return;
        }
      }

      const escape = /^\x1b(\[[0-9;?]*[ -/]*[@-~]|O[A-Za-z]|[\r\n\x7f\b])?/.exec(rest);
      if (escape) {
        handleKey(escape[0]);
        rest = rest.slice(escape[0].length);
        continue;
      }
      const code = rest.charCodeAt(0);
      if (code < 0x20 || code === 0x7f) {
        handleKey(rest[0]);
        rest = rest.slice(1);
        continue;
      }
      // 제어 문자가 나오기 전까지의 글자를 한꺼번에 넣는다.
      const text = /^[^\x00-\x1f\x7f]+/.exec(rest)?.[0] ?? rest[0];
      insert(text);
      rest = rest.slice(text.length);
    }
  };

  return (
    // 좌우 테두리를 두지 않는다. Windows Terminal은 한글 조합 중인 글자를 커서 자리에 끼워 넣어
    // 그 뒤의 내용을 밀어내므로, 오른쪽 테두리가 있으면 다음 줄로 넘어가 화면이 어긋나 보인다.
    <Box
      borderStyle="single"
      borderLeft={false}
      borderRight={false}
      borderColor={props.borderColor}
      flexDirection="column"
    >
      <InputLines {...props} cursor={cursor} />
    </Box>
  );
}

function InputLines({
  value,
  cursor,
  focus,
  placeholder,
  maxLines,
}: InputBoxProps & { cursor: number }) {
  if (!value) {
    return (
      <Text>
        <Text color="green">{"❯ "}</Text>
        {focus ? (
          <>
            <Text inverse>{CURSOR_MARKER + placeholder[0]}</Text>
            <Text dimColor>{placeholder.slice(1)}</Text>
          </>
        ) : (
          <Text dimColor>{placeholder}</Text>
        )}
      </Text>
    );
  }

  const chars = Array.from(value);
  const lines: { text: string[]; start: number }[] = [];
  let start = 0;
  for (let index = 0; index <= chars.length; index += 1) {
    if (index === chars.length || chars[index] === "\n") {
      lines.push({ text: chars.slice(start, index), start });
      start = index + 1;
    }
  }
  const cursorLine = lines.findIndex(
    (line, index) =>
      cursor >= line.start && (index === lines.length - 1 || cursor < lines[index + 1].start),
  );

  // 입력이 길면 커서가 있는 줄 주변만 보여준다. 입력창이 화면보다 커지면 화면이 어긋난다.
  const room = Math.max(maxLines, 1);
  let first = Math.max(0, Math.min(cursorLine - Math.floor(room / 2), lines.length - room));
  if (lines.length <= room) first = 0;
  const visible = lines.slice(first, first + room);
  const hiddenAbove = first;
  const hiddenBelow = lines.length - first - visible.length;

  return (
    <>
      {hiddenAbove > 0 ? <Text dimColor> ... 위 {hiddenAbove}줄</Text> : null}
      {visible.map((line, offset) => {
        const index = first + offset;
        const prefix = index === 0 ? "> " : "  ";
        const column = index === cursorLine ? cursor - line.start : -1;
        return (
          <Text key={index} wrap="wrap">
            <Text color="green">{prefix}</Text>
            {column < 0 || !focus ? (
              line.text.join("")
            ) : (
              <>
                {line.text.slice(0, column).join("")}
                <Text inverse>{CURSOR_MARKER + (line.text[column] ?? " ")}</Text>
                {line.text.slice(column + 1).join("")}
              </>
            )}
          </Text>
        );
      })}
      {hiddenBelow > 0 ? <Text dimColor> ... 아래 {hiddenBelow}줄</Text> : null}
      {lines.length > 1 ? <Text dimColor>{"  "}</Text> : null}
    </>
  );
}

/** 이전 입력 목록에 추가한다. 바로 앞과 같은 입력은 한 번만 남긴다. */
export function pushHistory(history: string[], entry: string): string[] {
  if (!entry.trim() || history.at(-1) === entry) return history;
  return [...history, entry].slice(-MAX_HISTORY);
}
