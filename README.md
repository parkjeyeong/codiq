# Codiq CLI

Codiq는 터미널에서 프로젝트 폴더를 그대로 열어 두고 대화하며 코드를 읽고, 고치고, 명령을 실행하는 코딩 에이전트입니다. **Ollama Cloud**와 **로컬 LLM 서버**(llama.cpp, Ollama, LM Studio, vLLM 등)를 지원하므로, 내 PC의 GPU로 돌리는 모델로도 API 비용 없이 사용할 수 있습니다.

```
> src/lib/endpoint.ts 에 있는 resolveEndpoint 가 하는 일 설명해줘

● resolveEndpoint는 입력한 서버 주소를 보고 어떤 API로 호출할지 정합니다. ...
```

## 특징

- **프로젝트를 직접 탐색**: 모델이 필요한 파일을 스스로 찾고(`list_files`, `search_code`) 읽어서(`read_file`) 답합니다. 미리 프로젝트 전체를 보내지 않으므로 작은 컨텍스트에서도 동작합니다.
- **승인 후 반영**: 파일을 만들거나 고치기 전에 변경 내용(diff)을 보여주고, 명령을 실행하기 전에도 승인을 받습니다. `a` 를 누르면 codiq를 끄거나 `/clear` 하기 전까지 같은 종류(파일 변경 또는 명령)는 묻지 않고 반영합니다.
- **이전 대화 이어가기**: 대화는 질문마다 자동으로 저장되며, `codiq --resume` 이나 `/resume` 으로 이 폴더에서 나눈 이전 대화를 골라 이어갑니다.
- **되돌리기**: `/undo` 로 직전 요청의 파일 변경을 되돌리고, `/diff` 로 이번 세션에서 바뀐 내용을 확인합니다.
- **로컬 LLM 지원**: 처음 실행할 때 서버 주소만 입력하면 모델 목록을 불러와 고를 수 있습니다. 로컬 서버는 API Key가 필요 없습니다.
- **읽기 좋은 답변**: 답변의 마크다운(제목, 목록, 코드 블록, 표)을 터미널에 맞게 그려 줍니다.
- **프로젝트 지침**: `CODIQ.md` 에 규칙을 적어 두면 매 질문에 적용됩니다.

## 필요 환경

- Node.js 20.3 이상
- **tool calling** 을 지원하는 모델과 서버
  - 예: Ollama Cloud, llama.cpp(`llama-server`), Ollama, LM Studio, vLLM
  - 로컬에서 gpt-oss-20b, Qwen 계열 모델로 동작을 확인했습니다.

## 설치

```bash
npm i -g codiq-cli
```

> 예전 패키지 `@fullkkk/codiq` 를 배포하던 npm 계정에 접근할 수 없게 되어, 새 계정에서 `codiq-cli` 라는 이름으로 배포합니다. `@fullkkk/codiq` 는 더 이상 업데이트되지 않습니다. 예전 패키지가 설치되어 있으면 `codiq` 명령이 겹쳐 설치에 실패하므로 먼저 지워 주세요. 설정(`~/.codiq`)은 그대로 이어집니다.
>
> ```bash
> npm uninstall -g @fullkkk/codiq
> ```

## 시작하기

작업할 프로젝트 폴더에서 실행합니다.

```bash
cd my-project
codiq
```

처음 실행하면 사용할 서버를 선택합니다.

- **Ollama Cloud**: API Key를 한 번 입력하면 `~/.codiq/config.json` 에 저장되어 다음부터는 묻지 않습니다.
- **로컬 또는 직접 운영하는 서버**: 주소(예: `http://localhost:8080`)를 입력하면 서버의 모델 목록을 불러와 고를 수 있습니다.

설정은 저장되므로 이후에는 `codiq` 만 실행하면 됩니다. 나중에 바꾸려면 `codiq setup` 을 실행하세요.

### 서버와 모델을 명령으로 지정하기

```bash
# llama.cpp, LM Studio, vLLM 등 OpenAI 호환 서버
codiq config --base-url http://localhost:8080 --model gpt-oss-20b

# 로컬 Ollama
codiq config --base-url http://localhost:11434/api/chat --model gpt-oss:20b

codiq config           # 현재 설정 확인
codiq config --reset   # Ollama Cloud 기본값으로 되돌리기

# 저장하지 않고 이번 실행에만 다른 서버나 모델 사용
codiq --base-url http://localhost:8080 --model qwen3
```

