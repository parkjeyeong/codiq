import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isNotFound, resolveInsideRoot } from "./paths.js";

/** 새 파일을 만든다. 내용이 같은 파일이 이미 있으면 아무것도 하지 않고 false를 반환한다. */
export async function createFile(
  rootDir: string,
  filePath: string,
  content: string,
  signal?: AbortSignal,
): Promise<boolean> {
  const targetPath = await resolveInsideRoot(rootDir, filePath);
  const existing = await readIfExists(targetPath);
  if (existing === content) return false;
  if (existing !== null) {
    throw new Error(
      `${filePath} 파일이 이미 존재합니다. read_file로 내용을 확인한 뒤 update_file로 수정하세요.`,
    );
  }

  signal?.throwIfAborted();
  await mkdir(path.dirname(targetPath), { recursive: true });
  await writeFile(targetPath, content, { encoding: "utf8", flag: "wx" });
  return true;
}

/** 파일에 정확히 한 번 나오는 oldText를 newText로 바꾼다. */
export async function updateFile(
  rootDir: string,
  filePath: string,
  oldText: string,
  newText: string,
  signal?: AbortSignal,
): Promise<void> {
  if (!oldText) throw new Error("old_text가 비어 있습니다.");

  const targetPath = await resolveInsideRoot(rootDir, filePath);
  const original = await readFile(targetPath, "utf8");
  const matches = original.split(oldText).length - 1;
  if (matches === 0) {
    throw new Error(
      `${filePath}에서 old_text를 찾지 못했습니다. read_file로 현재 내용을 확인하고 정확한 텍스트를 사용하세요.`,
    );
  }
  if (matches > 1) {
    throw new Error(
      `${filePath}에서 old_text가 여러 번 발견되었습니다. 앞뒤 줄을 포함해 더 구체적으로 지정하세요.`,
    );
  }

  signal?.throwIfAborted();
  // 문자열을 그대로 넘기면 newText 안의 $&, $$ 등이 치환 패턴으로 해석된다.
  await writeFile(
    targetPath,
    original.replace(oldText, () => newText),
    "utf8",
  );
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
