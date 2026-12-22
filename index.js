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
const GEMINI_MODEL_MAIN   = "gemini-3.5-flash-lite";
const GEMINI_MODEL_BACKUP = "gemini-3.6-flash";

// ── Memory TTL ────────────────────────────────────────────────
const MEMORY_TTL_SECONDS = 60 * 60 * 2;
const MEMORY_TTL_MS      = MEMORY_TTL_SECONDS * 1000;
const MEMORY_CATEGORY    = "location";

// ── DB Cache ──────────────────────────────────────────────────
const DB_CACHE_MS = 5 * 60 * 1000;
let dbCache = null;

async function loadDB() {
  if (dbCache && Date.now() - dbCache.loadedAt < DB_CACHE_MS) return dbCache;
  const resp = await fetch(DATABASE_URL);
  if (!resp.ok) {
    if (dbCache) return dbCache;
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

function normalizeQ(s) {
  return String(s)
    .toLowerCase()
    .replace(/['’`]/g, "")
    .replace(/[^a-z0-9äöüß\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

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

async function fuzzyLookup(question) {
  try {
    const entry = await loadDB();
    const q = normalizeQ(question);
    if (!q) return null;
    const allowFuzzy = q.length >= 8;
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
    const rival = candidates.find(c => c.val !== best.val);
    if (rival && rival.d - best.d < 1) return null;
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
    if (lines.some(l => l.toLowerCase().includes(questionLower))) return;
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
    if (!putResp.ok) console.error(`[LOGGER] Failed: ${putResp.status}`);
  } catch (e) {
    console.error(`[LOGGER] Error: ${e}`);
  }
}

// ── Memory → Zusatz-Einträge ──────────────────────────────────
function memoryPhrasings(value, category) {
  if (category === "plans") {
    return [
      `what is sammy trying to bring back = ${value}`,
      `what is sammy trying to do = ${value}`,
      `what is sammy working on = ${value}`,
      `what is he trying to bring back = ${value}`,
      `what is he working on = ${value}`,
      `what is sammy fixing = ${value}`,
      `what is being brought back = ${value}`,
    ];
  }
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
  for (const m of memories) lines.push(...memoryPhrasings(m.value, m.category));
  return "\n" + lines.join("\n");
}

// ── System Prompt ─────────────────────────────────────────────
function buildPrompt(dbText, memoryFacts) {
  return `You are a lookup tool for the Roblox game "Steal a Brainrot".
You have access to ONLY the following knowledge base.
Use ONLY these sources of truth. Never guess or invent answers.
The question may contain several sub-questions chained together. Output exactly one slot per sub-question, in the same order.
Each slot has "options": candidate answers from the knowledge base, UPPERCASE exactly as stored, best match first.
- "p" = chance (0-100) that this option is exactly what the riddle wants. The first option is your best match.
- Add extra options ONLY if they come from the knowledge base and could plausibly fit (e.g. real name vs. username). Max 3 options per slot. Never invent options. If only one answer makes sense, give one option.
- "live": true ONLY if the answer comes from the LIVE DATABASE. A live slot has exactly ONE option with p 100.
- If a sub-question is not found: {"live":false,"options":[{"a":"UNKNOWN","p":0}]}
Typos in the question are fine: match by meaning.
Keep numbers and money amounts exactly as written in the knowledge base (e.g. 240M), do not convert them yourself.
Output ONLY valid JSON, for example:
{"slots":[{"live":true,"options":[{"a":"BRAZIL","p":100}]},{"live":false,"options":[{"a":"SAMMY","p":80},{"a":"SPYDERSAMMY","p":30}]},{"live":false,"options":[{"a":"UNKNOWN","p":0}]}]}
MAIN DATABASE:
${dbText}
${memoryFacts ? `LIVE DATABASE (wins over MAIN DATABASE for the same question):\n${memoryFacts}` : ""}`;
}

// ── Memory System Prompt ──────────────────────────────────────
const MEMORY_SYSTEM_PROMPT = `You are a memory extraction assistant.
Decide whether a message contains a concrete temporary personal fact worth storing.
Output ONLY JSON.

Examples:
"I'm on my laptop" -> {"action":"store","category":"device","value":"LAPTOP"}
"I'm at my parents" -> {"action":"store","category":"location","value":"PARENTS"}
"I'm flying to Brazil" -> {"action":"store","category":"destination","value":"BRAZIL"}
"I'm watching Unstable SMP" -> {"action":"store","category":"currently_watching","value":"UNSTABLE SMP"}
"Guys I'm trying to bring back the trade chat" -> {"action":"store","category":"plans","value":"TRADE CHAT"}
"I'm working on fixing the shop" -> {"action":"store","category":"plans","value":"SHOP"}
For plans, store only the thing being worked on or brought back, as a short noun phrase.

For multiple facts, return:
{"action":"store","facts":[{"category":"device","value":"LAPTOP"},{"category":"location","value":"PARENTS"}]}

For questions return {"action":"query","category":"location"}.
For irrelevant messages return {"action":"none"}.

Only store explicit facts. Never guess. Values must be concise uppercase strings.
Ignore greetings, opinions, speculation, generic announcements and riddles. A statement about what the speaker is currently trying to do, fix or bring back is a plan, not a generic announcement.`;

// ── Gemini URL Builder ────────────────────────────────────────
function geminiUrl(model, apiKey) {
  return `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${apiKey}`;
}

function thinkingLevelsFor(model) {
  if (model === GEMINI_MODEL_BACKUP && model !== GEMINI_MODEL_MAIN) return ["minimal", "low"];
  return [];
}

function looksLikeStatement(q) {
  const s = q.toLowerCase().trim();
  if (s.endsWith("?")) return false;
  if (/^(what|where|who|whom|whose|which|when|why|how|is|are|do|does|did|can|could|will|would)\b/.test(s)) return false;
  return /\b(i['’‘`]?m|im|i am|i will|gonna|going|heading|headed|on my|on the|at my|at the|at home|at school|at work|in the|in a|just got|visiting|visit|staying|traveling|travelling|watching|playing|using|trying|working on|fixing|bring|bringing)\b/.test(s);
}

async function detectMemoryIntent(question, apiKey, label) {
  const url = geminiUrl(GEMINI_MODEL_MAIN, apiKey);
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: MEMORY_SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: question }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 512, responseMimeType: "application/json" },
    }),
  });
  if (!resp.ok) throw new Error(`[MEMORY-DETECT][${label}] HTTP ${resp.status}`);
  const data = await resp.json();
  const raw = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
  console.log(`[MEMORY-DETECT][${label}] "${question.slice(0, 80)}" -> ${String(raw).slice(0, 200)}`);
  return extractJSON(raw);
}

async function storeMemory(kv, userId, category, value) {
  if (!kv) return false;
  try {
    const key = `mem:${userId}:${category}`;
    const now = Date.now();
    await kv.put(key, JSON.stringify({
      value,
      createdAt: now,
      expiresAt: now + MEMORY_TTL_MS
    }), { expirationTtl: MEMORY_TTL_SECONDS });
    return true;
  } catch (e) {
    console.error(`[MEMORY] store error: ${e}`);
    return false;
  }
}

async function getAllMemories(kv, userId) {
  if (!kv) return [];
  try {
    const prefix = `mem:${userId}:`;
    const list = await kv.list({ prefix });
    const out = [];
    for (const item of list.keys) {
      const raw = await kv.get(item.name);
      if (!raw) continue;
      const entry = JSON.parse(raw);
      if (!entry.expiresAt || Date.now() > entry.expiresAt) {
        await kv.delete(item.name).catch(() => {});
        continue;
      }
      out.push({ category: item.name.slice(prefix.length), value: entry.value });
    }
    return out;
  } catch (e) {
    console.error(`[MEMORY] read error: ${e}`);
    return [];
  }
}

function extractJSON(raw) {
  if (!raw) return null;
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end < 0) return null;
  try { return JSON.parse(raw.slice(start, end + 1)); }
  catch { return null; }
}

// ── Mehrere Antworten (Kandidaten) ────────────────────────────
const MAX_COMBOS           = 6;   // höchstens so viele Antworten pro Riddle zurückgeben
const MAX_OPTIONS_PER_SLOT = 3;   // höchstens so viele Kandidaten pro Teilfrage
const MIN_ALT_PROB         = 15;  // Alternativen unter dieser Wahrscheinlichkeit (%) werden verworfen

// Wandelt die AI-Antwort in Slots um: [{ live, options:[{a,p}] }]
// Teilfragen mit UNKNOWN fallen weg. Live-Slots bekommen genau EINE Option.
function normalizeSlots(parsed, memoryValues) {
  const memSet = new Set((memoryValues || []).map(v => String(v).toUpperCase()));
  let rawSlots = [];
  if (Array.isArray(parsed.slots)) {
    rawSlots = parsed.slots;
  } else if (Array.isArray(parsed.answers)) {
    // altes Format als Fallback
    rawSlots = parsed.answers.map(a => ({ live: false, options: [{ a, p: 100 }] }));
  }

  const out = [];
  for (const s of rawSlots) {
    const rawOpts = Array.isArray(s?.options) ? s.options : (typeof s === "string" ? [{ a: s, p: 100 }] : []);
    const opts = [];
    for (const o of rawOpts) {
      const a = typeof o === "string" ? o : o?.a;
      if (typeof a !== "string") continue;
      const ans = a.trim().toUpperCase();
      if (!ans || ans === "UNKNOWN") continue;
      let p = typeof o === "object" ? Number(o.p) : 100;
      if (!Number.isFinite(p)) p = 50;
      opts.push({ a: ans, p: Math.max(0, Math.min(100, p)) });
    }
    if (!opts.length) continue;
    opts.sort((x, y) => y.p - x.p);

    // Live-Antwort: von der AI markiert ODER die beste Option ist ein gespeicherter Memory-Wert
    const live = s?.live === true || memSet.has(opts[0].a);
    const kept = live
      ? [{ a: opts[0].a, p: 100 }]
      : opts.slice(0, MAX_OPTIONS_PER_SLOT).filter((o, i) => i === 0 || o.p >= MIN_ALT_PROB);
    // Zahlen-Varianten (240M → 240000000) als eigene Optionen direkt hinter dem Original
    const withNums = [];
    for (const o of kept) {
      for (const v of numberVariants(o.a)) {
        if (!withNums.some(x => x.a === v)) withNums.push({ a: v, p: v === o.a ? o.p : Math.max(0, o.p - 0.01) });
      }
    }
    out.push({ live, options: withNums });
  }
  return out;
}

// Baut alle Kombinationen, sortiert nach Gesamt-Wahrscheinlichkeit.
// Platz 1 = jeweils beste Option jeder Teilfrage. Live-Slots haben nur eine Option → bleiben immer gleich.
function buildCombos(slots) {
  let combos = [{ parts: [], score: 1 }];
  for (const slot of slots) {
    const next = [];
    for (const c of combos) {
      for (const o of slot.options) {
        next.push({ parts: [...c.parts, o.a], score: c.score * (o.p / 100) });
      }
    }
    next.sort((x, y) => y.score - x.score);
    combos = next.slice(0, 30);
  }
  const seen = new Set();
  const result = [];
  for (const c of combos) {
    const s = c.parts.join("");
    if (!s || seen.has(s)) continue;
    seen.add(s);
    result.push(s);
    if (result.length >= MAX_COMBOS) break;
  }
  return result;
}

// ── Zahlen-/Geld-Formate ──────────────────────────────────────
// 240M → zusätzlich 240000000 (und umgekehrt), damit beide Schreibweisen probiert werden.
const MAX_TOTAL_ANSWERS = 8;   // höchstens so viele Antworten insgesamt (inkl. Zahlen-Varianten)
const NUM_UNITS = { K: 3, THOUSAND: 3, M: 6, MIL: 6, MILLION: 6, B: 9, BIL: 9, BILLION: 9, T: 12, TRILLION: 12 };
const NUM_ABBREV = [["T", 12n], ["B", 9n], ["M", 6n], ["K", 3n]];

// Gibt den vollen Zahlenwert (BigInt) zurück oder null, wenn die Antwort kein Geldbetrag/keine Zahl mit Einheit ist.
function parseMoney(ans) {
  const m = String(ans).toUpperCase().replace(/[\s$]/g, "")
    .match(/^(\d{1,3}(?:,\d{3})+|\d+)(?:\.(\d+))?([A-Z]*)$/);
  if (!m) return null;
  const unit = m[3];
  const intPart = m[1].replace(/,/g, "");
  const frac = m[2] || "";
  let exp = 0;
  if (unit) {
    if (!Object.prototype.hasOwnProperty.call(NUM_UNITS, unit)) return null;
    exp = NUM_UNITS[unit];
  } else if (frac) {
    return null; // "1.5" ohne Einheit ist kein Geldbetrag
  }
  if (frac.length > exp) return null;
  return BigInt(intPart + frac) * 10n ** BigInt(exp - frac.length);
}

// 240000000n → "240M", 1500000000n → "1.5B", 1234567n → null (nicht sauber kürzbar)
function abbreviateMoney(v) {
  for (const [sym, e] of NUM_ABBREV) {
    const u = 10n ** e;
    if (v < u) continue;
    const scaled = v * 100n;
    if (scaled % u !== 0n) continue;
    const q = scaled / u;
    const whole = q / 100n;
    const fr = q % 100n;
    const frStr = fr ? "." + String(fr).padStart(2, "0").replace(/0+$/, "") : "";
    return whole.toString() + frStr + sym;
  }
  return null;
}

// "240M" → ["240M", "240000000"]; "240000000" → ["240000000", "240M"]; alles andere → [antwort]
function numberVariants(ans) {
  const out = [ans];
  const v = parseMoney(ans);
  if (v === null) return out;
  const full = v.toString();
  const ab = abbreviateMoney(v);
  for (const x of [full, ab]) if (x && !out.includes(x)) out.push(x);
  return out;
}

// Wendet numberVariants auf eine ganze Antwortliste an (Reihenfolge bleibt, Varianten direkt hinter dem Original).
function expandAnswers(list, suffix) {
  const seen = new Set();
  const out = [];
  for (const a of list) {
    for (const v of numberVariants(a)) {
      const full = v + (suffix || "");
      if (seen.has(full)) continue;
      seen.add(full);
      out.push(full);
    }
  }
  return out.slice(0, MAX_TOTAL_ANSWERS);
}

function replyAnswers(list, suffix, provider) {
  const answers = expandAnswers(list, suffix);
  return json({ answer: answers[0], answers, provider }, 200);
}

async function askGemini(question, prompt, apiKey, label, model, memoryValues) {
  const url = geminiUrl(model, apiKey);
  const post = level => fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: prompt }] },
      contents: [{ role: "user", parts: [{ text: question }] }],
      generationConfig: {
        temperature: 0,
        maxOutputTokens: 1024,
        ...(level ? { thinkingConfig: { thinkingLevel: level } } : {}),
      },
    }),
  });
  let resp;
  for (const level of [...thinkingLevelsFor(model), null]) {
    resp = await post(level);
    if (resp.status !== 400) break;
  }
  if (!resp.ok) throw new Error(`${label}: HTTP ${resp.status}`);
  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  const parsed = extractJSON(raw);
  if (!parsed || (!Array.isArray(parsed.slots) && !Array.isArray(parsed.answers))) {
    throw new Error(`${label}: invalid JSON`);
  }
  const slots = normalizeSlots(parsed, memoryValues);
  if (!slots.length) {
    const error = new Error(`${label}: no answer found`);
    error.noAnswer = true;
    throw error;
  }
  const answers = buildCombos(slots);
  console.log(`[${label}] ✓ Answers: ${answers.join(" | ")}`);
  return { answer: answers[0], answers, provider: label.toLowerCase(), slots };
}

