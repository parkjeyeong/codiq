# Codiq CLI

Codiq는 개발자가 프로젝트 디렉터리에서 바로 사용할 수 있는 간단한 코딩 CLI 도구입니다. **Ollama Cloud**와 **로컬 LLM 서버**(llama.cpp, Ollama, LM Studio, vLLM 등)를 지원합니다.

## 특징

- 단지 하나의 실행 파일(`codiq`)만 있으면 됩니다.
- 기본값은 Ollama Cloud 이며, 로컬 LLM 서버는 API Key 없이 사용할 수 있습니다.
- `clear-key` 명령으로 API Key 를 삭제할 수 있고, `help` 로 사용법을 확인할 수 있습니다.

## 설치

```bash
# 전역 설치 (추천)
npm i -g @fullkkk/codiq

```

## 사용 방법

```bash
# 기본 실행 (현재 디렉터리를 기준으로 동작)
codiq

# API Key 를 한 번 입력 후 저장하고 싶다면
codiq clear-key     # 저장된 Key 를 삭제
codiq               # 실행 시 Key 입력 요청이 발생

# 옵션 사용 예
codiq --model gpt-oss:20b --base-url https://ollama.com/api/chat
```

### 로컬 LLM 사용

처음 실행하면 Ollama Cloud 와 로컬 서버 중 무엇을 쓸지 묻습니다. 로컬 서버를 고르고 주소를 입력하면 모델 목록을 가져와 선택할 수 있고, 이후에는 `codiq` 만 실행하면 됩니다. 나중에 바꾸려면 `codiq setup` 을 실행하세요.

명령으로 직접 저장할 수도 있습니다.

```bash
# llama.cpp, LM Studio, vLLM 등 OpenAI 호환 서버
codiq config --base-url http://localhost:8080 --model gpt-oss-20b

# 로컬 Ollama
codiq config --base-url http://localhost:11434/api/chat --model gpt-oss:20b

codiq config           # 현재 설정 확인
codiq config --reset   # Ollama Cloud 기본값으로 되돌리기
```

- 주소가 `/api/chat` 으로 끝나면 Ollama API, 그 외에는 OpenAI 호환 API 로 호출합니다. 경로가 없거나 `/v1` 로 끝나면 `/v1/chat/completions` 를 자동으로 붙입니다.
- 모델과 서버가 **tool calling** 을 지원해야 합니다.
- 저장된 Ollama Cloud Key 와 `OLLAMA_API_KEY` 는 `https://ollama.com` 이외의 서버로 보내지 않습니다.

### 대화 중 기능

- **파일 변경 승인**: 모델이 파일을 만들거나 고치기 전에 변경 내용을 보여주고 승인을 받습니다. `y` 적용, `n` 거부, `a` 이번 요청의 나머지 파일 변경은 모두 적용입니다.
- **명령 실행**: 모델이 빌드, 테스트, 타입 검사 같은 명령을 실행해 결과를 확인합니다. 실행 전에 명령을 보여주고 승인을 받으며, `a` 를 누르면 이번 요청의 나머지 명령은 묻지 않고 실행합니다. 파일 변경의 `a` 와는 따로 적용됩니다. 명령은 입력을 받을 수 없고 기본 120초(최대 600초)가 지나면 종료되며, `Esc` 로 중단하면 하위 프로세스까지 함께 종료합니다. 페이저와 감시 모드에 걸리지 않도록 `CI=1` 로 실행합니다.
- **대화 기억**: 켜 둔 동안에는 이전 질문과 답변뿐 아니라 읽은 파일 내용도 다음 질문에 이어집니다. 컨텍스트가 부족하면 오래된 것부터 정리합니다. `/clear` 로 초기화합니다.
- **답변 중단**: 답변 중에 `Esc` 를 누르면 앱을 끄지 않고 답변만 멈춥니다.
- **파일 검색**: 모델이 파일 이름(`list_files`)과 코드 내용(`search_code`)으로 관련 코드를 찾습니다. git 저장소에서는 `.gitignore` 에 있는 파일을 제외합니다.
- **컨텍스트 관리**: 하단에 컨텍스트 사용량(`ctx 9.1K/32K`)을 보여주고, 한도에 가까워지면 오래된 파일 내용과 대화부터 자동으로 정리합니다. 컨텍스트 크기는 서버에서 자동으로 알아내며, 알 수 없으면 8K로 가정합니다. 직접 지정하려면 `codiq config --context-size 32768` 을 사용하세요.
- `.env` 파일은 읽거나 검색하지 않습니다.

### 명령어

입력창에 `/` 를 치면 실행할 수 있는 명령 목록이 나옵니다. `↑` `↓` 로 고르고 `Enter` 로 실행하거나, 이름을 직접 입력해도 됩니다. `Tab` 은 이름을 완성하고, `Esc` 는 목록을 닫습니다.

