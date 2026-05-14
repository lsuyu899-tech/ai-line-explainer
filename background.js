const DEFAULT_SETTINGS = {
  apiProtocol: "openai-compatible",
  apiBaseUrl: "https://api.openai.com/v1",
  model: "gpt-4o-mini",
  explanationDepth: "balanced",
  explanationStyle: "plain",
  saveHistory: true,
  enableCache: true,
  maxContextChars: 900
};

const REQUEST_TIMEOUT_MS = 60000;
const TEST_TIMEOUT_MS = 20000;
const STREAM_TIMEOUT_MS = 90000;
const EXPLANATION_MAX_TOKENS = 1800;
const TEST_MAX_TOKENS = 256;

const PROTOCOL_DEFAULTS = {
  "openai-compatible": {
    apiBaseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    endpoint: "chat/completions"
  },
  anthropic: {
    apiBaseUrl: "https://api.anthropic.com",
    model: "claude-3-5-haiku-latest",
    endpoint: "v1/messages"
  }
};

const STORAGE_KEYS = {
  settings: "settings",
  apiKey: "apiKey",
  latest: "latestExplanation",
  history: "explanationHistory",
  cache: "explanationCache"
};

chrome.runtime.onInstalled.addListener(async () => {
  await ensureDefaultSettings();
  await createContextMenus();

  if (chrome.sidePanel?.setPanelBehavior) {
    await chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: true });
  }
});

chrome.runtime.onStartup.addListener(ensureDefaultSettings);

chrome.action.onClicked.addListener(async (tab) => {
  await openDetailsSurface(tab?.id);
});

async function createContextMenus() {
  await new Promise((resolve) => chrome.contextMenus.removeAll(resolve));
  chrome.contextMenus.create({
    id: "explain-selection",
    title: "解释选中文字",
    contexts: ["selection"]
  });
}

chrome.contextMenus.onClicked.addListener((info, tab) => {
  if (info.menuItemId !== "explain-selection" || !tab?.id) return;

  chrome.tabs.sendMessage(tab.id, {
    type: "AI_EXPLAIN_FROM_CONTEXT_MENU",
    selectedText: info.selectionText || ""
  }).catch(() => {
    // Content scripts do not run on chrome://, edge://, the web store, PDFs, and some protected pages.
  });
});

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  handleMessage(message, sender)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: error?.message || "解释失败，请稍后重试。"
      });
    });

  return true;
});

chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "AI_EXPLAIN_STREAM") return;

  let abortController = null;
  port.onDisconnect.addListener(() => {
    if (abortController) abortController.abort();
  });

  port.onMessage.addListener((message) => {
    if (message?.type !== "START") return;

    abortController = new AbortController();
    explainSelectionStream(message.payload || {}, port, port.sender, abortController)
      .catch((error) => {
        safePostPortMessage(port, {
          type: "ERROR",
          error: error?.message || "流式解释失败，请稍后重试。"
        });
      });
  });
});

async function handleMessage(message, sender) {
  if (!message || !message.type) return { ok: false, error: "未知请求。" };

  if (message.type === "AI_EXPLAIN_SELECTION") {
    return explainSelection(message.payload || {}, sender);
  }

  if (message.type === "AI_TEST_PROVIDER") {
    return testProviderConnection(message.payload || {});
  }

  if (message.type === "AI_TEST_EXPLANATION") {
    return testExplanationFlow(message.payload || {});
  }

  if (message.type === "AI_OPEN_OPTIONS") {
    await chrome.runtime.openOptionsPage();
    return { ok: true };
  }

  if (message.type === "AI_OPEN_SIDEPANEL") {
    const tabId = sender?.tab?.id || message.tabId;
    await openDetailsSurface(tabId);
    return { ok: true };
  }

  if (message.type === "AI_CLEAR_HISTORY") {
    await chrome.storage.local.set({
      [STORAGE_KEYS.latest]: null,
      [STORAGE_KEYS.history]: []
    });
    return { ok: true };
  }

  return { ok: false, error: "未知请求。" };
}

