/** @jest-environment node */
import { createDeepSeekDirectFetch, toDeepSeekBody } from "../deepseek-direct";
import { validateDownloadUrl } from "../tools/utils/path-validation";

const originalEnv = process.env;
beforeEach(() => {
  process.env = { ...originalEnv, DEEPSEEK_API_KEY: "sk-test" };
});
afterAll(() => {
  process.env = originalEnv;
});

const send = (body: object, upstream: jest.Mock) =>
  createDeepSeekDirectFetch(upstream as unknown as typeof fetch)(
    "https://openrouter.ai/api/v1/chat/completions",
    { method: "POST", body: JSON.stringify(body) },
  );

it("drops OpenRouter-only fields and replays reasoning with tools", async () => {
  const body = await toDeepSeekBody(
    {
      model: "x-ai/grok-4.6",
      models: ["other"],
      provider: { zdr: true },
      user: "user_1",
      reasoning: { enabled: true, effort: "xhigh" },
      tools: [{ type: "function", function: { name: "t" } }],
      messages: [
        {
          role: "assistant",
          content: null,
          tool_calls: [{ id: "1" }],
          reasoning_details: [{ type: "reasoning.text", text: "why" }],
        },
        { role: "tool", tool_call_id: "1", content: "ok" },
      ],
    },
    "sk-test",
  );
  expect(body).toEqual({
    model: "deepseek-flash",
    tools: [{ type: "function", function: { name: "t" } }],
    thinking: { type: "enabled" },
    reasoning_effort: "high",
    messages: [
      {
        role: "assistant",
        content: "",
        tool_calls: [{ id: "1" }],
        reasoning_content: "why",
      },
      { role: "tool", tool_call_id: "1", content: "ok" },
    ],
  });
});

it("translates reasoning when an SSE event is split across chunks", async () => {
  const event = `data: {"choices":[{"delta":{"reasoning_content":"é1"}}]}\n\ndata: [DONE]\n\n`;
  const bytes = new TextEncoder().encode(event);
  const split = event.indexOf("é") + 1; // inside the two-byte character
  const upstream = jest.fn().mockResolvedValue(
    new Response(
      new ReadableStream({
        start(controller) {
          controller.enqueue(bytes.slice(0, split));
          controller.enqueue(bytes.slice(split));
          controller.close();
        },
      }),
      { headers: { "content-type": "text/event-stream" } },
    ),
  );
  const text = await (
    await send({ stream: true, messages: [] }, upstream)
  ).text();
  expect(JSON.parse(text.split("\n")[0].slice(6))).toEqual({
    choices: [
      {
        delta: {
          reasoning_details: [
            { type: "reasoning.text", text: "é1", format: "unknown" },
          ],
        },
      },
    ],
  });
  expect(text).toContain("data: [DONE]");
});

it("retries once without thinking when old reasoning is missing", async () => {
  const upstream = jest
    .fn()
    .mockResolvedValueOnce(
      new Response('{"error":{"message":"reasoning_content missing"}}', {
        status: 400,
      }),
    )
    .mockResolvedValueOnce(Response.json({ choices: [] }));
  const response = await send(
    { messages: [], reasoning: { effort: "high" } },
    upstream,
  );
  expect(response.status).toBe(200);
  const retried = JSON.parse(upstream.mock.calls[1][1].body);
  expect(retried.thinking).toEqual({ type: "disabled" });
  expect(retried).not.toHaveProperty("reasoning_effort");
});

it("allows only the configured storage bucket among internal URLs", () => {
  process.env.S3_ENDPOINT_URL = "http://localhost:9000";
  process.env.AWS_S3_BUCKET_NAME = "files";
  expect(() =>
    validateDownloadUrl("http://localhost:9000/files/a"),
  ).not.toThrow();
  for (const url of [
    "http://localhost:9000/other/a",
    "http://localhost:9000/files/../other",
    "http://localhost:3210/files/a",
    "http://169.254.169.254/files/a",
  ]) {
    expect(() => validateDownloadUrl(url)).toThrow("internal address");
  }
});
