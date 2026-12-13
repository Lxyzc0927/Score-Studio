/**
 * 标准 OpenAI 兼容格式 API 客户端（纯 Node.js 原生 fetch，零第三方 SDK 依赖）
 * 支持：
 * - GET  /models 健康检查与模型发现
 * - POST /chat/completions 流式 SSE（含 reasoning_effort、reasoning_content 与不兼容参数自动降级重试）
 * - POST /responses 流式 SSE（含 reasoning.effort、reasoning_summary_text.delta）
 * - auto 模式（优先 chat/completions，遇到 responses-only 网关自动切换 /responses）
 * - AbortSignal 即时中断与超时控制
 */

import { isLocalBaseUrl, resolveEndpointUrl } from './config-store.mjs';

function buildHeaders(config) {
  const headers = {
    'Content-Type': 'application/json',
    Accept: 'text/event-stream, application/json'
  };
  if (config.apiKey) {
    headers.Authorization = `Bearer ${config.apiKey}`;
  }
  if (config.organization) {
    headers['OpenAI-Organization'] = config.organization;
  }
  return headers;
}

function composeSignal(externalSignal, timeoutMs) {
  const controller = new AbortController();
  let timedOut = false;

  const timer =
    timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          controller.abort(new Error(`OpenAI API 请求超时 (${timeoutMs} ms)`));
        }, timeoutMs)
      : null;

  const onExternalAbort = () => {
    controller.abort(externalSignal.reason || new Error('任务已被用户中断'));
  };

  if (externalSignal) {
    if (externalSignal.aborted) {
      onExternalAbort();
    } else {
      externalSignal.addEventListener('abort', onExternalAbort, { once: true });
    }
  }

  const cleanup = () => {
    if (timer) clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  };

  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    cleanup
  };
}

/**
 * 清洗上游错误文本（防止误回显任何鉴权信息）
 */
function sanitizeErrorText(rawText, status) {
  const cleaned = String(rawText || '')
    .replace(/Bearer\s+[A-Za-z0-9._-]+/gi, 'Bearer [REDACTED]')
    .replace(/sk-[A-Za-z0-9_-]{8,}/g, 'sk-[REDACTED]')
    .trim();

  if (!cleaned) return `HTTP ${status}`;
  try {
    const parsed = JSON.parse(cleaned);
    const msg = parsed?.error?.message || parsed?.message || parsed?.detail;
    if (typeof msg === 'string' && msg.trim()) {
      return `HTTP ${status}: ${msg.trim().slice(0, 400)}`;
    }
  } catch {
    // 非 JSON 错误体直接截断
  }
  return `HTTP ${status}: ${cleaned.slice(0, 400)}`;
}

/**
 * 提取 OpenAI /models 响应列表
 */
function parseModelsPayload(payload) {
  const arr = Array.isArray(payload?.data)
    ? payload.data
    : Array.isArray(payload?.models)
      ? payload.models
      : Array.isArray(payload)
        ? payload
        : [];

  return arr
    .map((item) => {
      if (typeof item === 'string') {
        return { id: item, ownedBy: null, created: null };
      }
      if (item && typeof item === 'object' && typeof item.id === 'string') {
        return {
          id: item.id,
          ownedBy: item.owned_by || item.ownedBy || null,
          created: item.created || null
        };
      }
      return null;
    })
    .filter(Boolean);
}

/**
 * 探活并检查目标模型是否在线
 */