| 명령            | 설명                                                                                                  |
| --------------- | ----------------------------------------------------------------------------------------------------- |
| `/clear`        | 대화 내용을 지우고 새로 시작합니다.                                                                   |
| `/model [모델]` | 현재 모델을 보여주거나, 이번 실행에서 쓸 모델을 바꿉니다. `/model ` 뒤에 서버의 모델 목록이 나옵니다. |
| `/init`         | 프로젝트를 분석해 `CODIQ.md` 지침 파일을 만듭니다(승인 후 생성).                                      |
| `/help`         | 사용법과 명령 목록을 봅니다.                                                                          |
| `/exit`         | 종료합니다.                                                                                           |

`/model` 로 바꾼 모델은 이번 실행에만 적용됩니다. 계속 쓰려면 `codiq config --model <모델>` 로 저장하세요.

### 입력

| 키                                       | 동작                                                          |
| ---------------------------------------- | ------------------------------------------------------------- |
| `Enter`                                  | 전송                                                          |
| `Shift+Enter`                            | 줄바꿈 (아래 터미널 설정 참고)                                |
| `Ctrl+J`, 줄 끝의 `\` + `Enter`          | 줄바꿈 (Shift+Enter를 쓸 수 없는 터미널용)                    |
| `↑` `↓`                                  | 여러 줄이면 줄 이동, 첫 줄·마지막 줄에서는 이전 입력 불러오기 |
| `←` `→`, `Home`/`End`(`Ctrl+A`/`Ctrl+E`) | 커서 이동                                                     |
| `Ctrl+U`, `Ctrl+K`, `Ctrl+W`             | 커서 앞 지우기, 커서 뒤 지우기, 앞 단어 지우기                |
| `Esc`                                    | 답변 중단                                                     |
| `Ctrl+C` 두 번(0.5초 안)                 | 종료                                                          |

여러 줄을 붙여넣으면 전송하지 않고 그대로 입력됩니다. 이전 입력은 켜 둔 동안만 기억합니다.

#### Shift+Enter 설정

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

### 프로젝트 지침 (CODIQ.md)

프로젝트 폴더에 `CODIQ.md` 를 두면 매 질문마다 모델에 지침으로 전달됩니다. 모든 프로젝트에 적용할 지침은 `~/.codiq/CODIQ.md` 에 둡니다. 둘 다 있으면 둘 다 적용되며, 질문할 때마다 다시 읽으므로 실행 중에 고쳐도 바로 반영됩니다.

```markdown
# 규칙

- 항상 한국어로 답하세요.
- 코드를 고친 뒤에는 `npm run typecheck` 로 확인하세요.
- 테스트 파일은 만들지 마세요.
```

대화 중에 "앞으로 ...해줘, 기억해" 라고 하면 모델이 `CODIQ.md` 에 추가하자고 제안합니다(파일 변경이므로 승인이 필요합니다). 파일 하나에서 최대 16,000자까지 읽습니다.

### 주요 명령어

| 명령어            | 설명                                                               |
| ----------------- | ------------------------------------------------------------------ |
| `codiq clear-key` | 저장된 Ollama Cloud API Key 를 삭제합니다.                         |
| `codiq`           | 현재 디렉터리의 컨텍스트를 기반으로 Prompt/Response 를 수행합니다. |
| `codiq --help`    | 옵션 및 사용법을 보여줍니다.                                       |

## 업데이트

실행할 때 npm 에 새 버전이 있는지 하루에 한 번 확인하고, 새 버전이 있으면 화면 위쪽에 설치 명령어를 보여줍니다.

```bash
npm i -g @fullkkk/codiq@latest
```

## 환경 변수

- `CODIQ_API_KEY` : Ollama Cloud 가 아닌 서버에 API Key 가 필요할 때 사용합니다.
- `CODIQ_NO_UPDATE_CHECK` : `1` 로 지정하면 업데이트 확인을 하지 않습니다.
- `OLLAMA_API_KEY` : Ollama Cloud API Key 를 환경 변수로 선언하면, 상호작용 시 입력 없이 바로 사용할 수 있습니다.

## 프로젝트 구조에서 활용

모델이 프로젝트 구조가 필요하다고 판단하면, codiq 는 현재 작업 디렉터리를 대략 3-depth 까지 스캔해 다음과 같은 파일을 수집합니다.

- `package.json`, `tsconfig.json`, `README.md`, `Dockerfile` 등 핵심 구성을 포함합니다.

## 예시 사용 흐름

1. `codiq` 를 실행합니다.
2. 프롬프트(질문)을 입력하고 **Enter** 를 누릅니다.
3. `codiq` 가 프로젝트 디렉터리를 분석한 뒤 설정된 모델 서버에 요청을 보냅니다.
4. 파일을 만들거나 고치거나 명령을 실행해야 하면, 내용을 보여주고 승인을 받은 뒤 반영합니다.
