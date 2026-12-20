// Same-origin when served by FastAPI (port 8000); otherwise call the local API directly.
const API_BASE = location.port === "8000" ? "" : "http://127.0.0.1:8000";

const $ = (id) => document.getElementById(id);
const messagesEl = $("messages");
const form = $("askForm");
const input = $("question");
const sendBtn = $("sendBtn");

// ---------- helpers ----------
function escapeHtml(s) {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

// Small, safe renderer: **bold**, bullet lists, paragraphs.
function renderText(text) {
  const lines = escapeHtml(text).split("\n");
  let html = "";
  let inList = false;

  for (const raw of lines) {
    const line = raw.trim();
    const bullet = line.match(/^[-*•]\s+(.*)/);

    if (bullet) {
      if (!inList) { html += "<ul>"; inList = true; }
      html += `<li>${inline(bullet[1])}</li>`;
    } else {
      if (inList) { html += "</ul>"; inList = false; }
      if (line) html += `<p>${inline(line)}</p>`;
    }
  }
  if (inList) html += "</ul>";
  return html;
}

function inline(s) {
  return s.replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>");
}

// Read the response safely (avoids "Unexpected end of JSON input" on empty bodies).
async function readJson(res) {
  const text = await res.text();
  if (!text) return {};
  try { return JSON.parse(text); }
  catch { return { detail: text }; }
}

function removeEmpty() {
  const empty = $("empty");
  if (empty) empty.remove();
}

function scrollDown() {
  messagesEl.scrollTop = messagesEl.scrollHeight;
}

function addUser(text) {
  removeEmpty();
  const div = document.createElement("div");
  div.className = "msg user";
  div.textContent = text;
  messagesEl.appendChild(div);
  scrollDown();
}

function addBot({ text, meta, error = false, typing = false }) {
  removeEmpty();
  const div = document.createElement("div");
  div.className = "msg bot" + (error ? " error" : "");

  const body = document.createElement("div");
  body.className = "body";
  if (typing) {
    body.innerHTML = '<span class="typing" aria-label="Thinking"><span></span><span></span><span></span></span>';
  } else {
    body.innerHTML = renderText(text);
  }
  div.appendChild(body);

  if (meta) {
    const m = document.createElement("div");
    m.className = "meta";
    m.textContent = meta;
    div.appendChild(m);
  }

  messagesEl.appendChild(div);
  scrollDown();
  return div;
}

// ---------- server status + document info ----------
async function loadStatus() {
  const dot = $("statusDot");
  const statusText = $("statusText");

  try {
    const [healthRes, infoRes] = await Promise.all([
      fetch(`${API_BASE}/health`),
      fetch(`${API_BASE}/document-info`)
    ]);
    const health = await readJson(healthRes);
    const info = await readJson(infoRes);

    if (!healthRes.ok || !infoRes.ok) throw new Error("Server error");

    dot.className = "dot ok";
    if (!info.pdf_name) {
      $("docName").textContent = "No document yet";
      $("statPages").textContent = "–";
      $("statChunks").textContent = "–";
      $("statVectors").textContent = "–";
      statusText.textContent = "Upload a PDF to start.";
      return;
    }
    $("docName").textContent = info.pdf_name;
    $("statPages").textContent = info.total_pages;
    $("statChunks").textContent = info.total_chunks;
    $("statVectors").textContent = info.vector_count;
    statusText.textContent = health.status === "healthy" ? "Server is running." : "Server responded.";
  } catch (err) {
    dot.className = "dot bad";
    $("docName").textContent = "Server not reachable";
    statusText.textContent = "Start the API with: uvicorn main:app --reload";
  }
}

// ---------- ask ----------
async function ask(question) {
  addUser(question);
  const pending = addBot({ typing: true });
  sendBtn.disabled = true;

  try {
    const res = await fetch(`${API_BASE}/ask`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ question })
    });
    const data = await readJson(res);

    pending.remove();

    if (!res.ok) {
      // FastAPI validation errors come as an array in `detail`
      const detail = Array.isArray(data.detail)
        ? data.detail.map((d) => d.msg).join(", ")
        : data.detail || "Something went wrong.";
      addBot({ text: `Could not get an answer. ${detail}`, error: true });
      return;
    }

    const count = data.retrieved_documents;
    addBot({
      text: data.answer || "No answer returned.",
      meta: count ? `Based on ${count} passage${count > 1 ? "s" : ""} from the document` : ""
    });
  } catch (err) {
    pending.remove();
    addBot({ text: "Cannot reach the server. Check that the API is running, then try again.", error: true });
  } finally {
    sendBtn.disabled = false;
    input.focus();
  }
}

// ---------- events ----------
form.addEventListener("submit", (e) => {
  e.preventDefault();
  const q = input.value.trim();
  if (q.length < 2) return;
  input.value = "";
  autoGrow();
  ask(q);
});

input.addEventListener("keydown", (e) => {
  if (e.key === "Enter" && !e.shiftKey) {
    e.preventDefault();
    form.requestSubmit();
  }
});

function autoGrow() {
  input.style.height = "auto";
  input.style.height = Math.min(input.scrollHeight, 160) + "px";
}
input.addEventListener("input", autoGrow);

document.querySelectorAll(".chip").forEach((chip) => {
  chip.addEventListener("click", () => ask(chip.textContent));
});

function resetChat() {
  messagesEl.innerHTML = `
    <div id="empty" class="empty">
      <p class="empty-title">Ask your first question</p>
      <p class="empty-text">Type below or pick a suggestion. Each answer shows how many passages it was based on.</p>
    </div>`;
}

$("clearBtn").addEventListener("click", resetChat);

// ---------- upload ----------
const MAX_MB = 20;
const fileInput = $("fileInput");
const uploadBtn = $("uploadBtn");
const uploadMsg = $("uploadMsg");

function setUploadMsg(text, bad = false) {
  uploadMsg.textContent = text;
  uploadMsg.className = "upload-msg" + (bad ? " bad" : "");
}

uploadBtn.addEventListener("click", () => fileInput.click());

fileInput.addEventListener("change", async () => {
  const file = fileInput.files[0];
  if (!file) return;

  if (!file.name.toLowerCase().endsWith(".pdf")) {
    setUploadMsg("Only PDF files are supported.", true);
    fileInput.value = "";
    return;
  }
  if (file.size > MAX_MB * 1024 * 1024) {
    setUploadMsg(`File is too large. Maximum size is ${MAX_MB} MB.`, true);
    fileInput.value = "";
    return;
  }

  uploadBtn.disabled = true;
  sendBtn.disabled = true;
  setUploadMsg("Processing document… large files can take a minute.");

  const formData = new FormData();
  formData.append("file", file);

  try {
    const res = await fetch(`${API_BASE}/upload`, { method: "POST", body: formData });
    const data = await readJson(res);

    if (!res.ok) {
      const detail = Array.isArray(data.detail)
        ? data.detail.map((d) => d.msg).join(", ")
        : data.detail || "Upload failed.";
      throw new Error(detail);
    }

    setUploadMsg(`Ready: ${data.pdf_name}`);
    resetChat();
    await loadStatus();
  } catch (err) {
    const offline = err instanceof TypeError;
    setUploadMsg(offline ? "Cannot reach the server. Check that the API is running." : err.message, true);
  } finally {
    uploadBtn.disabled = false;
    sendBtn.disabled = false;
    fileInput.value = "";
  }
});

loadStatus();
input.focus();