- 주소가 `/api/chat` 으로 끝나면 Ollama API, 그 외에는 OpenAI 호환 API로 호출합니다. 경로가 없거나 `/v1` 로 끝나면 `/v1/chat/completions` 를 자동으로 붙입니다.
- 컨텍스트 크기는 서버에서 자동으로 알아냅니다. 알 수 없으면 8K로 가정하며, 직접 지정하려면 `codiq config --context-size 32768` 을 사용하세요.

## 명령어

입력창에 `/` 를 치면 실행할 수 있는 명령 목록이 나옵니다. `↑` `↓` 로 고르고 `Enter` 로 실행하거나, 이름을 직접 입력해도 됩니다. `Tab` 은 이름을 완성하고, `Esc` 는 목록을 닫습니다.

| 명령                     | 설명                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `/clear`                 | 대화 내용과 자동 승인(`a`)을 지우고 새로 시작합니다. 파일 변경 기록(`/undo`, `/diff`)은 남습니다.                                 |
| `/model [모델] [--save]` | 현재 모델을 보여주거나 바꿉니다. `/model ` 뒤에 서버의 모델 목록이 나옵니다. `--save` 를 붙이면 다음 실행부터도 그 모델을 씁니다. |
| `/resume [대화]`         | 이 폴더에서 나눈 이전 대화 목록을 보여주고, 고른 대화를 이어갑니다.                                                               |
| `/undo`                  | 직전 요청에서 codiq가 바꾼 파일을 되돌립니다. 여러 번 입력하면 그 이전 요청도 차례로 되돌립니다.                                  |
| `/diff`                  | 이번 세션에서 codiq가 바꾼 파일을 처음 상태와 비교해 보여줍니다.                                                                  |
| `/init`                  | 프로젝트를 분석해 `CODIQ.md` 지침 파일을 만듭니다(승인 후 생성).                                                                  |
| `/help`                  | 사용법과 명령 목록을 봅니다.                                                                                                      |
| `/exit`                  | 종료합니다.                                                                                                                       |

### 이전 대화 이어가기

대화는 질문을 마칠 때마다 `~/.codiq/sessions/` 에 저장되고, 프로젝트 폴더마다 최근 20개까지 남습니다. `/resume` 이나 `codiq --resume` 을 실행하면 이 폴더에서 나눈 대화가 최근 것부터 나오며, `↑` `↓` 로 고르고 `Enter` 로 불러옵니다. 가장 최근 대화를 이어가려면 `Enter` 만 누르면 됩니다.

- 불러온 대화는 최근 질문 10개까지 화면에 다시 보여주고, 모델에는 읽은 파일 내용을 포함한 전체 기록을 이어서 보냅니다.
- `/clear` 를 하면 새 대화로 시작하고, 이전 대화는 목록에 그대로 남습니다.
- 파일 변경 기록(`/undo`, `/diff`)과 자동 승인(`a`)은 이어지지 않습니다.
- 저장된 대화에는 읽은 파일 내용과 명령 출력이 들어 있으므로, 내 계정만 읽을 수 있는 권한으로 저장합니다.

### 되돌리기

`/undo` 는 되돌리기 전에 파일이 codiq가 바꾼 상태 그대로인지 확인하고, 그 뒤에 직접 고친 파일은 덮어쓰지 않고 건너뜁니다. 변경 기록은 codiq를 켜 둔 동안만 유지되며, 모델이 실행한 명령으로 바뀐 파일은 되돌리지 않습니다.

## 입력

