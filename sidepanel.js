const latestView = document.getElementById("latestView");
const historyList = document.getElementById("historyList");
const statusText = document.getElementById("statusText");
const settingsButton = document.getElementById("settingsButton");
const clearButton = document.getElementById("clearButton");

let latest = null;
let history = [];

settingsButton.addEventListener("click", () => chrome.runtime.openOptionsPage());
clearButton.addEventListener("click", async () => {
  await chrome.runtime.sendMessage({ type: "AI_CLEAR_HISTORY" });
  latest = null;
  history = [];
  render();
});

chrome.runtime.onMessage.addListener((message) => {
  if (message.type === "AI_EXPLANATION_UPDATED") {
    latest = message.explanation;
    history = [message.explanation, ...history.filter((item) => item.id !== message.explanation.id)].slice(0, 50);
    render();
  }
});

chrome.storage.onChanged.addListener((changes, area) => {
  if (area !== "local") return;
  if (changes.latestExplanation) latest = changes.latestExplanation.newValue || null;
  if (changes.explanationHistory) history = changes.explanationHistory.newValue || [];
  render();
});

load();

async function load() {
  const values = await chrome.storage.local.get([
    "latestExplanation",
    "explanationHistory"
  ]);
  latest = values.latestExplanation || null;
  history = values.explanationHistory || [];
  render();
}

function render() {
  renderLatest();
  renderHistory();
}

function renderLatest() {
  if (!latest) {
    statusText.textContent = "等待选中文本";
    latestView.className = "latest empty";
    latestView.innerHTML = "<p>选中网页里的术语后点击“解释”，结果会出现在这里。</p>";
    return;
  }

  statusText.textContent = latest.fromCache ? "来自本地缓存" : formatTime(latest.createdAt);
  latestView.className = "latest";
  latestView.innerHTML = `
    <h2 class="term">${escapeHtml(latest.term)}</h2>
    <p class="short">${escapeHtml(latest.short)}</p>
    ${latest.meaningInContext ? `<p class="detail">${escapeHtml(latest.meaningInContext)}</p>` : ""}
    ${latest.example ? `<p class="detail"><b>例子：</b>${escapeHtml(latest.example)}</p>` : ""}
    ${latest.confusion ? `<p class="detail"><b>易混淆：</b>${escapeHtml(latest.confusion)}</p>` : ""}
    ${latest.relatedTerms?.length ? `
      <div class="meta">
        ${latest.relatedTerms.map((term) => `<span class="pill">${escapeHtml(term)}</span>`).join("")}
      </div>
    ` : ""}
    <div class="actions">
      <button id="copyLatest">复制</button>
      ${latest.pageUrl ? `<button id="openPage">打开页面</button>` : ""}
    </div>
  `;

  document.getElementById("copyLatest")?.addEventListener("click", async (event) => {
    await navigator.clipboard.writeText(formatExplanation(latest)).catch(() => {});
    event.currentTarget.textContent = "已复制";
    setTimeout(() => {
      event.currentTarget.textContent = "复制";
    }, 1000);
  });

  document.getElementById("openPage")?.addEventListener("click", () => {
    chrome.tabs.create({ url: latest.pageUrl });
  });
}

function renderHistory() {
  if (!history.length) {
    historyList.innerHTML = '<p class="empty-history">暂无历史记录。</p>';
    return;
  }

  historyList.innerHTML = history.map((item) => `
    <article class="history-item" data-id="${escapeHtml(item.id)}">
      <h3>${escapeHtml(item.term)}</h3>
      <p>${escapeHtml(item.short)}</p>
    </article>
  `).join("");

  historyList.querySelectorAll(".history-item").forEach((node) => {
    node.addEventListener("click", () => {
      latest = history.find((item) => item.id === node.dataset.id) || latest;
      renderLatest();
    });
  });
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

function formatTime(value) {
  if (!value) return "刚刚";
  return new Intl.DateTimeFormat("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit"
  }).format(new Date(value));
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#039;");
}
