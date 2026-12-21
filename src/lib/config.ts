import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { resolveEndpoint } from "./endpoint.js";
import { isNotFound } from "./paths.js";

export const CONFIG_DIR = path.join(os.homedir(), ".codiq");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

export interface StoredConfig {
  ollamaApiKey?: string;
  baseUrl?: string;
  model?: string;
  /** 컨텍스트 크기(토큰). 없으면 서버에 물어 알아낸다. */
  contextSize?: number;
}

/** 저장된 Key만 지우고 서버 주소와 모델은 남긴다. 저장된 Key가 없으면 false를 반환한다. */
export async function clearStoredApiKey(): Promise<boolean> {
  const config = await readConfig();
  if (!config.ollamaApiKey) return false;
  await updateConfig({ ollamaApiKey: undefined });
  return true;
}

/**
 * Ollama Cloud는 환경 변수 → 저장된 설정 파일 → 터미널 입력 순으로 API Key를 찾는다.
 * 다른 서버에는 Cloud Key를 보내지 않고, CODIQ_API_KEY가 있을 때만 그 값을 쓴다.
 */
export async function resolveApiKey(baseUrl: string): Promise<string | null> {
  if (!resolveEndpoint(baseUrl).isCloud) return process.env.CODIQ_API_KEY?.trim() || null;

  const envKey = process.env.OLLAMA_API_KEY?.trim();
  if (envKey) return envKey;

  const storedKey = (await readConfig()).ollamaApiKey?.trim();
  if (storedKey) return storedKey;

  const enteredKey = await promptForApiKey();
  await updateConfig({ ollamaApiKey: enteredKey });
  console.log("Ollama Cloud API Key 설정이 완료되었습니다.");
  return enteredKey;
}

export async function readConfig(): Promise<StoredConfig> {
  let raw: string;
  try {
    raw = await readFile(CONFIG_PATH, "utf8");
  } catch (error) {
    if (isNotFound(error)) return {};
    throw error;
  }

  try {
    return (JSON.parse(raw) as StoredConfig | null) ?? {};
  } catch {
    throw new Error(`설정 파일을 읽을 수 없습니다. JSON 형식을 확인하세요: ${CONFIG_PATH}`);
  }
}

/** 기존 설정에 덮어쓴다. 값이 undefined인 항목은 삭제된다. */
export async function updateConfig(changes: StoredConfig): Promise<void> {
  const config = { ...(await readConfig()), ...changes };
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify(config, null, 2), { encoding: "utf8", mode: 0o600 });
  // mode는 새 파일에만 적용되므로 기존 파일의 권한도 맞춘다.
  await chmod(CONFIG_PATH, 0o600);
}

async function promptForApiKey(): Promise<string> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error(
      "Ollama Cloud API Key가 설정되지 않았고 입력을 받을 수 있는 터미널이 없습니다.",
    );
  }

  console.log("Ollama Cloud API Key가 설정되지 않았습니다.");
  console.log("최초 1회만 입력하면 사용자 설정에 저장해 재사용합니다.");

  const apiKey = await readHiddenInput("Ollama Cloud API Key: ");
  if (!apiKey.trim()) {
    throw new Error("Ollama Cloud API Key가 비어 있습니다.");
  }
  return apiKey.trim();
}

/** 입력한 글자를 `*`로 가리면서 한 줄을 읽는다. */
async function readHiddenInput(prompt: string): Promise<string> {
  return await new Promise<string>((resolve, reject) => {
    const stdin = process.stdin;
    const stdout = process.stdout;
    const wasRaw = stdin.isRaw;
    let value = "";

    const cleanup = () => {
      stdin.off("data", onData);
      if (stdin.isTTY) stdin.setRawMode(wasRaw ?? false);
      stdin.pause();
      stdout.write("\n");
    };

    const onData = (chunk: string) => {
      // Ctrl+C
      if (chunk === "\u0003") {
        cleanup();
        reject(new Error("입력이 취소되었습니다."));
        return;
      }

      if (chunk === "\r" || chunk === "\n") {
        cleanup();
        resolve(value);
        return;
      }

      // Backspace
      if (chunk === "\u007f") {
        if (value.length > 0) {
          value = value.slice(0, -1);
          stdout.write("\b \b");
        }
        return;
      }

      value += chunk;
      stdout.write("*");
    };

    stdout.write(prompt);
    stdin.setEncoding("utf8");
    if (stdin.isTTY) stdin.setRawMode(true);
    stdin.resume();
    stdin.on("data", onData);
  });
}
