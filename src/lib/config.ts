import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const CONFIG_DIR = path.join(os.homedir(), ".codiq");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

interface StoredConfig {
  ollamaApiKey?: string;
}

export async function clearStoredApiKey(): Promise<boolean> {
  try {
    await rm(CONFIG_PATH, { force: true });
    return true;
  } catch {
    return false;
  }
}

/** 환경 변수 → 저장된 설정 파일 → 터미널 입력 순으로 API Key를 찾는다. */
export async function resolveApiKey(): Promise<string> {
  const envKey = process.env.OLLAMA_API_KEY?.trim();
  if (envKey) return envKey;

  const storedKey = await readStoredApiKey();
  if (storedKey) return storedKey;

  const enteredKey = await promptForApiKey();
  await saveApiKey(enteredKey);
  console.log("Ollama Cloud API Key 설정이 완료되었습니다.");
  return enteredKey;
}

async function readStoredApiKey(): Promise<string | null> {
  try {
    const raw = await readFile(CONFIG_PATH, "utf8");
    return (JSON.parse(raw) as StoredConfig).ollamaApiKey?.trim() || null;
  } catch {
    return null;
  }
}

async function saveApiKey(apiKey: string): Promise<void> {
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CONFIG_PATH, JSON.stringify({ ollamaApiKey: apiKey }, null, 2), "utf8");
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
