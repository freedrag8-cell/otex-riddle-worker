// OTEX Riddle AI Worker — Cloudflare Worker (ES Module)
// 1 vollständige DB — Gemini 1 (Haupt) + Gemini 2 (Backup) + Unknown Logger
// + Temporärer KI-Speicher (2h, Cloudflare KV: TEMP_MEMORY)
// Gespeicherte Infos werden als Zusatz-Einträge direkt in den AI-Prompt eingefügt.

const REPO_BASE = "https://raw.githubusercontent.com/freedrag8-cell/otex-riddle-worker/refs/heads/main";
const DATABASE_URL = `${REPO_BASE}/db.txt`;

// GitHub Unknown Logger Config
const GITHUB_OWNER = "freedrag8-cell";
const GITHUB_REPO = "otex-riddle-worker";
const GITHUB_FILE = "unknown.txt";
const GITHUB_BRANCH = "main";

// ── Modelle ───────────────────────────────────────────────────
const GEMINI_MODEL_MAIN   = "gemini-3.5-flash-lite";  // Gemini 1: schnell, wenig Tokens (+ Speicher-Erkennung)
const GEMINI_MODEL_BACKUP = "gemini-3.6-flash";       // Gemini 2: stärkeres Modell, springt ein wenn Gemini 1 ausfällt

// ── Memory TTL ────────────────────────────────────────────────
const MEMORY_TTL_SECONDS = 60 * 60 * 2; // 2 Stunden
const MEMORY_TTL_MS      = MEMORY_TTL_SECONDS * 1000;
const MEMORY_CATEGORY    = "location";  // alles (Ort, Gerät, Ziel) landet hier → neuer Wert überschreibt alten

// ── DB Cache (5 Minuten, danach wird db.txt neu geladen) ──────
const DB_CACHE_MS = 5 * 60 * 1000;
let dbCache = null;

async function loadDB() {
  if (dbCache && Date.now() - dbCache.loadedAt < DB_CACHE_MS) return dbCache;
  const resp = await fetch(DATABASE_URL);
  if (!resp.ok) {
    if (dbCache) return dbCache; // alte Version besser als nichts
    throw new Error(`DB fetch failed: ${resp.status}`);
  }
  const text = await resp.text();
  const map = new Map();
  const entries = [];
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim().toUpperCase();
    if (key && val) {
      map.set(key, val);
      entries.push({ nkey: normalizeQ(key), val });
    }
  }
  dbCache = { text, map, entries, loadedAt: Date.now() };
  return dbCache;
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

// ── Fuzzy Search (Tippfehler) ─────────────────────────────────
// Normalisiert: Kleinbuchstaben, ohne Apostrophe/Satzzeichen, einfache Leerzeichen
function normalizeQ(s) {
  return String(s)
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9äöüß\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// Levenshtein-Distanz mit frühem Abbruch, wenn maxDist überschritten wird
function levenshtein(a, b, maxDist) {
  if (a === b) return 0;
  if (Math.abs(a.length - b.length) > maxDist) return maxDist + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (cur[j] < rowMin) rowMin = cur[j];
    }
    if (rowMin > maxDist) return maxDist + 1;
    prev = cur;
  }
  return prev[b.length];
}

