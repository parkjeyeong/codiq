import { readFile, unlink, writeFile } from "node:fs/promises";
import { buildDiff, type FileDiff } from "./diff.js";
import { isNotFound } from "./paths.js";

/** codiq가 실제로 반영한 파일 변경. /undo와 /diff에 쓴다. */
export interface AppliedEdit {
  /** 모델이 지정한, 작업 디렉터리 기준 경로 */
  path: string;
  absolutePath: string;
  /** 바꾸기 전 내용. 새로 만든 파일이면 null */
  before: string | null;
  after: string;
}

export interface RevertResult {
  path: string;
  outcome: "restored" | "deleted" | "conflict" | "failed";
  detail?: string;
}

/**
 * 변경을 나중 것부터 되돌린다. 그 사이에 파일이 다시 바뀌었으면 사용자의 작업을 덮어쓰지 않도록
 * 그 파일은 건너뛴다.
 */
export async function revertEdits(edits: AppliedEdit[]): Promise<RevertResult[]> {
  const results: RevertResult[] = [];
  const skipped = new Set<string>();
  for (const edit of [...edits].reverse()) {
    // 같은 파일의 나중 변경을 되돌리지 못했으면, 앞선 변경도 되돌릴 수 없다.
    if (skipped.has(edit.absolutePath)) continue;
    try {
      const current = await readIfExists(edit.absolutePath);
      if (current !== edit.after) {
        skipped.add(edit.absolutePath);
        results.push({
          path: edit.path,
          outcome: "conflict",
          detail: current === null ? "파일이 삭제되었습니다" : "그 뒤에 내용이 바뀌었습니다",
        });
        continue;
      }
      if (edit.before === null) {
        await unlink(edit.absolutePath);
        results.push({ path: edit.path, outcome: "deleted" });
      } else {
        await writeFile(edit.absolutePath, edit.before, "utf8");
        results.push({ path: edit.path, outcome: "restored" });
      }
    } catch (error) {
      skipped.add(edit.absolutePath);
      results.push({
        path: edit.path,
        outcome: "failed",
        detail: error instanceof Error ? error.message : String(error),
      });
    }
  }
  // 같은 파일을 여러 번 되돌렸으면 한 번만 보여준다. 마지막(가장 오래된 상태로 돌린) 결과를 남긴다.
  const byPath = new Map<string, RevertResult>();
  for (const result of results) byPath.set(result.path, result);
  return [...byPath.values()].reverse();
}

export interface SessionFileDiff {
  path: string;
  status: "created" | "modified" | "deleted";
  diff: FileDiff;
}

/** 이번 세션에서 처음 바꾸기 전 내용과 지금 내용을 파일별로 비교한다. 결과가 같아진 파일은 뺀다. */
export async function diffSession(edits: AppliedEdit[]): Promise<SessionFileDiff[]> {
  const originals = new Map<string, { path: string; before: string | null }>();
  for (const edit of edits) {
    if (!originals.has(edit.absolutePath)) {
      originals.set(edit.absolutePath, { path: edit.path, before: edit.before });
    }
  }

  const diffs: SessionFileDiff[] = [];
  for (const [absolutePath, { path, before }] of originals) {
    const current = await readIfExists(absolutePath).catch(() => null);
    if (current === before) continue;
    diffs.push({
      path,
      status: before === null ? "created" : current === null ? "deleted" : "modified",
      diff: buildDiff(before ?? "", current ?? ""),
    });
  }
  return diffs;
}

async function readIfExists(file: string): Promise<string | null> {
  try {
    return await readFile(file, "utf8");
  } catch (error) {
    if (isNotFound(error)) return null;
    throw error;
  }
}
