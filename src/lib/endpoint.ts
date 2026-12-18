export type ApiKind = "ollama" | "openai";

export interface Endpoint {
  url: string;
  kind: ApiKind;
  /** Ollama Cloud 주소인지 여부. 저장된 Cloud Key는 이 경우에만 사용한다. */
  isCloud: boolean;
}

/**
 * 주소로 API 종류를 정한다. `/api/chat`은 Ollama API, 나머지는 OpenAI 호환 API로 본다.
 * `http://localhost:8080`이나 `.../v1`처럼 줄여 쓴 주소는 `/v1/chat/completions`로 채운다.
 */
export function resolveEndpoint(baseUrl: string): Endpoint {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error(`API URL 형식이 올바르지 않습니다: ${baseUrl}`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`API URL은 http:// 또는 https:// 로 시작해야 합니다: ${baseUrl}`);
  }

  const pathname = url.pathname.replace(/\/+$/, "");
  if (pathname === "") url.pathname = "/v1/chat/completions";
  else if (pathname.endsWith("/v1")) url.pathname = `${pathname}/chat/completions`;
  else url.pathname = pathname;

  const isOllamaHost = url.hostname === "ollama.com" || url.hostname.endsWith(".ollama.com");
  return {
    url: url.href,
    kind: url.pathname.endsWith("/api/chat") ? "ollama" : "openai",
    isCloud: url.protocol === "https:" && isOllamaHost,
  };
}
