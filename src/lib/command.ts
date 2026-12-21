import { spawn } from "node:child_process";

export const DEFAULT_COMMAND_TIMEOUT_SECONDS = 120;
export const MAX_COMMAND_TIMEOUT_SECONDS = 600;
/** 모델에 돌려줄 출력의 최대 길이. 넘으면 앞부분 일부와 뒷부분을 남긴다(오류는 보통 끝에 나온다). */
const MAX_OUTPUT_CHARS = 12_000;
const HEAD_CHARS = 2_000;
/** 메모리를 지키기 위해 모아 두는 출력의 최대 길이 */
const MAX_BUFFER_CHARS = 1_000_000;
const KILL_GRACE_MS = 2_000;

export interface CommandResult {
  command: string;
  /** 정상 종료면 종료 코드, 신호로 끝났으면 null */
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  /** stdout과 stderr를 나온 순서대로 합친 출력. 길면 중간을 생략한다. */
  output: string;
}

/**
 * 작업 디렉터리에서 셸 명령을 실행하고 출력을 모은다.
 * 입력을 받지 않으므로 대화형 명령은 바로 끝나거나 시간 초과로 종료된다.
 * 중단하거나 시간이 지나면 명령이 만든 하위 프로세스까지 함께 종료한다.
 */
export function runShellCommand(
  command: string,
  options: { cwd: string; timeoutSeconds?: number; signal?: AbortSignal },
): Promise<CommandResult> {
  const timeoutSeconds = Math.min(
    Math.max(options.timeoutSeconds ?? DEFAULT_COMMAND_TIMEOUT_SECONDS, 1),
    MAX_COMMAND_TIMEOUT_SECONDS,
  );
  const isWindows = process.platform === "win32";
  const startedAt = Date.now();

  return new Promise((resolve, reject) => {
    options.signal?.throwIfAborted();
    const child = spawn(command, {
      cwd: options.cwd,
      shell: true,
      // 하위 프로세스를 한꺼번에 종료할 수 있도록 별도 프로세스 그룹으로 실행한다.
      detached: !isWindows,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
      env: {
        ...process.env,
        // 페이저나 감시 모드, 대화형 질문 때문에 멈추지 않게 한다.
        CI: process.env.CI ?? "1",
        PAGER: "cat",
        GIT_PAGER: "cat",
        GIT_TERMINAL_PROMPT: "0",
      },
    });

    let output = "";
    let dropped = 0;
    let timedOut = false;
    let killTimer: NodeJS.Timeout | undefined;
    const append = (chunk: Buffer) => {
      output += chunk.toString("utf8");
      if (output.length > MAX_BUFFER_CHARS) {
        // 앞부분은 남기고 그 뒤를 버려, 끝부분이 계속 들어올 자리를 만든다.
        const cut = output.length - MAX_BUFFER_CHARS / 2;
        dropped += cut - HEAD_CHARS;
        output = output.slice(0, HEAD_CHARS) + output.slice(cut);
      }
    };
    child.stdout.on("data", append);
    child.stderr.on("data", append);

    const kill = () => {
      if (child.exitCode !== null || child.signalCode !== null) return;
      killTree(child.pid, "SIGTERM", isWindows, child);
      killTimer = setTimeout(() => killTree(child.pid, "SIGKILL", isWindows, child), KILL_GRACE_MS);
      killTimer.unref();
    };
    const timer = setTimeout(() => {
      timedOut = true;
      kill();
    }, timeoutSeconds * 1000);
    const onAbort = () => kill();
    options.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = () => {
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      options.signal?.removeEventListener("abort", onAbort);
    };

    child.on("error", (error) => {
      finish();
      reject(error);
    });
    child.on("close", (code) => {
      finish();
      if (options.signal?.aborted) {
        reject(options.signal.reason);
        return;
      }
      resolve({
        command,
        exitCode: code,
        timedOut,
        durationMs: Date.now() - startedAt,
        output: shorten(stripAnsi(output), dropped),
      });
    });
  });
}

/** 모델에 돌려줄 결과 */
export function formatCommandResult(result: CommandResult, timeoutSeconds: number): string {
  const seconds = (result.durationMs / 1000).toFixed(1);
  const status = result.timedOut
    ? `시간 초과(${timeoutSeconds}초)로 종료했습니다. 끝나지 않는 명령(서버, 감시 모드 등)은 실행하지 마세요.`
    : result.exitCode === null
      ? "신호로 종료되었습니다."
      : `종료 코드 ${result.exitCode}`;
  return [
    `$ ${result.command}`,
    `${status} (${seconds}초)`,
    result.output.trim() ? `출력:\n${result.output.trimEnd()}` : "(출력 없음)",
  ].join("\n");
}

function killTree(
  pid: number | undefined,
  signal: NodeJS.Signals,
  isWindows: boolean,
  child: { kill: (signal: NodeJS.Signals) => boolean },
): void {
  if (pid === undefined) return;
  try {
    if (isWindows) {
      // Windows에는 프로세스 그룹 신호가 없으므로 taskkill로 하위 프로세스까지 종료한다.
      spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore", windowsHide: true });
    } else {
      process.kill(-pid, signal);
    }
  } catch {
    try {
      child.kill(signal);
    } catch {
      // 이미 끝났다.
    }
  }
}

function shorten(text: string, alreadyDropped: number): string {
  if (text.length <= MAX_OUTPUT_CHARS && alreadyDropped === 0) return text;
  const tail = MAX_OUTPUT_CHARS - HEAD_CHARS;
  const omitted = Math.max(text.length - MAX_OUTPUT_CHARS, 0) + alreadyDropped;
  return `${text.slice(0, HEAD_CHARS)}\n... (중간 ${omitted.toLocaleString("en-US")}자 생략) ...\n${text.slice(-tail)}`;
}

function stripAnsi(text: string): string {
  // 색상 코드와 진행 표시줄의 줄 덮어쓰기(\r)를 정리해 읽을 수 있는 텍스트만 남긴다.
  return text
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "")
    .replace(/\x1b\][^\x07]*(\x07|\x1b\\)/g, "")
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((line) => line.slice(line.lastIndexOf("\r") + 1))
    .join("\n");
}
