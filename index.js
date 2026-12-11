
// OTEX Riddle AI Worker — Cloudflare Worker (ES Module)
// Single-answer Riddle AI: Gemini 1 primary + Gemini 2 backup
// Separate Gemini Observer + TEMP_MEMORY KV.
// Multiple-answer generation completely removed.

const REPO_BASE = "https://raw.githubusercontent.com/freedrag8-cell/otex-riddle-worker/refs/heads/main";
const DATABASE_URL = `${REPO_BASE}/db.txt`;
const GITHUB_OWNER = "freedrag8-cell";
const GITHUB_REPO = "otex-riddle-worker";
const GITHUB_FILE = "unknown.txt";
const GITHUB_BRANCH = "main";

const AI_TIMEOUT_MS = 20000;
const OBSERVER_MODEL = "gemini-3.5-flash-lite";
const OBSERVER_MEMORY_KEY = "sammy_live_facts_v1";
const OBSERVER_MAX_FACTS = 80;
const OBSERVER_MAX_ANNOUNCEMENT = 1200;

let dbCache = null;

async function loadDB() {
  if (dbCache) return dbCache;

  const resp = await fetch(DATABASE_URL);
  if (!resp.ok) throw new Error(`DB fetch failed: ${resp.status}`);

  const text = await resp.text();
  const map = new Map();

  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;

    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim().toUpperCase();

    if (key && val) map.set(key, val);
  }

  dbCache = { text, map };
  return dbCache;
}

async function exactLookup(question) {
  try {
    const entry = await loadDB();
    return entry.map.get(question.toLowerCase().trim()) || null;
  } catch (e) {
    console.error(`[OTEX] exactLookup error: ${e}`);
    return null;
  }
}

// ── Single-answer response ────────────────────────────────────

function buildResponse(result, suffix = "") {
  const response = {
    answer: result.answer + suffix,
    provider: result.provider
  };

  if (Array.isArray(result.failures) && result.failures.length) {
    response.provider_errors = result.failures.map(e => e.toJSON());
  }

  return response;
}

// ── GitHub Unknown Logger (only genuine no-answer cases) ──────

async function logUnknown(question, token) {
  if (!token) return;

  try {
    const apiBase =
      `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${GITHUB_FILE}`;

    let currentContent = "";
    let sha = null;

    const getResp = await fetch(apiBase, {
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "User-Agent": "OTEX-Worker"
      }
    });

    if (getResp.ok) {
      const data = await getResp.json();
      sha = data.sha;
      currentContent = atob(data.content.replace(/\n/g, ""));
    }

    const lines = currentContent
      .split("\n")
      .map(l => l.trim())
      .filter(Boolean);

    const qLower = question.toLowerCase().trim();

    if (lines.some(l => l.toLowerCase().includes(qLower))) {
      return;
    }

    const timestamp = new Date().toISOString().slice(0, 10);

    const newContent = currentContent
      ? currentContent.trimEnd() + `\n${timestamp} | ${question}\n`
      : `${timestamp} | ${question}\n`;

    const payload = {
      message: `log: unknown "${question.slice(0, 50)}"`,
      content: btoa(unescape(encodeURIComponent(newContent))),
      branch: GITHUB_BRANCH
    };

    if (sha) payload.sha = sha;

    const putResp = await fetch(apiBase, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "OTEX-Worker"
      },
      body: JSON.stringify(payload)
    });

    if (!putResp.ok) {
      console.error(
        `[LOGGER] Failed: ${putResp.status} ${(await putResp.text()).slice(0, 200)}`
      );
    } else {
      console.log(`[LOGGER] ✓ Logged: "${question}"`);
    }
  } catch (e) {
    console.error(`[LOGGER] Error: ${e}`);
  }
}

// ── Live Observer memory ──────────────────────────────────────

async function readObserverFacts(env) {
  if (!env.TEMP_MEMORY) return {};

  try {
    return (await env.TEMP_MEMORY.get(OBSERVER_MEMORY_KEY, "json")) || {};
  } catch (e) {
    console.error(`[OBSERVER] KV read failed: ${e}`);
    return {};
  }
}

