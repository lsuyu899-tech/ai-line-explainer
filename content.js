const UI_ID = "ai-line-explainer-root";
const HIGHLIGHT_NAME = "ai-line-explainer-selection";
const MAX_CONTEXT_CHARS = 1200;
const REQUEST_TIMEOUT_MS = 95000;
const EXTENSION_VERSION = chrome.runtime.getManifest().version;

let activeRange = null;
let activeSelectionText = "";
let hideTimer = null;
let loadingTimer = null;
let loadingStartedAt = 0;
let activeStreamPort = null;
let activeStreamText = "";
let cardDrag = null;
let cardWasDragged = false;

const root = createShadowRoot();
const state = {
  buttonVisible: false,
  cardVisible: false,
  lastExplanation: null
};

document.addEventListener("mouseup", scheduleSelectionCheck, true);
document.addEventListener("keyup", (event) => {
  if (event.key === "Shift" || event.key.startsWith("Arrow")) {
    scheduleSelectionCheck();
  }
}, true);
document.addEventListener("scroll", () => {
  if (state.buttonVisible && activeRange) positionButton(activeRange);
}, true);
document.addEventListener("pointerdown", handleOutsidePointerDown, true);
document.addEventListener("pointermove", handleCardDragMove, true);
document.addEventListener("pointerup", endCardDrag, true);
document.addEventListener("pointercancel", endCardDrag, true);

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message.type === "AI_EXPLAIN_FROM_CONTEXT_MENU") {
    const text = normalizeWhitespace(message.selectedText || getSelectionText());
    if (text) {
      activeSelectionText = text;
      activeRange = getActiveRange();
      explainCurrentSelection();
    }
    sendResponse({ ok: true });
  }
});

function scheduleSelectionCheck() {
  window.clearTimeout(hideTimer);
  window.setTimeout(checkSelection, 60);
}

function checkSelection() {
  const selection = window.getSelection();
  const text = normalizeWhitespace(selection?.toString() || "");

  if (!selection || selection.rangeCount === 0 || !isValidSelection(text)) {
    hideButtonSoon();
    clearHighlight();
    return;
  }

  const range = selection.getRangeAt(0).cloneRange();
  if (range.collapsed) {
    hideButtonSoon();
    clearHighlight();
    return;
  }

  activeRange = range;
  activeSelectionText = text;
  setHighlight(range);
  showExplainButton(range);
}

function showExplainButton(range) {
  state.buttonVisible = true;
  root.button.hidden = false;
  positionButton(range);
}

function positionButton(range) {
  const rect = getBestRect(range);
  if (!rect) return;

  const buttonWidth = 72;
  const buttonHeight = 36;
  const left = clampNumber(rect.left + rect.width / 2 - buttonWidth / 2, 12, window.innerWidth - buttonWidth - 12);
  const preferredTop = rect.bottom + 8;
  const fallbackTop = rect.top - buttonHeight - 8;
  const top = preferredTop + buttonHeight + 12 <= window.innerHeight
    ? preferredTop
    : Math.max(12, fallbackTop);

  root.host.style.setProperty("--ai-button-left", `${left}px`);
  root.host.style.setProperty("--ai-button-top", `${top}px`);
}

function hideButtonSoon() {
  hideTimer = window.setTimeout(() => {
    if (state.cardVisible) return;
    state.buttonVisible = false;
    root.button.hidden = true;
  }, 180);
}

async function explainCurrentSelection() {
  const selectedText = activeSelectionText || getSelectionText();
  if (!isValidSelection(selectedText)) return;

  disconnectActiveStream();
  cardWasDragged = false;
  state.cardVisible = true;
  root.button.hidden = true;
  renderCard({
    status: "streaming",
    term: selectedText
  });

  const payload = {
    selectedText,
    context: getContextAroundSelection(selectedText, activeRange),
    pageTitle: document.title,
    pageUrl: location.href,
    pageLanguage: document.documentElement.lang || navigator.language || ""
  };

  streamExplanation(payload, selectedText);
}