export async function checkOpenAiHealth(config, { timeoutMs = 8000 } = {}) {
  const endpoint = resolveEndpointUrl(config.baseUrl, '/models');
  const local = isLocalBaseUrl(config.baseUrl);
  const startedAt = Date.now();

  if (!config.apiKey && !local) {
    return {
      ok: false,
      reachable: false,
      configured: false,
      provider: 'openai-compatible',
      baseUrl: config.baseUrl,
      model: config.model,
      reasoningEffort: config.reasoningEffort,
      apiMode: config.apiMode,
      hasApiKey: false,
      modelAvailable: null,
      modelsCount: 0,
      statusCode: null,
      latencyMs: 0,
      error: '尚未配置 OpenAI 兼容 API Key（若使用远程兼容端点，请通过环境变量 OPENAI_API_KEY 或 PUT /api/ai/config 设置）'
    };
  }

  const { signal, didTimeout, cleanup } = composeSignal(null, timeoutMs);
  try {
    const headers = buildHeaders(config);
    delete headers['Content-Type'];
    headers.Accept = 'application/json';

    const res = await fetch(endpoint, { method: 'GET', headers, signal });
    const latencyMs = Date.now() - startedAt;

    if (!res.ok) {
      const body = await res.text().catch(() => '');
      return {
        ok: false,
        reachable: true,
        configured: true,
        provider: 'openai-compatible',
        baseUrl: config.baseUrl,
        model: config.model,
        reasoningEffort: config.reasoningEffort,
        apiMode: config.apiMode,
        hasApiKey: Boolean(config.apiKey),
        modelAvailable: null,
        modelsCount: 0,
        statusCode: res.status,
        latencyMs,
        error: sanitizeErrorText(body, res.status)
      };
    }

    const payload = await res.json().catch(() => ({}));
    const models = parseModelsPayload(payload);
    const modelAvailable =
      models.length > 0 ? models.some((m) => m.id === config.model) : null;

    return {
      ok: true,
      reachable: true,
      configured: true,
      provider: 'openai-compatible',
      baseUrl: config.baseUrl,
      model: config.model,
      reasoningEffort: config.reasoningEffort,
      apiMode: config.apiMode,
      hasApiKey: Boolean(config.apiKey),
      modelAvailable,
      modelsCount: models.length,
      statusCode: res.status,
      latencyMs,
      error: null
    };
  } catch (err) {
    const latencyMs = Date.now() - startedAt;
    return {
      ok: false,
      reachable: false,
      configured: Boolean(config.apiKey) || local,
      provider: 'openai-compatible',
      baseUrl: config.baseUrl,
      model: config.model,
      reasoningEffort: config.reasoningEffort,
      apiMode: config.apiMode,
      hasApiKey: Boolean(config.apiKey),
      modelAvailable: null,
      modelsCount: 0,
      statusCode: null,
      latencyMs,
      error: didTimeout() ? `连接超时 (${timeoutMs} ms)` : err?.message || '无法连接到 OpenAI 兼容端点'
    };
  } finally {
    cleanup();
  }
}

/**
 * 拉取远端/本地 OpenAI 兼容端点的可用模型列表
 */
export async function listOpenAiModels(config, { timeoutMs = 10_000 } = {}) {
  const endpoint = resolveEndpointUrl(config.baseUrl, '/models');
  const { signal, cleanup } = composeSignal(null, timeoutMs);
  try {
    const headers = buildHeaders(config);
    delete headers['Content-Type'];
    headers.Accept = 'application/json';

    const res = await fetch(endpoint, { method: 'GET', headers, signal });
    if (!res.ok) {
      const body = await res.text().catch(() => '');
      throw new Error(sanitizeErrorText(body, res.status));
    }
    const payload = await res.json();
    const models = parseModelsPayload(payload);
    // 将当前默认模型置于顶部便于前端展示
    models.sort((a, b) => {
      if (a.id === config.model) return -1;
      if (b.id === config.model) return 1;
      return a.id.localeCompare(b.id);
    });
    return {
      baseUrl: config.baseUrl,
      selectedModel: config.model,
      count: models.length,
      models
    };
  } finally {
    cleanup();
  }
}

/**
 * 通用 SSE 事件块解析器
 */
async function consumeSseStream(response, onEvent) {
  if (!response.body) {
    throw new Error('响应流为空');
  }
  const reader = response.body.getReader();
  const decoder = new TextDecoder('utf-8');
  let buffer = '';
  let currentEvent = null;
  let dataLines = [];

  const flushEvent = () => {
    if (dataLines.length === 0) {
      currentEvent = null;
      return;
    }
    const data = dataLines.join('\n');
    const eventName = currentEvent || 'message';
    currentEvent = null;
    dataLines = [];
    onEvent(eventName, data);
  };

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });

    let lineBreakIdx;
    while ((lineBreakIdx = buffer.indexOf('\n')) !== -1) {
      const rawLine = buffer.slice(0, lineBreakIdx).replace(/\r$/, '');
      buffer = buffer.slice(lineBreakIdx + 1);

      if (rawLine === '') {
        flushEvent();
        continue;
      }
      if (rawLine.startsWith(':')) {
        continue;
      }
      if (rawLine.startsWith('event:')) {
        currentEvent = rawLine.slice(6).trim();
        continue;
      }
      if (rawLine.startsWith('data:')) {
        const piece = rawLine.slice(5);
        dataLines.push(piece.startsWith(' ') ? piece.slice(1) : piece);
      }
    }
  }

  buffer += decoder.decode();
  if (buffer.trim()) {
    for (const rawLine of buffer.split(/\r?\n/)) {
      if (rawLine.startsWith('data:')) {
        const piece = rawLine.slice(5);
        dataLines.push(piece.startsWith(' ') ? piece.slice(1) : piece);
      }
    }
  }
  flushEvent();
}