async function observeAnnouncement(announcement, env) {
  if (typeof announcement !== "string" || !announcement.trim()) {
    return json({ error: "No announcement provided" }, 400);
  }

  if (!env.GEMINI_OBSERVER_KEY || env.GEMINI_OBSERVER_KEY.length < 5) {
    return json({ error: "GEMINI_OBSERVER_KEY is not configured" }, 500);
  }

  if (!env.TEMP_MEMORY) {
    return json({ error: "TEMP_MEMORY KV binding is missing" }, 500);
  }

  const clipped = announcement.trim().slice(0, OBSERVER_MAX_ANNOUNCEMENT);

  const prompt = `You are a passive fact extractor for announcements written by Sammy in the Roblox game Steal a Brainrot.
Extract ONLY concrete, potentially useful facts that could help answer future personal/context riddles about Sammy.
Ignore small talk, opinions, questions, suggestions, requests for ideas, vague update teasers, and unrelated chatter.
Examples:
"I'm on my laptop rn" => {"DEVICE":"LAPTOP"}
"I'm at my parents rn" => {"LOCATION":"PARENTS"}
"I'm flying to Brazil today" => {"DESTINATION":"BRAZIL"}
"Today I'm watching Unstable SMP" => {"CURRENTLY_WATCHING":"UNSTABLE SMP"}
"You get Coco and Mello after a 14 day streak in Advent Calendar" => {"REWARD_COCO_AND_MELLO":"14 DAY STREAK IN ADVENT CALENDAR"}
Return ONLY JSON in this exact shape: {"facts":{"CATEGORY":"VALUE"}}.
If there are no useful facts, return {"facts":{}}.
Use short uppercase category names and concise uppercase values. Do not infer facts. Only extract what the announcement explicitly says.`;

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/${OBSERVER_MODEL}:generateContent?key=${env.GEMINI_OBSERVER_KEY}`;

  let response;

  try {
    response = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: prompt }]
        },
        contents: [
          {
            role: "user",
            parts: [{ text: clipped }]
          }
        ],
        generationConfig: {
          temperature: 0,
          responseMimeType: "application/json",
          maxOutputTokens: 256
        }
      }),
      signal: AbortSignal.timeout(12000)
    });
  } catch (e) {
    console.error(`[OBSERVER] Request failed: ${String(e).slice(0, 180)}`);
    return json({ error: "Observer request failed" }, 502);
  }

  if (!response.ok) {
    const detail = (await response.text().catch(() => "")).slice(0, 300);
    console.error(`[OBSERVER] Gemini HTTP ${response.status}: ${detail}`);
    return json(
      { error: "Observer Gemini request failed", status: response.status },
      502
    );
  }

  let payload;

  try {
    payload = await response.json();
  } catch {
    return json({ error: "Invalid observer response" }, 502);
  }

  const raw = payload?.candidates?.[0]?.content?.parts?.[0]?.text || "";

  let extracted;

  try {
    extracted = JSON.parse(raw);
  } catch {
    return json({ ignored: true, reason: "No valid facts extracted" });
  }

  const incoming = extracted?.facts;

  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming)) {
    return json({ ignored: true });
  }

  const facts = await readObserverFacts(env);
  let updated = 0;

  for (const [category, value] of Object.entries(incoming)) {
    const key = String(category)
      .trim()
      .toUpperCase()
      .replace(/[^A-Z0-9_]/g, "_")
      .slice(0, 48);

    if (!key || typeof value !== "string") continue;

    const clean = value.trim().toUpperCase().slice(0, 160);
    if (!clean) continue;

    // Same category is replaced; unrelated facts remain.
    facts[key] = clean;
    updated++;
  }

  if (!updated) {
    return json({ ignored: true, facts: 0 });
  }

  const entries = Object.entries(facts);

  if (entries.length > OBSERVER_MAX_FACTS) {
    const trimmed = Object.fromEntries(
      entries.slice(-OBSERVER_MAX_FACTS)
    );

    await env.TEMP_MEMORY.put(
      OBSERVER_MEMORY_KEY,
      JSON.stringify(trimmed)
    );
  } else {
    await env.TEMP_MEMORY.put(
      OBSERVER_MEMORY_KEY,
      JSON.stringify(facts)
    );
  }

  console.log(`[OBSERVER] Stored ${updated} fact(s)`);

  return json({ ok: true, updated });
}

// ── Riddle prompt ─────────────────────────────────────────────

function buildPrompt(dbText, observerFacts = {}) {
  const liveFacts = Object.keys(observerFacts).length
    ? JSON.stringify(observerFacts)
    : "{}";

  return `You are a lookup tool for the Roblox game "Steal a Brainrot".
You have access to the DATABASE and the LIVE SAMMY FACTS below.

STRICT RULES:
- Return EXACTLY ONE answer.
- Do NOT return multiple answers, alternatives, variations, lists, or suggestions.
- Use the database as the source of truth for game/database questions. Do NOT use outside knowledge.
- Use LIVE SAMMY FACTS only for questions about Sammy's explicitly stated current/personal context (for example device, location, destination, or what he is watching).
- Do not invent, infer, or guess facts.
- If the answer is not present in the database or live facts, output UNKNOWN.
- If the question asks for a combined answer, combine the relevant facts into one answer.
- Output ONLY valid JSON in this exact format: {"answer":"ANSWER"}.
- Never output an "answers" array.

LIVE SAMMY FACTS:
${liveFacts}

KNOWLEDGE BASE:
${dbText}`;
}

function extractJSON(raw) {
  if (!raw) return null;

  let cleaned = raw.replace(
    /```json[\s\S]*?```/gi,
    m => m.replace(/```json|```/gi, "")
  );

  cleaned = cleaned.replace(
    /```[\s\S]*?```/gi,
    m => m.replace(/```/gi, "")
  );

  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");

  if (start === -1 || end === -1 || end < start) {
    return null;
  }

  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

