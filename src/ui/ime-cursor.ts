import stringWidth from "string-width";

/**
 * 입력창의 커서 글자 앞에 넣는 표시. 화면에는 아무 영향이 없는 SGR 코드(밑줄 색 기본값)다.
 * Ink는 이 코드를 그대로 출력하므로, 출력 문자열에서 찾아 커서 위치를 알아낸다.
 */
export const CURSOR_MARKER = "\x1b[59m";

const MODE_ONLY = /^(?:\x1b\[\?[\d;]+[hl])+$/;

/**
 * 한글 같은 IME 입력은 조합 중인 글자를 터미널의 실제 커서 자리에 그린다. Ink는 커서를 숨긴 채
 * 화면 맨 아래에 두므로, 조합 중인 글자가 입력창이 아니라 화면 아래에 나타난다.
 * 그래서 출력할 때마다 실제 커서를 입력창의 커서 자리로 옮기고, 다음 출력 전에 원래 자리(맨 아래)로
 * 되돌린다. Ink는 커서가 맨 아래에 있다고 보고 이전 화면을 지우기 때문이다.
 */
export function installImeCursor(stream: NodeJS.WriteStream = process.stdout): void {
  if (!stream.isTTY) return;
  const write = stream.write.bind(stream) as (...args: unknown[]) => boolean;
  // 커서를 맨 아래에서 몇 줄 위로 올려 두었는지.
  let raised = 0;

  stream.write = ((chunk: unknown, ...rest: unknown[]) => {
    // 붙여넣기 모드 켜기(`ESC[?2004h`)처럼 커서를 움직이지 않는 모드 설정은 그대로 보낸다.
    // 커서를 맨 아래로 내리면 다음 화면 갱신 전까지 한글 조합 글자가 아래에 나타난다.
    if (typeof chunk === "string" && MODE_ONLY.test(chunk)) return write(chunk, ...rest);
    if (typeof chunk !== "string") {
      const restore = lower();
      if (restore) write(restore);
      return write(chunk, ...rest);
    }
    return write(lower() + chunk + raise(chunk), ...rest);
  }) as typeof stream.write;

  process.on("exit", () => {
    const restore = lower();
    if (restore) write(restore);
  });

  function lower(): string {
    if (raised === 0) return "";
    const sequence = `\x1b[${raised}B\r`;
    raised = 0;
    return sequence;
  }

  function raise(chunk: string): string {
    const index = chunk.indexOf(CURSOR_MARKER);
    if (index < 0) return "";
    const rows = countNewlines(chunk, index);
    // 출력이 줄바꿈으로 끝나지 않으면 커서가 어디 있는지 알 수 없으므로 건드리지 않는다.
    if (rows === 0 || !chunk.endsWith("\n")) return "";
    const lineStart = chunk.lastIndexOf("\n", index) + 1;
    const column = stringWidth(chunk.slice(lineStart, index));
    raised = rows;
    return `\x1b[${rows}A\r${column > 0 ? `\x1b[${column}C` : ""}`;
  }
}

function countNewlines(text: string, from: number): number {
  let count = 0;
  for (let index = text.indexOf("\n", from); index >= 0; index = text.indexOf("\n", index + 1)) {
    count += 1;
  }
  return count;
}
