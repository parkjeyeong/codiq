import { lstat, realpath } from "node:fs/promises";
import path from "node:path";

const ENV_TEMPLATE_SUFFIXES = [".example", ".sample", ".template"];

/**
 * 상대 경로를 작업 디렉터리 안의 절대 경로로 바꾼다.
 * 심볼릭 링크를 따라간 실제 위치가 작업 디렉터리 밖이면 예외를 던진다.
 */
export async function resolveInsideRoot(rootDir: string, filePath: string): Promise<string> {
  const resolved = path.resolve(rootDir, filePath);
  if (path.isAbsolute(filePath) || !isInside(rootDir, resolved)) throw outsideError(filePath);

  const realRoot = await realpath(rootDir);
  let current = resolved;
  while (true) {
    try {
      if (!isInside(realRoot, await realpath(current))) throw outsideError(filePath);
      return resolved;
    } catch (error) {
      if (!isNotFound(error)) throw error;
      // 대상이 없는 링크는 실제 위치를 확인할 수 없으므로 거부한다.
      if (await entryExists(current)) throw outsideError(filePath);
      // 아직 없는 파일이면 존재하는 가장 가까운 상위 디렉터리로 판단한다.
      current = path.dirname(current);
    }
  }
}

/** API Key 등이 들어 있을 수 있는 .env 계열 파일인지 확인한다. 예시 파일은 제외한다. */
export function isSecretFile(filePath: string): boolean {
  const name = path.basename(filePath).toLowerCase();
  return name.startsWith(".env") && !ENV_TEMPLATE_SUFFIXES.some((suffix) => name.endsWith(suffix));
}

export function isNotFound(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === "ENOENT";
}

function isInside(rootDir: string, target: string): boolean {
  const relative = path.relative(rootDir, target);
  return relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function entryExists(target: string): Promise<boolean> {
  try {
    await lstat(target);
    return true;
  } catch (error) {
    if (isNotFound(error)) return false;
    throw error;
  }
}

function outsideError(filePath: string): Error {
  return new Error(`작업 디렉터리 밖의 경로는 사용할 수 없습니다: ${filePath}`);
}
