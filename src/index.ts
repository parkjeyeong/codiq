#!/usr/bin/env node
import { Command } from "commander";
import { render } from "ink";
import React from "react";
import "dotenv/config";
import { clearStoredApiKey, resolveApiKey } from "./lib/config.js";
import type { CliOptions } from "./types.js";
import { App } from "./ui/App.js";

const program = new Command();

const DEFAULT_BASE_URL = "https://ollama.com/api/chat";
const DEFAULT_MODEL = "gpt-oss:20b";
const DEFAULT_SYSTEM_PROMPT =
  "당신은 shell에서 동작하는 프로젝트 분석가 및 코딩 도우미입니다. 현재 작업 디렉터리를 기준으로 프로젝트를 이해하고, 사용자의 질문에 맞게 설명, 분석, 수정 제안을 제공합니다.";

program
  .command("clear-key")
  .description("저장된 Ollama Cloud API Key를 삭제합니다.")
  .action(async () => {
    const removed = await clearStoredApiKey();
    if (removed) {
      console.log("저장된 Ollama Cloud API Key를 삭제했습니다.");
      return;
    }

    console.log("삭제할 저장된 Ollama Cloud API Key가 없습니다.");
  });

program
  .name("codiq")
  .description("A simple Ollama Cloud CLI tool")
  .version("1.0.0")
  .option("-m, --model <model>", "모델명", DEFAULT_MODEL)
  .option("-u, --base-url <url>", "API URL", DEFAULT_BASE_URL)
  .option("-s, --system <text>", "System 프롬프트", DEFAULT_SYSTEM_PROMPT)
  .option("--stream", "스트리밍 출력", true)
  .action(async (options: CliOptions) => {
    const apiKey = await resolveApiKey();
    startApp(apiKey, options);
  });

await program.parseAsync();

function startApp(apiKey: string, options: CliOptions): void {
  render(React.createElement(App, { apiKey, options }), { exitOnCtrlC: true });
}
