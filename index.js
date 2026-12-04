// OTEX Riddle AI Worker — Cloudflare Worker (ES Module)
// 1 vollständige DB — Gemini 1 (Haupt) + Gemini 2 (Backup) + Unknown Logger
// + Temporärer KI-Speicher (24h, Cloudflare KV: TEMP_MEMORY)

const REPO_BASE = "https://raw.githubusercontent.com/freedrag8-cell/otex-riddle-worker/refs/heads/main";
const DATABASE_URL = `${REPO_BASE}/db.txt`;

// GitHub Unknown Logger Config
const GITHUB_OWNER = "freedrag8-cell";
const GITHUB_REPO = "otex-riddle-worker";
const GITHUB_FILE = "unknown.txt";
const GITHUB_BRANCH = "main";

// ── DB Cache ──────────────────────────────────────────────────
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
- The user question may contain one or more sub-questions chained together (e.g. "what is X what is Y what is Z").
- For EACH sub-question: search the knowledge base for a matching entry.
  - If found → output the value EXACTLY as it appears in the knowledge base (UPPERCASE).
  - If NOT found in this knowledge base → output the string UNKNOWN for that slot.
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

KNOWLEDGE BASE — your ONLY source:
${dbText}`;
}

// ── Temporärer Speicher: Gemini-Prompt für Erkennung ──────────
const MEMORY_SYSTEM_PROMPT = `You are a memory extraction and query assistant.

Your job is to analyze a user message and decide ONE of two things:

1. STORE: The message contains a clear, temporary personal fact (e.g. a destination, location, activity).
2. QUERY: The message is asking about a previously stored temporary fact.
3. NONE: The message is neither.

RULES:
- Only store short, concrete, temporary facts. Good examples:
    "I'm going to the airport." → store AIRPORT
    "I will visit London tomorrow." → store LONDON
    "I'm staying at my friend's house." → store FRIENDS_HOUSE
    "I'm going to school." → store SCHOOL
    "My destination is Paris." → store PARIS
- Do NOT store general questions, greetings, game questions, or anything abstract.
- Do NOT store API keys, passwords, or personal data.
- For STORE: extract the most important short keyword/phrase, uppercase, underscores for spaces.
- For QUERY: only return QUERY if the user is clearly asking about a previously stated temporary location, destination, or activity.
- Good query examples:
    "Where is Sammy going?" → QUERY
    "Where am I going?" → QUERY
    "What's my destination?" → QUERY
    "Where will I be?" → QUERY
- Output ONLY valid JSON. No explanation. No markdown.

OUTPUT FORMAT for STORE:
{"action":"store","category":"destination","value":"AIRPORT"}

OUTPUT FORMAT for QUERY:
{"action":"query","category":"destination"}

OUTPUT FORMAT for neither:
{"action":"none"}`;

// ── Gemini: Speicher-Absicht erkennen ─────────────────────────
async function detectMemoryIntent(question, apiKey, label) {
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: MEMORY_SYSTEM_PROMPT }] },
    contents: [{ role: "user", parts: [{ text: question }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 128 },
  });

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });

  if (!resp.ok) {
    console.error(`[MEMORY-DETECT][${label}] HTTP ${resp.status}`);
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
    const entry = {
      value,
      createdAt: now,
      expiresAt: now + 86400 * 1000, // 24h in ms
    };
    // KV TTL: 86400 Sekunden
    await kv.put(key, JSON.stringify(entry), { expirationTtl: 86400 });
    console.log(`[MEMORY] ✓ Stored "${key}" = "${value}" (expires in 24h)`);
    return true;
  } catch (e) {
    console.error(`[MEMORY] storeMemory error: ${e}`);
    return false;
  }
}

// ── KV: Erinnerung abrufen ────────────────────────────────────
async function getMemory(kv, userId, category) {
  if (!kv) {
    console.warn("[MEMORY] KV binding missing, cannot read.");
    return null;
  }
  try {
    const key = `mem:${userId}:${category}`;
    const raw = await kv.get(key);
    if (!raw) return null;

    const entry = JSON.parse(raw);
    const now = Date.now();

    // Doppelte Ablaufprüfung (zusätzlich zur KV-TTL)
    if (!entry.expiresAt || now > entry.expiresAt) {
      console.log(`[MEMORY] "${key}" expired, deleting.`);
      await kv.delete(key).catch(() => {});
      return null;
    }

    console.log(`[MEMORY] ✓ Hit "${key}" = "${entry.value}"`);
    return entry.value;
  } catch (e) {
    console.error(`[MEMORY] getMemory error: ${e}`);
    return null;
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
async function askGemini(question, prompt, apiKey, label) {
  console.log(`[${label}] Sending request…`);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash-lite:generateContent?key=${apiKey}`;
  const body = JSON.stringify({
    system_instruction: { parts: [{ text: prompt }] },
    contents: [{ role: "user", parts: [{ text: question }] }],
    generationConfig: { temperature: 0, maxOutputTokens: 256 },
  });

  const resp = await fetch(url, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body,
  });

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
    throw new Error(`${label}: no answer found`);
  }

  const answer = finalSlots.join("");
  console.log(`[${label}] ✓ Answer: "${answer}"`);
  return { answer, provider: label.toLowerCase(), slots };
}