function renderCard(view) {
  root.card.hidden = false;
  if (!cardWasDragged) {
    const rect = activeRange ? getBestRect(activeRange) : null;
    const cardWidth = Math.min(390, window.innerWidth - 24);
    const estimatedCardHeight = Math.min(560, window.innerHeight - 32);
    const left = rect ? clampNumber(rect.left, 12, window.innerWidth - cardWidth - 12) : 16;
    const preferredTop = rect ? rect.bottom + 12 : 16;
    const fallbackTop = rect ? rect.top - estimatedCardHeight - 12 : 16;
    const top = preferredTop + Math.min(180, estimatedCardHeight) <= window.innerHeight
      ? preferredTop
      : clampNumber(fallbackTop, 12, window.innerHeight - estimatedCardHeight - 12);

    root.host.style.setProperty("--ai-card-left", `${left}px`);
    root.host.style.setProperty("--ai-card-top", `${top}px`);
  }

  if (view.status === "streaming") {
    root.card.innerHTML = `
      <div class="ai-card-head">
        <strong>${escapeHtml(view.term)}</strong>
        <button class="icon-button" data-action="close" title="关闭">×</button>
      </div>
      <div class="ai-card-body">
        <div class="ai-loading">
          <span class="spinner"></span>
          <span>正在加载… <span id="ai-loading-elapsed">0 秒</span></span>
        </div>
        <p class="ai-muted ai-mini">扩展 v${escapeHtml(EXTENSION_VERSION)}，最多等待 ${Math.round(REQUEST_TIMEOUT_MS / 1000)} 秒。</p>
        <div id="ai-stream-output" class="ai-stream-output">等待模型返回...</div>
      </div>
    `;
    bindCardActions();
    bindCardDrag();
    startLoadingClock();
    return;
  }

  if (view.status === "error") {
    root.card.innerHTML = `
      <div class="ai-card-head">
        <strong>${escapeHtml(view.term)}</strong>
        <button class="icon-button" data-action="close" title="关闭">×</button>
      </div>
      <div class="ai-card-body">
        <p class="ai-error">${escapeHtml(view.error)}</p>
      </div>
      <div class="ai-card-footer ai-actions">
        ${view.needOptions ? '<button data-action="options">打开设置</button>' : ""}
        <button data-action="retry">重试</button>
      </div>
    `;
    bindCardActions();
    bindCardDrag();
    return;
  }

  const item = view.explanation;
  root.card.innerHTML = `
    <div class="ai-card-head">
      <strong>${escapeHtml(item.term)}</strong>
      <button class="icon-button" data-action="close" title="关闭">×</button>
    </div>
    <div class="ai-card-body">
      <div class="ai-explanation">${renderFormattedExplanation(item.short)}</div>
      ${item.meaningInContext ? `<p>${escapeHtml(item.meaningInContext)}</p>` : ""}
      ${item.example ? `<p class="ai-muted"><b>例子：</b>${escapeHtml(item.example)}</p>` : ""}
    </div>
    <div class="ai-card-footer ai-actions">
      <button data-action="sidepanel">详情</button>
      <button data-action="copy">复制</button>
    </div>
  `;
  bindCardActions();
  bindCardDrag();
}

function bindCardActions() {
  root.card.querySelectorAll("[data-action]").forEach((button) => {
    button.addEventListener("click", async (event) => {
      const action = event.currentTarget.dataset.action;
      if (action === "close") {
        closeCard();
      }
      if (action === "retry") {
        await explainCurrentSelection();
      }
      if (action === "options") {
        await chrome.runtime.sendMessage({ type: "AI_OPEN_OPTIONS" });
      }
      if (action === "sidepanel") {
        await chrome.runtime.sendMessage({ type: "AI_OPEN_SIDEPANEL" }).catch(() => {});
      }
      if (action === "copy" && state.lastExplanation) {
        await navigator.clipboard.writeText(formatExplanation(state.lastExplanation)).catch(() => {});
        event.currentTarget.textContent = "已复制";
        window.setTimeout(() => {
          event.currentTarget.textContent = "复制";
        }, 1100);
      }
    });
  });
}

function closeCard() {
  state.cardVisible = false;
  disconnectActiveStream();
  stopLoadingClock();
  cardDrag = null;
  root.card.hidden = true;
  root.card.classList.remove("dragging");
  clearHighlight();
}

function handleOutsidePointerDown(event) {
  if (!state.cardVisible) return;

  const path = event.composedPath();
  if (path.includes(root.host) || path.includes(root.card) || path.includes(root.button)) return;

  closeCard();
}

function bindCardDrag() {
  const header = root.card.querySelector(".ai-card-head");
  if (!header) return;

  header.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    if (event.target.closest?.("[data-action]")) return;

    const rect = root.card.getBoundingClientRect();
    cardDrag = {
      pointerId: event.pointerId,
      startX: event.clientX,
      startY: event.clientY,
      left: rect.left,
      top: rect.top
    };
    cardWasDragged = true;
    root.card.classList.add("dragging");
    header.setPointerCapture?.(event.pointerId);
    event.preventDefault();
  });
}

