import { createHash } from "node:crypto";

/**
 * Optional self-hosted transport: with DEEPSEEK_API_KEY set, every OpenRouter
 * chat request is translated and sent straight to DeepSeek's own API instead.
 * Nothing is sent to OpenRouter. Model keys across the app stay unchanged.
 */
export const DEEPSEEK_API_BASE_URL = "https://api.deepseek.com";

export const getDeepSeekApiKey = (): string | undefined =>
  process.env.DEEPSEEK_API_KEY?.trim() || undefined;

export const isDeepSeekDirectEnabled = (): boolean =>
  Boolean(getDeepSeekApiKey());

type Json = Record<string, unknown>;

const isRecord = (value: unknown): value is Json =>
  typeof value === "object" && value !== null && !Array.isArray(value);

// deepseek-flash is DeepSeek's multimodal model; v4-pro is text only.
const directModel = (): string =>
  process.env.DEEPSEEK_MODEL?.trim() || "deepseek-flash";

const THINKING_EFFORTS: Record<string, "low" | "high" | "max"> = {
  minimal: "low",
  low: "low",
  medium: "high",
  high: "high",
  xhigh: "high",
  max: "max",
};

/** DeepSeek cannot download private storage URLs, so inline the bytes. */
const loadAsDataUrl = async (
  url: string,
  fetchImplementation: typeof fetch,
  signal?: AbortSignal | null,
): Promise<string> => {
  if (url.startsWith("data:")) return url;
  const response = await fetchImplementation(url, { signal });
  if (!response.ok) {
    throw new Error(`Attachment download failed (HTTP ${response.status})`);
  }
  const mediaType =
    response.headers.get("content-type")?.split(";", 1)[0] ||
    "application/octet-stream";
  const bytes = Buffer.from(await response.arrayBuffer());
  return `data:${mediaType};base64,${bytes.toString("base64")}`;
};

// Documents are parsed once per process; DeepSeek bills parsing per page.
const uploadedDocuments = new Map<string, Promise<string>>();
const MAX_REMEMBERED_DOCUMENTS = 500;

const uploadDocument = (
  dataUrl: string,
  filename: string,
  apiKey: string,
  fetchImplementation: typeof fetch,
): Promise<string> => {
  const bytes = Buffer.from(dataUrl.slice(dataUrl.indexOf(",") + 1), "base64");
  const key = createHash("sha256").update(bytes).digest("hex");
  const existing = uploadedDocuments.get(key);
  if (existing) return existing;

  const upload = (async () => {
    const form = new FormData();
    // DeepSeek requires the purpose field before the file field.
    form.append("purpose", "text_recognition");
    form.append(
      "file",
      new Blob([new Uint8Array(bytes)], { type: "application/pdf" }),
      filename,
    );
    const response = await fetchImplementation(
      `${DEEPSEEK_API_BASE_URL}/files`,
      {
        method: "POST",
        headers: { Authorization: `Bearer ${apiKey}` },
        body: form,
      },
    );
    const payload = (await response.json().catch(() => null)) as unknown;
    if (!response.ok || !isRecord(payload) || typeof payload.id !== "string") {
      throw new Error(`PDF parsing failed (HTTP ${response.status})`);
    }
    return payload.id;
  })();
  if (uploadedDocuments.size >= MAX_REMEMBERED_DOCUMENTS) {
    uploadedDocuments.delete(uploadedDocuments.keys().next().value as string);
  }
  uploadedDocuments.set(key, upload);
  upload.catch(() => uploadedDocuments.delete(key));
  return upload;
};