// Findet den ähnlichsten DB-Eintrag (max. ~15% Abweichung, nur bei eindeutigem Sieger)
async function fuzzyLookup(question) {
  try {
    const entry = await loadDB();
    const q = normalizeQ(question);
    if (!q) return null;
    const allowFuzzy = q.length >= 8; // sehr kurze Fragen nur exakt (zu riskant)

    const candidates = [];
    for (const e of entry.entries) {
      const maxLen = Math.max(q.length, e.nkey.length);
      const maxDist = allowFuzzy ? Math.floor(maxLen * 0.15) : 0;
      const d = levenshtein(q, e.nkey, maxDist);
      if (d <= maxDist) candidates.push({ d, val: e.val, key: e.nkey });
    }
    if (!candidates.length) return null;

    candidates.sort((x, y) => x.d - y.d);
    const best = candidates[0];
    // Gleich guter Treffer mit ANDEREM Ergebnis → unklar, lieber die AI fragen
    const rival = candidates.find(c => c.val !== best.val);
    if (rival && rival.d - best.d < 1) {
      console.log(`[FUZZY] Ambiguous for "${q}": "${best.key}" vs "${rival.key}"`);
      return null;
    }

    console.log(`[FUZZY] ✓ "${q}" ≈ "${best.key}" (distance ${best.d}) → ${best.val}`);
    return best.val;
  } catch (e) {
    console.error(`[FUZZY] error: ${e}`);
    return null;
  }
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

// ── Memory → Zusatz-Einträge für die Knowledge Base ───────────
function memoryPhrasings(value) {
  return [
    `where am i = ${value}`,
    `where am i going = ${value}`,
    `where are you = ${value}`,
    `where is sammy = ${value}`,
    `where is sammy going = ${value}`,
    `where is he = ${value}`,
    `what is my location = ${value}`,
    `what is sammys location = ${value}`,
  ];
}

function buildMemoryFacts(memories) {
  if (!memories.length) return "";
  const lines = [];
  for (const m of memories) lines.push(...memoryPhrasings(m.value));
  return "\n" + lines.join("\n");
}

// ── System Prompt ─────────────────────────────────────────────
function buildPrompt(dbText, memoryFacts) {
  return `You are a lookup tool for the Roblox game "Steal a Brainrot".
You have access to ONLY the following knowledge base. It consists of a MAIN DATABASE and, if present, a LIVE DATABASE. These are your ONLY sources of truth.

STRICT RULES:
- You MUST ONLY use answers from the knowledge base below. Do NOT use any outside knowledge.
- The user question may contain one or more sub-questions chained together (e.g. "what is X what is Y what is Z").
- For EACH sub-question: search the knowledge base for a matching entry.
  - If found → output the value EXACTLY as it appears in the knowledge base (UPPERCASE).
  - If NOT found in this knowledge base → output the string UNKNOWN for that slot.
- The user question may contain typos or spelling mistakes (e.g. "waht is my favuzorite brainrot"). Match entries by meaning despite typos. If no entry matches even after ignoring typos, output UNKNOWN.
- Do NOT guess. Do NOT use general knowledge. Do NOT invent answers.
- Each answer must be UPPERCASE, exactly as it appears in the knowledge base.
- Output ONLY valid JSON. No markdown, no explanation, nothing else.

OUTPUT FORMAT:
{"answers":["ANSWER1","UNKNOWN","ANSWER3"]}

The array must have exactly one entry per sub-question, in the same order as the sub-questions.
If the entire question is a single sub-question, the array has exactly one entry.

EXAMPLES:
Question: "what is tralalelo tralala"
Response: {"answers":["TRALALELO TRALALA"]}

Question: "what is my name what is my favourite brainrot"
(knowledge base has "what is my name = SAMMY" but NOT "what is my favourite brainrot")
Response: {"answers":["SAMMY","UNKNOWN"]}

Question: "waht is my favuzorite brainrot waht is my nam"
(knowledge base has "what is my favourite brainrot = TRALALELO TRALALA" and "what is my name = SAMMY")
Response: {"answers":["TRALALELO TRALALA","SAMMY"]}

Question: "where am i what is my name"
(knowledge base has "where am i = BRAZIL" and "what is my name = SAMMY")
Response: {"answers":["BRAZIL","SAMMY"]}

MAIN DATABASE — permanent facts:
${dbText}
${memoryFacts ? `
LIVE DATABASE — temporary facts, valid right now. If the MAIN DATABASE and the LIVE DATABASE both contain the same question, the LIVE DATABASE wins:
${memoryFacts.trim()}` : ""}`;
}

// ── Memory System Prompt (nur zum Erkennen von STORE) ─────────
const MEMORY_SYSTEM_PROMPT = `You are a memory extraction assistant for a chat bot.

Your job: analyze a message and decide if it contains a personal temporary fact worth storing, or if it is asking about a previously stored fact.

OUTPUT ONLY valid JSON. No explanation. No markdown. Nothing else.

=== STORE examples ===
"sry if i'm typing slow i'm on my laptop"           → {"action":"store","category":"location","value":"LAPTOP"}
"guys i'm going to the airport"                     → {"action":"store","category":"location","value":"AIRPORT"}
"guys today i'm in brazil"                          → {"action":"store","category":"location","value":"BRAZIL"}
"i'm going to brazil"                               → {"action":"store","category":"location","value":"BRAZIL"}
"I will visit London tomorrow"                      → {"action":"store","category":"location","value":"LONDON"}
"i'm at school rn"                                  → {"action":"store","category":"location","value":"SCHOOL"}
"just got home"                                     → {"action":"store","category":"location","value":"HOME"}
"i'm on my phone"                                   → {"action":"store","category":"location","value":"PHONE"}
"heading to the gym"                                → {"action":"store","category":"location","value":"GYM"}
"i'm on vacation in paris"                          → {"action":"store","category":"location","value":"PARIS"}
"i'm on my pc now"                                  → {"action":"store","category":"location","value":"PC"}
"i'm at work"                                       → {"action":"store","category":"location","value":"WORK"}
"im in the car"                                     → {"action":"store","category":"location","value":"CAR"}

=== QUERY examples ===
"where is sammy?"                                   → {"action":"query","category":"location"}
"where am i going?"                                 → {"action":"query","category":"location"}
"where am i what is my name and my age"             → {"action":"query","category":"location"}

=== NONE examples ===
"what is tralalelo tralala"                         → {"action":"none"}
"hello how are you"                                 → {"action":"none"}
"what is 2+2"                                       → {"action":"none"}

RULES:
- STORE: the message STATES where someone is, where they are going, or what device they are on. It is a statement, not a question.
- QUERY: the message ASKS where someone is or where they went (even if it also contains other questions).
- NONE: everything else (game questions, greetings, math, etc.)
- value must be ONE short word or phrase, UPPERCASE, underscores for spaces (e.g. LAPTOP, AIRPORT, BRAZIL, NEW_YORK)
- Output ONLY the JSON object.`;

// ── Gemini URL Builder ────────────────────────────────────────
function geminiUrl(model, apiKey) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
}

