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

const PROTOCOL_DEFAULTS = {
  "openai-compatible": {
    apiBaseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    keyPlaceholder: "sk-...",
    endpointHint: "将请求：API Base URL + /chat/completions。也可填 DeepSeek、OpenRouter、Ollama 等 OpenAI 兼容地址。"
  },
  anthropic: {
    apiBaseUrl: "https://api.anthropic.com",
    model: "claude-3-5-haiku-latest",
    keyPlaceholder: "sk-ant-...",
    endpointHint: "将请求：API Base URL + /v1/messages，并使用 anthropic-version: 2023-06-01。"
  }
};

const apiProtocolSelect = document.getElementById("apiProtocol");
const apiBaseUrlInput = document.getElementById("apiBaseUrl");
const apiKeyInput = document.getElementById("apiKey");
const modelInput = document.getElementById("model");
const depthSelect = document.getElementById("explanationDepth");
const styleSelect = document.getElementById("explanationStyle");
const contextInput = document.getElementById("maxContextChars");
const saveHistoryInput = document.getElementById("saveHistory");
const enableCacheInput = document.getElementById("enableCache");
const saveKeyButton = document.getElementById("saveKey");
const testConnectionButton = document.getElementById("testConnection");
const testExplanationButton = document.getElementById("testExplanation");
const clearKeyButton = document.getElementById("clearKey");
const saveSettingsButton = document.getElementById("saveSettings");
const saveStatus = document.getElementById("saveStatus");
const keyStatus = document.getElementById("keyStatus");
const testStatus = document.getElementById("testStatus");
const endpointHint = document.getElementById("endpointHint");
const versionText = document.getElementById("versionText");

load();
versionText.textContent = `当前扩展版本：v${chrome.runtime.getManifest().version}`;

apiProtocolSelect.addEventListener("change", () => applyProtocolDefaults(true));
saveKeyButton.addEventListener("click", saveApiKey);
testConnectionButton.addEventListener("click", testConnection);
testExplanationButton.addEventListener("click", testExplanation);
clearKeyButton.addEventListener("click", clearApiKey);
saveSettingsButton.addEventListener("click", saveSettings);

async function load() {
  const values = await chrome.storage.local.get(["apiKey", "settings"]);
  const settings = {
    ...DEFAULT_SETTINGS,
    ...(values.settings || {})
  };

  apiProtocolSelect.value = PROTOCOL_DEFAULTS[settings.apiProtocol]
    ? settings.apiProtocol
    : DEFAULT_SETTINGS.apiProtocol;
  apiBaseUrlInput.value = settings.apiBaseUrl || PROTOCOL_DEFAULTS[apiProtocolSelect.value].apiBaseUrl;
  modelInput.value = settings.model || PROTOCOL_DEFAULTS[apiProtocolSelect.value].model;
  depthSelect.value = settings.explanationDepth;
  styleSelect.value = settings.explanationStyle;
  contextInput.value = settings.maxContextChars;
  saveHistoryInput.checked = Boolean(settings.saveHistory);
  enableCacheInput.checked = Boolean(settings.enableCache);
  applyProtocolDefaults(false);

  if (values.apiKey) {
    keyStatus.textContent = "已保存 API Key。输入新的 Key 可以覆盖。";
  } else {
    keyStatus.textContent = "尚未保存 API Key。";
  }
}

function applyProtocolDefaults(shouldReplaceKnownDefaults) {
  const defaults = PROTOCOL_DEFAULTS[apiProtocolSelect.value] || PROTOCOL_DEFAULTS[DEFAULT_SETTINGS.apiProtocol];
  const knownBaseUrls = Object.values(PROTOCOL_DEFAULTS).map((item) => item.apiBaseUrl);
  const knownModels = Object.values(PROTOCOL_DEFAULTS).map((item) => item.model);

  apiBaseUrlInput.placeholder = defaults.apiBaseUrl;
  modelInput.placeholder = defaults.model;
  apiKeyInput.placeholder = defaults.keyPlaceholder;
  endpointHint.textContent = defaults.endpointHint;

  if (!shouldReplaceKnownDefaults) return;

  if (!apiBaseUrlInput.value.trim() || knownBaseUrls.includes(apiBaseUrlInput.value.trim())) {
    apiBaseUrlInput.value = defaults.apiBaseUrl;
  }

  if (!modelInput.value.trim() || knownModels.includes(modelInput.value.trim())) {
    modelInput.value = defaults.model;
  }
}

