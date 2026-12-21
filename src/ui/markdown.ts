/** 터미널에 그릴 글자 묶음. 같은 스타일의 연속된 글자를 하나로 묶는다. */
export interface Span {
  text: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
  dim?: boolean;
  color?: string;
}

/** 화면의 한 줄. */
export type Row = Span[];

type Style = Omit<Span, "text">;

const CODE_COLOR = "yellow";
const HEADING_STYLE: Style = { bold: true, color: "cyan" };
const BORDER: Style = { dim: true };

/** 마크다운을 터미널 폭에 맞춰 스타일이 적용된 줄로 바꾼다. 스트리밍 중인 미완성 문서도 처리한다. */
export function renderMarkdown(markdown: string, width: number): Row[] {
  const lines = markdown.replace(/\r\n?/g, "\n").replace(/\t/g, "    ").split("\n");
  const rows: Row[] = [];
  let fence: RegExp | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];

    if (fence) {
      if (fence.test(line)) fence = null;
      else
        rows.push(
          ...wrap([{ text: line, color: CODE_COLOR }], width, {
            prefix: "  ",
            continuation: "  ",
            mode: "char",
          }),
        );
      continue;
    }

    const fenceStart = /^\s*(`{3,}|~{3,})\s*([^`\s]*)/.exec(line);
    if (fenceStart) {
      const [, marker, language] = fenceStart;
      fence = new RegExp(`^\\s*${marker[0]}{${marker.length},}\\s*$`);
      if (language) rows.push([{ text: `  ${language}`, dim: true }]);
      continue;
    }

    if (isTableStart(lines, index)) {
      let end = index + 2;
      while (end < lines.length && lines[end].includes("|") && lines[end].trim()) end += 1;
      rows.push(...renderTable(lines.slice(index, end), width));
      index = end - 1;
      continue;
    }

    const heading = /^\s{0,3}#{1,6}\s+(.*?)(?:\s+#+)?\s*$/.exec(line);
    if (heading) {
      rows.push(...wrap(parseInline(heading[1], HEADING_STYLE), width));
      continue;
    }

    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(line)) {
      rows.push([{ text: "─".repeat(Math.max(width, 1)), ...BORDER }]);
      continue;
    }

    const quote = /^\s{0,3}>\s?(.*)$/.exec(line);
    if (quote) {
      const prefix: Span = { text: "│ ", ...BORDER };
      rows.push(
        ...wrap(parseInline(quote[1], { italic: true }), width, { prefix, continuation: prefix }),
      );
      continue;
    }

    const item = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/.exec(line);
    if (item) {
      const [, indent, marker, rest] = item;
      const task = /^\[([ xX])\]\s+(.*)$/.exec(rest);
      const bullet = task ? (task[1] === " " ? "☐" : "☑") : /\d/.test(marker) ? marker : "•";
      const prefix = `${indent}${bullet} `;
      rows.push(
        ...wrap(parseInline(task ? task[2] : rest), width, {
          prefix,
          continuation: " ".repeat(textWidth(prefix)),
        }),
      );
      continue;
    }

    rows.push(...wrap(parseInline(line.replace(/<br\s*\/?>/gi, "\n")), width));
  }

  return rows;
}

/** 마크다운으로 해석하지 않고 폭에 맞춰 줄만 나눈다. */
export function renderPlain(text: string, width: number): Row[] {
  return wrap([{ text: text.replace(/\r\n?/g, "\n").replace(/\t/g, "    ") }], width);
}

/** 터미널에서 차지하는 칸 수. 한글, 한자, 전각 문자와 이모지는 두 칸으로 센다. */
export function textWidth(text: string): number {
  let width = 0;
  for (const char of text) width += charWidth(char);
  return width;
}

function charWidth(char: string): number {
  if (/[\p{M}\p{Cc}\u200b-\u200f\ufe00-\ufe0f]/u.test(char)) return 0;
  return /[\u1100-\u115f\u2e80-\ua4cf\uac00-\ud7a3\uf900-\ufaff\ufe30-\ufe6f\uff00-\uff60\uffe0-\uffe6]|\p{Emoji_Presentation}/u.test(
    char,
  )
    ? 2
    : 1;
}

// ── 인라인 문법 ─────────────────────────────────────────────

interface InlineRule {
  pattern: RegExp;
  render: (match: RegExpExecArray, style: Style) => Span[];
}