/**
 * 剥离消息中的 input_audio 多模态块，降级为纯文本消息
 */
function stripAudioContentParts(messages) {
  return messages.map((msg) => {
    if (!Array.isArray(msg.content)) return msg;
    const textParts = msg.content
      .filter((p) => p && (p.type === 'text' || p.type === 'input_text'))
      .map((p) => p.text || '')
      .join('\n');
    return { ...msg, content: textParts };
  });
}

function extractDeltaText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  return '';
}

/**
 * Chat Completions 协议流式调用（含参数兼容降级）
 */
async function callChatCompletions({
  config,
  messages,
  signal,
  onReasoning,
  onDelta,
  onStatus,
  onUsage
}) {
  const endpoint = resolveEndpointUrl(config.baseUrl, '/chat/completions');
  let allowReasoningEffort = Boolean(config.reasoningEffort && config.reasoningEffort !== 'none');
  let allowStreamOptions = true;
  let useMaxCompletionTokens = false;
  let allowTemperature = config.temperature !== null && config.temperature !== undefined;
  let workingMessages = messages;

  let response = null;
  let lastErrorText = '';
  let lastStatus = 0;

  for (let attempt = 0; attempt < 4; attempt++) {
    const body = {
      model: config.model,
      messages: workingMessages,
      stream: true
    };
    if (allowStreamOptions) {
      body.stream_options = { include_usage: true };
    }
    if (allowReasoningEffort) {
      body.reasoning_effort = config.reasoningEffort;
    }
    if (config.maxTokens) {
      if (useMaxCompletionTokens) {
        body.max_completion_tokens = config.maxTokens;
      } else {
        body.max_tokens = config.maxTokens;
      }
    }
    if (allowTemperature) {
      body.temperature = config.temperature;
    }

    response = await fetch(endpoint, {
      method: 'POST',
      headers: buildHeaders(config),
      body: JSON.stringify(body),
      signal
    });

    if (response.ok) break;

    lastStatus = response.status;
    lastErrorText = await response.text().catch(() => '');
    const low = lastErrorText.toLowerCase();

    // 自动适配不同 OpenAI 兼容网关的参数支持差异
    if (response.status === 400 || response.status === 422) {
      let adapted = false;
      if (allowReasoningEffort && low.includes('reasoning_effort')) {
        allowReasoningEffort = false;
        adapted = true;
        onStatus?.('上游兼容接口不支持 reasoning_effort 参数，已自动降级重试');
      } else if (!useMaxCompletionTokens && low.includes('max_tokens') && low.includes('max_completion_tokens')) {
        useMaxCompletionTokens = true;
        adapted = true;
        onStatus?.('上游接口要求使用 max_completion_tokens，已自动切换重试');
      } else if (allowStreamOptions && low.includes('stream_options')) {
        allowStreamOptions = false;
        adapted = true;
        onStatus?.('上游接口不支持 stream_options，已自动省略并重试');
      } else if (allowTemperature && low.includes('temperature')) {
        allowTemperature = false;
        adapted = true;
        onStatus?.('当前推理模型不支持自定义 temperature，已自动省略并重试');
      } else if (
        workingMessages.some((m) => Array.isArray(m.content)) &&
        (low.includes('input_audio') || low.includes('audio') || low.includes('content must be a string'))
      ) {
        workingMessages = stripAudioContentParts(workingMessages);
        adapted = true;
        onStatus?.('上游接口不支持 input_audio 音频块，已自动回退为声学分析文本输入重试');
      }

      if (adapted) continue;
    }

    const err = new Error(sanitizeErrorText(lastErrorText, lastStatus));
    err.statusCode = lastStatus;
    err.rawBody = lastErrorText;
    throw err;
  }

  if (!response || !response.ok) {
    const err = new Error(sanitizeErrorText(lastErrorText, lastStatus || 500));
    err.statusCode = lastStatus || 500;
    throw err;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  let fullContent = '';
  let fullReasoning = '';
  let usage = null;
  let finishReason = null;

  // 若兼容代理忽略 stream:true 直接返回 JSON，兼容解析
  if (contentType.includes('application/json')) {
    const json = await response.json();
    const choice = json?.choices?.[0];
    const msg = choice?.message || {};
    const rText = extractDeltaText(msg.reasoning_content ?? msg.reasoning ?? msg.thinking);
    const cText = extractDeltaText(msg.content);
    if (rText) {
      fullReasoning += rText;
      onReasoning?.(rText);
    }
    if (cText) {
      fullContent += cText;
      onDelta?.(cText);
    }
    finishReason = choice?.finish_reason || 'stop';
    if (json?.usage) {
      usage = json.usage;
      onUsage?.(usage);
    }
    return { content: fullContent, reasoning: fullReasoning, usage, finishReason, apiModeUsed: 'chat_completions' };
  }

  await consumeSseStream(response, (_eventName, data) => {
    if (!data || data === '[DONE]') return;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    if (parsed?.error) {
      throw new Error(parsed.error.message || 'OpenAI 流式响应返回错误');
    }
    if (parsed?.usage) {
      usage = parsed.usage;
      onUsage?.(usage);
    }
    const choice = parsed?.choices?.[0];
    if (!choice) return;
    if (choice.finish_reason) {
      finishReason = choice.finish_reason;
    }
    const delta = choice.delta || {};
    const reasoningChunk = extractDeltaText(
      delta.reasoning_content ?? delta.reasoning ?? delta.thinking
    );
    if (reasoningChunk) {
      fullReasoning += reasoningChunk;
      onReasoning?.(reasoningChunk);
    }
    const textChunk = extractDeltaText(delta.content);
    if (textChunk) {
      fullContent += textChunk;
      onDelta?.(textChunk);
    }
  });

  return {
    content: fullContent,
    reasoning: fullReasoning,
    usage,
    finishReason: finishReason || 'stop',
    apiModeUsed: 'chat_completions'
  };
}

/**
 * 将标准 Chat messages 转换为 OpenAI Responses API 的 instructions + input
 */
function messagesToResponsesInput(messages) {
  const instructions = [];
  const input = [];

  for (const msg of messages) {
    if (msg.role === 'system' || msg.role === 'developer') {
      const text = extractDeltaText(msg.content);
      if (text) instructions.push(text);
      continue;
    }
    const content = Array.isArray(msg.content)
      ? msg.content
          .filter((p) => p && (p.type === 'text' || p.type === 'input_text'))
          .map((p) => ({
            type: msg.role === 'assistant' ? 'output_text' : 'input_text',
            text: p.text || ''
          }))
      : [
          {
            type: msg.role === 'assistant' ? 'output_text' : 'input_text',
            text: String(msg.content || '')
          }
        ];
    input.push({ role: msg.role, content });
  }

  return {
    instructions: instructions.join('\n\n') || undefined,
    input
  };
}

/**
 * OpenAI Responses API 流式调用
 */
async function callResponsesApi({
  config,
  messages,
  signal,
  onReasoning,
  onDelta,
  onStatus,
  onUsage
}) {
  const endpoint = resolveEndpointUrl(config.baseUrl, '/responses');
  const { instructions, input } = messagesToResponsesInput(messages);

  let allowReasoning = Boolean(config.reasoningEffort && config.reasoningEffort !== 'none');
  let response = null;
  let lastErrorText = '';
  let lastStatus = 0;

  for (let attempt = 0; attempt < 2; attempt++) {
    const body = {
      model: config.model,
      input,
      stream: true
    };
    if (instructions) body.instructions = instructions;
    if (allowReasoning) {
      body.reasoning = { effort: config.reasoningEffort };
    }
    if (config.maxTokens) {
      body.max_output_tokens = config.maxTokens;
    }

    response = await fetch(endpoint, {
      method: 'POST',
      headers: buildHeaders(config),
      body: JSON.stringify(body),
      signal
    });

    if (response.ok) break;
    lastStatus = response.status;
    lastErrorText = await response.text().catch(() => '');

    if (
      (response.status === 400 || response.status === 422) &&
      allowReasoning &&
      lastErrorText.toLowerCase().includes('reasoning')
    ) {
      allowReasoning = false;
      onStatus?.('上游 Responses 接口不支持 reasoning 参数，已自动省略并重试');
      continue;
    }

    const err = new Error(sanitizeErrorText(lastErrorText, lastStatus));
    err.statusCode = lastStatus;
    throw err;
  }

  const contentType = (response.headers.get('content-type') || '').toLowerCase();
  let fullContent = '';
  let fullReasoning = '';
  let usage = null;

  if (contentType.includes('application/json')) {
    const json = await response.json();
    const outText =
      json.output_text ||
      (Array.isArray(json.output)
        ? json.output
            .flatMap((o) => o.content || [])
            .map((c) => c.text || '')
            .join('')
        : '');
    if (outText) {
      fullContent = outText;
      onDelta?.(outText);
    }
    if (json.usage) {
      usage = json.usage;
      onUsage?.(usage);
    }
    return { content: fullContent, reasoning: fullReasoning, usage, finishReason: 'stop', apiModeUsed: 'responses' };
  }

  await consumeSseStream(response, (eventName, data) => {
    if (!data || data === '[DONE]') return;
    let parsed;
    try {
      parsed = JSON.parse(data);
    } catch {
      return;
    }
    const type = parsed.type || eventName;

    if (type === 'error' || type === 'response.failed') {
      const msg = parsed?.error?.message || parsed?.response?.error?.message || 'Responses API 返回错误';
      throw new Error(msg);
    }

    if (type === 'response.output_text.delta' && typeof parsed.delta === 'string') {
      fullContent += parsed.delta;
      onDelta?.(parsed.delta);
    } else if (
      (type === 'response.reasoning_summary_text.delta' || type === 'response.reasoning_text.delta') &&
      typeof parsed.delta === 'string'
    ) {
      fullReasoning += parsed.delta;
      onReasoning?.(parsed.delta);
    } else if (type === 'response.completed') {
      const respUsage = parsed?.response?.usage;
      if (respUsage) {
        usage = respUsage;
        onUsage?.(usage);
      }
      if (!fullContent && typeof parsed?.response?.output_text === 'string') {
        fullContent = parsed.response.output_text;
        onDelta?.(fullContent);
      }
    }
  });

  return {
    content: fullContent,
    reasoning: fullReasoning,
    usage,
    finishReason: 'stop',
    apiModeUsed: 'responses'
  };
}

/**
 * 统一流式调用入口（支持 chat_completions / responses / auto）
 */
export async function streamOpenAiCompletion({
  config,
  messages,
  signal,
  onReasoning,
  onDelta,
  onStatus,
  onUsage
}) {
  const { signal: mergedSignal, didTimeout, cleanup } = composeSignal(signal, config.timeoutMs);
  try {
    if (config.apiMode === 'responses') {
      return await callResponsesApi({
        config,
        messages,
        signal: mergedSignal,
        onReasoning,
        onDelta,
        onStatus,
        onUsage
      });
    }

    if (config.apiMode === 'auto') {
      try {
        return await callChatCompletions({
          config,
          messages,
          signal: mergedSignal,
          onReasoning,
          onDelta,
          onStatus,
          onUsage
        });
      } catch (err) {
        if (mergedSignal.aborted) throw err;
        const msg = String(err?.message || '').toLowerCase();
        const shouldFallbackResponses =
          err?.statusCode === 404 ||
          err?.statusCode === 405 ||
          msg.includes('/v1/responses') ||
          msg.includes('not a chat model');
        if (!shouldFallbackResponses) throw err;
        onStatus?.('chat/completions 不可用，已自动切换至 OpenAI /responses 协议');
        return await callResponsesApi({
          config,
          messages,
          signal: mergedSignal,
          onReasoning,
          onDelta,
          onStatus,
          onUsage
        });
      }
    }

    return await callChatCompletions({
      config,
      messages,
      signal: mergedSignal,
      onReasoning,
      onDelta,
      onStatus,
      onUsage
    });
  } catch (err) {
    if (didTimeout()) {
      const timeoutErr = new Error(`OpenAI API 流式调用超时 (${config.timeoutMs} ms)`);
      timeoutErr.code = 'ETIMEDOUT';
      throw timeoutErr;
    }
    throw err;
  } finally {
    cleanup();
  }
}