function handleCardDragMove(event) {
  if (!cardDrag || event.pointerId !== cardDrag.pointerId) return;

  const width = root.card.offsetWidth || 390;
  const height = root.card.offsetHeight || 420;
  const nextLeft = clampNumber(cardDrag.left + event.clientX - cardDrag.startX, 8, window.innerWidth - width - 8);
  const nextTop = clampNumber(cardDrag.top + event.clientY - cardDrag.startY, 8, window.innerHeight - height - 8);

  root.host.style.setProperty("--ai-card-left", `${nextLeft}px`);
  root.host.style.setProperty("--ai-card-top", `${nextTop}px`);
  event.preventDefault();
}

function endCardDrag(event) {
  if (!cardDrag || event.pointerId !== cardDrag.pointerId) return;
  cardDrag = null;
  root.card.classList.remove("dragging");
}

function streamExplanation(payload, selectedText) {
  activeStreamText = "";
  const port = chrome.runtime.connect({ name: "AI_EXPLAIN_STREAM" });
  activeStreamPort = port;

  const timeout = window.setTimeout(() => {
    if (activeStreamPort !== port) return;
    port.disconnect();
    stopLoadingClock();
    renderCard({
      status: "error",
      term: selectedText,
      error: `流式解释超时：${Math.round(REQUEST_TIMEOUT_MS / 1000)} 秒内没有完成。`
    });
  }, REQUEST_TIMEOUT_MS);

  port.onMessage.addListener((message) => {
    if (activeStreamPort !== port) return;

    if (message.type === "START") {
      updateStreamOutput("");
      return;
    }

    if (message.type === "DELTA") {
      activeStreamText += message.text || "";
      updateStreamOutput(activeStreamText);
      return;
    }

    if (message.type === "DONE") {
      window.clearTimeout(timeout);
      stopLoadingClock();
      activeStreamPort = null;
      state.lastExplanation = message.explanation;
      renderCard({
        status: "done",
        explanation: message.explanation
      });
      return;
    }

    if (message.type === "ERROR") {
      window.clearTimeout(timeout);
      stopLoadingClock();
      activeStreamPort = null;
      renderCard({
        status: "error",
        term: selectedText,
        error: message.error || "流式解释失败。",
        needOptions: message.needOptions
      });
    }
  });

  port.onDisconnect.addListener(() => {
    window.clearTimeout(timeout);
    if (activeStreamPort !== port) return;
    activeStreamPort = null;
  });

  port.postMessage({
    type: "START",
    payload
  });
}

function updateStreamOutput(text) {
  const output = root.shadow.getElementById("ai-stream-output");
  if (!output) return;
  output.innerHTML = text ? renderFormattedExplanation(text) : "等待模型返回...";
  output.scrollTop = output.scrollHeight;
}

function disconnectActiveStream() {
  if (!activeStreamPort) return;
  try {
    activeStreamPort.disconnect();
  } catch {
    // The stream may already be closed.
  }
  activeStreamPort = null;
}

function startLoadingClock() {
  stopLoadingClock();
  loadingStartedAt = Date.now();
  loadingTimer = window.setInterval(() => {
    const node = root.shadow.getElementById("ai-loading-elapsed");
    if (!node) return;
    node.textContent = `${Math.floor((Date.now() - loadingStartedAt) / 1000)} 秒`;
  }, 1000);
}

function stopLoadingClock() {
  if (loadingTimer) {
    window.clearInterval(loadingTimer);
    loadingTimer = null;
  }
}

function getContextAroundSelection(selectedText, range) {
  const containers = [];
  const startElement = range ? getElementFromNode(range.commonAncestorContainer) : null;

  if (startElement) {
    containers.push(
      startElement.closest("article"),
      startElement.closest("main"),
      startElement.closest("section"),
      startElement.closest("p"),
      startElement.closest("div")
    );
  }
  containers.push(document.body);

  for (const container of containers.filter(Boolean)) {
    const text = normalizeWhitespace(container.innerText || container.textContent || "");
    const context = sliceAround(text, selectedText, MAX_CONTEXT_CHARS);
    if (context) return context;
  }

  return selectedText;
}

function sliceAround(source, needle, maxChars) {
  if (!source) return "";
  const index = source.indexOf(needle);
  if (index === -1) {
    return source.length > maxChars ? `${source.slice(0, maxChars - 1)}…` : source;
  }

  const side = Math.max(80, Math.floor((maxChars - needle.length) / 2));
  const start = Math.max(0, index - side);
  const end = Math.min(source.length, index + needle.length + side);
  return source.slice(start, end);
}

