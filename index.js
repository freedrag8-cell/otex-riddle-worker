// OTEX Riddle AI Worker — Cloudflare Worker (ES Module)
// 1 vollständige DB — Gemini 1 (Haupt) + Gemini 2 (Backup) + Unknown Logger
// + Intelligent Multiple Answer System:
//   Antwort 1 ist immer die originale DB-/AI-Antwort. Danach folgen nur plausible
//   Varianten, die sich (a) per Format-Regel aus der Antwort ableiten lassen
//   (Zahlenformate, Schreibweisen) oder (b) als echte Einträge in der DB existieren.
//   Varianten werden NIE als verifizierte Fakten ausgegeben (verified: false).

const REPO_BASE = "https://raw.githubusercontent.com/freedrag8-cell/otex-riddle-worker/refs/heads/main";
const DATABASE_URL = `${REPO_BASE}/db.txt`;

// GitHub Unknown Logger Config
const GITHUB_OWNER = "freedrag8-cell";
const GITHUB_REPO = "otex-riddle-worker";
const GITHUB_FILE = "unknown.txt";
const GITHUB_BRANCH = "main";

// Multiple Answer Config
const MAX_ALTERNATIVES = 8;   // maximale Anzahl alternativer Antworten pro Request
const MAX_DB_RELATED = 3;     // maximale Anzahl DB-verwandter Namensvarianten pro Antwort
const MIN_NAME_LEN = 4;       // kürzester Name, der für Teilstring-Abgleich genutzt wird

// ── DB Cache ──────────────────────────────────────────────────
let dbCache = null;

async function loadDB() {
  if (dbCache) return dbCache;
  const resp = await fetch(DATABASE_URL);
  if (!resp.ok) throw new Error(`DB fetch failed: ${resp.status}`);
  const text = await resp.text();
  const map = new Map();
  const values = new Set(); // alle DB-Antworten (für Namensvarianten)
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim().toUpperCase();
    if (key && val) {
      map.set(key, val);
      values.add(val);
    }
  }
  dbCache = { text, map, values };
  return dbCache;
}

async function getDbValues() {
  try {
    const entry = await loadDB();
    return entry.values;
  } catch (e) {
    console.error(`[OTEX] getDbValues error: ${e}`);
    return new Set();
  }
}

// ── Exakter Lookup ────────────────────────────────────────────
async function exactLookup(question) {
  const q = question.toLowerCase().trim();
  try {
    const entry = await loadDB();
    if (entry.map.has(q)) return entry.map.get(q);
  } catch (e) {
    console.error(`[OTEX] exactLookup error: ${e}`);
  }
  return null;
}

// ── Multiple Answer System ────────────────────────────────────
const NUM_UNITS = { K: 3, M: 6, B: 9, T: 12 };
const UNIT_WORDS = { THOUSAND: "K", MILLION: "M", BILLION: "B", TRILLION: "T" };

function stripLeadingZeros(s) {
  return s.replace(/^0+(?=\d)/, "");
}

// Erkennt Zahlen in verschiedenen Formaten und liefert den exakten Ganzzahlwert als String
// (String-Arithmetik, damit große Werte wie 1.5B nicht durch Fließkomma-Fehler verfälscht werden).
// Unterstützt: 240M, 1.5B, 1,5B, 10K, 2T, "240 million", 240000000, 240,000,000, 240.000.000
function parseNumber(raw) {
  if (typeof raw !== "string") return null;
  let s = raw.trim().toUpperCase();
  s = s.replace(/\s*(THOUSAND|MILLION|BILLION|TRILLION)$/, (_, w) => UNIT_WORDS[w]);
  s = s.replace(/\s+/g, "");

  // Kompaktformat mit Einheit: 240M, 1.5B, 1,5B
  let m = s.match(/^(\d+)(?:[.,](\d+))?([KMBT])$/);
  if (m) {
    const exp = NUM_UNITS[m[3]];
    const intPart = stripLeadingZeros(m[1]);
    const frac = (m[2] || "").replace(/0+$/, "");
    if (frac.length > exp) return null;
    const digits = stripLeadingZeros(intPart + frac + "0".repeat(exp - frac.length));
    if (digits === "0") return null;
    return { digits, compact: `${intPart}${frac ? "." + frac : ""}${m[3]}` };
  }

  // Gruppiertes Format: 240,000,000 oder 240.000.000
  if (/^\d{1,3}([.,]\d{3})+$/.test(s)) {
    const digits = stripLeadingZeros(s.replace(/[.,]/g, ""));
    if (digits === "0") return null;
    return { digits, compact: null };
  }

  // Reine Ziffern: 240000000
  if (/^\d+$/.test(s)) {
    const digits = stripLeadingZeros(s);
    if (digits === "0") return null;
    return { digits, compact: null };
  }

  return null;
}

