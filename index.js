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
You have access to ONLY the following knowledge base.
Use ONLY these sources of truth. Never guess or invent answers.
For each sub-question, output the exact uppercase database value, or UNKNOWN.
Output ONLY valid JSON in the existing format:
{"answers":["ANSWER1","UNKNOWN"]}
MAIN DATABASE:
${dbText}
${memoryFacts ? `LIVE DATABASE:\n${memoryFacts}` : ""}`;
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

For multiple facts, return:
{"action":"store","facts":[{"category":"device","value":"LAPTOP"},{"category":"location","value":"PARENTS"}]}

For questions return {"action":"query","category":"location"}.
For irrelevant messages return {"action":"none"}.

Only store explicit facts. Never guess. Values must be concise uppercase strings.
Ignore greetings, opinions, speculation, generic announcements and riddles.`;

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
  return /\b(i['’]?m|im|i am|i will|gonna|going|heading|headed|on my|on the|at my|at the|at home|at school|at work|in the|in a|just got|visiting|visit|staying|traveling|travelling|watching|playing|using)\b/.test(s);
}

async function detectMemoryIntent(question, apiKey, label) {
  const url = geminiUrl(GEMINI_MODEL_MAIN, apiKey);
  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: MEMORY_SYSTEM_PROMPT }] },
      contents: [{ role: "user", parts: [{ text: question }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 128 },
    }),
  });
  if (!resp.ok) throw new Error(`[MEMORY-DETECT][${label}] HTTP ${resp.status}`);
  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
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

async function askGemini(question, prompt, apiKey, label, model) {
  const url = geminiUrl(model, apiKey);
  const post = level => fetch(url, {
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
  let resp;
  for (const level of [...thinkingLevelsFor(model), null]) {
    resp = await post(level);
    if (resp.status !== 400) break;
  }
  if (!resp.ok) throw new Error(`${label}: HTTP ${resp.status}`);
  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  const parsed = extractJSON(raw);
  if (!parsed || !Array.isArray(parsed.answers) || !parsed.answers.length) {
    throw new Error(`${label}: invalid JSON`);
  }
  const slots = parsed.answers.map(s =>
    (typeof s === "string" ? s.trim().toUpperCase() : "UNKNOWN") || "UNKNOWN"
  );
  const answers = slots.filter(s => s !== "UNKNOWN");
  if (!answers.length) {
    const error = new Error(`${label}: no answer found`);
    error.noAnswer = true;
    throw error;
  }
  return { answer: answers.join(""), provider: label.toLowerCase(), slots };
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

async function askAI(question, env, memoryFacts) {
  const db = await loadDB();
  const prompt = buildPrompt(db.text, memoryFacts);
  const slots = orderedSlots(getGeminiSlots(env));
  let lastError;
  for (const slot of slots) {
    try {
      return await askGemini(question, prompt, slot.key, slot.label, slot.model);
    } catch (e) {
      lastError = e;
      if (/HTTP (429|403)/.test(e.message)) keyCooldown.set(slot.label, Date.now() + KEY_COOLDOWN_MS);
    }
  }
  throw lastError || new Error("No AI provider configured");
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
          const value = String(fact.value).trim().toUpperCase().slice(0, 160);
          if (!category || !value) continue;
          if (await storeMemory(kv, userId, category, value)) stored.push({ category, value });
        }

        if (stored.length) {
          return json({
            answer: stored.map(x => x.value).join(" "),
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
      if (requested) return json({ answer: requested.value + suffix, provider: "temporary-memory" }, 200);
    }

    const dbAnswer = await exactLookup(question);
    if (dbAnswer) return json({ answer: dbAnswer + suffix, provider: "database" }, 200);

    const fuzzyAnswer = await fuzzyLookup(question);
    if (fuzzyAnswer) return json({ answer: fuzzyAnswer + suffix, provider: "database-fuzzy" }, 200);

    try {
      const result = await askAI(question, env, memoryFacts);
      result.answer += suffix;
      return json({ answer: result.answer, provider: result.provider }, 200);
    } catch (err) {
      console.error(`[OTEX] AI failed: ${err}`);
      if (env.GITHUB_TOKEN) ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN));
      if (intent?.action === "query" && memories.length) {
        return json({ answer: memories[0].value + suffix, provider: "temporary-memory" }, 200);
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
