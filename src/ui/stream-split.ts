/**
 * 받는 중인 답변을 "지금 출력해도 되는 부분"과 "아직 바뀔 수 있는 부분"으로 나눈다.
 *
 * 다시 그리는 영역이 크면 답변이 끝나 영역이 줄어들 때 화면 아래에 빈 공간이 남는다.
 * 그래서 완성된 줄은 바로 한 번만 출력하고, 쓰는 중인 마지막 줄만 다시 그린다.
 *
 * 마크다운 렌더러는 코드 블록과 표 말고는 줄마다 따로 그리므로, 줄 단위로 나누어 그려도
 * 전체를 한 번에 그린 것과 같다. 코드 블록은 조각마다 블록으로 감싸 같은 모양을 유지하고,
 * 표는 열 너비가 전체 행에 따라 정해지므로 표가 끝날 때까지 기다린다.
 */
export interface SplitState {
  /** 열려 있는 코드 블록의 여는 표시(``` 등). 없으면 null */
  fence: string | null;
  /** 아직 출력하지 않은 빈 줄 수. 뒤에 내용이 오면 함께 출력하고, 답변 끝의 빈 줄은 버린다. */
  blankLines: number;
  /** 첫 내용 줄을 출력했는지. 답변 앞의 빈 줄은 버린다. */
  started: boolean;
}

export interface SplitResult {
  /** 출력할 마크다운 조각들. 각각 따로 그려도 된다. */
  pieces: string[];
  /** 조각으로 출력한 원문 길이 */
  consumed: number;
  state: SplitState;
}

export function createSplitState(): SplitState {
  return { fence: null, blankLines: 0, started: false };
}

/**
 * text 앞부분에서 출력할 조각을 떼어낸다.
 * final이면 쓰는 중인 마지막 줄과 끝나지 않은 표까지 모두 내보낸다.
 */
export function takeCompleteLines(text: string, state: SplitState, final = false): SplitResult {
  let { fence, blankLines, started } = state;
  const pieces: string[] = [];
  const lines = text.split("\n");
  // 마지막 요소는 줄바꿈으로 끝나지 않은, 아직 쓰는 중인 줄이다.
  const partial = lines.pop() ?? "";
  if (final && partial) lines.push(partial);

  let consumed = 0;
  let index = 0;
  // final일 때 넣은 마지막 줄 말고는 모두 뒤에 줄바꿈이 있다.
  const lastIndex = final && partial ? lines.length - 1 : -1;
  const lineEnd = (count: number) => {
    let length = 0;
    for (let offset = 0; offset < count; offset += 1) {
      const at = index + offset;
      length += lines[at].length + (at === lastIndex ? 0 : 1);
    }
    return length;
  };

  const emit = (body: string) => {
    const prefix = started ? "\n".repeat(blankLines) : "";
    pieces.push(prefix + body);
    blankLines = 0;
    started = true;
  };

  while (index < lines.length) {
    const line = lines[index];

    if (fence) {
      // 코드 블록 안의 줄은 조각마다 블록으로 감싸서 출력한다.
      const end = new RegExp(`^\\s*${fence[0]}{${fence.length},}\\s*$`);
      if (end.test(line)) {
        fence = null;
      } else {
        emit(`${fence}\n${line}\n${fence}`);
      }
      consumed += lineEnd(1);
      index += 1;
      continue;
    }

    if (!line.trim()) {
      if (started) blankLines += 1;
      consumed += lineEnd(1);
      index += 1;
      continue;
    }

    const fenceStart = /^\s*(`{3,}|~{3,})/.exec(line);
    if (fenceStart) {
      // 여는 줄은 언어 이름 한 줄만 그려진다.
      emit(line);
      fence = fenceStart[1];
      consumed += lineEnd(1);
      index += 1;
      continue;
    }

    if (line.includes("|")) {
      // 표일 수 있으므로 "|"가 든 줄이 끝날 때까지 모아서 한 번에 출력한다.
      let end = index;
      while (end < lines.length && lines[end].includes("|") && lines[end].trim()) end += 1;
      if (end === lines.length && !final) break;
      emit(lines.slice(index, end).join("\n"));
      consumed += lineEnd(end - index);
      index = end;
      continue;
    }

    emit(line);
    consumed += lineEnd(1);
    index += 1;
  }

  return { pieces, consumed, state: { fence, blankLines, started } };
}

/**
 * 아직 출력하지 않은 부분을 다시 그릴 때 쓸 내용.
 * 표는 열 너비가 모든 행에 따라 정해져 끝날 때까지 출력하지 않으므로, 받는 중에는 행 수만 알린다.
 * 그대로 그리면 다시 그리는 영역이 커져 표가 출력된 뒤 화면 아래에 빈 공간이 남는다.
 */
export function describePending(
  rest: string,
  state: SplitState,
): { markdown: string } | { tableRows: number } {
  if (!rest) return { markdown: "" };
  if (state.fence) return { markdown: `${state.fence}\n${rest}` };
  // 완성된 줄은 모두 출력하므로, 남은 부분에 줄바꿈이 있으면 표를 모으는 중이다.
  if (rest.includes("\n"))
    return { tableRows: rest.split("\n").filter((line) => line.trim()).length };
  return { markdown: rest };
}
