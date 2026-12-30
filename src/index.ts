#!/usr/bin/env node
import { Command, InvalidArgumentError } from 'commander';
import { render } from 'ink';
import React from 'react';
import 'dotenv/config';
import { clearStoredApiKey, readConfig, resolveApiKey, updateConfig } from './lib/config.js';
import { resolveEndpoint } from './lib/endpoint.js';
import { needsSetup, runSetup } from './lib/setup.js';
import type { CliOptions } from './types.js';
import { App } from './ui/App.js';
import { installImeCursor } from './ui/ime-cursor.js';
import { VERSION } from './version.js';

const program = new Command();

const DEFAULT_BASE_URL = 'https://ollama.com/api/chat';
const DEFAULT_MODEL = 'gpt-oss:20b';
const DEFAULT_SYSTEM_PROMPT =
  '당신은 shell에서 동작하는 프로젝트 분석가 및 코딩 도우미입니다. 현재 작업 디렉터리를 기준으로 프로젝트를 이해하고, 사용자의 질문에 맞게 설명, 분석, 수정 제안을 제공합니다.';

program
  .command('clear-key')
  .description('저장된 Ollama Cloud API Key를 삭제합니다.')
  .action(async () => {
    const removed = await clearStoredApiKey();
    if (removed) {
      console.log('저장된 Ollama Cloud API Key를 삭제했습니다.');
      return;
    }

    console.log('삭제할 저장된 Ollama Cloud API Key가 없습니다.');
  });

program
  .command('setup')
  .description('사용할 LLM 서버를 대화형으로 다시 설정합니다.')
  .action(async () => {
    await runSetup();
    await resolveApiKey((await readConfig()).baseUrl ?? DEFAULT_BASE_URL);
  });

program
  .command('config')
  .description('기본으로 사용할 서버 주소와 모델을 저장하거나 확인합니다.')
  .option('-m, --model <model>', '기본 모델명')
  .option('-u, --base-url <url>', '기본 API URL')
  .option('--context-size <tokens>', '컨텍스트 크기(토큰). 0이면 자동 감지', parseTokenCount)
  .option('--reset', '저장된 서버 주소, 모델, 컨텍스트 크기를 지우고 기본값으로 되돌립니다.')
  .action(
    async (options: {
      model?: string;
      baseUrl?: string;
      contextSize?: number;
      reset?: boolean;
    }) => {
      if (options.baseUrl) resolveEndpoint(options.baseUrl);
      if (options.reset) {
        await updateConfig({ baseUrl: undefined, model: undefined, contextSize: undefined });
      }
      // 서버를 바꾸면 이전 서버의 컨텍스트 크기는 맞지 않으므로 자동 감지로 되돌린다.
      if (options.baseUrl) await updateConfig({ baseUrl: options.baseUrl, contextSize: undefined });
      if (options.model) await updateConfig({ model: options.model });
      if (options.contextSize !== undefined) {
        await updateConfig({ contextSize: options.contextSize || undefined });
      }

      const config = await readConfig();
      console.log(`base-url: ${config.baseUrl ?? `${DEFAULT_BASE_URL} (기본값)`}`);
      console.log(`model: ${config.model ?? `${DEFAULT_MODEL} (기본값)`}`);
      console.log(`context-size: ${config.contextSize ?? '자동 감지'}`);
    },
  );

program
  .name('codiq')
  .description('Ollama Cloud와 로컬 LLM 서버를 지원하는 코딩 CLI')
  .version(VERSION)
  // config 뒤에 오는 --model, --base-url을 하위 명령의 옵션으로 처리한다.
  .enablePositionalOptions()
  .option('-m, --model <model>', `모델명 (기본값: 저장된 설정 또는 ${DEFAULT_MODEL})`)
  .option('-u, --base-url <url>', `API URL (기본값: 저장된 설정 또는 ${DEFAULT_BASE_URL})`)
  .option('-s, --system <text>', 'System 프롬프트', DEFAULT_SYSTEM_PROMPT)
  .option('-r, --resume', '이 폴더에서 나눈 이전 대화를 골라 이어서 시작합니다')
  .option(
    '--context-size <tokens>',
    '컨텍스트 크기(토큰). 기본값: 저장된 설정 또는 자동 감지',
    parseTokenCount,
  )
  .action(async (flags: Partial<CliOptions> & Pick<CliOptions, 'system'>) => {
    let config = await readConfig();
    if (!flags.baseUrl && needsSetup(config)) {
      await runSetup();
      config = await readConfig();
    }
    const options: CliOptions = {
      ...flags,
      model: flags.model ?? config.model ?? DEFAULT_MODEL,
      baseUrl: flags.baseUrl ?? config.baseUrl ?? DEFAULT_BASE_URL,
      contextSize: flags.contextSize || config.contextSize,
    };
    startApp(await resolveApiKey(options.baseUrl), options);
  });

try {
  await program.parseAsync();
} catch (error) {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}

function parseTokenCount(value: string): number {
  const tokens = Number(value);
  if (!Number.isInteger(tokens) || tokens < 0 || (tokens > 0 && tokens < 1024)) {
    throw new InvalidArgumentError('1024 이상의 정수(자동 감지는 0)를 입력하세요.');
  }
  return tokens;
}

function startApp(apiKey: string | null, options: CliOptions): void {
  // 실수로 종료하지 않도록 Ctrl+C는 App에서 두 번 눌러야 종료하게 처리한다.
  installImeCursor();
  render(React.createElement(App, { apiKey, options }), { exitOnCtrlC: false });
}
