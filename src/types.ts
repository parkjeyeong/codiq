export type ChatRole = 'system' | 'user' | 'assistant' | 'tool';

export interface ToolCall {
  id: string;
  name: string;
  /** 모델이 보낸 인자가 올바른 JSON 객체가 아니면 null. */
  arguments: Record<string, unknown> | null;
}

export interface ChatMessage {
  role: ChatRole;
  content: string;
  /** 추론 모델이 도구 호출 사이에 이어서 쓸 수 있도록 되돌려 보내는 추론 내용. */
  reasoning?: string;
  toolCalls?: ToolCall[];
  /** role이 tool일 때, 어떤 호출의 결과인지 나타낸다. */
  toolCallId?: string;
  toolName?: string;
}

export interface CliOptions {
  /** 시작하자마자 이전 대화 목록을 연다. */
  resume?: boolean;
  model: string;
  baseUrl: string;
  system: string;
  /** 지정하지 않으면 서버에 물어 알아낸다. */
  contextSize?: number;
}