const ERROR_MESSAGES = {
  BAD_REQUEST: "Anfrage wurde vom Modell abgelehnt (HTTP 400)",
  AUTH_FAILED: "API-Key ungültig oder ohne Berechtigung (HTTP 401/403)",
  MODEL_NOT_FOUND: "Modellname existiert nicht oder ist nicht verfügbar (HTTP 404)",
  RATE_LIMITED: "Rate-Limit oder Quota erreicht (HTTP 429)",
  PROVIDER_DOWN: "Gemini-Server nicht verfügbar (HTTP 5xx)",
  HTTP_ERROR: "Unerwarteter HTTP-Fehler von Gemini",
  NETWORK_ERROR: "Netzwerkfehler bei der Verbindung zu Gemini",
  TIMEOUT: `Keine Antwort von Gemini innerhalb von ${AI_TIMEOUT_MS / 1000}s`,
  INVALID_RESPONSE: "Antwort von Gemini war kein lesbares JSON",
  BLOCKED: "Anfrage oder Antwort wurde von Gemini blockiert",
  EMPTY_RESPONSE: "Gemini hat eine leere Antwort geliefert",
  INVALID_JSON: "Gemini hat kein gültiges Antwort-JSON geliefert",
  NO_ANSWER: "Keine passende Antwort in der Datenbank gefunden",
  NO_PROVIDER_CONFIGURED: "Kein Gemini-Key konfiguriert (GEMINI_KEY / GEMINI_KEY2)",
  DB_UNAVAILABLE: "Datenbank konnte nicht geladen werden",
  INTERNAL_ERROR: "Unerwarteter interner Fehler"
};

class AIError extends Error {
  constructor(
    provider,
    code,
    message,
    httpStatus = null,
    upstreamStatus = null
  ) {
    super(message || ERROR_MESSAGES[code] || code);
    this.name = "AIError";
    this.provider = provider;
    this.code = code;
    this.httpStatus = httpStatus;
    this.upstreamStatus = upstreamStatus;
  }

  toJSON() {
    return {
      provider: String(this.provider).toLowerCase(),
      code: this.code,
      message: this.message,
      http_status: this.httpStatus,
      upstream_status: this.upstreamStatus
    };
  }
}

class AllProvidersFailedError extends Error {
  constructor(errors) {
    super("All providers failed");
    this.name = "AllProvidersFailedError";
    this.errors = errors;
  }
}