// Nachdenken so weit wie möglich reduzieren (Standard "medium" ist der Hauptgrund für lange Wartezeiten).
// Stufen: minimal (am schnellsten) < low < medium (Standard, langsam) < high.
// Das Backup-Modell (Flash) probiert erst "minimal", dann "low". Flash-Lite denkt von sich aus schon minimal.
function thinkingLevelsFor(model) {
  if (model === GEMINI_MODEL_BACKUP && model !== GEMINI_MODEL_MAIN) return ["minimal", "low"];
  return [];
}

// Nur wenn die Nachricht wie eine Aussage über Sammy klingt, lohnt sich der extra Gemini-Aufruf zum Speichern.
// Riddle-Fragen ("what is…", "where am i…") überspringen ihn komplett → eine Wartezeit weniger.
function looksLikeStatement(q) {
  const s = q.toLowerCase().trim();
  if (s.endsWith("?")) return false;
  if (/^(what|where|who|whom|whose|which|when|why|how|is|are|do|does|did|can|could|will|would)\b/.test(s)) return false;
  return /\b(i['’]?m|im|i am|i will|gonna|going|heading|headed|on my|on the|at my|at the|at home|at school|at work|in the|in a|just got|visiting|visit|staying|traveling|travelling)\b/.test(s);
}

// ── Gemini: Speicher-Absicht erkennen ─────────────────────────
async function detectMemoryIntent(question, apiKey, label) {
  const url = geminiUrl(GEMINI_MODEL_MAIN, apiKey);
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: MEMORY_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: question }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 64 },
  });

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });

  if (!resp.ok) {
    const err = await resp.text();
    console.error(`[MEMORY-DETECT][${label}] HTTP ${resp.status}: ${err.slice(0, 200)}`);
    return null;
  }

  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw?.trim()) return null;

  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const parsed = extractJSON(withoutThink);
  if (!parsed || !parsed.action) return null;

  console.log(`[MEMORY-DETECT] action="${parsed.action}" value="${parsed.value || ""}"`);
  return parsed;
}