async function explainSelection(payload, sender) {
  const selectedText = normalizeWhitespace(payload.selectedText || "");
  if (!selectedText) {
    return { ok: false, error: "请先选中一个词、短语或句子。" };
  }

  if (selectedText.length > 700) {
    return { ok: false, error: "选中文本太长。先选一个核心术语或短句会更准。" };
  }

  const { settings, apiKey } = await getRuntimeConfig();
  if (!apiKey) {
    return {
      ok: false,
      needOptions: true,
      error: "还没有设置 API Key。"
    };
  }

  const cleanContext = trimToMax(normalizeWhitespace(payload.context || ""), settings.maxContextChars);
  const cacheKey = await sha256([
    settings.apiProtocol,
    settings.apiBaseUrl,
    settings.model,
    settings.explanationDepth,
    settings.explanationStyle,
    selectedText,
    cleanContext
  ].join("\n---\n"));

  if (settings.enableCache) {
    const cached = await getCachedExplanation(cacheKey);
    if (cached) {
      const record = {
        ...cached,
        fromCache: true,
        createdAt: new Date().toISOString()
      };
      await publishExplanation(record, settings);
      return { ok: true, explanation: record };
    }
  }

  const explanation = await requestModelExplanation({
    apiKey,
    settings,
    selectedText,
    context: cleanContext,
    pageTitle: trimToMax(payload.pageTitle || "", 180),
    pageUrl: payload.pageUrl || sender?.tab?.url || "",
    pageLanguage: payload.pageLanguage || "",
    depth: settings.explanationDepth,
    style: settings.explanationStyle
  });

  const record = {
    id: crypto.randomUUID(),
    term: selectedText,
    pageTitle: trimToMax(payload.pageTitle || sender?.tab?.title || "", 180),
    pageUrl: payload.pageUrl || sender?.tab?.url || "",
    provider: settings.apiProtocol,
    apiBaseUrl: settings.apiBaseUrl,
    model: settings.model,
    createdAt: new Date().toISOString(),
    fromCache: false,
    ...explanation
  };

  if (settings.enableCache) {
    await saveCachedExplanation(cacheKey, record);
  }

  await publishExplanation(record, settings);
  return { ok: true, explanation: record };
}

async function explainSelectionStream(payload, port, sender, abortController) {
  const selectedText = normalizeWhitespace(payload.selectedText || "");
  if (!selectedText) {
    safePostPortMessage(port, {
      type: "ERROR",
      error: "请先选中一个词、短语或句子。"
    });
    return;
  }

  if (selectedText.length > 700) {
    safePostPortMessage(port, {
      type: "ERROR",
      error: "选中文本太长。先选一个核心术语或短句会更准。"
    });
    return;
  }

  const { settings, apiKey } = await getRuntimeConfig();
  if (!apiKey) {
    safePostPortMessage(port, {
      type: "ERROR",
      needOptions: true,
      error: "还没有设置 API Key。"
    });
    return;
  }

  const cleanContext = trimToMax(normalizeWhitespace(payload.context || ""), settings.maxContextChars);
  const cacheKey = await sha256([
    "stream-v1",
    settings.apiProtocol,
    settings.apiBaseUrl,
    settings.model,
    settings.explanationDepth,
    settings.explanationStyle,
    selectedText,
    cleanContext
  ].join("\n---\n"));

  safePostPortMessage(port, {
    type: "START",
    term: selectedText,
    model: settings.model,
    protocol: settings.apiProtocol
  });

  if (settings.enableCache) {
    const cached = await getCachedExplanation(cacheKey);
    if (cached) {
      const record = {
        ...cached,
        fromCache: true,
        createdAt: new Date().toISOString()
      };
      safePostPortMessage(port, {
        type: "DELTA",
        text: record.short || "没有拿到可用解释。"
      });
      await publishExplanation(record, settings);
      safePostPortMessage(port, {
        type: "DONE",
        explanation: record,
        fromCache: true
      });
      return;
    }
  }

  const timeout = setTimeout(() => abortController.abort(), STREAM_TIMEOUT_MS);
  let streamedText = "";

  try {
    streamedText = await streamModelExplanation({
      apiKey,
      settings,
      selectedText,
      context: cleanContext,
      pageTitle: trimToMax(payload.pageTitle || "", 180),
      pageUrl: payload.pageUrl || sender?.tab?.url || "",
      pageLanguage: payload.pageLanguage || "",
      depth: settings.explanationDepth,
      style: settings.explanationStyle,
      signal: abortController.signal,
      onDelta: (delta) => {
        safePostPortMessage(port, {
          type: "DELTA",
          text: delta
        });
      }
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`流式解释超时：${Math.round(STREAM_TIMEOUT_MS / 1000)} 秒内没有完成。`);
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }

  const finalText = normalizeStreamingText(streamedText);
  if (!finalText) {
    throw new Error("模型没有返回可显示的解释文本。");
  }

  const record = {
    id: crypto.randomUUID(),
    term: selectedText,
    pageTitle: trimToMax(payload.pageTitle || sender?.tab?.title || "", 180),
    pageUrl: payload.pageUrl || sender?.tab?.url || "",
    provider: settings.apiProtocol,
    apiBaseUrl: settings.apiBaseUrl,
    model: settings.model,
    createdAt: new Date().toISOString(),
    fromCache: false,
    short: finalText,
    meaningInContext: "",
    example: "",
    confusion: "",
    relatedTerms: [],
    confidence: "medium"
  };

  if (settings.enableCache) {
    await saveCachedExplanation(cacheKey, record);
  }

  await publishExplanation(record, settings);
  safePostPortMessage(port, {
    type: "DONE",
    explanation: record,
    fromCache: false
  });
}

async function requestModelExplanation(request) {
  const systemPrompt = [
    "你是一个跨行业阅读助手，专门解释用户在网页教程里选中的陌生术语。",
    "必须使用简体中文回答。",
    "解释要结合当前上下文，不要编造网页没有暗示的信息。",
    "如果上下文不足，要明确说这是基于常见含义的解释。",
    "不要输出思考过程、推理过程、分析步骤或草稿。",
    "只返回 JSON，不要包裹 Markdown。"
  ].join("\n");

  const userPrompt = buildUserPrompt(request);
  const protocol = request.settings.apiProtocol;

  if (protocol === "anthropic") {
    return requestAnthropicExplanation({
      ...request,
      systemPrompt,
      userPrompt
    });
  }

  return requestOpenAICompatibleExplanation({
    ...request,
    systemPrompt,
    userPrompt
  });
}

async function requestOpenAICompatibleExplanation(request) {
  const endpoint = buildEndpoint(request.settings.apiBaseUrl, PROTOCOL_DEFAULTS["openai-compatible"].endpoint);
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${request.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: request.settings.model,
      temperature: 0.25,
      max_tokens: EXPLANATION_MAX_TOKENS,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.userPrompt }
      ]
    })
  }, REQUEST_TIMEOUT_MS);

  const { data, raw } = await readResponseBody(response);

  if (!response.ok) {
    throw new Error(formatApiError(response, endpoint, data, raw));
  }

  const text = extractModelText(data, raw);
  assertModelText(text, endpoint, raw);
  return normalizeExplanation(parseJsonObject(text), text);
}