// Ganzzahl-String -> kompaktes Format (nur exakt, maximal 2 Nachkommastellen)
function formatCompact(digits) {
  const units = [["T", 12], ["B", 9], ["M", 6], ["K", 3]];
  for (const [unit, exp] of units) {
    if (digits.length > exp) {
      const intPart = digits.slice(0, digits.length - exp);
      const frac = digits.slice(digits.length - exp).replace(/0+$/, "");
      if (frac.length <= 2) return `${intPart}${frac ? "." + frac : ""}${unit}`;
    }
  }
  return null;
}

// Zahlenvarianten: gleicher Wert, anderes Format (z. B. 240M -> 240000000)
function numberVariants(answer) {
  const info = parseNumber(answer);
  if (!info) return [];
  const out = [];
  if (info.compact) out.push(info.compact);        // normalisierte Kompaktform (1,5B -> 1.5B)
  out.push(info.digits);                           // volle Zahl ohne Trennzeichen
  if (info.digits.length >= 5) {
    const compact = formatCompact(info.digits);    // kompakte Form (240000000 -> 240M)
    if (compact) out.push(compact);
  }
  return out;
}

// Schreibweisen-Varianten ohne Inhaltsänderung (Leerzeichen / Bindestrich / Unterstrich)
function textFormatVariants(answer) {
  if (parseNumber(answer)) return [];
  const out = [];
  const joined = answer.replace(/[\s\-_]+/g, "");
  if (joined.length >= 2 && joined !== answer) out.push(joined);
  if (/[-_]/.test(answer)) {
    const spaced = answer.replace(/[-_]+/g, " ").replace(/\s+/g, " ").trim();
    if (spaced && spaced !== answer) out.push(spaced);
  }
  return out;
}

function normalizeName(s) {
  return s.replace(/[\s\-_]+/g, "");
}

// Namensvarianten ausschließlich aus echten DB-Einträgen:
// Ein anderer DB-Wert, der mit der Antwort beginnt/endet (oder umgekehrt),
// z. B. SAMMY <-> SPYDERSAMMY — nur wenn beide in der DB vorkommen.
function relatedDbNames(answer, dbValues) {
  if (!dbValues || dbValues.size === 0) return [];
  if (answer.length < MIN_NAME_LEN || !/[A-Z]/.test(answer) || parseNumber(answer)) return [];
  const normAnswer = normalizeName(answer);
  if (normAnswer.length < MIN_NAME_LEN) return [];

  const hits = [];
  for (const v of dbValues) {
    if (v === answer || parseNumber(v)) continue;
    const normV = normalizeName(v);
    if (normV.length < MIN_NAME_LEN) continue;
    const [shortS, longS] = normV.length < normAnswer.length
      ? [normV, normAnswer]
      : [normAnswer, normV];
    if (longS.startsWith(shortS) || longS.endsWith(shortS)) hits.push(v);
  }
  hits.sort((a, b) => Math.abs(a.length - answer.length) - Math.abs(b.length - answer.length));
  return hits.slice(0, MAX_DB_RELATED);
}

// Alle Varianten für EINE Antwort (geordnet: Zahlenformat -> Schreibweise -> DB-verwandt)
function generateVariants(answer, dbValues) {
  const list = [];
  const seen = new Set([answer]);
  const add = (value, kind, basis) => {
    if (!value || seen.has(value)) return;
    seen.add(value);
    list.push({ value, kind, basis });
  };
  for (const v of numberVariants(answer)) {
    add(v, "number-format", "Gleicher Zahlenwert wie die DB-Antwort, nur anderes Format");
  }
  for (const v of textFormatVariants(answer)) {
    add(v, "text-format", "Gleiche Antwort mit anderer Schreibweise (Leerzeichen/Trennzeichen)");
  }
  for (const v of relatedDbNames(answer, dbValues)) {
    add(v, "db-related", "Verwandter Eintrag, der selbst in der Datenbank steht");
  }
  return list;
}