const INLINE_RULES: InlineRule[] = [
  { pattern: /\\([\\`*_{}[\]()#+\-.!~|<>])/y, render: (m, style) => [{ text: m[1], ...style }] },
  {
    pattern: /(`+)(.+?)\1(?!`)/y,
    render: (m, style) => [{ text: m[2].trim() || m[2], ...style, color: CODE_COLOR }],
  },
  {
    pattern: /!?\[([^\]]*)\]\(([^)\s]+)(?:\s+"[^"]*")?\)/y,
    render: (m, style) => {
      const label = parseInline(m[1] || m[2], { ...style, underline: true });
      return m[1] && m[1] !== m[2]
        ? [...label, { text: ` (${m[2]})`, ...style, dim: true }]
        : label;
    },
  },
  {
    pattern: /<(https?:\/\/[^>\s]+)>/y,
    render: (m, style) => [{ text: m[1], ...style, underline: true }],
  },
  {
    pattern: /\*\*(?=\S)(.+?)(?<=\S)\*\*/y,
    render: (m, style) => parseInline(m[1], { ...style, bold: true }),
  },
  {
    pattern: /(?<![\p{L}\p{N}])__(?=\S)(.+?)(?<=\S)__(?![\p{L}\p{N}])/uy,
    render: (m, style) => parseInline(m[1], { ...style, bold: true }),
  },
  {
    pattern: /~~(?=\S)(.+?)(?<=\S)~~/y,
    render: (m, style) => parseInline(m[1], { ...style, strikethrough: true }),
  },
  {
    pattern: /\*(?=[^\s*])(.+?)(?<=[^\s*])\*/y,
    render: (m, style) => parseInline(m[1], { ...style, italic: true }),
  },
  {
    // snake_case 같은 식별자는 기울이지 않도록 단어 경계에서만 인정한다.
    pattern: /(?<![\p{L}\p{N}_])_(?=\S)(.+?)(?<=\S)_(?![\p{L}\p{N}_])/uy,
    render: (m, style) => parseInline(m[1], { ...style, italic: true }),
  },
];

function parseInline(text: string, style: Style = {}): Span[] {
  const spans: Span[] = [];
  let plain = "";
  const flush = () => {
    if (plain) spans.push({ text: plain, ...style });
    plain = "";
  };

  for (let index = 0; index < text.length;) {
    let matched = false;
    for (const rule of INLINE_RULES) {
      rule.pattern.lastIndex = index;
      const match = rule.pattern.exec(text);
      if (!match) continue;
      flush();
      spans.push(...rule.render(match, style));
      index += match[0].length;
      matched = true;
      break;
    }
    if (!matched) {
      plain += text[index];
      index += 1;
    }
  }
  flush();
  return spans;
}

// ── 표 ─────────────────────────────────────────────────────

type Align = "left" | "center" | "right";

function isTableStart(lines: string[], index: number): boolean {
  const separator = lines[index + 1];
  if (!lines[index].includes("|") || !separator?.includes("|")) return false;
  const cells = splitRow(separator);
  return cells.length > 0 && cells.every((cell) => /^:?-+:?$/.test(cell));
}

/** 표의 한 행을 칸으로 나눈다. 모델이 자주 그렇게 쓰므로, 코드 안의 `|`는 칸 구분으로 보지 않는다. */
function splitRow(line: string): string[] {
  const text = line.trim().replace(/^\|/, "");
  const cells: string[] = [];
  let cell = "";
  let fence = 0;

  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (char === "\\" && text[index + 1] === "|") {
      cell += "|";
      index += 1;
      continue;
    }
    if (char === "`") {
      let run = 1;
      while (text[index + run] === "`") run += 1;
      if (fence === 0) fence = run;
      else if (run === fence) fence = 0;
      cell += "`".repeat(run);
      index += run - 1;
      continue;
    }
    if (char === "|" && fence === 0) {
      cells.push(cell.trim());
      cell = "";
      continue;
    }
    cell += char;
  }
  if (cell.trim() || cells.length === 0) cells.push(cell.trim());
  return cells;
}

function renderTable(lines: string[], width: number): Row[] {
  const aligns: Align[] = splitRow(lines[1]).map((cell) =>
    cell.startsWith(":") && cell.endsWith(":") ? "center" : cell.endsWith(":") ? "right" : "left",
  );
  const toCells = (line: string) =>
    splitRow(line).map((cell) => parseInline(cell.replace(/<br\s*\/?>/gi, " ")));
  const header = toCells(lines[0]).map((cell) => cell.map((span) => ({ ...span, bold: true })));
  const body = lines.slice(2).map(toCells);
  const columnCount = Math.max(header.length, ...body.map((row) => row.length));
  const widths = Array.from({ length: columnCount }, (_, column) =>
    Math.max(1, ...[header, ...body].map((row) => spansWidth(row[column] ?? []))),
  );

  const tableWidth = widths.reduce((sum, w) => sum + w, 0) + 3 * columnCount + 1;
  if (tableWidth > width) return renderTableAsList(header, body, width);

  const line = (left: string, middle: string, right: string): Row => [
    { text: `${left}${widths.map((w) => "─".repeat(w + 2)).join(middle)}${right}`, ...BORDER },
  ];
  const row = (cells: Span[][]): Row => {
    const result: Row = [{ text: "│", ...BORDER }];
    widths.forEach((w, column) => {
      const cell = cells[column] ?? [];
      const space = w - spansWidth(cell);
      const align = aligns[column] ?? "left";
      const left = align === "right" ? space : align === "center" ? Math.floor(space / 2) : 0;
      result.push({ text: ` ${" ".repeat(left)}` }, ...cell, {
        text: `${" ".repeat(space - left)} `,
      });
      result.push({ text: "│", ...BORDER });
    });
    return result;
  };

  return [
    line("┌", "┬", "┐"),
    row(header),
    line("├", "┼", "┤"),
    ...body.map(row),
    line("└", "┴", "┘"),
  ];
}

/** 표가 화면보다 넓으면 행마다 "열 이름: 값" 목록으로 보여준다. */
function renderTableAsList(header: Span[][], body: Span[][][], width: number): Row[] {
  const rows: Row[] = [];
  body.forEach((cells, rowIndex) => {
    if (rowIndex > 0) rows.push([]);
    cells.forEach((cell, column) => {
      const name = header[column] ?? [{ text: `${column + 1}`, bold: true }];
      const marker = column === 0 ? "• " : "  ";
      rows.push(
        ...wrap([...name, { text: ": " }, ...cell], width, {
          prefix: marker,
          continuation: "    ",
        }),
      );
    });
  });
  return rows;
}

// ── 줄바꿈 ─────────────────────────────────────────────────

interface WrapOptions {
  prefix?: Span | string;
  continuation?: Span | string;
  /** word: 가능하면 공백에서 나눈다. char: 글자 단위로 나눈다(코드). */
  mode?: "word" | "char";
}

interface Cell {
  char: string;
  width: number;
  span: Span;
}

function wrap(spans: Span[], width: number, options: WrapOptions = {}): Row[] {
  const toSpan = (value: Span | string | undefined): Span | null =>
    value === undefined || value === ""
      ? null
      : typeof value === "string"
        ? { text: value }
        : value;
  const firstPrefix = toSpan(options.prefix);
  const nextPrefix = toSpan(options.continuation);
  const mode = options.mode ?? "word";

  const rows: Row[] = [];
  let cells: Cell[] = [];
  let prefix = firstPrefix;
  let used = 0;
  const available = () => Math.max(width - textWidth(prefix?.text ?? ""), 1);
  const push = (line: Cell[]) => {
    rows.push(prefix ? [prefix, ...toSpans(line)] : toSpans(line));
    prefix = nextPrefix;
  };

  for (const span of spans) {
    for (const char of span.text) {
      if (char === "\n") {
        push(cells);
        cells = [];
        used = 0;
        continue;
      }

      const charW = charWidth(char);
      if (used + charW > available() && cells.length > 0) {
        let carry: Cell[] = [];
        const space = mode === "word" ? findLastIndex(cells, (cell) => cell.char === " ") : -1;
        if (space > 0) {
          carry = cells.slice(space + 1);
          cells = cells.slice(0, space);
        }
        push(cells);
        cells = carry;
        used = carry.reduce((sum, cell) => sum + cell.width, 0);
        if (char === " " && cells.length === 0) continue;
      }

      cells.push({ char, width: charW, span });
      used += charW;
    }
  }
  push(cells);
  return rows;
}

function toSpans(cells: Cell[]): Span[] {
  const spans: Span[] = [];
  let source: Span | null = null;
  for (const cell of cells) {
    if (cell.span === source) spans[spans.length - 1].text += cell.char;
    else spans.push({ ...cell.span, text: cell.char });
    source = cell.span;
  }
  return spans;
}

function spansWidth(spans: Span[]): number {
  return spans.reduce((sum, span) => sum + textWidth(span.text), 0);
}

function findLastIndex<T>(items: T[], predicate: (item: T) => boolean): number {
  for (let index = items.length - 1; index >= 0; index -= 1) {
    if (predicate(items[index])) return index;
  }
  return -1;
}