// ── Gemini Keys ───────────────────────────────────────────────
const GEMINI_KEY_NAMES = ["GEMINI_KEY", "GEMINI_KEY2"];
const KEY_COOLDOWN_MS = 60 * 1000;
const keyCooldown = new Map();

function getGeminiSlots(env) {
  return GEMINI_KEY_NAMES.map((name, i) => ({
    key: env[name],
    label: `GEMINI-${i + 1}`,
    model: i === 0 ? GEMINI_MODEL_MAIN : GEMINI_MODEL_BACKUP,
  })).filter(s => s.key && s.key.length > 5);
}

function orderedSlots(slots) {
  const now = Date.now();
  const ready = slots.filter(s => (keyCooldown.get(s.label) || 0) <= now);
  return ready.length ? ready : slots;
}

async function askAI(question, env, memoryFacts, memoryValues) {
  const db = await loadDB();
  const prompt = buildPrompt(db.text, memoryFacts);
  const slots = orderedSlots(getGeminiSlots(env));
  let lastError;
  for (const slot of slots) {
    try {
      return await askGemini(question, prompt, slot.key, slot.label, slot.model, memoryValues);
    } catch (e) {
      lastError = e;
      if (/HTTP (429|403)/.test(e.message)) keyCooldown.set(slot.label, Date.now() + KEY_COOLDOWN_MS);
    }
  }
  throw lastError || new Error("No AI provider configured");
}