async function requestAnthropicExplanation(request) {
  const endpoint = buildEndpoint(request.settings.apiBaseUrl, PROTOCOL_DEFAULTS.anthropic.endpoint);
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: {
      "x-api-key": request.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: request.settings.model,
      temperature: 0.25,
      max_tokens: EXPLANATION_MAX_TOKENS,
      messages: [
        { role: "user", content: `${request.systemPrompt}\n\n${request.userPrompt}` }
      ]
    })
  }, REQUEST_TIMEOUT_MS);

  const { data, raw } = await readResponseBody(response);

  if (!response.ok) {
    throw new Error(formatApiError(response, endpoint, data, raw));
  }

  const text = extractModelText(data, raw);
  assertModelText(text, endpoint, raw);
  return normalizeExplanation(parseJsonObject(text), text);
}

async function streamModelExplanation(request) {
  const systemPrompt = [
    "你是一个跨行业阅读助手，专门解释用户在网页教程里选中的陌生术语。",
    "必须使用简体中文回答。",
    "解释要结合当前上下文，不要编造网页没有暗示的信息。",
    "不要输出思考过程、推理过程、分析步骤或草稿。",
    "直接输出给用户看的解释正文，不要返回 JSON，不要使用 Markdown 表格。"
  ].join("\n");

  const userPrompt = buildStreamingUserPrompt(request);

  if (request.settings.apiProtocol === "anthropic") {
    return streamAnthropicExplanation({
      ...request,
      systemPrompt,
      userPrompt
    });
  }

  return streamOpenAICompatibleExplanation({
    ...request,
    systemPrompt,
    userPrompt
  });
}

