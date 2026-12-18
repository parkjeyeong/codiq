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

### 주요 명령어

| 명령어            | 설명                                                               |
| ----------------- | ------------------------------------------------------------------ |
| `codiq clear-key` | 저장된 Ollama Cloud API Key 를 삭제합니다.                         |
| `codiq`           | 현재 디렉터리의 컨텍스트를 기반으로 Prompt/Response 를 수행합니다. |
| `codiq --help`    | 옵션 및 사용법을 보여줍니다.                                       |

## 환경 변수

- `CODIQ_API_KEY` : Ollama Cloud 가 아닌 서버에 API Key 가 필요할 때 사용합니다.
- `OLLAMA_API_KEY` : Ollama Cloud API Key 를 환경 변수로 선언하면, 상호작용 시 입력 없이 바로 사용할 수 있습니다.

## 프로젝트 구조에서 활용

모델이 프로젝트 구조가 필요하다고 판단하면, codiq 는 현재 작업 디렉터리를 대략 3-depth 까지 스캔해 다음과 같은 파일을 수집합니다.

- `package.json`, `tsconfig.json`, `README.md`, `Dockerfile` 등 핵심 구성을 포함합니다.

## 예시 사용 흐름

1. `codiq` 를 실행합니다.
2. 프롬프트(질문)을 입력하고 **Enter** 를 누릅니다.
3. `codiq` 가 프로젝트 디렉터리를 분석한 뒤 설정된 모델 서버에 요청을 보냅니다.
4. 응답(답변)과 함께 필요한 파일 생성 요청이 포함된다면 자동으로 파일을 생성합니다.