async function saveApiKey() {
  const apiKey = apiKeyInput.value.trim();
  if (!apiKey) {
    keyStatus.textContent = "请输入 API Key。";
    return;
  }

  await chrome.storage.local.set({ apiKey });
  apiKeyInput.value = "";
  keyStatus.textContent = "API Key 已保存到本机扩展存储。";
}

async function clearApiKey() {
  await chrome.storage.local.remove("apiKey");
  apiKeyInput.value = "";
  keyStatus.textContent = "API Key 已清除。";
}

async function saveSettings() {
  const settings = collectSettings();

  await chrome.storage.local.set({ settings });
  apiBaseUrlInput.value = settings.apiBaseUrl;
  modelInput.value = settings.model;
  contextInput.value = settings.maxContextChars;
  saveStatus.textContent = "设置已保存。";
  window.setTimeout(() => {
    saveStatus.textContent = "";
  }, 1400);
}

async function testConnection() {
  testStatus.textContent = "正在测试连接…";
  setTestButtonsDisabled(true);

  try {
    const response = await chrome.runtime.sendMessage({
      type: "AI_TEST_PROVIDER",
      payload: {
        settings: collectSettings(),
        apiKey: apiKeyInput.value.trim()
      }
    });

    if (!response?.ok) {
      testStatus.textContent = response?.error || "测试失败：没有收到可用响应。";
      return;
    }

    await chrome.storage.local.set({ settings: collectSettings() });
    const sample = response.sample
      ? `，模型返回：${response.sample}`
      : "，但没有识别到模型文本。接口已连通，请继续点击“测试解释”";
    const snippet = !response.sample && response.responseSnippet
      ? `。响应片段：${response.responseSnippet}`
      : "";
    testStatus.textContent = `测试连接成功：${response.protocol} 返回 ${response.status || 200}，请求地址 ${response.endpoint}${sample}${snippet}。当前协议、Base URL 和模型已保存；如使用了新 Key，请点击“保存 Key”。`;
  } catch (error) {
    testStatus.textContent = error?.message || "测试失败，请检查 API Key、Base URL 和模型名。";
  } finally {
    setTestButtonsDisabled(false);
  }
}

async function testExplanation() {
  testStatus.textContent = "正在测试真实解释请求…";
  setTestButtonsDisabled(true);

  try {
    const response = await chrome.runtime.sendMessage({
      type: "AI_TEST_EXPLANATION",
      payload: {
        settings: collectSettings(),
        apiKey: apiKeyInput.value.trim()
      }
    });

    if (!response?.ok) {
      testStatus.textContent = response?.error || "测试解释失败：没有收到可用响应。";
      return;
    }

    await chrome.storage.local.set({ settings: collectSettings() });
    if (!response.sample || response.sample === "没有拿到可用解释。") {
      testStatus.textContent = `测试解释失败：接口返回成功，但没有得到可用解释文本。请求地址 ${response.endpoint}`;
      return;
    }
    testStatus.textContent = `测试解释成功：${response.protocol} 可用，请求地址 ${response.endpoint}，示例解释：${response.sample}`;
  } catch (error) {
    testStatus.textContent = error?.message || "测试解释失败，请检查 API Key、Base URL、模型名和协议。";
  } finally {
    setTestButtonsDisabled(false);
  }
}

function setTestButtonsDisabled(disabled) {
  testConnectionButton.disabled = disabled;
  testExplanationButton.disabled = disabled;
}

function collectSettings() {
  const maxContextChars = clamp(Number(contextInput.value || DEFAULT_SETTINGS.maxContextChars), 200, 1800);
  const defaults = PROTOCOL_DEFAULTS[apiProtocolSelect.value] || PROTOCOL_DEFAULTS[DEFAULT_SETTINGS.apiProtocol];

  return {
    apiProtocol: apiProtocolSelect.value,
    apiBaseUrl: apiBaseUrlInput.value.trim() || defaults.apiBaseUrl,
    model: modelInput.value.trim() || defaults.model,
    explanationDepth: depthSelect.value,
    explanationStyle: styleSelect.value,
    maxContextChars,
    saveHistory: saveHistoryInput.checked,
    enableCache: enableCacheInput.checked
  };
}

function clamp(value, min, max) {
  if (Number.isNaN(value)) return DEFAULT_SETTINGS.maxContextChars;
  return Math.min(max, Math.max(min, Math.round(value)));
}
