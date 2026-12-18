export type ChatRole = "system" | "user" | "assistant";

export interface ChatMessage {
  role: ChatRole;
  content: string;
}

export interface CliOptions {
  model: string;
  baseUrl: string;
  system: string;
  stream: boolean;
}