function createShadowRoot() {
  let host = document.getElementById(UI_ID);
  if (!host) {
    host = document.createElement("div");
    host.id = UI_ID;
    document.documentElement.appendChild(host);
  }

  const shadow = host.attachShadow({ mode: "open" });
  shadow.innerHTML = `
    <style>
      :host {
        all: initial;
        --ai-button-left: 16px;
        --ai-button-top: 16px;
        --ai-card-left: 16px;
        --ai-card-top: 16px;
        color-scheme: light;
      }

      .explain-button {
        position: fixed;
        left: var(--ai-button-left);
        top: var(--ai-button-top);
        z-index: 2147483647;
        border: 0;
        border-radius: 999px;
        padding: 8px 12px;
        background: #111827;
        color: #ffffff;
        box-shadow: 0 10px 30px rgba(15, 23, 42, 0.26);
        cursor: pointer;
        font: 13px/1.2 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }

      .explain-button:hover {
        background: #0f766e;
      }

      .explain-button[hidden],
      .card[hidden] {
        display: none !important;
      }

      .card {
        position: fixed;
        left: var(--ai-card-left);
        top: var(--ai-card-top);
        z-index: 2147483647;
        display: flex;
        flex-direction: column;
        width: min(390px, calc(100vw - 24px));
        height: min(560px, calc(100vh - 32px));
        overflow: hidden;
        border: 1px solid rgba(15, 23, 42, 0.14);
        border-radius: 8px;
        background: #ffffff;
        box-shadow: 0 22px 60px rgba(15, 23, 42, 0.24);
        color: #111827;
        padding: 0;
        font: 14px/1.55 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }

      .ai-card-head {
        flex: 0 0 auto;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 12px;
        padding: 14px 14px 10px;
        border-bottom: 1px solid #eef2f7;
        background: #ffffff;
        cursor: move;
        user-select: none;
        touch-action: none;
      }

      .card.dragging {
        opacity: 0.96;
      }

      .ai-card-head strong {
        min-width: 0;
        overflow-wrap: anywhere;
        color: #0f172a;
        font-size: 14px;
      }

      .icon-button {
        width: 28px;
        height: 28px;
        border-radius: 999px;
        border: 0;
        background: #f3f4f6;
        color: #374151;
        cursor: pointer;
        font-size: 18px;
        line-height: 1;
        touch-action: manipulation;
      }

      .icon-button:hover {
        background: #e5e7eb;
      }

      p {
        margin: 0 0 10px;
      }

      .ai-card-body {
        flex: 1 1 auto;
        min-height: 0;
        overflow-y: auto;
        overflow-x: hidden;
        overscroll-behavior: contain;
        padding: 14px;
        cursor: auto;
        scrollbar-width: thin;
        scrollbar-color: #cbd5e1 transparent;
      }

      .ai-card-body::-webkit-scrollbar {
        width: 8px;
      }

      .ai-card-body::-webkit-scrollbar-track {
        background: transparent;
      }

      .ai-card-body::-webkit-scrollbar-thumb {
        border-radius: 999px;
        background: #cbd5e1;
        border: 2px solid #ffffff;
      }

      .ai-card-footer {
        flex: 0 0 auto;
        padding: 10px 14px 14px;
        border-top: 1px solid #eef2f7;
        background: #ffffff;
      }

      .ai-short {
        color: #0f172a;
        font-weight: 650;
        white-space: pre-wrap;
      }

      .ai-explanation {
        display: grid;
        gap: 12px;
      }

      .ai-explanation p,
      .ai-section p {
        margin: 0;
        color: #1f2937;
        font-weight: 500;
        line-height: 1.7;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }

      .ai-section {
        display: grid;
        gap: 4px;
      }

      .ai-section h3 {
        margin: 0;
        color: #0f766e;
        font-size: 12px;
        font-weight: 750;
        letter-spacing: 0;
      }

      .ai-muted {
        color: #475569;
      }

      .ai-mini {
        margin-top: 8px;
        font-size: 12px;
      }

      .ai-error {
        color: #b91c1c;
      }

      .ai-actions {
        display: flex;
        gap: 8px;
        margin-top: 0;
      }

      .ai-actions button {
        border: 1px solid #d1d5db;
        border-radius: 7px;
        background: #ffffff;
        color: #111827;
        padding: 7px 10px;
        cursor: pointer;
        font: 13px/1.2 system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
      }

      .ai-actions button:hover {
        border-color: #0f766e;
        color: #0f766e;
      }

      .ai-loading {
        display: flex;
        align-items: center;
        gap: 10px;
        color: #475569;
      }

      .ai-stream-output {
        min-height: 74px;
        margin-top: 12px;
        border: 0;
        border-radius: 0;
        background: transparent;
        color: #0f172a;
        padding: 0;
        overflow-wrap: anywhere;
      }

      .spinner {
        width: 16px;
        height: 16px;
        border-radius: 999px;
        border: 2px solid #d1d5db;
        border-top-color: #0f766e;
        animation: spin 0.8s linear infinite;
      }

      @keyframes spin {
        to { transform: rotate(360deg); }
      }

      @media (max-height: 620px) {
        .card {
          max-height: calc(100vh - 24px);
        }

        .ai-card-body {
          padding-block: 12px;
        }
      }
    </style>
    <button class="explain-button" hidden>解释</button>
    <section class="card" hidden></section>
  `;

  const button = shadow.querySelector(".explain-button");
  const card = shadow.querySelector(".card");

  button.addEventListener("mousedown", (event) => event.preventDefault());
  button.addEventListener("click", explainCurrentSelection);

  return { host, shadow, button, card };
}

