import { updateConfig, type StoredConfig } from './config.js';
import { resolveEndpoint } from './endpoint.js';
import { askSelect, askText } from './prompt.js';

const DEFAULT_LOCAL_URL = 'http://localhost:8080';
const MODEL_LIST_TIMEOUT_MS = 5_000;

/** 서버도 Key도 정해지지 않았고 입력을 받을 수 있는 터미널이면 최초 설정이 필요하다. */
export function needsSetup(config: StoredConfig): boolean {
  const hasSettings =
    config.baseUrl || config.ollamaApiKey?.trim() || process.env.OLLAMA_API_KEY?.trim();
  return !hasSettings && Boolean(process.stdin.isTTY && process.stdout.isTTY);
}

/** 사용할 서버를 물어 저장한다. Ollama Cloud의 Key는 이후 resolveApiKey가 입력받는다. */
export async function runSetup(): Promise<void> {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('설정을 입력받을 수 있는 터미널이 없습니다. `codiq config`를 사용하세요.');
  }

  const server = await askSelect('사용할 LLM 서버를 선택하세요.', [
    'Ollama Cloud (API Key 필요)',
    '로컬 또는 직접 운영하는 서버 (llama.cpp, Ollama, LM Studio, vLLM 등)',
  ]);
  if (server === 0) {
    await updateConfig({ baseUrl: undefined, model: undefined, contextSize: undefined });
    return;
  }

  const { baseUrl, models } = await askServer();
  const model = await askModel(models);
  await updateConfig({ baseUrl, model, contextSize: undefined });
  console.log('설정을 저장했습니다. `codiq setup`으로 다시 바꿀 수 있습니다.');
}

async function askServer(): Promise<{ baseUrl: string; models: string[] }> {
  while (true) {
    const baseUrl = (await askText(`서버 주소 [${DEFAULT_LOCAL_URL}]: `)) || DEFAULT_LOCAL_URL;
    try {
      resolveEndpoint(baseUrl);
    } catch (error) {
      console.log((error as Error).message);
      continue;
    }

    console.log('서버에 연결하는 중...');
    try {
      return { baseUrl, models: await fetchModels(baseUrl) };
    } catch {
      console.log(`서버에 연결할 수 없습니다: ${baseUrl}`);
      const answer = await askText('그래도 이 주소를 사용할까요? [y/N]: ');
      if (/^y(es)?$/i.test(answer)) return { baseUrl, models: [] };
    }
  }
}

async function askModel(models: string[]): Promise<string> {
  if (models.length === 1) {
    console.log(`모델: ${models[0]}`);
    return models[0];
  }
  if (models.length > 1) return models[await askSelect('사용할 모델을 선택하세요.', models)];

  while (true) {
    const model = await askText('모델 목록을 가져오지 못했습니다. 모델명을 입력하세요: ');
    if (model) return model;
  }
}

/** 연결에 실패하면 예외를 던지고, 연결은 되지만 목록을 주지 않는 서버면 빈 배열을 반환한다. */
export async function fetchModels(baseUrl: string): Promise<string[]> {
  const { url, kind, isCloud } = resolveEndpoint(baseUrl);
  const listUrl =
    kind === 'ollama'
      ? url.replace(/\/api\/chat$/, '/api/tags')
      : url.replace(/\/chat\/completions$/, '/models');
  const apiKey = isCloud ? undefined : process.env.CODIQ_API_KEY?.trim();
  const response = await fetch(listUrl, {
    headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    signal: AbortSignal.timeout(MODEL_LIST_TIMEOUT_MS),
  });
  if (!response.ok) return [];

  const data: any = await response.json().catch(() => null);
  const entries = kind === 'ollama' ? data?.models : data?.data;
  if (!Array.isArray(entries)) return [];
  return entries
    .map((entry) => (kind === 'ollama' ? entry?.name : entry?.id))
    .filter((name): name is string => typeof name === 'string' && name.length > 0);
}
