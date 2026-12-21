export interface DiffLine {
  /** gap은 바뀌지 않아 생략한 구간이다. */
  kind: 'add' | 'remove' | 'context' | 'gap';
  text: string;
  /** 변경 후 파일 기준 줄 번호. 삭제된 줄은 변경 전 기준. gap은 0. */
  line: number;
}

export interface FileDiff {
  lines: DiffLine[];
  added: number;
  removed: number;
}

const CONTEXT_LINES = 3;
/** 줄 단위 비교표의 최대 크기. 이보다 크면 바뀐 구간 전체를 한 덩어리로 보여준다. */
const MAX_COMPARE_CELLS = 4_000_000;

type Op = { kind: 'add' | 'remove' | 'context'; text: string; oldLine: number; newLine: number };

/** 바뀐 곳마다 앞뒤 몇 줄을 붙여 보여주고, 그 사이의 바뀌지 않은 줄은 생략한다. */
export function buildDiff(before: string, after: string): FileDiff {
  const ops = compareLines(splitLines(before), splitLines(after));
  const changed = ops.map((op) => op.kind !== 'context');
  const keep = ops.map((_, index) => {
    const from = Math.max(index - CONTEXT_LINES, 0);
    const to = Math.min(index + CONTEXT_LINES, ops.length - 1);
    for (let near = from; near <= to; near += 1) if (changed[near]) return true;
    return false;
  });

  const lines: DiffLine[] = [];
  let skipped = false;
  ops.forEach((op, index) => {
    if (!keep[index]) {
      skipped = true;
      return;
    }
    if (skipped && lines.length > 0) lines.push({ kind: 'gap', text: '', line: 0 });
    skipped = false;
    lines.push({
      kind: op.kind,
      text: op.text,
      line: op.kind === 'remove' ? op.oldLine : op.newLine,
    });
  });

  return {
    lines,
    added: ops.filter((op) => op.kind === 'add').length,
    removed: ops.filter((op) => op.kind === 'remove').length,
  };
}

/** 앞뒤 공통 줄을 빼고, 가운데는 최장 공통 부분열로 비교한다. */
function compareLines(oldLines: string[], newLines: string[]): Op[] {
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

  const ops: Op[] = [];
  const same = (oldIndex: number, newIndex: number) =>
    ops.push({
      kind: 'context',
      text: newLines[newIndex],
      oldLine: oldIndex + 1,
      newLine: newIndex + 1,
    });
  for (let index = 0; index < prefix; index += 1) same(index, index);

  const oldMiddle = oldLines.slice(prefix, oldLines.length - suffix);
  const newMiddle = newLines.slice(prefix, newLines.length - suffix);
  for (const op of compareMiddle(oldMiddle, newMiddle)) {
    ops.push({
      ...op,
      oldLine: op.oldLine + prefix,
      newLine: op.newLine + prefix,
    });
  }

  for (let index = suffix; index > 0; index -= 1) {
    same(oldLines.length - index, newLines.length - index);
  }
  return ops;
}

function compareMiddle(oldLines: string[], newLines: string[]): Op[] {
  const n = oldLines.length;
  const m = newLines.length;
  const removeAll = oldLines.map((text, i) => op('remove', text, i + 1, 0));
  const addAll = newLines.map((text, j) => op('add', text, 0, j + 1));
  if (n === 0 || m === 0 || (n + 1) * (m + 1) > MAX_COMPARE_CELLS) return [...removeAll, ...addAll];

  // lengths[i][j]: oldLines[i..]와 newLines[j..]의 최장 공통 부분열 길이
  const width = m + 1;
  const lengths = new Uint32Array((n + 1) * width);
  for (let i = n - 1; i >= 0; i -= 1) {
    for (let j = m - 1; j >= 0; j -= 1) {
      lengths[i * width + j] =
        oldLines[i] === newLines[j]
          ? lengths[(i + 1) * width + j + 1] + 1
          : Math.max(lengths[(i + 1) * width + j], lengths[i * width + j + 1]);
    }
  }

  const ops: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < n && j < m) {
    if (oldLines[i] === newLines[j]) {
      ops.push(op('context', newLines[j], i + 1, j + 1));
      i += 1;
      j += 1;
    } else if (lengths[(i + 1) * width + j] >= lengths[i * width + j + 1]) {
      ops.push(op('remove', oldLines[i], i + 1, j));
      i += 1;
    } else {
      ops.push(op('add', newLines[j], i, j + 1));
      j += 1;
    }
  }
  for (; i < n; i += 1) ops.push(op('remove', oldLines[i], i + 1, j));
  for (; j < m; j += 1) ops.push(op('add', newLines[j], i, j + 1));
  return ops;
}

function op(kind: Op['kind'], text: string, oldLine: number, newLine: number): Op {
  return { kind, text, oldLine, newLine };
}

function splitLines(text: string): string[] {
  if (!text) return [];
  const lines = text.replace(/\r\n?/g, '\n').split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}
