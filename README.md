# Codiq CLI

Codiq는 개발자가 프로젝트 디렉터리에서 바로 사용할 수 있는 **Ollama Cloud 기반**의 간단한 CLI 도구입니다.

## 특징

- 단지 하나의 실행 파일(`codiq`)만 있으면 됩니다.
- 설정한 Ollama Cloud API Key 를 이용해 Ollama Cloud와 통신합니다.
- `clear-key` 명령으로 API Key 를 삭제할 수 있고, `help` 로 사용법을 확인할 수 있습니다.

## 설치

```bash
# 전역 설치 (추천)
npm i -g @fullkkk/codiq

```

## 사용 방법

```bash
# 기본 실행 (현재 디렉터리의 프로젝트 컨텍스트를 자동으로 수집)
codiq

# API Key 를 한 번 입력 후 저장하고 싶다면
codiq --clear-key   # 저장된 Key 를 삭제
codiq               # 실행 시 Key 입력 요청이 발생

# 옵션 사용 예
codiq --model gpt-4o --base-url https://ollama.com/api/chat
```

### 주요 명령어

| 명령어            | 설명                                                               |
| ----------------- | ------------------------------------------------------------------ |
| `codiq clear-key` | 저장된 Ollama Cloud API Key 를 삭제합니다.                         |
| `codiq`           | 현재 디렉터리의 컨텍스트를 기반으로 Prompt/Response 를 수행합니다. |
| `codiq --help`    | 옵션 및 사용법을 보여줍니다.                                       |

## 환경 변수

- `OLLAMA_API_KEY` : Ollama Cloud API Key 를 환경 변수로 선언하면, 상호작용 시 입력 없이 바로 사용할 수 있습니다.

## 프로젝트 구조에서 활용

codiq 는 현재 작업 디렉터리를 기준으로 대략 3-depth 까지 를 스캔해 다음과 같은 파일을 자동으로 수집합니다.

- `package.json`, `tsconfig.json`, `README.md`, `Dockerfile` 등 핵심 구성을 포함합니다.

## 예시 사용 흐름

1. `codiq` 를 실행합니다.
2. 프롬프트(질문)을 입력하고 **Enter** 를 누릅니다.
3. `codiq` 가 프로젝트 디렉터리를 분석한 뒤 Ollama Cloud 에 요청을 보냅니다.
4. 응답(답변)과 함께 필요한 파일 생성 요청이 포함된다면 자동으로 파일을 생성합니다.