function toAIError(err, provider) {
  return err instanceof AIError
    ? err
    : new AIError(
        provider,
        "INTERNAL_ERROR",
        ERROR_MESSAGES.INTERNAL_ERROR
      );
}

function codeFromHttpStatus(status) {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401 || status === 403) return "AUTH_FAILED";
  if (status === 404) return "MODEL_NOT_FOUND";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "PROVIDER_DOWN";
  return "HTTP_ERROR";
}

function redact(text, apiKey) {
  const s = String(text);
  return apiKey ? s.split(apiKey).join("***") : s;
}

function classifyFailure(errors) {
  const codes = errors.map(e => e.code);

  if (codes.includes("NO_ANSWER")) {
    return { status: 404, code: "NOT_IN_DATABASE" };
  }

  if (codes.every(c => c === "RATE_LIMITED")) {
    return { status: 429, code: "RATE_LIMITED" };
  }

  if (codes.includes("NO_PROVIDER_CONFIGURED")) {
    return { status: 500, code: "NO_PROVIDER_CONFIGURED" };
  }

  if (
    codes.every(c =>
      ["PROVIDER_DOWN", "NETWORK_ERROR", "TIMEOUT", "RATE_LIMITED"].includes(c)
    )
  ) {
    return { status: 503, code: "PROVIDERS_UNAVAILABLE" };
  }

  return { status: 502, code: "ALL_PROVIDERS_FAILED" };
}