// ── AI fragen (Gemini 1 → Gemini 2 als Backup) ───────────────
async function askAI(question, env) {
  const dbEntry = await loadDB();
  const prompt = buildPrompt(dbEntry.text);

  const hasGemini1 = !!env.GEMINI_KEY  && env.GEMINI_KEY.length  > 5;
  const hasGemini2 = !!env.GEMINI_KEY2 && env.GEMINI_KEY2.length > 5;

  if (!hasGemini1 && !hasGemini2) throw new Error("No AI provider configured");

  if (hasGemini1) {
    try {
      return await askGemini(question, prompt, env.GEMINI_KEY, "GEMINI-1");
    } catch (err) {
      console.warn(`[GEMINI-1] Failed: ${err.message} — trying Gemini 2 backup`);
      if (!hasGemini2) throw err;
    }
  }

  return await askGemini(question, prompt, env.GEMINI_KEY2, "GEMINI-2");
}

// ── Verfügbaren Gemini-Key holen (für Memory-Erkennung) ───────
function getAnyGeminiKey(env) {
  if (env.GEMINI_KEY  && env.GEMINI_KEY.length  > 5) return { key: env.GEMINI_KEY,  label: "GEMINI-1" };
  if (env.GEMINI_KEY2 && env.GEMINI_KEY2.length > 5) return { key: env.GEMINI_KEY2, label: "GEMINI-2" };
  return null;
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

    // userId: aus Request oder Default "sammy"
    const userId = (typeof body.userId === "string" && body.userId.trim())
      ? body.userId.trim().toLowerCase()
      : "sammy";

    // +Zahl am Ende erkennen und abspalten (z.B. "+24")
    let suffix = "";
    const suffixMatch = question.match(/\s*\+(\d+)\s*$/);
    if (suffixMatch) {
      suffix = suffixMatch[1];
      question = question.slice(0, suffixMatch.index).trim();
    }

    console.log(`[OTEX] User: "${userId}" | Question: "${question}"${suffix ? ` (suffix: +${suffix})` : ""}`);

    // Wird gesetzt wenn eine Erinnerung gefunden wird → vorne an Antwort anhängen
    let memoryPrefix = "";

    // ── Schritt 0: Temporärer Speicher (vor allem anderen) ────
    const kv = env.TEMP_MEMORY || null;
    if (!kv) {
      console.warn("[MEMORY] TEMP_MEMORY KV binding not found. Memory features disabled.");
    }

    const geminiKeyInfo = getAnyGeminiKey(env);

    if (geminiKeyInfo) {
      let intent = null;
      try {
        intent = await detectMemoryIntent(question, geminiKeyInfo.key, geminiKeyInfo.label);
      } catch (e) {
        console.error(`[MEMORY] Intent detection failed: ${e}`);
      }

      if (intent) {
        // ── STORE: Temporäre Information speichern ──────────
        if (intent.action === "store" && intent.category && intent.value) {
          const stored = await storeMemory(kv, userId, intent.category, String(intent.value).toUpperCase());
          if (stored) {
            console.log(`[OTEX] ✓ Memory stored for "${userId}": ${intent.category} = ${intent.value}`);
            return json({
              answer: String(intent.value).toUpperCase(),
              provider: "temporary-memory-stored"
            }, 200);
          }
          // Falls Speichern fehlschlug → weiter im normalen Ablauf
        }

        // ── QUERY: Erinnerung in Variable merken ───────────
        if (intent.action === "query" && intent.category) {
          const remembered = await getMemory(kv, userId, intent.category);
          if (remembered) {
            console.log(`[OTEX] Memory found for "${userId}": ${intent.category} = ${remembered}`);
            memoryPrefix = remembered;
          } else {
            console.log(`[MEMORY] No valid memory for "${userId}":${intent.category}, continuing normal flow.`);
          }
        }
      }
    }

    // ── Schritt 1: Exakter DB-Lookup ──────────────────────────
    const dbAnswer = await exactLookup(question);
    if (dbAnswer) {
      const combined = memoryPrefix ? memoryPrefix + dbAnswer : dbAnswer;
      console.log(`[OTEX] ✓ Exact DB hit: "${combined}"`);
      return json({
        answer: combined + suffix,
        provider: memoryPrefix ? "temporary-memory+database" : "database"
      }, 200);
    }

    // ── Schritt 2: AI fragen ──────────────────────────────────
    try {
      const result = await askAI(question, env);
      if (memoryPrefix) {
        result.answer = memoryPrefix + result.answer;
        result.provider = "temporary-memory+" + result.provider;
      }
      result.answer = result.answer + suffix;
      console.log(`[OTEX] ✓ Final: "${result.answer}" via ${result.provider}`);
      return json({ answer: result.answer, provider: result.provider }, 200);
    } catch (err) {
      console.error(`[OTEX] All providers failed: ${err}`);

      // ── Unknown Logger ────────────────────────────────────
      if (env.GITHUB_TOKEN) {
        ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN));
      }

      // Falls Memory vorhanden aber AI fehlschlug → Memory allein zurückgeben
      if (memoryPrefix) {
        console.log(`[OTEX] AI failed but memory available, returning memory only.`);
        return json({ answer: memoryPrefix + suffix, provider: "temporary-memory" }, 200);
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