async function streamOpenAICompatibleExplanation(request) {
  const endpoint = buildEndpoint(request.settings.apiBaseUrl, PROTOCOL_DEFAULTS["openai-compatible"].endpoint);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${request.apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: request.settings.model,
      temperature: 0.25,
      max_tokens: EXPLANATION_MAX_TOKENS,
      stream: true,
      messages: [
        { role: "system", content: request.systemPrompt },
        { role: "user", content: request.userPrompt }
      ]
    }),
    signal: request.signal
  });

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const { data, raw } = await readResponseBody(response);
    throw new Error(formatApiError(response, endpoint, data, raw));
  }

  return readStreamingResponse(response, {
    contentType,
    protocol: "openai-compatible",
    onDelta: request.onDelta
  });
}

async function streamAnthropicExplanation(request) {
  const endpoint = buildEndpoint(request.settings.apiBaseUrl, PROTOCOL_DEFAULTS.anthropic.endpoint);
  const response = await fetch(endpoint, {
    method: "POST",
    headers: {
      "x-api-key": request.apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: request.settings.model,
      temperature: 0.25,
      max_tokens: EXPLANATION_MAX_TOKENS,
      stream: true,
      messages: [
        { role: "user", content: `${request.systemPrompt}\n\n${request.userPrompt}` }
      ]
    }),
    signal: request.signal
  });

  const contentType = response.headers.get("content-type") || "";
  if (!response.ok) {
    const { data, raw } = await readResponseBody(response);
    throw new Error(formatApiError(response, endpoint, data, raw));
  }

  return readStreamingResponse(response, {
    contentType,
    protocol: "anthropic",
    onDelta: request.onDelta
  });
}

async function testExplanationFlow(payload) {
  const saved = await getRuntimeConfig();
  const settings = normalizeSettings(payload.settings || saved.settings);
  const apiKey = normalizeWhitespace(payload.apiKey || saved.apiKey);

  if (!apiKey) {
    return {
      ok: false,
      error: "请先输入或保存 API Key。"
    };
  }

  const explanation = await requestModelExplanation({
    apiKey,
    settings,
    selectedText: "inbox",
    context: "每天和 Cola 聊完的内容，如果是知识点，就让她自己写到 inbox。",
    pageTitle: "划线解释器诊断测试",
    pageUrl: "",
    pageLanguage: "zh-CN",
    depth: "brief",
    style: "plain"
  });
  assertUsefulExplanation(explanation);

  return {
    ok: true,
    endpoint: getEndpointForSettings(settings),
    protocol: getProtocolLabel(settings.apiProtocol),
    model: settings.model,
    sample: explanation.short
  };
}

async function testProviderConnection(payload) {
  const saved = await getRuntimeConfig();
  const settings = normalizeSettings(payload.settings || saved.settings);
  const apiKey = normalizeWhitespace(payload.apiKey || saved.apiKey);

  if (!apiKey) {
    return {
      ok: false,
      error: "请先输入或保存 API Key。"
    };
  }

  const result = settings.apiProtocol === "anthropic"
    ? await testAnthropicConnection({ apiKey, settings })
    : await testOpenAICompatibleConnection({ apiKey, settings });

  return {
    ok: true,
    ...result
  };
}

async function testOpenAICompatibleConnection({ apiKey, settings }) {
  const endpoint = buildEndpoint(settings.apiBaseUrl, PROTOCOL_DEFAULTS["openai-compatible"].endpoint);
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: {
      "Authorization": `Bearer ${apiKey}`,
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: settings.model,
      temperature: 0,
      max_tokens: TEST_MAX_TOKENS,
      messages: [
        { role: "user", content: "Do not include reasoning. Reply with exactly this plain text: ok" }
      ]
    })
  }, TEST_TIMEOUT_MS);

  const { data, raw } = await readResponseBody(response);

  if (!response.ok) {
    throw new Error(formatApiError(response, endpoint, data, raw));
  }

  const sample = extractModelText(data, raw);
  return {
    endpoint,
    protocol: getProtocolLabel(settings.apiProtocol),
    model: settings.model,
    status: response.status,
    sample: trimToMax(sample, 80),
    responseSnippet: summarizeRawError(raw)
  };
}

