import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { PACKAGE_NAME, VERSION } from '../version.js';
import { CONFIG_DIR } from './config.js';

const REGISTRY_URL = 'https://registry.npmjs.org';
const CACHE_PATH = `${CONFIG_DIR}/update-check.json`;
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 3_000;

export interface UpdateInfo {
  current: string;
  latest: string;
  command: string;
}

interface UpdateCache {
  checkedAt: number;
  latest: string;
}

/**
 * npm에 더 새 버전이 있으면 알려준다. 하루에 한 번만 조회하고, 실패하면 조용히 null을 반환한다.
 * CODIQ_NO_UPDATE_CHECK=1 이거나 CI 환경이면 조회하지 않는다.
 */
export async function checkForUpdate(signal?: AbortSignal): Promise<UpdateInfo | null> {
  if (process.env.CODIQ_NO_UPDATE_CHECK || process.env.CI) return null;

  try {
    const latest = (await readFreshCache()) ?? (await fetchLatestVersion(signal));
    if (!latest || !isNewer(latest, VERSION)) return null;
    return { current: VERSION, latest, command: `npm i -g ${PACKAGE_NAME}@latest` };
  } catch {
    return null;
  }
}

async function readFreshCache(): Promise<string | null> {
  try {
    const cache = JSON.parse(await readFile(CACHE_PATH, 'utf8')) as UpdateCache;
    const isFresh = Date.now() - cache.checkedAt < CHECK_INTERVAL_MS;
    return isFresh && typeof cache.latest === 'string' ? cache.latest : null;
  } catch {
    return null;
  }
}

async function fetchLatestVersion(signal?: AbortSignal): Promise<string | null> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
  const response = await fetch(`${REGISTRY_URL}/${PACKAGE_NAME}/latest`, {
    headers: { Accept: 'application/json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) return null;

  const { version } = (await response.json()) as { version?: unknown };
  if (typeof version !== 'string') return null;
  const cache: UpdateCache = { checkedAt: Date.now(), latest: version };
  await mkdir(CONFIG_DIR, { recursive: true });
  await writeFile(CACHE_PATH, JSON.stringify(cache), 'utf8');
  return version;
}

/** x.y.z 형식만 비교한다. 1.0.0-beta 같은 시험 버전은 안내하지 않는다. */
export function isNewer(latest: string, current: string): boolean {
  const parse = (version: string) =>
    /^v?(\d+)\.(\d+)\.(\d+)$/.exec(version.trim())?.slice(1).map(Number) ?? null;
  const next = parse(latest);
  const now = parse(current);
  if (!next || !now) return false;
  for (let index = 0; index < 3; index += 1) {
    if (next[index] !== now[index]) return next[index] > now[index];
  }
  return false;
}