// Varianten für mehrere Teilantworten (verkettete Fragen):
// pro Variante wird genau EIN Slot ersetzt, alle anderen bleiben original.
function buildAlternatives(slots, dbValues) {
  const primary = slots.join("");
  const perSlot = slots.map(s => generateVariants(s, dbValues));
  const out = [];
  const seen = new Set([primary]);
  const maxRank = Math.max(0, ...perSlot.map(l => l.length));

  for (let rank = 0; rank < maxRank && out.length < MAX_ALTERNATIVES; rank++) {
    for (let i = 0; i < slots.length && out.length < MAX_ALTERNATIVES; i++) {
      const alt = perSlot[i][rank];
      if (!alt) continue;
      const combo = slots.slice();
      combo[i] = alt.value;
      const value = combo.join("");
      if (seen.has(value)) continue;
      seen.add(value);
      out.push({ value, kind: alt.kind, basis: alt.basis });
    }
  }
  return out;
}

// Antwort-Objekt bauen: original zuerst, Varianten danach (immer verified:false)
function buildResponse(result, suffix, dbValues) {
  const parts = Array.isArray(result.parts) && result.parts.length > 0
    ? result.parts
    : [result.answer];
  const primary = result.answer + suffix;
  const alternatives = dbValues
    ? buildAlternatives(parts, dbValues).map(a => ({
        value: a.value + suffix,
        kind: a.kind,
        basis: a.basis,
        verified: false,
      }))
    : [];
  const response = {
    answer: primary,
    provider: result.provider,
    answers: [primary, ...alternatives.map(a => a.value)],
    alternatives,
  };
  // Falls ein Modell ausgefallen ist und das Backup geantwortet hat: Grund mitgeben
  if (Array.isArray(result.failures) && result.failures.length > 0) {
    response.provider_errors = result.failures.map(e => e.toJSON());
  }
  return response;
}

// ── GitHub Unknown Logger ─────────────────────────────────────
async function logUnknown(question, token) {
  if (!token) return;
  try {
    const apiBase = `https://api.github.com/repos/${GITHUB_OWNER}/${GITHUB_REPO}/contents/${GITHUB_FILE}`;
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
    const lines = currentContent.split("\n").map(l => l.trim()).filter(Boolean);
    const questionLower = question.toLowerCase().trim();
    if (lines.some(l => l.toLowerCase().includes(questionLower))) {
      console.log(`[LOGGER] Already logged: "${question}"`);
      return;
    }
    const timestamp = new Date().toISOString().slice(0, 10);
    const newContent = currentContent
      ? currentContent.trimEnd() + `\n${timestamp} | ${question}\n`
      : `${timestamp} | ${question}\n`;
    const body = {
      message: `log: unknown "${question.slice(0, 50)}"`,
      content: btoa(unescape(encodeURIComponent(newContent))),
      branch: GITHUB_BRANCH,
    };
    if (sha) body.sha = sha;
    const putResp = await fetch(apiBase, {
      method: "PUT",
      headers: {
        "Authorization": `Bearer ${token}`,
        "Accept": "application/vnd.github+json",
        "Content-Type": "application/json",
        "User-Agent": "OTEX-Worker"
      },
      body: JSON.stringify(body)
    });
    if (putResp.ok) {
      console.log(`[LOGGER] ✓ Logged: "${question}"`);
    } else {
      const err = await putResp.text();
      console.error(`[LOGGER] Failed: ${putResp.status} ${err.slice(0, 200)}`);
    }
  } catch (e) {
    console.error(`[LOGGER] Error: ${e}`);
  }
}

// ── System Prompt ─────────────────────────────────────────────
function buildPrompt(dbText) {
  return `You are a lookup tool for the Roblox game "Steal a Brainrot".
You have access to ONLY the following knowledge base. This is your ONLY source of truth.
STRICT RULES:
- You MUST ONLY use answers from the knowledge base below. Do NOT use any outside knowledge.
- The user question may contain one or more sub-questions chained together.
- For EACH sub-question, search the knowledge base for a matching entry.
- If found, output the database value.
- If NOT found, output UNKNOWN.
- Do NOT guess or invent answers.
- Output ONLY valid JSON.
OUTPUT FORMAT:
{"answers":["ANSWER1","UNKNOWN","ANSWER3"]}
KNOWLEDGE BASE:
${dbText}`;
}

