export interface DiffLine {
  kind: "add" | "remove" | "context";
  text: string;
  /** 변경 후 파일 기준 줄 번호. 삭제된 줄은 변경 전 기준. */
  line: number;
}

export interface FileDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
}

const CONTEXT_LINES = 3;

/** 앞뒤 공통 줄을 빼고 바뀐 구간 하나를 앞뒤 몇 줄과 함께 보여준다. update는 한 곳만 바꾸므로 충분하다. */
export function buildDiff(before: string, after: string): FileDiff {
  const oldLines = splitLines(before);
  const newLines = splitLines(after);

  let prefix = 0;
  while (
    prefix < oldLines.length &&
    prefix < newLines.length &&
    oldLines[prefix] === newLines[prefix]
  ) {
    prefix += 1;
  }
  let suffix = 0;
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix += 1;
  }

  const removed = oldLines.slice(prefix, oldLines.length - suffix);
  const added = newLines.slice(prefix, newLines.length - suffix);
  const start = Math.max(prefix - CONTEXT_LINES, 0);
  const afterEnd = Math.min(newLines.length - suffix + CONTEXT_LINES, newLines.length);

  const lines: DiffLine[] = [
    ...newLines.slice(start, prefix).map((text, i) => context(text, start + i + 1)),
    ...removed.map((text, i) => ({ kind: "remove" as const, text, line: prefix + i + 1 })),
    ...added.map((text, i) => ({ kind: "add" as const, text, line: prefix + i + 1 })),
    ...newLines
      .slice(newLines.length - suffix, afterEnd)
      .map((text, i) => context(text, newLines.length - suffix + i + 1)),
  ];
  return { lines, added: added.length, removed: removed.length };
}

function context(text: string, line: number): DiffLine {
  return { kind: "context", text, line };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  if (lines.at(-1) === "") lines.pop();
  return lines;
}