async function testAnthropicConnection({ apiKey, settings }) {
  const endpoint = buildEndpoint(settings.apiBaseUrl, PROTOCOL_DEFAULTS.anthropic.endpoint);
  const response = await fetchWithTimeout(endpoint, {
    method: "POST",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01",
      "Content-Type": "application/json"
    },
    body: JSON.stringify({
      model: settings.model,
      temperature: 0,
      max_tokens: TEST_MAX_TOKENS,
      messages: [
        { role: "user", content: "Do not include reasoning. Reply with exactly this plain text: ok" }
      ]
    })
  }, TEST_TIMEOUT_MS);

  const { data, raw } = await readResponseBody(response);

  if (!response.ok) {
    throw new Error(formatApiError(response, endpoint, data, raw));
  }

  const sample = extractModelText(data, raw);

  return {
    endpoint,
    protocol: getProtocolLabel(settings.apiProtocol),
    model: settings.model,
    status: response.status,
    sample: trimToMax(sample, 80),
    responseSnippet: summarizeRawError(raw)
  };
}

function buildUserPrompt(request) {
  const depthGuide = {
    brief: "请非常简短，适合阅读时扫一眼。",
    balanced: "请适中，先讲清楚意思，再给一个例子。",
    deep: "请更深入，补充背景、例子和容易混淆的概念。"
  }[request.depth] || "请适中，先讲清楚意思，再给一个例子。";

  const styleGuide = {
    plain: "表达要通俗、直接，像一个有耐心的老师。",
    technical: "表达可以更专业，但仍要清楚。",
    analogy: "优先用类比解释，但不要牺牲准确性。"
  }[request.style] || "表达要通俗、直接，像一个有耐心的老师。";

  return [
    `选中文本：${request.selectedText}`,
    `页面标题：${request.pageTitle || "未知"}`,
    `页面语言：${request.pageLanguage || "未知"}`,
    `解释深度：${depthGuide}`,
    `解释风格：${styleGuide}`,
    "",
    "上下文：",
    request.context || "用户没有提供上下文。",
    "",
    "请返回这个 JSON 对象：",
    JSON.stringify({
      short: "一句话解释",
      meaningInContext: "它在当前上下文里的意思",
      example: "一个贴近当前主题的例子",
      confusion: "容易混淆的点，没有则写空字符串",
      relatedTerms: ["相关术语 1", "相关术语 2"],
      confidence: "high | medium | low"
    }, null, 2)
  ].join("\n");
}

function buildStreamingUserPrompt(request) {
  const depthGuide = {
    brief: "控制在 2 到 4 句，适合阅读时快速理解。",
    balanced: "用简短段落讲清楚含义、语境和一个例子。",
    deep: "解释得更完整，补充背景、例子和容易混淆的点。"
  }[request.depth] || "用简短段落讲清楚含义、语境和一个例子。";

  const styleGuide = {
    plain: "表达通俗、直接，像一个有耐心的老师。",
    technical: "可以更专业，但仍要清楚。",
    analogy: "优先用类比解释，但不要牺牲准确性。"
  }[request.style] || "表达通俗、直接，像一个有耐心的老师。";

  return [
    `选中文本：${request.selectedText}`,
    `页面标题：${request.pageTitle || "未知"}`,
    `页面语言：${request.pageLanguage || "未知"}`,
    `解释深度：${depthGuide}`,
    `解释风格：${styleGuide}`,
    "",
    "上下文：",
    request.context || "用户没有提供上下文。",
    "",
    "请按这个结构输出自然语言解释：",
    "一句话解释：先用一句话说明它是什么意思。",
    "当前语境：说明它在这段内容里具体指什么。",
    "例子：给一个贴近当前主题的小例子。",
    "注意：如果上下文不足，请直接说明这是基于常见含义的解释。"
  ].join("\n");
}

function normalizeExplanation(parsed, fallbackText) {
  const explanation = parsed && typeof parsed === "object" ? parsed : {};

  return {
    short: asText(explanation.short) || trimToMax(fallbackText, 260) || "没有拿到可用解释。",
    meaningInContext: asText(explanation.meaningInContext),
    example: asText(explanation.example),
    confusion: asText(explanation.confusion),
    relatedTerms: Array.isArray(explanation.relatedTerms)
      ? explanation.relatedTerms.map(asText).filter(Boolean).slice(0, 6)
      : [],
    confidence: ["high", "medium", "low"].includes(explanation.confidence)
      ? explanation.confidence
      : "medium"
  };
}

async function publishExplanation(record, settings) {
  const updates = {
    [STORAGE_KEYS.latest]: record
  };

  if (settings.saveHistory) {
    const { [STORAGE_KEYS.history]: history = [] } = await chrome.storage.local.get(STORAGE_KEYS.history);
    updates[STORAGE_KEYS.history] = [record, ...history.filter((item) => item.id !== record.id)].slice(0, 50);
  }

  await chrome.storage.local.set(updates);
  chrome.runtime.sendMessage({ type: "AI_EXPLANATION_UPDATED", explanation: record }).catch(() => {});
}

