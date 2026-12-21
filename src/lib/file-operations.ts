import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { isNotFound, resolveInsideRoot } from "./paths.js";

/** 승인을 받기 전에 계산해 둔 파일 변경. applyPlan으로 실제로 반영한다. */
export interface FilePlan {
  type: "create" | "update";
  path: string;
  /** update일 때 계획을 세운 시점의 내용. 승인을 기다리는 동안 바뀌었는지 확인하는 데 쓴다. */
  original: string | null;
  updated: string;
}

/** 새 파일을 만드는 계획. 내용이 같은 파일이 이미 있으면 null을 반환한다. */
export async function planCreate(
  rootDir: string,
  filePath: string,
  content: string,
): Promise<FilePlan | null> {
  const existing = await readIfExists(await resolveInsideRoot(rootDir, filePath));
  if (existing === content) return null;
  if (existing !== null) {
    throw new Error(
      `${filePath} 파일이 이미 존재합니다. read_file로 내용을 확인한 뒤 update_file로 수정하세요.`,
    );
  }
  return { type: "create", path: filePath, original: null, updated: content };
}

/** 파일에 정확히 한 번 나오는 oldText를 newText로 바꾸는 계획. */
export async function planUpdate(
  rootDir: string,
  filePath: string,
  oldText: string,
  newText: string,
): Promise<FilePlan> {
  if (!oldText) throw new Error("old_text가 비어 있습니다.");

  const original = await readFile(await resolveInsideRoot(rootDir, filePath), "utf8");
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

  // 문자열을 그대로 넘기면 newText 안의 $&, $$ 등이 치환 패턴으로 해석된다.
  const updated = original.replace(oldText, () => newText);
  return { type: "update", path: filePath, original, updated };
}

/** 계획을 반영한다. 승인을 기다리는 동안 파일이 바뀌었으면 덮어쓰지 않는다. */
export async function applyPlan(
  rootDir: string,
  plan: FilePlan,
  signal?: AbortSignal,
): Promise<void> {
  signal?.throwIfAborted();
  // 승인을 기다리는 동안 경로가 링크로 바뀌었을 수 있으므로 다시 확인한다.
  const targetPath = await resolveInsideRoot(rootDir, plan.path);

  if (plan.type === "create") {
    await mkdir(path.dirname(targetPath), { recursive: true });
    try {
      await writeFile(targetPath, plan.updated, { encoding: "utf8", flag: "wx" });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      throw new Error(`${plan.path} 파일이 그 사이에 생성되었습니다. 다시 확인하세요.`);
    }
    return;
  }

  const current = await readFile(targetPath, "utf8");
  if (current !== plan.original) {
    throw new Error(`${plan.path} 파일이 그 사이에 바뀌었습니다. 다시 읽은 뒤 수정하세요.`);
  }
  await writeFile(targetPath, plan.updated, "utf8");
}

async function readIfExists(filePath: string): Promise<string | null> {
  try {
    return await readFile(filePath, "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