// ── JSON aus AI-Antwort extrahieren ───────────────────────────
function extractJSON(raw) {
  if (!raw) return null;
  let cleaned = raw.replace(/```json[\s\S]*?```/gi, m => m.replace(/```json|```/gi, ""));
  cleaned = cleaned.replace(/```[\s\S]*?```/gi, m => m.replace(/```/gi, ""));
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ── Fehlercodes für AI-Modelle ────────────────────────────────
const AI_TIMEOUT_MS = 20000; // danach gilt das Modell als ausgefallen und das Backup übernimmt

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
  INTERNAL_ERROR: "Unerwarteter interner Fehler",
};

class AIError extends Error {
  constructor(provider, code, message, httpStatus = null, upstreamStatus = null) {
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
      upstream_status: this.upstreamStatus,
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
  if (err instanceof AIError) return err;
  return new AIError(provider, "INTERNAL_ERROR", ERROR_MESSAGES.INTERNAL_ERROR);
}

function codeFromHttpStatus(status) {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401 || status === 403) return "AUTH_FAILED";
  if (status === 404) return "MODEL_NOT_FOUND";
  if (status === 429) return "RATE_LIMITED";
  if (status >= 500) return "PROVIDER_DOWN";
  return "HTTP_ERROR";
}

// API-Key aus Logs/Fehlertexten entfernen (die Gemini-URL enthält den Key)
function redact(text, apiKey) {
  const s = String(text);
  return apiKey ? s.split(apiKey).join("***") : s;
}

// Aus allen Fehlern den passenden HTTP-Status und Gesamtcode bestimmen
function classifyFailure(errors) {
  const codes = errors.map(e => e.code);
  if (codes.includes("NO_ANSWER")) return { status: 404, code: "NOT_IN_DATABASE" };
  if (codes.every(c => c === "RATE_LIMITED")) return { status: 429, code: "RATE_LIMITED" };
  if (codes.includes("NO_PROVIDER_CONFIGURED")) return { status: 500, code: "NO_PROVIDER_CONFIGURED" };
  if (codes.every(c => ["PROVIDER_DOWN", "NETWORK_ERROR", "TIMEOUT", "RATE_LIMITED"].includes(c))) {
    return { status: 503, code: "PROVIDERS_UNAVAILABLE" };
  }
  return { status: 502, code: "ALL_PROVIDERS_FAILED" };
}

// ── Einzelnen Gemini anfragen ─────────────────────────────────
async function askGemini(question, prompt, apiKey, label) {
  console.log(`[${label}] Sending request…`);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: prompt }] },
    contents: [{ role: "user", parts: [{ text: question }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 256 },
  });
  let resp;
  try {
    resp = await fetch(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body,
      signal: AbortSignal.timeout(AI_TIMEOUT_MS),
    });
  } catch (e) {
    const timedOut = e?.name === "TimeoutError" || e?.name === "AbortError";
    const code = timedOut ? "TIMEOUT" : "NETWORK_ERROR";
    console.error(`[${label}] ${code}: ${redact(e, apiKey).slice(0, 200)}`);
    throw new AIError(label, code, ERROR_MESSAGES[code]);
  }
  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    let upstream = null;
    try { upstream = JSON.parse(errText)?.error?.status ?? null; } catch {}
    const code = codeFromHttpStatus(resp.status);
    console.error(`[${label}] HTTP ${resp.status} (${code}): ${redact(errText, apiKey).slice(0, 200)}`);
    throw new AIError(label, code, ERROR_MESSAGES[code], resp.status, upstream);
  }
  let data;
  try {
    data = await resp.json();
  } catch {
    throw new AIError(label, "INVALID_RESPONSE", ERROR_MESSAGES.INVALID_RESPONSE, resp.status);
  }
  const blockReason = data?.promptFeedback?.blockReason;
  if (blockReason) {
    throw new AIError(label, "BLOCKED", `${ERROR_MESSAGES.BLOCKED} (${blockReason})`, resp.status, blockReason);
  }
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw?.trim()) {
    const finish = data?.candidates?.[0]?.finishReason ?? null;
    const blocked = ["SAFETY", "PROHIBITED_CONTENT", "RECITATION", "BLOCKLIST"].includes(finish);
    const code = blocked ? "BLOCKED" : "EMPTY_RESPONSE";
    throw new AIError(label, code, ERROR_MESSAGES[code], resp.status, finish);
  }
  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const parsed = extractJSON(withoutThink);
  if (!parsed || !Array.isArray(parsed.answers) || parsed.answers.length === 0) {
    throw new AIError(label, "INVALID_JSON", ERROR_MESSAGES.INVALID_JSON, resp.status);
  }
  const slots = parsed.answers.map(s =>
    (typeof s === "string" ? s.trim().toUpperCase() : "UNKNOWN") || "UNKNOWN"
  );
  const finalSlots = slots.filter(s => s !== "UNKNOWN");
  if (finalSlots.length === 0) throw new AIError(label, "NO_ANSWER", ERROR_MESSAGES.NO_ANSWER, resp.status);
  const answer = finalSlots.join("");
  return { answer, provider: label.toLowerCase(), slots, parts: finalSlots };
}

// ── AI fragen (Gemini 1 → Gemini 2 als Backup) ───────────────
async function askAI(question, env) {
  let dbEntry;
  try {
    dbEntry = await loadDB();
  } catch (e) {
    console.error(`[OTEX] DB load failed: ${e}`);
    throw new AllProvidersFailedError([new AIError("DB", "DB_UNAVAILABLE", ERROR_MESSAGES.DB_UNAVAILABLE)]);
  }
  const prompt = buildPrompt(dbEntry.text);
  const hasGemini1 = !!env.GEMINI_KEY && env.GEMINI_KEY.length > 5;
  const hasGemini2 = !!env.GEMINI_KEY2 && env.GEMINI_KEY2.length > 5;
  if (!hasGemini1 && !hasGemini2) {
    throw new AllProvidersFailedError([
      new AIError("CONFIG", "NO_PROVIDER_CONFIGURED", ERROR_MESSAGES.NO_PROVIDER_CONFIGURED),
    ]);
  }
  const failures = [];
  if (hasGemini1) {
    try {
      const result = await askGemini(question, prompt, env.GEMINI_KEY, "GEMINI-1");
      result.failures = failures;
      return result;
    } catch (err) {
      const e = toAIError(err, "GEMINI-1");
      failures.push(e);
      console.warn(`[GEMINI-1] Failed: ${e.code} — ${hasGemini2 ? "trying Gemini 2 backup" : "no backup configured"}`);
    }
  }
  if (hasGemini2) {
    try {
      const result = await askGemini(question, prompt, env.GEMINI_KEY2, "GEMINI-2");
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

// ── Main Handler ──────────────────────────────────────────────
export default {
  async fetch(request, env, ctx) {
    if (request.method === "OPTIONS") {
      return new Response(null, {
        headers: {
          "Access-Control-Allow-Origin": "*",
          "Access-Control-Allow-Methods": "POST, OPTIONS",
          "Access-Control-Allow-Headers": "Content-Type",
        },
      });
    }
    if (request.method !== "POST") {
      return new Response("Method Not Allowed", { status: 405 });
    }
    let body;
    try {
      body = await request.json();
    } catch {
      return json({ error: "Invalid JSON" }, 400);
    }
    let question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) return json({ error: "No question provided" }, 400);

    // Optional: { "alternatives": false } schaltet das Multiple-Answer-System für diesen Request ab
    const wantAlternatives = body.alternatives !== false;

    let suffix = "";
    const suffixMatch = question.match(/\s*\+(\d+)\s*$/);
    if (suffixMatch) {
      suffix = suffixMatch[1];
      question = question.slice(0, suffixMatch.index).trim();
    }
    console.log(`[OTEX] Question: "${question}"`);

    // 1. Originale Datenbankantwort zuerst
    const dbAnswer = await exactLookup(question);
    if (dbAnswer) {
      const dbValues = wantAlternatives ? await getDbValues() : null;
      return json(
        buildResponse({ answer: dbAnswer, provider: "database", parts: [dbAnswer] }, suffix, dbValues),
        200
      );
    }

    // 2. AI-Antwort (Gemini 1 → Gemini 2), danach alternative Varianten
    try {
      const result = await askAI(question, env);
      const dbValues = wantAlternatives ? await getDbValues() : null;
      return json(buildResponse(result, suffix, dbValues), 200);
    } catch (err) {
      const errors = err instanceof AllProvidersFailedError
        ? err.errors
        : [toAIError(err, "WORKER")];
      const summary = errors.map(e => `${String(e.provider).toLowerCase()}:${e.code}`).join(", ");
      console.error(`[OTEX] All providers failed: ${summary}`);
      // Nur echte "nicht in der DB"-Fragen loggen, keine Ausfälle (Rate-Limit, Timeout, ...)
      if (env.GITHUB_TOKEN && errors.some(e => e.code === "NO_ANSWER")) {
        ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN));
      }
      const { status, code } = classifyFailure(errors);
      return json({
        error: "All providers failed",
        code,
        detail: summary,
        providers: errors.map(e => e.toJSON()),
      }, status);
    }
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*"
    },
  });
}