async function getRuntimeConfig() {
  const values = await chrome.storage.local.get([
    STORAGE_KEYS.settings,
    STORAGE_KEYS.apiKey
  ]);

  return {
    settings: normalizeSettings(values[STORAGE_KEYS.settings]),
    apiKey: values[STORAGE_KEYS.apiKey] || ""
  };
}

async function ensureDefaultSettings() {
  const { [STORAGE_KEYS.settings]: existing } = await chrome.storage.local.get(STORAGE_KEYS.settings);
  await chrome.storage.local.set({ [STORAGE_KEYS.settings]: normalizeSettings(existing) });
}

async function getCachedExplanation(cacheKey) {
  const { [STORAGE_KEYS.cache]: cache = {} } = await chrome.storage.local.get(STORAGE_KEYS.cache);
  return cache[cacheKey]?.record || null;
}

async function saveCachedExplanation(cacheKey, record) {
  const { [STORAGE_KEYS.cache]: cache = {} } = await chrome.storage.local.get(STORAGE_KEYS.cache);
  const entries = Object.entries({
    ...cache,
    [cacheKey]: {
      savedAt: Date.now(),
      record
    }
  })
    .sort((a, b) => b[1].savedAt - a[1].savedAt)
    .slice(0, 100);

  await chrome.storage.local.set({ [STORAGE_KEYS.cache]: Object.fromEntries(entries) });
}

async function openDetailsSurface(tabId) {
  if (tabId && chrome.sidePanel?.open) {
    try {
      await chrome.sidePanel.open({ tabId });
      return;
    } catch {
      // Edge or older Chromium builds may not open the side panel from this event path.
    }
  }

  await chrome.tabs.create({ url: chrome.runtime.getURL("sidepanel.html") });
}

async function readResponseBody(response) {
  const raw = await response.text();
  if (!raw) return { data: null, raw: "" };

  try {
    return { data: JSON.parse(raw), raw };
  } catch {
    return { data: null, raw };
  }
}