// ── Listener: eigene KI-Abfrage nur zum Speichern ────────────
let lastListenAt = 0;
async function listenAndStore(env, userId, text) {
  const kv = env.TEMP_MEMORY || null;
  const slots = getGeminiSlots(env);
  const ownKey = env.GEMINI_KEY_LISTEN && env.GEMINI_KEY_LISTEN.length > 5 ? env.GEMINI_KEY_LISTEN : null;
  if (!kv || (!slots.length && !ownKey)) return;
  text = String(text).replace(/\s+/g, " ").trim().slice(0, 300);
  if (text.length < 8 || text.includes("?")) return; // Fragen/Riddles nie speichern
  const now = Date.now();
  if (now - lastListenAt < 800) return; // sanfte Drosselung gegen Spam
  lastListenAt = now;

  // Dieselbe Nachricht nicht doppelt auswerten (60 s)
  const seenKey = `seen:${userId}:${text.toLowerCase().slice(0, 80)}`;
  if (await kv.get(seenKey)) return;
  await kv.put(seenKey, "1", { expirationTtl: 60 });

  // Backup-Modell/-Key zuerst, damit das Haupt-Modell für Riddles frei bleibt
  const order = (slots.length ? orderedSlots(slots).slice().reverse() : []);
  if (ownKey) order.unshift({ key: ownKey, label: "GEMINI-LISTEN", model: GEMINI_MODEL_MAIN });
  let intent = null;
  for (const slot of order) {
    try { intent = await detectMemoryIntent(text, slot.key, slot.label); if (intent) break; }
    catch (e) { console.error(`[LISTEN] detect failed: ${e}`); }
  }
  console.log(`[LISTEN] intent: ${JSON.stringify(intent)}`);
  if (intent?.action !== "store") return;
  const facts = Array.isArray(intent.facts) ? intent.facts : [{ category: intent.category, value: intent.value }];
  for (const fact of facts) {
    if (!fact?.category || !fact?.value) continue;
    const category = String(fact.category).toLowerCase().replace(/[^a-z0-9_]/g, "");
    const value = String(fact.value).toUpperCase().replace(/\s+/g, "").slice(0, 160);
    if (category && value) { const okS = await storeMemory(kv, userId, category, value); console.log(`[LISTEN] stored ${category}=${value} ok=${okS}`); }
  }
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

    const userId = typeof body.userId === "string" && body.userId.trim()
      ? body.userId.trim().toLowerCase()
      : "sammy";

    // ── Listener-Modus: Sammys Nachrichten still mitlesen und Fakten speichern ──
    // Antwortet sofort, die KI arbeitet im Hintergrund (ctx.waitUntil) und blockiert keine Riddle-Antworten.
    if (body.mode === "listen") {
      ctx.waitUntil(listenAndStore(env, userId, question).catch(e => console.error(`[LISTEN] ${e}`)));
      return json({ ok: true }, 200);
    }

    let suffix = "";
    const match = question.match(/\s*\+(\d+)\s*$/);
    if (match) {
      suffix = match[1];
      question = question.slice(0, match.index).trim();
    }

    const kv = env.TEMP_MEMORY || null;
    const slots = getGeminiSlots(env);
    let intent = null;

    if (slots.length && kv && looksLikeStatement(question)) {
      for (const slot of orderedSlots(slots)) {
        try {
          intent = await detectMemoryIntent(question, slot.key, slot.label);
          if (intent) break;
        } catch (e) {
          console.error(`[MEMORY] detect failed: ${e}`);
        }
      }

      if (intent?.action === "store") {
        const facts = Array.isArray(intent.facts)
          ? intent.facts
          : [{ category: intent.category, value: intent.value }];

        const stored = [];
        for (const fact of facts) {
          if (!fact?.category || !fact?.value) continue;
          const category = String(fact.category).toLowerCase().replace(/[^a-z0-9_]/g, "");
          const value = String(fact.value).toUpperCase().replace(/\s+/g, "").slice(0, 160);
          if (!category || !value) continue;
          if (await storeMemory(kv, userId, category, value)) stored.push({ category, value });
        }

        if (stored.length) {
          const storedAnswer = stored.map(x => x.value).join(" ");
          return json({
            answer: storedAnswer,
            answers: [storedAnswer],
            provider: "temporary-memory-stored"
          }, 200);
        }
      }
    }

    const memories = await getAllMemories(kv, userId);
    const memoryFacts = buildMemoryFacts(memories);

    if (memories.length && intent?.action === "query") {
      const requested = memories.find(m =>
        !intent.category || m.category === String(intent.category).toLowerCase()
      );
      if (requested) return replyAnswers([requested.value], suffix, "temporary-memory");
    }

    const dbAnswer = await exactLookup(question);
    if (dbAnswer) return replyAnswers([dbAnswer], suffix, "database");

    const fuzzyAnswer = await fuzzyLookup(question);
    if (fuzzyAnswer) return replyAnswers([fuzzyAnswer], suffix, "database-fuzzy");

    try {
      const result = await askAI(question, env, memoryFacts, memories.map(m => m.value));
      return replyAnswers(result.answers, suffix, result.provider);
    } catch (err) {
      console.error(`[OTEX] AI failed: ${err}`);
      if (env.GITHUB_TOKEN) ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN));
      if (intent?.action === "query" && memories.length) {
        return replyAnswers([memories[0].value], suffix, "temporary-memory");
      }
      return json({ error: "All providers failed", detail: String(err) }, 502);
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
