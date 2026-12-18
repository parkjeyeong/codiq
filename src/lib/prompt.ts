import { emitKeypressEvents, type Key } from "node:readline";
import { createInterface } from "node:readline/promises";

const MAX_VISIBLE_OPTIONS = 10;

export class PromptCancelledError extends Error {
  constructor() {
    super("\n설정이 취소되었습니다.");
  }
}

/** 한 줄을 입력받는다. Ctrl+C, Ctrl+D를 누르면 PromptCancelledError를 던진다. */
export async function askText(question: string): Promise<string> {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const controller = new AbortController();
  rl.once("SIGINT", () => controller.abort());
  rl.once("close", () => controller.abort());
  try {
    return (await rl.question(question, { signal: controller.signal })).trim();
  } catch (error) {
    if (controller.signal.aborted) throw new PromptCancelledError();
    throw error;
  } finally {
    rl.close();
  }
}

/** ↑↓로 이동하고 Enter로 고르는 목록을 보여주고, 고른 항목의 순번(0부터)을 반환한다. */
export async function askSelect(title: string, options: string[]): Promise<number> {
  const { stdin, stdout } = process;
  const visibleCount = Math.min(
    options.length,
    MAX_VISIBLE_OPTIONS,
    Math.max((stdout.rows ?? 24) - 3, 1),
  );
  let selected = 0;
  let drawnLines = 0;

  const draw = () => {
    const start = Math.min(
      Math.max(selected - Math.floor(visibleCount / 2), 0),
      options.length - visibleCount,
    );
    const lines = options.slice(start, start + visibleCount).map((option, offset) => {
      const index = start + offset;
      const text = `${index + 1}) ${option}`;
      return index === selected ? `\x1b[36m❯ ${text}\x1b[0m` : `  ${text}`;
    });
    const position = options.length > visibleCount ? ` (${selected + 1}/${options.length})` : "";
    lines.push(`\x1b[2m↑↓ 이동 | Enter 선택 | Ctrl+C 취소${position}\x1b[0m`);

    // 긴 항목이 줄바꿈되면 다시 그릴 위치가 어긋나므로, 그리는 동안 자동 줄바꿈을 끈다.
    const moveUp = drawnLines > 0 ? `\x1b[${drawnLines}A` : "";
    stdout.write(`${moveUp}\x1b[J\x1b[?7l${lines.join("\n")}\n\x1b[?7h`);
    drawnLines = lines.length;
  };

  return await new Promise<number>((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    const finish = () => {
      stdin.off("keypress", onKeypress);
      stdin.setRawMode(wasRaw);
      stdin.pause();
      stdout.write("\x1b[?25h");
    };

    const onKeypress = (char: string | undefined, key: Key) => {
      if (key.ctrl && (key.name === "c" || key.name === "d")) {
        finish();
        reject(new PromptCancelledError());
        return;
      }
      if (key.name === "return" || key.name === "enter") {
        finish();
        resolve(selected);
        return;
      }

      if (key.name === "up") selected = (selected - 1 + options.length) % options.length;
      else if (key.name === "down") selected = (selected + 1) % options.length;
      else if (char && /^[1-9]$/.test(char) && Number(char) <= options.length) {
        selected = Number(char) - 1;
      } else return;
      draw();
    };

    stdout.write(`${title}\n\x1b[?25l`);
    draw();
    emitKeypressEvents(stdin);
    stdin.on("keypress", onKeypress);
    stdin.setRawMode(true);
    stdin.resume();
  });
}