// ── KV: Erinnerung speichern ──────────────────────────────────
async function storeMemory(kv, userId, category, value) {
  if (!kv) {
    console.warn("[MEMORY] KV binding missing, cannot store.");
    return false;
  }
  try {
    const key = `mem:${userId}:${category}`;
    const now = Date.now();
    const entry = { value, createdAt: now, expiresAt: now + MEMORY_TTL_MS };
    await kv.put(key, JSON.stringify(entry), { expirationTtl: MEMORY_TTL_SECONDS });
    console.log(`[MEMORY] ✓ Stored "${key}" = "${value}" (expires in 2h)`);
    return true;
  } catch (e) {
    console.error(`[MEMORY] storeMemory error: ${e}`);
    return false;
  }
}

// ── KV: alle gültigen Erinnerungen eines Users holen ──────────
async function getAllMemories(kv, userId) {
  if (!kv) return [];
  try {
    const prefix = `mem:${userId}:`;
    const list = await kv.list({ prefix });
    const out = [];
    for (const k of list.keys) {
      const raw = await kv.get(k.name);
      if (!raw) continue;
      const entry = JSON.parse(raw);
      if (!entry.expiresAt || Date.now() > entry.expiresAt) {
        await kv.delete(k.name).catch(() => {});
        continue;
      }
      out.push({ category: k.name.slice(prefix.length), value: entry.value });
    }
    if (out.length) console.log(`[MEMORY] ✓ Active for "${userId}": ${out.map(m => `${m.category}=${m.value}`).join(", ")}`);
    return out;
  } catch (e) {
    console.error(`[MEMORY] getAllMemories error: ${e}`);
    return [];
  }
}