async function fetchWithTimeout(endpoint, options, timeoutMs) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    return await fetch(endpoint, {
      ...options,
      signal: controller.signal
    });
  } catch (error) {
    if (error?.name === "AbortError") {
      throw new Error(`AI 请求超时：${Math.round(timeoutMs / 1000)} 秒内没有响应。请求地址：${endpoint}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

async function readStreamingResponse(response, { contentType, protocol, onDelta }) {
  if (!response.body) {
    const { data, raw } = await readResponseBody(response);
    const text = extractModelText(data, raw);
    if (text) onDelta(text);
    return text;
  }

  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  let fullRaw = "";
  let fullText = "";
  let emittedFromSse = false;
  const isSse = /text\/event-stream/i.test(contentType);

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;

    const chunk = decoder.decode(value, { stream: true });
    fullRaw += chunk;

    if (isSse || /^data:/m.test(buffer + chunk)) {
      emittedFromSse = true;
      buffer += chunk;
      const parsed = drainSseEvents(buffer);
      buffer = parsed.rest;

      for (const event of parsed.events) {
        const delta = protocol === "anthropic"
          ? extractAnthropicStreamDelta(event)
          : extractOpenAIStreamDelta(event);

        if (delta) {
          fullText += delta;
          onDelta(delta);
        }
      }
    }
  }

  const tail = decoder.decode();
  if (tail) {
    fullRaw += tail;
    buffer += tail;
  }

  if (emittedFromSse && buffer.trim()) {
    const parsed = drainSseEvents(`${buffer}\n\n`);
    for (const event of parsed.events) {
      const delta = protocol === "anthropic"
        ? extractAnthropicStreamDelta(event)
        : extractOpenAIStreamDelta(event);
      if (delta) {
        fullText += delta;
        onDelta(delta);
      }
    }
  }

  if (!normalizeWhitespace(fullText)) {
    const data = parseJsonObject(fullRaw);
    const text = extractModelText(data, fullRaw);
    if (text) {
      fullText = text;
      onDelta(text);
    }
  }

  return fullText;
}

function drainSseEvents(buffer) {
  const normalized = buffer.replace(/\r\n/g, "\n");
  const blocks = normalized.split("\n\n");
  const rest = blocks.pop() || "";
  const events = blocks
    .map(parseSseEvent)
    .filter(Boolean);

  return { events, rest };
}

function parseSseEvent(block) {
  const event = {
    event: "",
    data: ""
  };

  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    if (line.startsWith("event:")) {
      event.event = line.slice(6).trim();
    }
    if (line.startsWith("data:")) {
      event.data += `${line.slice(5).trim()}\n`;
    }
  }

  event.data = event.data.trim();
  if (!event.data || event.data === "[DONE]") return null;
  return event;
}

function extractOpenAIStreamDelta(event) {
  const data = parseJsonObject(event.data);
  if (!data) return "";

  return asText(
    data?.choices?.[0]?.delta?.content ||
    data?.choices?.[0]?.text ||
    data?.choices?.[0]?.message?.content ||
    data?.delta?.content ||
    data?.text ||
    ""
  );
}

function extractAnthropicStreamDelta(event) {
  const data = parseJsonObject(event.data);
  if (!data) return "";

  if (data.type === "content_block_delta") {
    if (data.delta?.type === "text_delta") return asText(data.delta.text);
    if (data.delta?.text) return asText(data.delta.text);
    return "";
  }

  if (data.type === "content_block_start") {
    if (data.content_block?.type === "text") return asText(data.content_block.text);
    return "";
  }

  if (data.type === "message_delta" || data.type === "message_stop") return "";
  if (data.type === "ping") return "";

  return extractTextFromValue(data);
}

function extractAnthropicText(data) {
  return extractModelText(data, "");
}

function extractModelText(data, raw) {
  const fromData = extractTextFromValue(data);
  if (fromData) return fromData;

  return extractTextFromRawResponse(raw);
}

function extractTextFromValue(value) {
  if (!value) return "";

  if (typeof value === "string") {
    const parsed = parseJsonObject(value);
    if (parsed && parsed !== value) {
      return extractTextFromValue(parsed) || value;
    }
    return value;
  }

  if (Array.isArray(value)) {
    return value.map(extractTextFromValue).filter(Boolean).join("\n").trim();
  }

  if (typeof value !== "object") return "";

  const directCandidates = [
    value?.choices?.[0]?.message?.content,
    value?.choices?.[0]?.delta?.content,
    value?.choices?.[0]?.text,
    value?.message?.content,
    value?.message,
    value?.delta?.text,
    value?.delta?.content,
    value?.completion,
    value?.output_text,
    value?.text,
    value?.answer,
    value?.result,
    value?.response
  ];

  for (const candidate of directCandidates) {
    const text = extractTextFromValue(candidate);
    if (text) return text;
  }

  if (Array.isArray(value?.content)) {
    return value.content
      .map((block) => {
        if (typeof block === "string") return block;
        if (block?.text) return block.text;
        if (block?.content) return extractTextFromValue(block.content);
        if (block?.delta?.text) return block.delta.text;
        if (block?.delta?.content) return block.delta.content;
        if (block?.type === "text") return block.text;
        return "";
      })
      .filter(Boolean)
      .join("\n")
      .trim();
  }

  if (typeof value?.content === "string") return value.content;

  const wrapped = [
    value?.data,
    value?.body,
    value?.payload,
    value?.message?.data
  ];

  for (const candidate of wrapped) {
    const text = extractTextFromValue(candidate);
    if (text) return text;
  }

  return "";
}

function extractTextFromRawResponse(raw) {
  const text = asText(raw);
  if (!text) return "";

  const sseText = extractTextFromSse(text);
  if (sseText) return sseText;

  const parsed = parseJsonObject(text);
  if (parsed !== null && parsed !== undefined && parsed !== text) {
    return extractTextFromValue(parsed);
  }

  if (/<html[\s>]/i.test(text) || /<body[\s>]/i.test(text)) return "";

  return text;
}

function extractTextFromSse(raw) {
  if (!/^data:/m.test(raw)) return "";

  const parts = raw
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.startsWith("data:"))
    .map((line) => line.slice(5).trim())
    .filter((line) => line && line !== "[DONE]");

  const texts = [];
  for (const part of parts) {
    const parsed = parseJsonObject(part);
    const text = parsed ? extractTextFromValue(parsed) : part;
    if (text) texts.push(text);
  }

  return texts.join("").trim();
}

function assertModelText(text, endpoint, raw) {
  if (normalizeWhitespace(text)) return;
  const snippet = summarizeRawError(raw) || "空响应";
  throw new Error(`测试失败：接口返回了 200，但没有解析到模型文本。请求地址：${endpoint}。响应片段：${snippet}`);
}

function assertUsefulExplanation(explanation) {
  const short = normalizeWhitespace(explanation?.short || "");
  if (short && short !== "没有拿到可用解释。") return;

  throw new Error("测试解释失败：接口返回成功，但没有得到最终解释文本。这个服务可能只返回了 thinking 块，没有返回 text 块。");
}

function normalizeStreamingText(text) {
  return String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safePostPortMessage(port, message) {
  try {
    port.postMessage(message);
  } catch {
    // The page may have navigated or closed while the model was still responding.
  }
}

function getEndpointForSettings(settings) {
  const protocol = settings.apiProtocol === "anthropic" ? "anthropic" : "openai-compatible";
  return buildEndpoint(settings.apiBaseUrl, PROTOCOL_DEFAULTS[protocol].endpoint);
}

function getProtocolLabel(protocol) {
  return protocol === "anthropic" ? "Anthropic 协议" : "OpenAI 兼容协议";
}

function buildEndpoint(baseUrl, endpointPath) {
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const normalizedPath = endpointPath.replace(/^\/+/, "");

  if (normalizedBase.endsWith("/messages") || normalizedBase.endsWith("/chat/completions")) {
    return normalizedBase;
  }

  if (normalizedBase.endsWith(`/${normalizedPath}`)) {
    return normalizedBase;
  }

  if (normalizedPath.startsWith("v1/") && normalizedBase.endsWith("/v1")) {
    return `${normalizedBase}/${normalizedPath.slice(3)}`;
  }

  return `${normalizedBase.replace(/\/+$/, "")}/${normalizedPath}`;
}

function formatApiError(response, endpoint, data, raw) {
  const detail = data?.error?.message || data?.message || summarizeRawError(raw) || response.statusText;
  return `AI 请求失败：${response.status} ${response.statusText}。请求地址：${endpoint}。服务返回：${detail}`;
}

function summarizeRawError(raw) {
  const text = asText(raw);
  if (!text) return "";

  const title = text.match(/<title>(.*?)<\/title>/i)?.[1];
  const heading = text.match(/<h1>(.*?)<\/h1>/i)?.[1];
  const clean = asText([title, heading].filter(Boolean).join(" / ")) || text.replace(/<[^>]*>/g, " ");

  return trimToMax(clean, 240);
}

function normalizeBaseUrl(value) {
  const raw = String(value || "").trim();
  if (!raw) throw new Error("请先设置 API Base URL。");

  const withProtocol = /^https?:\/\//i.test(raw) ? raw : `https://${raw}`;
  const url = new URL(withProtocol);

  if (url.protocol !== "https:" && !isLoopbackUrl(url)) {
    throw new Error("出于安全考虑，非本机地址请使用 HTTPS API Base URL。");
  }

  return withProtocol.replace(/\/+$/, "");
}

function isLoopbackUrl(url) {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1";
}

function normalizeSettings(input) {
  const merged = {
    ...DEFAULT_SETTINGS,
    ...(input || {})
  };

  if (!PROTOCOL_DEFAULTS[merged.apiProtocol]) {
    merged.apiProtocol = DEFAULT_SETTINGS.apiProtocol;
  }

  merged.apiBaseUrl = String(merged.apiBaseUrl || PROTOCOL_DEFAULTS[merged.apiProtocol].apiBaseUrl).trim();
  merged.model = String(merged.model || PROTOCOL_DEFAULTS[merged.apiProtocol].model).trim();
  merged.maxContextChars = Math.min(1800, Math.max(200, Number(merged.maxContextChars) || DEFAULT_SETTINGS.maxContextChars));
  merged.saveHistory = Boolean(merged.saveHistory);
  merged.enableCache = Boolean(merged.enableCache);

  return merged;
}

function parseJsonObject(text) {
  if (!text) return null;

  try {
    return JSON.parse(text);
  } catch {
    const match = text.match(/\{[\s\S]*\}/);
    if (!match) return null;
    try {
      return JSON.parse(match[0]);
    } catch {
      return null;
    }
  }
}

async function sha256(input) {
  const buffer = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input));
  return Array.from(new Uint8Array(buffer))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function trimToMax(value, max) {
  const text = String(value || "").trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1)}…`;
}

function asText(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}
