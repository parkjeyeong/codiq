import assert from "node:assert/strict";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  statSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { after, before, test } from "node:test";
import { pathToFileURL } from "node:url";

const load = (name) =>
  import(pathToFileURL(path.join(process.env.CODIQ_TEST_BUILD, `${name}.mjs`)).href);
const { runAgent } = await load("agent");
const { executeTool } = await load("tools");
const { resolveEndpoint } = await load("endpoint");
const { fetchModels } = await load("setup");
const { readConfig, resolveApiKey, updateConfig, clearStoredApiKey } = await load("config");

const dirs = [];
const tempDir = () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "codiq-case-"));
  dirs.push(dir);
  return dir;
};

let server;
let handler;
let requests = [];

before(async () => {
  server = http.createServer((req, res) => {
    if (req.method === "GET") {
      const lists = {
        "/v1/models": { data: [{ id: "a" }, { id: "b" }] },
        "/api/tags": { models: [{ name: "c:1b" }] },
      };
      res.statusCode = lists[req.url] ? 200 : 404;
      res.end(JSON.stringify(lists[req.url] ?? {}));
      return;
    }
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      const data = JSON.parse(body);
      requests.push({ ...data, url: req.url, auth: req.headers.authorization });
      handler(data, res, requests.length);
    });
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
});
after(() => {
  server.closeAllConnections();
  server.close();
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

const call = (name, args = {}) => ({ name, args });

/** replies를 차례로(마지막 것은 반복해서) 돌려준다. 문자열은 답변, call()은 도구 호출이다. */
function reply(...replies) {
  let index = 0;
  return (data, res) => {
    const next = replies[Math.min(index++, replies.length - 1)];
    const isOllama = requests.at(-1).url === "/api/chat";
    res.end(isOllama ? ollamaBody(next) : openaiBody(next));
  };
}
function ollamaBody(next) {
  const message =
    typeof next === "string"
      ? { content: next }
      : { content: "", tool_calls: [{ function: { name: next.name, arguments: next.args } }] };
  return `${JSON.stringify({ message })}\n${JSON.stringify({ message: { content: "" }, done: true })}\n`;
}
/** 실제 서버처럼 인자를 여러 조각으로 나누어 보낸다. */
function openaiBody(next) {
  const deltas = [{ role: "assistant", content: null }, { reasoning_content: "생각" }];
  if (typeof next === "string") {
    for (const char of next) deltas.push({ content: char });
  } else {
    const args = typeof next.args === "string" ? next.args : JSON.stringify(next.args);
    const fn = { name: next.name, arguments: "" };
    deltas.push({ tool_calls: [{ index: 0, id: "id1", type: "function", function: fn }] });
    for (let i = 0; i < args.length; i += 5) {
      deltas.push({ tool_calls: [{ index: 0, function: { arguments: args.slice(i, i + 5) } }] });
    }
  }
  const events = deltas.map((delta) => `data: ${JSON.stringify({ choices: [{ delta }] })}\n\n`);
  return `: ping\n\n${events.join("")}data: [DONE]\n\n`;
}
const fail = (status, body) => (_data, res) => {
  res.statusCode = status;
  res.end(body);
};
function run(input, nextHandler, { cwd = tempDir(), api = "/v1", history = [], ...options } = {}) {
  requests = [];
  handler = nextHandler;
  const baseUrl = `http://127.0.0.1:${server.address().port}${api}`;
  return runAgent(
    input,
    { apiKey: null, model: "m", baseUrl, system: "SYS", ...options },
    history,
    cwd,
  );
}
const toolResults = () =>
  requests
    .at(-1)
    .messages.filter((m) => m.role === "tool")
    .map((m) => m.content);
const tool = (cwd, name, args) => executeTool({ id: "1", name, arguments: args }, { cwd });

for (const api of ["/v1", "/api/chat"]) {
  test(`${api}: 도구를 호출하고 결과를 이어받아 답변을 스트리밍한다`, async () => {
    const cwd = tempDir();
    writeFileSync(path.join(cwd, "a.txt"), "내용 ABC");
    const changes = [];
    let streamed = "";
    const answer = await run(
      "해줘",
      reply(
        call("read_file", { path: "a.txt" }),
        call("create_file", { path: "b/c.txt", content: "새 파일\n" }),
        call("update_file", { path: "a.txt", old_text: "ABC", new_text: "$&$$" }),
        "끝났습니다.",
      ),
      { cwd, api, onFileChange: (c) => changes.push(c), onToken: (t) => (streamed += t) },
    );
    assert.equal(answer, "끝났습니다.");
    assert.equal(streamed, answer);
    assert.equal(readFileSync(path.join(cwd, "b/c.txt"), "utf8"), "새 파일\n");
    assert.equal(readFileSync(path.join(cwd, "a.txt"), "utf8"), "내용 $&$$");
    assert.deepEqual(
      changes.map((c) => c.type),
      ["create", "update"],
    );
    assert.equal(toolResults()[0], "내용 ABC");

    const [assistant, result] = requests[1].messages.slice(-2);
    const args = assistant.tool_calls[0].function.arguments;
    if (api === "/v1") {
      assert.equal(requests[0].url, "/v1/chat/completions");
      assert.equal(args, '{"path":"a.txt"}');
      assert.equal(result.tool_call_id, assistant.tool_calls[0].id);
      assert.equal(assistant.reasoning_content, "생각");
    } else {
      assert.deepEqual(args, { path: "a.txt" });
      assert.equal(result.tool_name, "read_file");
    }
  });
}

test("system 메시지는 맨 앞에 하나만 보낸다", async () => {
  const history = [
    { role: "user", content: "q" },
    { role: "assistant", content: "a" },
  ];
  await run("질문", reply(call("inspect_project"), "답"), { history });
  const roles = requests[1].messages.map((m) => m.role);
  assert.deepEqual(roles, ["system", "user", "assistant", "user", "assistant", "tool"]);
  assert.match(requests[1].messages[0].content, /^SYS/);
});

test("HTTP 오류는 원인을 그대로 알리고 불필요하게 재요청하지 않는다", async () => {
  await assert.rejects(run("파일 만들어줘", fail(401, "unauthorized")), /HTTP 401.*\n.*clear-key/);
  assert.equal(requests.length, 1);
  await assert.rejects(run("파일 만들어줘", fail(500, "boom")), /HTTP 500: boom/);
  assert.equal(requests.length, 3);
});

test("연결 실패와 스트림 도중의 오류를 알린다", async () => {
  const options = { apiKey: null, model: "m", baseUrl: "http://127.0.0.1:1", system: "" };
  await assert.rejects(runAgent("q", options, [], tempDir()), /연결할 수 없습니다/);
  const broken = (_data, res) => res.end('data: {"error":{"message":"context 초과"}}\n\n');
  await assert.rejects(run("q", broken), /context 초과/);
});

test("도구가 실패해도 오류를 알려주고 이어서 진행한다", async () => {
  const replies = [
    call("read_file", { path: "nope.ts" }),
    call("nothing"),
    call("read_file", "{깨짐"),
    "답",
  ];
  assert.equal(await run("설명해줘", reply(...replies)), "답");
  const [missing, unknown, malformed] = toolResults();
  assert.match(missing, /^오류: ENOENT/);
  assert.match(unknown, /없는 도구/);
  assert.match(malformed, /올바른 JSON/);
});

test("빈 응답이 계속되면 로컬 안내로 대신한다", async () => {
  assert.match(await run("설명해줘", reply("")), /^현재 모델이 빈 응답을/);
  assert.equal(requests.length, 2);
});

test("중단하면 이후 응답으로 파일을 바꾸지 않는다", async () => {
  const cwd = tempDir();
  const controller = new AbortController();
  const slow = (data, res) => {
    setTimeout(() => controller.abort(), 20);
    setTimeout(
      () => reply(call("create_file", { path: "late.txt", content: "hi" }))(data, res),
      100,
    );
  };
  await assert.rejects(run("만들어줘", slow, { cwd, signal: controller.signal }), {
    name: "AbortError",
  });
  await new Promise((resolve) => setTimeout(resolve, 200));
  assert.equal(requests.length, 1);
  assert.equal(existsSync(path.join(cwd, "late.txt")), false);
});

test(".env는 링크를 통해서도 읽지 않고 예시 파일은 허용한다", async () => {
  const cwd = tempDir();
  writeFileSync(path.join(cwd, ".env"), "SECRET=abc");
  writeFileSync(path.join(cwd, ".env.example"), "SAMPLE=xyz");
  symlinkSync(".env", path.join(cwd, "alias"));
  assert.match(await tool(cwd, "read_file", { path: ".env" }), /비밀 값/);
  assert.match(await tool(cwd, "read_file", { path: "alias" }), /비밀 값/);
  assert.doesNotMatch(await tool(cwd, "inspect_project", {}), /SECRET=abc/);
  assert.equal(await tool(cwd, "read_file", { path: ".env.example" }), "SAMPLE=xyz");
});

test("작업 디렉터리 밖에는 쓰지 않는다", async () => {
  const cwd = tempDir();
  const outside = tempDir();
  symlinkSync(outside, path.join(cwd, "link"));
  symlinkSync(path.join(outside, "missing"), path.join(cwd, "dangling"));
  for (const target of ["link/x.txt", "link/new/x.txt", "dangling", "../x.txt"]) {
    assert.match(await tool(cwd, "create_file", { path: target, content: "hi" }), /밖의 경로/);
  }
  assert.equal(existsSync(path.join(outside, "x.txt")), false);
});

test("기존 파일을 덮어쓰거나 모호하게 수정하지 않는다", async () => {
  const cwd = tempDir();
  writeFileSync(path.join(cwd, "a.txt"), "x x");
  assert.match(await tool(cwd, "create_file", { path: "a.txt", content: "y" }), /이미 존재/);
  for (const old_text of ["x", "없음", ""]) {
    assert.match(
      await tool(cwd, "update_file", { path: "a.txt", old_text, new_text: "y" }),
      /^오류/,
    );
  }
  assert.equal(readFileSync(path.join(cwd, "a.txt"), "utf8"), "x x");
});

test("주소로 API 종류와 Cloud 여부를 판단한다", () => {
  const check = (input, url, kind, isCloud = false) =>
    assert.deepEqual(resolveEndpoint(input), { url, kind, isCloud });
  check("https://ollama.com/api/chat", "https://ollama.com/api/chat", "ollama", true);
  check("http://localhost:11434/api/chat/", "http://localhost:11434/api/chat", "ollama");
  check("http://localhost:8091", "http://localhost:8091/v1/chat/completions", "openai");
  check("http://localhost:8091/v1/", "http://localhost:8091/v1/chat/completions", "openai");
  for (const url of [
    "http://ollama.com/api/chat",
    "https://ollama.com.evil.io/v1",
    "https://notollama.com/v1",
  ]) {
    assert.equal(resolveEndpoint(url).isCloud, false);
  }
  assert.throws(() => resolveEndpoint("localhost:8091"), /http/);
});

test("서버의 모델 목록을 가져온다", async () => {
  const base = `http://127.0.0.1:${server.address().port}`;
  assert.deepEqual(await fetchModels(base), ["a", "b"]);
  assert.deepEqual(await fetchModels(`${base}/api/chat`), ["c:1b"]);
  assert.deepEqual(await fetchModels(`${base}/other/v1`), []);
  await assert.rejects(fetchModels("http://127.0.0.1:1"));
});

test("Cloud Key는 다른 서버에 쓰지 않고, Key를 지워도 서버 설정은 남는다", async () => {
  delete process.env.OLLAMA_API_KEY;
  delete process.env.CODIQ_API_KEY;
  const cloud = "https://ollama.com/api/chat";
  const local = "http://localhost:8091";
  await updateConfig({ ollamaApiKey: "cloud-key", baseUrl: local, model: "m" });
  assert.equal(await resolveApiKey(cloud), "cloud-key");
  assert.equal(await resolveApiKey(local), null);
  process.env.OLLAMA_API_KEY = "env-cloud-key";
  assert.equal(await resolveApiKey(local), null);
  process.env.CODIQ_API_KEY = "local-key";
  assert.equal(await resolveApiKey(local), "local-key");
  assert.equal(await resolveApiKey(cloud), "env-cloud-key");

  const file = path.join(os.homedir(), ".codiq", "config.json");
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.equal(await clearStoredApiKey(), true);
  assert.equal(await clearStoredApiKey(), false);
  assert.deepEqual(await readConfig(), { baseUrl: local, model: "m" });

  await run("q", reply("답"));
  assert.equal(requests[0].auth, undefined);
  await run("q", reply("답"), { apiKey: "k" });
  assert.equal(requests[0].auth, "Bearer k");
});