// ── JSON aus AI-Antwort extrahieren ───────────────────────────
function extractJSON(raw) {
  if (!raw) return null;
  let cleaned = raw.replace(/```json[\s\S]*?```/gi, (m) => m.replace(/```json|```/gi, ""));
  cleaned = cleaned.replace(/```[\s\S]*?```/gi, (m) => m.replace(/```/gi, ""));
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) return null;
  try {
    return JSON.parse(cleaned.slice(start, end + 1));
  } catch {
    return null;
  }
}

// ── Einzelnen Gemini anfragen ─────────────────────────────────
async function askGemini(question, prompt, apiKey, label, model) {
  console.log(`[${label}] Sending request… (model: ${model})`);
  const t0 = Date.now();
  const url = geminiUrl(model, apiKey);
  const post = (level) => fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: prompt }] },
      contents: [{ role: "user", parts: [{ text: question }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 512,
        ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      },
    }),
  });

  // Lehnt das Modell eine Stufe ab (HTTP 400) → nächste Stufe, zuletzt ganz ohne thinkingConfig
  let resp;
  for (const level of [...thinkingLevelsFor(model), null]) {
    resp = await post(level);
    if (resp.status !== 400) break;
    console.warn(`[${label}] HTTP 400 with thinkingLevel=${level ?? "none"} — trying next option`);
  }
  console.log(`[${label}] ⏱ ${Date.now() - t0}ms (HTTP ${resp.status})`);

  if (!resp.ok) {
    const err = await resp.text();
    console.error(`[${label}] HTTP ${resp.status}: ${err.slice(0, 200)}`);
    throw new Error(`${label}: HTTP ${resp.status}`);
  }

  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  if (!raw?.trim()) {
    console.error(`[${label}] Empty response. Data: ${JSON.stringify(data).slice(0, 300)}`);
    throw new Error(`${label}: empty response`);
  }

  const usage = data?.usageMetadata || {};
  console.log(`[${label}] tokens: prompt=${usage.promptTokenCount ?? "?"} cached=${usage.cachedContentTokenCount ?? 0} thoughts=${usage.thoughtsTokenCount ?? 0}`);
  console.log(`[${label}] Raw: "${raw.trim()}"`);

  const withoutThink = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
  const parsed = extractJSON(withoutThink);

  if (!parsed || !Array.isArray(parsed.answers) || parsed.answers.length === 0) {
    console.error(`[${label}] Invalid JSON: "${withoutThink.slice(0, 200)}"`);
    throw new Error(`${label}: invalid JSON`);
  }

  const slots = parsed.answers.map(s =>
    (typeof s === "string" ? s.trim().toUpperCase() : "UNKNOWN") || "UNKNOWN"
  );

  console.log(`[${label}] Slots: [${slots.join(", ")}]`);

  const finalSlots = slots.filter(s => s !== "UNKNOWN");
  if (finalSlots.length === 0) {
    console.warn(`[${label}] All slots UNKNOWN`);
    const noAnswerErr = new Error(`${label}: no answer found`);
    noAnswerErr.noAnswer = true;
    throw noAnswerErr;
  }

  const answer = finalSlots.join("");
  console.log(`[${label}] ✓ Answer: "${answer}"`);
  return { answer, provider: label.toLowerCase(), slots };
}

// ── AI fragen (Gemini 1 → Gemini 2 als Backup) ───────────────
async function askAI(question, env, memoryFacts) {
  const dbEntry = await loadDB();
  const prompt = buildPrompt(dbEntry.text, memoryFacts);

  const slots = getGeminiSlots(env);
  if (!slots.length) throw new Error("No AI provider configured");

  let lastErr = null;
  let skipFast = false; // true, wenn ein schnelles Modell klar "weiß ich nicht" gesagt hat
  for (const slot of orderedSlots(slots)) {
    if (skipFast && slot.model === GEMINI_MODEL_MAIN) continue;
    try {
      return await askGemini(question, prompt, slot.key, slot.label, slot.model);
    } catch (err) {
      lastErr = err;
      if (err.noAnswer) {
        // Kein Key-Problem: die anderen schnellen Modelle würden dasselbe sagen → direkt zum starken Modell
        skipFast = true;
      } else if (/HTTP (429|403)/.test(err.message)) {
        // Limit erreicht oder Key gesperrt → diesen Key kurz überspringen
        keyCooldown.set(slot.label, Date.now() + KEY_COOLDOWN_MS);
      }
      console.warn(`[${slot.label}] Failed: ${err.message} — trying next`);
    }
  }
  throw lastErr;
}

// ── Gemini 1–2: Keys und Modelle ──────────────────────────────
// Gemini 1 = schnelles Modell (GEMINI_MODEL_MAIN), Gemini 2 = stärkeres Modell als Backup (GEMINI_MODEL_BACKUP)
// Secrets in Cloudflare: GEMINI_KEY, GEMINI_KEY2
const GEMINI_KEY_NAMES = ["GEMINI_KEY", "GEMINI_KEY2"];

function getGeminiSlots(env) {
  const slots = [];
  GEMINI_KEY_NAMES.forEach((name, i) => {
    const key = env[name];
    if (key && key.length > 5) {
      slots.push({
        key,
        label: `GEMINI-${i + 1}`,
        model: i === 0 ? GEMINI_MODEL_MAIN : GEMINI_MODEL_BACKUP,
      });
    }
  });
  return slots;
}

// Keys, die gerade ein Limit (429) oder eine Sperre (403) gemeldet haben, werden 60 s übersprungen
const KEY_COOLDOWN_MS = 60 * 1000;
const keyCooldown = new Map(); // label → Zeitstempel (ms), bis wann übersprungen wird

function orderedSlots(slots) {
  const now = Date.now();
  const ready = slots.filter(s => (keyCooldown.get(s.label) || 0) <= now);
  return ready.length ? ready : slots; // wenn alle pausieren → trotzdem alle probieren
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
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let body;
    try { body = await request.json(); }
    catch { return json({ error: "Invalid JSON" }, 400); }

    let question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) return json({ error: "No question provided" }, 400);

    const userId = (typeof body.userId === "string" && body.userId.trim())
      ? body.userId.trim().toLowerCase()
      : "sammy";

    let suffix = "";
    const suffixMatch = question.match(/\s*\+(\d+)\s*$/);
    if (suffixMatch) {
      suffix = suffixMatch[1];
      question = question.slice(0, suffixMatch.index).trim();
    }

    console.log(`[OTEX] User: "${userId}" | Question: "${question}"${suffix ? ` (suffix: +${suffix})` : ""}`);

    const kv = env.TEMP_MEMORY || null;
    if (!kv) console.warn("[MEMORY] TEMP_MEMORY KV binding not found. Memory features disabled.");

    // ── Schritt 0: Speichern, falls Sammy etwas über sich sagt ──
    const slots = getGeminiSlots(env);
    let intent = null;
    if (slots.length && kv && looksLikeStatement(question)) {
      // Höchstens 2 Keys probieren, damit eine Aussage nicht ewig dauert
      for (const slot of orderedSlots(slots).slice(0, 2)) {
        try {
          intent = await detectMemoryIntent(question, slot.key, slot.label);
          if (intent) break;
        } catch (e) {
          console.error(`[MEMORY] Intent detection failed (${slot.label}): ${e}`);
        }
      }

      if (intent && intent.action === "store" && intent.value) {
        const value = String(intent.value).toUpperCase();
        const stored = await storeMemory(kv, userId, MEMORY_CATEGORY, value);
        if (stored) {
          return json({ answer: value, provider: "temporary-memory-stored" }, 200);
        }
      }
    }

    // ── Schritt 1: Aktive Erinnerungen laden ──────────────────
    const memories = await getAllMemories(kv, userId);
    const memoryFacts = buildMemoryFacts(memories);

    // Exakter Treffer auf eine Memory-Frage (z.B. "where am i")
    if (memories.length) {
      const q = question.toLowerCase().trim();
      for (const m of memories) {
        const hit = memoryPhrasings(m.value).find(p => p.startsWith(q + " = "));
        if (hit) {
          console.log(`[OTEX] ✓ Exact memory hit: "${m.value}"`);
          return json({ answer: m.value + suffix, provider: "temporary-memory" }, 200);
        }
      }
    }

    // ── Schritt 2: Exakter DB-Lookup ──────────────────────────
    const dbAnswer = await exactLookup(question);
    if (dbAnswer) {
      console.log(`[OTEX] ✓ Exact DB hit: "${dbAnswer}"`);
      return json({ answer: dbAnswer + suffix, provider: "database" }, 200);
    }

    // ── Schritt 2b: Fuzzy-Lookup (leichte Tippfehler) ─────────
    const fuzzyAnswer = await fuzzyLookup(question);
    if (fuzzyAnswer) {
      return json({ answer: fuzzyAnswer + suffix, provider: "database-fuzzy" }, 200);
    }

    // ── Schritt 3: AI fragen (Memory steckt im Prompt) ────────
    try {
      const result = await askAI(question, env, memoryFacts);
      if (memories.length) result.provider = "memory+" + result.provider;
      result.answer = result.answer + suffix;
      console.log(`[OTEX] ✓ Final: "${result.answer}" via ${result.provider}`);
      return json({ answer: result.answer, provider: result.provider }, 200);
    } catch (err) {
      console.error(`[OTEX] All providers failed: ${err}`);

      if (env.GITHUB_TOKEN) {
        ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN));
      }

      // Frage war eindeutig nach dem Ort, AI ist ausgefallen → Memory allein
      if (intent && intent.action === "query" && memories.length) {
        return json({ answer: memories[0].value + suffix, provider: "temporary-memory" }, 200);
      }

      return json({ error: "All providers failed", detail: String(err) }, 502);
    }
  },
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: { "Content-Type": "application/json", "Access-Control-Allow-Origin": "*" },
  });
}