const translatePart = async (
  part: unknown,
  apiKey: string,
  fetchImplementation: typeof fetch,
  signal?: AbortSignal | null,
): Promise<Json | null> => {
  if (!isRecord(part)) return null;
  if (part.type === "text") return { type: "text", text: part.text };
  try {
    if (part.type === "image_url" && isRecord(part.image_url)) {
      const url = await loadAsDataUrl(
        String(part.image_url.url),
        fetchImplementation,
        signal,
      );
      return { type: "image_url", image_url: { url } };
    }
    if (part.type === "file" && isRecord(part.file)) {
      const filename = String(part.file.filename || "document.pdf");
      const dataUrl = await loadAsDataUrl(
        String(part.file.file_data),
        fetchImplementation,
        signal,
      );
      const fileId = await uploadDocument(
        dataUrl,
        filename,
        apiKey,
        fetchImplementation,
      );
      return { type: "file", file_id: fileId };
    }
  } catch (error) {
    if (signal?.aborted) throw error;
    console.warn("[deepseek-direct] attachment unavailable", {
      type: part.type,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return {
      type: "text",
      text: "[An attachment here could not be read. Tell the user.]",
    };
  }
  return { type: "text", text: `[Unsupported ${String(part.type)} omitted]` };
};

const textOf = (content: unknown): string =>
  typeof content === "string"
    ? content
    : Array.isArray(content)
      ? content
          .map((part) => (isRecord(part) ? String(part.text ?? "") : ""))
          .join("\n\n")
      : "";

const reasoningOf = (message: Json): string => {
  if (typeof message.reasoning === "string") return message.reasoning;
  if (!Array.isArray(message.reasoning_details)) return "";
  return message.reasoning_details
    .map((detail) =>
      isRecord(detail) ? String(detail.text ?? detail.summary ?? "") : "",
    )
    .join("");
};

const PASSTHROUGH_FIELDS = [
  "stream",
  "max_tokens",
  "temperature",
  "top_p",
  "stop",
] as const;

/** Translate one OpenRouter chat body into DeepSeek's documented fields. */
export const toDeepSeekBody = async (
  body: Json,
  apiKey: string,
  fetchImplementation: typeof fetch = globalThis.fetch,
  signal?: AbortSignal | null,
): Promise<Json> => {
  const hasTools = Array.isArray(body.tools) && body.tools.length > 0;
  const translated: Json = { model: directModel() };
  for (const field of PASSTHROUGH_FIELDS) {
    if (body[field] !== undefined && body[field] !== null) {
      translated[field] = body[field];
    }
  }
  if (body.stream === true) translated.stream_options = { include_usage: true };

  const messages = await Promise.all(
    (Array.isArray(body.messages) ? body.messages : [])
      .filter(isRecord)
      .map(async (message): Promise<Json> => {
        if (message.role === "system" || message.role === "developer") {
          return { role: "system", content: textOf(message.content) };
        }
        if (message.role === "assistant") {
          return {
            role: "assistant",
            content: textOf(message.content),
            ...(Array.isArray(message.tool_calls) &&
              message.tool_calls.length > 0 && {
                tool_calls: message.tool_calls,
              }),
            // Required on every turn when tools are present, even when empty.
            ...(hasTools && { reasoning_content: reasoningOf(message) }),
          };
        }
        const content = Array.isArray(message.content)
          ? (
              await Promise.all(
                message.content.map((part) =>
                  translatePart(part, apiKey, fetchImplementation, signal),
                ),
              )
            ).filter((part) => part !== null)
          : (message.content ?? "");
        return {
          role: message.role,
          content,
          ...(message.tool_call_id !== undefined && {
            tool_call_id: message.tool_call_id,
          }),
        };
      }),
  );

  const format = isRecord(body.response_format) ? body.response_format : null;
  const wantsJson =
    format?.type === "json_schema" || format?.type === "json_object";
  if (wantsJson) {
    translated.response_format = { type: "json_object" };
    const schema = isRecord(format?.json_schema)
      ? format.json_schema.schema
      : undefined;
    // DeepSeek has JSON mode but no schema enforcement, so state the schema.
    messages.push({
      role: "system",
      content: schema
        ? `Reply with one JSON object only, matching this JSON schema: ${JSON.stringify(schema)}`
        : "Reply with one JSON object only.",
    });
  }
  translated.messages = messages;

  if (hasTools) {
    translated.tools = body.tools;
    if (body.tool_choice != null) translated.tool_choice = body.tool_choice;
  }

  const reasoning = isRecord(body.reasoning) ? body.reasoning : {};
  const forcesTool =
    body.tool_choice != null &&
    body.tool_choice !== "auto" &&
    body.tool_choice !== "none";
  // Forced tools and short JSON replies must not spend their budget thinking.
  const thinks =
    reasoning.enabled !== false &&
    reasoning.effort !== "none" &&
    !wantsJson &&
    !(hasTools && forcesTool);
  translated.thinking = { type: thinks ? "enabled" : "disabled" };
  const effort = THINKING_EFFORTS[String(reasoning.effort)];
  if (thinks && effort) translated.reasoning_effort = effort;
  return translated;
};

/** DeepSeek streams `reasoning_content`; the SDK reads `reasoning_details`. */
const renameReasoning = (payload: unknown): unknown => {
  if (!isRecord(payload) || !Array.isArray(payload.choices)) return payload;
  for (const choice of payload.choices) {
    if (!isRecord(choice)) continue;
    for (const key of ["delta", "message"]) {
      const value = choice[key];
      if (isRecord(value) && "reasoning_content" in value) {
        // The SDK replays only structured details on later tool steps.
        if (value.reasoning_content) {
          value.reasoning_details = [
            {
              type: "reasoning.text",
              text: value.reasoning_content,
              format: "unknown",
            },
          ];
        }
        delete value.reasoning_content;
      }
    }
  }
  return payload;
};

const translateSseLine = (line: string): string => {
  if (!line.startsWith("data:") || !line.includes("reasoning_content")) {
    return line;
  }
  try {
    return `data: ${JSON.stringify(renameReasoning(JSON.parse(line.slice(5))))}`;
  } catch {
    return line;
  }
};

const translateResponse = async (response: Response): Promise<Response> => {
  if (!response.ok || !response.body) return response;
  const headers = new Headers(response.headers);
  // The body is already decoded and is about to change length.
  headers.delete("content-encoding");
  headers.delete("content-length");
  const init = {
    status: response.status,
    statusText: response.statusText,
    headers,
  };
  if (!headers.get("content-type")?.includes("text/event-stream")) {
    return new Response(
      JSON.stringify(renameReasoning(await response.json())),
      init,
    );
  }

  let pending = "";
  const translated = response.body
    .pipeThrough(
      new TextDecoderStream() as ReadableWritablePair<string, Uint8Array>,
    )
    .pipeThrough(
      new TransformStream<string, string>({
        transform(chunk, controller) {
          const lines = (pending + chunk).split("\n");
          pending = lines.pop() ?? "";
          if (lines.length > 0) {
            controller.enqueue(`${lines.map(translateSseLine).join("\n")}\n`);
          }
        },
        flush(controller) {
          if (pending) controller.enqueue(translateSseLine(pending));
        },
      }),
    )
    .pipeThrough(new TextEncoderStream());
  return new Response(translated, init);
};

export const createDeepSeekDirectFetch =
  (fetchImplementation: typeof fetch = globalThis.fetch): typeof fetch =>
  async (url, init) => {
    const requestUrl = new URL(
      typeof url === "string" ? url : url instanceof URL ? url.href : url.url,
    );
    const apiKey = getDeepSeekApiKey();
    if (
      !apiKey ||
      !requestUrl.pathname.endsWith("/chat/completions") ||
      typeof init?.body !== "string"
    ) {
      throw new Error("Only chat requests are supported with DEEPSEEK_API_KEY");
    }

    const body = await toDeepSeekBody(
      JSON.parse(init.body) as Json,
      apiKey,
      fetchImplementation,
      init.signal,
    );
    const send = (requestBody: Json) =>
      fetchImplementation(`${DEEPSEEK_API_BASE_URL}/chat/completions`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${apiKey}`,
        },
        body: JSON.stringify(requestBody),
        signal: init.signal,
      });

    let response = await send(body);
    // Older turns may have lost their reasoning; DeepSeek rejects those with
    // thinking on, so answer this one request without it.
    if (
      response.status === 400 &&
      (await response.clone().text()).includes("reasoning_content")
    ) {
      const { reasoning_effort: _effort, ...rest } = body;
      response = await send({ ...rest, thinking: { type: "disabled" } });
    }
    return translateResponse(response);
  };

/** Search with the same DeepSeek key; results use the app's search shape. */
export const searchWithDeepSeek = async (
  queries: string[],
  signal?: AbortSignal,
): Promise<
  { title: string; url: string; snippet: string; date?: string }[]
> => {
  const results = await Promise.all(
    queries.map(async (query) => {
      const response = await fetch(`${DEEPSEEK_API_BASE_URL}/v1/tools/search`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${getDeepSeekApiKey()}`,
        },
        // The API accepts at most 128 characters per query.
        body: JSON.stringify({
          query: Array.from(query).slice(0, 128).join(""),
          count: 10,
        }),
        signal,
      });
      if (!response.ok) {
        throw new Error(`DeepSeek search failed (HTTP ${response.status})`);
      }
      const payload = (await response.json()) as {
        results?: {
          title: string;
          url: string;
          snippet?: string;
          summary?: string;
          date?: string;
        }[];
      };
      return (payload.results ?? []).map((result) => ({
        title: result.title,
        url: result.url,
        snippet: result.summary || result.snippet || "",
        date: result.date,
      }));
    }),
  );
  return results.flat();
};

/** Read one page as Markdown, in the text layout the URL tool already parses. */
export const readUrlWithDeepSeek = async (
  url: string,
  signal?: AbortSignal,
): Promise<Response> => {
  const response = await fetch(`${DEEPSEEK_API_BASE_URL}/v1/tools/fetch`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${getDeepSeekApiKey()}`,
    },
    body: JSON.stringify({ url }),
    signal,
  });
  if (!response.ok) return response;
  const page = (await response.json()) as { title?: string; content?: string };
  if (!page.content?.trim()) return new Response("");
  return new Response(
    `Title: ${page.title ?? ""}\n\nURL Source: ${url}\n\nMarkdown Content:\n${page.content}`,
  );
};