| 키                                       | 동작                                                          |
| ---------------------------------------- | ------------------------------------------------------------- |
| `Enter`                                  | 전송                                                          |
| `Shift+Enter`                            | 줄바꿈 (아래 터미널 설정 참고)                                |
| `Ctrl+J`, 줄 끝의 `\` + `Enter`          | 줄바꿈 (Shift+Enter를 쓸 수 없는 터미널용)                    |
| `↑` `↓`                                  | 여러 줄이면 줄 이동, 첫 줄·마지막 줄에서는 이전 입력 불러오기 |
| `←` `→`, `Home`/`End`(`Ctrl+A`/`Ctrl+E`) | 커서 이동                                                     |
| `Ctrl+U`, `Ctrl+K`, `Ctrl+W`             | 커서 앞 지우기, 커서 뒤 지우기, 앞 단어 지우기                |
| `Esc`                                    | 답변 중단                                                     |
| `Ctrl+C` 두 번(1초 안)                   | 종료                                                          |

여러 줄을 붙여넣으면 전송하지 않고 그대로 입력됩니다. 이전 입력은 켜 둔 동안만 기억합니다.

<details>
<summary><b>Shift+Enter 설정</b></summary>

대부분의 터미널은 Shift+Enter를 Enter와 같은 신호로 보내기 때문에, 그대로 누르면 줄바꿈 대신 전송됩니다. 터미널에서 Shift+Enter가 `ESC [13;2u` 를 보내도록 한 번 설정하세요. kitty 키보드 프로토콜이나 xterm modifyOtherKeys를 쓰는 터미널은 설정 없이 동작합니다.

**Windows Terminal** (WSL 포함): 설정(`Ctrl+,`) → 왼쪽 아래 "JSON 파일 열기" → `actions` 배열에 추가합니다.

```json
{ "command": { "action": "sendInput", "input": "\u001b[13;2u" }, "keys": "shift+enter" }
```

**VS Code 터미널**: 명령 팔레트 → "Preferences: Open Keyboard Shortcuts (JSON)" 에 추가합니다.

```json
{
  "key": "shift+enter",
  "command": "workbench.action.terminal.sendSequence",
  "args": { "text": "\u001b[13;2u" },
  "when": "terminalFocus"
}
```

**iTerm2**: Settings → Profiles → Keys → Key Mappings → `+` → Shift+Enter, "Send Escape Sequence", `[13;2u`.

설정한 Shift+Enter는 다른 프로그램에서도 같은 신호를 보냅니다. 대부분의 셸과 편집기는 이를 무시하거나 Enter로 처리하지만, 문제가 생기면 설정을 지우고 `Ctrl+J` 를 사용하세요.

</details>

## 프로젝트 지침 (CODIQ.md)

프로젝트 폴더에 `CODIQ.md` 를 두면 매 질문마다 모델에 지침으로 전달됩니다. 모든 프로젝트에 적용할 지침은 `~/.codiq/CODIQ.md` 에 둡니다. git 저장소 안에서는 저장소 최상위부터 실행한 폴더까지 각 폴더의 `CODIQ.md` 를 모두 읽으므로, 하위 폴더에서 실행해도 프로젝트 지침이 적용됩니다. 여러 개가 있으면 모두 적용되며 하위 폴더의 지침이 우선합니다. 질문할 때마다 다시 읽으므로 실행 중에 고쳐도 바로 반영됩니다.

```markdown
# 규칙

- 항상 한국어로 답하세요.
- 코드를 고친 뒤에는 `npm run typecheck` 로 확인하세요.
- 테스트 파일은 만들지 마세요.
```

`/init` 으로 프로젝트를 분석해 초안을 만들 수 있습니다. 대화 중에 "앞으로 ...해줘, 기억해" 라고 하면 모델이 `CODIQ.md` 에 추가하자고 제안합니다(파일 변경이므로 승인이 필요합니다). 파일 하나에서 최대 16,000자까지 읽습니다.

## CLI 명령과 옵션

| 명령              | 설명                                                                             |
| ----------------- | -------------------------------------------------------------------------------- |
| `codiq`           | 현재 폴더에서 대화를 시작합니다.                                                 |
| `codiq setup`     | 사용할 서버와 모델을 대화형으로 다시 설정합니다.                                 |
| `codiq config`    | 서버 주소(`--base-url`), 모델(`--model`), 컨텍스트 크기를 저장하거나 확인합니다. |
| `codiq clear-key` | 저장된 Ollama Cloud API Key를 삭제합니다. 다음 실행 때 다시 입력받습니다.        |
| `codiq --help`    | 옵션과 사용법을 보여줍니다.                                                      |

`codiq` 실행 옵션: `-r, --resume`(이전 대화를 골라 이어서 시작), `-m, --model <모델>`, `-u, --base-url <주소>`, `-s, --system <프롬프트>`, `--context-size <토큰>`. 옵션으로 지정한 값은 이번 실행에만 적용됩니다.

## 환경 변수

- `OLLAMA_API_KEY` : Ollama Cloud API Key. 지정하면 입력 없이 바로 사용합니다.
- `CODIQ_API_KEY` : Ollama Cloud가 아닌 서버에 API Key가 필요할 때 사용합니다.
- `CODIQ_NO_UPDATE_CHECK` : `1` 로 지정하면 업데이트 확인을 하지 않습니다.

## 보안

- 저장된 Ollama Cloud Key와 `OLLAMA_API_KEY` 는 `https://ollama.com` 이외의 서버로 보내지 않습니다.
- `.env` 파일은 읽거나 검색하지 않습니다. git 저장소에서는 `.gitignore` 에 있는 파일도 검색에서 제외합니다.
- 파일 변경과 명령 실행은 직접 승인하거나 `a` 로 자동 승인을 켠 뒤에만 반영됩니다.