async function askGemini(question, prompt, apiKey, label) {
  console.log(`[${label}] Sending request…`);

  const url =
    `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;

  let resp;

  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        system_instruction: {
          parts: [{ text: prompt }]
        },
        contents: [
          {
            role: "user",
            parts: [{ text: question }]
          }
        ],
        generationConfig: {
          temperature: 0,
          maxOutputTokens: 256
        }
      }),
      signal: AbortSignal.timeout(AI_TIMEOUT_MS)
    });
  } catch (e) {
    const timedOut =
      e?.name === "TimeoutError" || e?.name === "AbortError";

    const code = timedOut ? "TIMEOUT" : "NETWORK_ERROR";

    console.error(
      `[${label}] ${code}: ${redact(e, apiKey).slice(0, 200)}`
    );

    throw new AIError(label, code, ERROR_MESSAGES[code]);
  }

  if (!resp.ok) {
    const errText = await resp.text();
    let upstream = null;

    try {
      upstream = JSON.parse(errText)?.error?.status ?? null;
    } catch {}

    const code = codeFromHttpStatus(resp.status);

    console.error(
      `[${label}] HTTP ${resp.status} (${code}): ${redact(errText, apiKey).slice(0, 200)}`
    );

    throw new AIError(
      label,
      code,
      ERROR_MESSAGES[code],
      resp.status,
      upstream
    );
  }

  let data;

  try {
    data = await resp.json();
  } catch {
    throw new AIError(
      label,
      "INVALID_RESPONSE",
      ERROR_MESSAGES.INVALID_RESPONSE,
      resp.status
    );
  }

  const blockReason = data?.promptFeedback?.blockReason;

  if (blockReason) {
    throw new AIError(
      label,
      "BLOCKED",
      `${ERROR_MESSAGES.BLOCKED} (${blockReason})`,
      resp.status,
      blockReason
    );
  }

  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;

  if (!raw?.trim()) {
    const finish = data?.candidates?.[0]?.finishReason ?? null;

    const blocked = [
      "SAFETY",
      "PROHIBITED_CONTENT",
      "RECITATION",
      "BLOCKLIST"
    ].includes(finish);

    const code = blocked ? "BLOCKED" : "EMPTY_RESPONSE";

    throw new AIError(
      label,
      code,
      ERROR_MESSAGES[code],
      resp.status,
      finish
    );
  }

  const parsed = extractJSON(
    raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim()
  );

  if (!parsed || typeof parsed.answer !== "string") {
    throw new AIError(
      label,
      "INVALID_JSON",
      ERROR_MESSAGES.INVALID_JSON,
      resp.status
    );
  }

  const answer = parsed.answer.trim().toUpperCase();

  if (!answer || answer === "UNKNOWN") {
    throw new AIError(
      label,
      "NO_ANSWER",
      ERROR_MESSAGES.NO_ANSWER,
      resp.status
    );
  }

  return {
    answer,
    provider: label.toLowerCase()
  };
}

async function askAI(question, env) {
  let dbEntry;

  try {
    dbEntry = await loadDB();
  } catch (e) {
    console.error(`[OTEX] DB load failed: ${e}`);

    throw new AllProvidersFailedError([
      new AIError(
        "DB",
        "DB_UNAVAILABLE",
        ERROR_MESSAGES.DB_UNAVAILABLE
      )
    ]);
  }

  const observerFacts = await readObserverFacts(env);
  const prompt = buildPrompt(dbEntry.text, observerFacts);

  const hasGemini1 =
    !!env.GEMINI_KEY && env.GEMINI_KEY.length > 5;

  const hasGemini2 =
    !!env.GEMINI_KEY2 && env.GEMINI_KEY2.length > 5;

  if (!hasGemini1 && !hasGemini2) {
    throw new AllProvidersFailedError([
      new AIError(
        "CONFIG",
        "NO_PROVIDER_CONFIGURED",
        ERROR_MESSAGES.NO_PROVIDER_CONFIGURED
      )
    ]);
  }

  const failures = [];

  if (hasGemini1) {
    try {
      const result = await askGemini(
        question,
        prompt,
        env.GEMINI_KEY,
        "GEMINI-1"
      );

      result.failures = failures;
      return result;
    } catch (err) {
      const e = toAIError(err, "GEMINI-1");
      failures.push(e);

      console.warn(
        `[GEMINI-1] Failed: ${e.code} — ${hasGemini2 ? "trying Gemini 2 backup" : "no backup configured"}`
      );
    }
  }

  if (hasGemini2) {
    try {
      const result = await askGemini(
        question,
        prompt,
        env.GEMINI_KEY2,
        "GEMINI-2"
      );

      result.failures = failures;
      return result;
    } catch (err) {
      const e = toAIError(err, "GEMINI-2");
      failures.push(e);

      console.warn(`[GEMINI-2] Failed: ${e.code}`);
    }
  }

  throw new AllProvidersFailedError(failures);
}

export default {
  async fetch(request, env, ctx) {
    const cors = {
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Methods": "POST, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type"
    };

    if (request.method === "OPTIONS") {
      return new Response(null, { headers: cors });
    }

    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }

    const url = new URL(request.url);

    let body;

    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }

    // Observer endpoint: separate Gemini key, stores facts only;
    // never logs to unknown.txt.
    if (url.pathname.replace(/\/+$/, "") === "/observe") {
      return observeAnnouncement(body.announcement, env);
    }

    let question =
      typeof body.question === "string"
        ? body.question.trim()
        : "";

    if (!question) {
      return json({ error: "No question provided" }, 400);
    }

    let suffix = "";

    const suffixMatch = question.match(/\s*\+(\d+)\s*$/);

    if (suffixMatch) {
      suffix = suffixMatch[1];
      question = question.slice(0, suffixMatch.index).trim();
    }

    console.log(`[OTEX] Question: "${question}"`);

    const dbAnswer = await exactLookup(question);

    if (dbAnswer) {
      return json(
        buildResponse(
          {
            answer: dbAnswer,
            provider: "database"
          },
          suffix
        ),
        200
      );
    }

    try {
      const result = await askAI(question, env);

      return json(
        buildResponse(result, suffix),
        200
      );
    } catch (err) {
      const errors =
        err instanceof AllProvidersFailedError
          ? err.errors
          : [toAIError(err, "WORKER")];

      const summary = errors
        .map(e => `${String(e.provider).toLowerCase()}:${e.code}`)
        .join(", ");

      console.error(`[OTEX] All providers failed: ${summary}`);

      if (
        env.GITHUB_TOKEN &&
        errors.some(e => e.code === "NO_ANSWER")
      ) {
        ctx.waitUntil(
          logUnknown(question, env.GITHUB_TOKEN)
        );
      }

      const { status, code } = classifyFailure(errors);

      return json(
        {
          error: "All providers failed",
          code,
          detail: summary,
          providers: errors.map(e => e.toJSON())
        },
        status
      );
    }
  }
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    }
  });
}