function getBestRect(range) {
  const rects = Array.from(range.getClientRects()).filter((rect) => rect.width > 0 && rect.height > 0);
  return rects[0] || range.getBoundingClientRect();
}

function getSelectionText() {
  return normalizeWhitespace(window.getSelection()?.toString() || "");
}

function getActiveRange() {
  const selection = window.getSelection();
  if (!selection || selection.rangeCount === 0) return null;
  return selection.getRangeAt(0).cloneRange();
}

function setHighlight(range) {
  if (!("Highlight" in window) || !CSS?.highlights) return;
  try {
    CSS.highlights.set(HIGHLIGHT_NAME, new Highlight(range));
  } catch {
    // Some pages expose unusual selection ranges. The floating action still works.
  }
}

function clearHighlight() {
  if (CSS?.highlights) {
    CSS.highlights.delete(HIGHLIGHT_NAME);
  }
}

function getElementFromNode(node) {
  if (!node) return null;
  return node.nodeType === Node.ELEMENT_NODE ? node : node.parentElement;
}

function isValidSelection(text) {
  if (!text) return false;
  if (text.length > 700) return false;
  return /[\p{L}\p{N}]/u.test(text);
}

function clampNumber(value, min, max) {
  if (max < min) return min;
  return Math.min(max, Math.max(min, value));
}

function normalizeWhitespace(value) {
  return String(value || "").replace(/\s+/g, " ").trim();
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}

function renderFormattedExplanation(text) {
  const sections = splitExplanationSections(text);
  if (!sections.length) return "";

  return sections.map((section) => {
    if (section.title) {
      return `
        <section class="ai-section">
          <h3>${escapeHtml(section.title)}</h3>
          <p>${escapeHtml(section.body)}</p>
        </section>
      `;
    }

    return `<p>${escapeHtml(section.body)}</p>`;
  }).join("");
}

function splitExplanationSections(text) {
  const normalized = String(text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  if (!normalized) return [];

  const sectionPattern = /(一句话解释|当前语境|例子|注意|容易混淆|相关概念|总结)\s*[：:]/g;
  const matches = Array.from(normalized.matchAll(sectionPattern));

  if (!matches.length) {
    return normalized
      .split(/\n{2,}/)
      .map((body) => ({ title: "", body: body.trim() }))
      .filter((section) => section.body);
  }

  const sections = [];
  const prefix = normalized.slice(0, matches[0].index).trim();
  if (prefix) sections.push({ title: "", body: prefix });

  matches.forEach((match, index) => {
    const title = match[1];
    const bodyStart = match.index + match[0].length;
    const bodyEnd = index + 1 < matches.length ? matches[index + 1].index : normalized.length;
    const body = normalized.slice(bodyStart, bodyEnd).trim();
    if (body) sections.push({ title, body });
  });

  return sections;
}

function formatExplanation(item) {
  return [
    item.term,
    item.short,
    item.meaningInContext,
    item.example ? `例子：${item.example}` : "",
    item.confusion ? `易混淆：${item.confusion}` : "",
    item.relatedTerms?.length ? `相关术语：${item.relatedTerms.join("、")}` : ""
  ].filter(Boolean).join("\n\n");
}

async function sendRuntimeMessageWithTimeout(message, timeoutMs) {
  let timer = null;

  const timeout = new Promise((resolve) => {
    timer = window.setTimeout(() => {
      resolve({
        ok: false,
        error: `请求超时：${Math.round(timeoutMs / 1000)} 秒内没有收到扩展后台响应。`
      });
    }, timeoutMs);
  });

  const request = chrome.runtime.sendMessage(message)
    .catch((error) => ({
      ok: false,
      error: error?.message || "无法连接扩展后台。"
    }))
    .finally(() => {
      if (timer) window.clearTimeout(timer);
    });

  return Promise.race([request, timeout]);
}
