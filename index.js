// OTEX Riddle AI Worker — Cloudflare Worker (ES Module)
// 1 vollständige DB — Gemini 1 (Haupt) + Gemini 2 (Backup) + Unknown Logger
// + Temporärer KI-Speicher (2h, Cloudflare KV: TEMP_MEMORY)
// Gespeicherte Infos werden als Zusatz-Einträge direkt in den AI-Prompt eingefügt.
// v2: DB-Index (Wort-Abgleich, Typos, Teilfragen) → viele Fragen ohne KI; KI bekommt nur passende DB-Einträge,
//     Antworten werden gegen die DB geprüft + kalibriert; volle DB nur als Eskalation.

const REPO_BASE = "https://raw.githubusercontent.com/freedrag8-cell/otex-riddle-worker/refs/heads/main";
const DATABASE_URL = `${REPO_BASE}/db.txt`;

// GitHub Unknown Logger Config
const GITHUB_OWNER = "freedrag8-cell";
const GITHUB_REPO = "otex-riddle-worker";
const GITHUB_FILE = "unknown.txt";
const GITHUB_BRANCH = "main";

// ── Modelle ───────────────────────────────────────────────────
const GEMINI_MODEL_MAIN   = "gemini-3.5-flash-lite";
const GEMINI_MODEL_BACKUP = "gemini-3.1-flash-lite"; // Gratis-Limit je Modell getrennt (Flash-Lite: ~500 Anfragen/Tag), Flash nur ~20/Tag

// ── Memory TTL ────────────────────────────────────────────────
const MEMORY_TTL_SECONDS = 60 * 60 * 24 * 30;   // 30 Tage
const MEMORY_TTL_MS      = MEMORY_TTL_SECONDS * 1000;

// ── DB Cache ──────────────────────────────────────────────────
const DB_CACHE_MS = 10 * 1000; // DB alle 10 s neu pruefen (Hintergrund, Index wird nur bei geaenderter DB neu gebaut)
let dbCache = null;

async function refreshDB() {
  let text;
  const resp = await fetch(DATABASE_URL);
  if (!resp.ok) throw new Error(`DB fetch failed: ${resp.status}`);
  text = await resp.text();
  // Unveränderte DB → Index nicht neu bauen (spart CPU)
  if (dbCache && dbCache.text === text) { dbCache.loadedAt = Date.now(); return dbCache; }
  dbCache = buildDB(text);
  return dbCache;
}
let dbRefreshing = null;
// Ist die DB nur etwas älter als der Cache, wird sofort die vorhandene Kopie benutzt und im Hintergrund neu geladen (ctx.waitUntil),
// damit keine Anfrage auf das Neuladen warten muss. Ohne Cache (Kaltstart) wird normal gewartet.
// Nur den DB-TEXT cachen (ein String, kaum Speicher). Der Such-Index (buildDB, ~80 MB) wird NUR einmal gebaut - inklusive Live-Zeilen -
// und ersetzt den alten. So liegen nie zwei Datenbanken gleichzeitig im Speicher (sonst Cloudflare-Fehler 1102 "Worker exceeded resource limits").
let baseTextCache = null, baseTextRefreshing = null, baseTextVer = 0, effCache = null;
async function refreshBaseText() {
  const resp = await fetch(DATABASE_URL);
  if (!resp.ok) throw new Error(`DB fetch failed: ${resp.status}`);
  const text = await resp.text();
  if (baseTextCache && baseTextCache.text === text) { baseTextCache.loadedAt = Date.now(); return; }
  baseTextCache = { text, ver: ++baseTextVer, loadedAt: Date.now() };
}
async function loadBaseText(ctx) {
  if (baseTextCache && Date.now() - baseTextCache.loadedAt < DB_CACHE_MS) return baseTextCache;
  if (baseTextCache) {
    if (!baseTextRefreshing) baseTextRefreshing = refreshBaseText().catch(e => console.error(`[DB] refresh failed: ${e}`)).finally(() => { baseTextRefreshing = null; });
    if (ctx && typeof ctx.waitUntil === "function") { ctx.waitUntil(baseTextRefreshing); return baseTextCache; }
    await baseTextRefreshing;
    return baseTextCache;
  }
  if (!baseTextRefreshing) baseTextRefreshing = refreshBaseText().finally(() => { baseTextRefreshing = null; });
  await baseTextRefreshing;
  return baseTextCache;
}
async function loadDB(ctx) {
  if (dbCache && Date.now() - dbCache.loadedAt < DB_CACHE_MS) return dbCache;
  if (dbCache) {
    if (!dbRefreshing) dbRefreshing = refreshDB().catch(e => console.error(`[DB] refresh failed: ${e}`)).finally(() => { dbRefreshing = null; });
    if (ctx && typeof ctx.waitUntil === "function") { ctx.waitUntil(dbRefreshing); return dbCache; }
    await dbRefreshing;
    return dbCache;
  }
  if (!dbRefreshing) dbRefreshing = refreshDB().finally(() => { dbRefreshing = null; });
  await dbRefreshing;
  return dbCache;
}

// ── Spiel-Meldungen: darauf reagiert die KI nicht ─────────────────────────────
// Keine KI-Anfrage, kein Eintrag in unknown.txt, Antwort ist leer ("ignored"). Gilt nie für Fragen mit "?".
// Eigene Muster ohne neues Deployment: Datei ignore.txt im GitHub-Repo (eine Zeile = ein Muster, "*" = beliebiger Text,
// ohne "*" reicht ein Teil des Satzes; "#" am Anfang = Kommentar).
const IGNORE_URL = `${REPO_BASE}/ignore.txt`;
const NOTICE_PATTERNS = [
  /^sammy\s+(added|dropped|gave|spawned|activated|started|ended|stopped|enabled|disabled|restocked|just\s+(added|dropped|spawned|activated|started))\b/i, // "Sammy added 100 stock to …", "Sammy dropped 250 Candy Canes …"
  /\bstock\s+to\b.+\bat\s+the\b/i,                                                                                                           // "… added 500 stock to X at the Candy Cane Shop!"
  /\bin\s+your\s+server\b/i,                                                                                                                 // "… dropped 250 Candy Canes in your server!"
  /^you\s+(locked|unlocked|unwrapped|received|got|found|opened|collected|claimed|bought|purchased|sold|earned|stole|lost|equipped|upgraded|rebirthed|completed|activated)\b/i, // "You locked your base for 240 Seconds!"
  /\b(has|have)\s+been\s+(activated|deactivated|started|ended|stopped|enabled|disabled|spawned|restocked)\b/i,                               // "Bubblegum Machine has been activated!"
  /^(ty|thx|thanks|thank\s+you)(\s*[!.:)]*$|\s+(guys|all|everyone|everybody|so\s+much|a\s+lot|for\s+\w+|sammy)\b)/i,                              // "ty guys for coming to taco tuesday"
  /^sammy\s+(has\s+(turned|started|ended|stopped|activated|added|dropped|enabled|disabled)|is\s+here)\b/i,                                      // "Sammy has turned on Santa's Conveyor for 10 minutes", "Sammy is here, and he wants tacos!"
  /^you\s+(need\s+\$|must\s+own\b|delivered\b|have\s+(added|received|claimed|unlocked|already)\b)/i,                                      // "You need $8.9K more to buy this", "You must own the brainrot to fuse it", "You delivered Star Lucky Block …"
  /^your\s+base\s+is\b/i,                                                                                                                  // "Your base is already locked!"
  /^successfully\s+executed\b/i,                                                                                                           // 'Successfully executed "balloon" on …!'
  /^someone\s+is\s+stealing\s+your\b/i,                                                                                                  // "Someone is stealing your Chicleteira Bicicleteira"
  /^the\s+.{1,40}\s+event\s+is\s+here\b/i,                                                                                               // "The Hacker Event is here! You got a free spin!"
  /\bserver\s+(will\s+)?(restarts?|restarting|shuts?\s*down|shutting\s+down)\b/i,                                                                    // "This server restarts in 60 seconds" (zaehlt runter: 60, 59, 58 …)
  /^see\s+(you|ya)\s+(all|guys|everyone|everybody|tomorrow|later|soon|next|then)\b/i,                                                         // "see you all tomorrow …"
];
let ignoreCache = { at: 0, rules: [] };
function ignoreRule(line) {
  const t = line.trim();
  if (!t || t.startsWith("#")) return null;
  const esc = t.replace(/[.+^${}()|[\]\\?]/g, "\\$&").replace(/\*/g, ".*");
  try { return new RegExp(t.includes("*") ? `^${esc}$` : esc, "i"); } catch { return null; }
}
async function loadIgnoreRules(ctx) {
  if (Date.now() - ignoreCache.at < DB_CACHE_MS) return ignoreCache.rules;
  const refresh = async () => {
    try {
      const r = await fetch(IGNORE_URL);
      ignoreCache = { at: Date.now(), rules: r.ok ? (await r.text()).split("\n").map(ignoreRule).filter(Boolean) : [] };
    } catch { ignoreCache.at = Date.now(); }
  };
  if (ignoreCache.at && ctx && typeof ctx.waitUntil === "function") { ctx.waitUntil(refresh()); ignoreCache.at = Date.now(); return ignoreCache.rules; }
  await refresh();
  return ignoreCache.rules;
}
// Breitere System-Phrasen (Ansagen des Spiels / von Sammy, keine Fragen). Gelten nicht, wenn der Satz wie eine Frage anfaengt.
const QUESTION_START = /^(what|whats|which|who|whom|whose|when|where|why|how|name|tell|give|is|are|does|do|did|can|could|will|would|should)\b/i;
const SYSTEM_PATTERNS = [
  /\b(activated|deactivated)\b/i,                                                                   // "Bubblegum Machine activated!", "2x Luck has been activated"
  /\b(locked|unlocked)\s+(your|his|her|the)\s+base\b/i,                                            // "You locked your base for 240 seconds!"
  /\bsammy\s+(spawned|spawns|summoned)\s+(his|her|the|a|an)\b/i,                                    // "Sammy spawned his base"
  /\b(in|for)\s+\d+\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hrs?|hours?)\b/i,                  // "RELEASES IN 30 SECONDS", "for 240 seconds", "leaving in 10 seconds"
  /\b(has|have)\s+(appeared|arrived|spawned|started|ended|begun|left|returned)\b/i,                   // "The Backrooms have appeared in the cave!"
  /^move\s+(closer|away|back)\b/i,                                                                    // "Move closer to the ice fishing hole!"
  /\b(fuse|machine|event|conveyor|shop|cave|map|update)\s+is\s+(on|off|here|open|closed|active|now|live)\b/i, // "AUTO SKIP FUSE IS ON", "the new secret fuse is here"
  /\bis\s+on\s+(too|now|again)\b/i,                                                                  // "ice fishing is on too btw"
  /\b(restocked|restocking)\b/i,
];

async function isGameNotice(text, ctx) {
  const t = String(text || "").trim();
  if (!t || t.includes("?")) return false;
  if (NOTICE_PATTERNS.some(re => re.test(t))) return true;
  if (t.length <= 110 && !QUESTION_START.test(t) && SYSTEM_PATTERNS.some(re => re.test(t))) return true;
  const rules = await loadIgnoreRules(ctx);
  return rules.some(re => re.test(t));
}

// ── Semantik: Tokens, Stopwörter, Stemming ───────────────────
const STOPWORDS = new Set(["what","which","is","are","was","were","the","a","an","of","in","on","at","to","for","did","does","do","this","that","it","its","and","please","pls","tell","whats"]);
const TOKEN_ALIAS = { whos: ["who"], wheres: ["where"], hows: ["how"], im: ["i", "am"] };

function stemTok(w) {
  if (/\d/.test(w)) return w;
  if (w.length > 4) {
    if (w.endsWith("ing") && w.length > 5) w = w.slice(0, -3);
    else if (w.endsWith("ed")) w = w.slice(0, -2);
    else if (w.endsWith("ies")) w = w.slice(0, -3) + "y";
    else if (w.endsWith("es") && w.length > 5) w = w.slice(0, -2);
    else if (w.endsWith("s") && !w.endsWith("ss")) w = w.slice(0, -1);
  }
  if (w.length > 3 && w.endsWith("e")) w = w.slice(0, -1);
  return w;
}

// "Release month of Orchidox" → ["releas","month","orchidox"] (Stopwörter weg, gestemmt, eindeutig)
function tokenize(s) {
  const out = [];
  // "exist count" und "exist" meinen dasselbe (Exist-Zahlen): beides wird zu "exist"
  for (const raw of normalizeQ(s).replace(/\bexists? counts?\b/g, "exist").replace(/\bexists? (?:from|of|for)\b/g, "exist").replace(/\bout of\b/g, "from").split(" ")) {
    if (!raw) continue;
    for (const w of (TOKEN_ALIAS[raw] || [raw])) {
      if (STOPWORDS.has(w)) continue;
      const t = stemTok(w);
      if (t && !out.includes(t)) out.push(t);
    }
  }
  return out;
}

const compactVal = v => String(v).toUpperCase().replace(/[\s_\-,$]/g, "");
const compactQ = s => normalizeQ(s).replace(/\s/g, "");

function buildDB(text) {
  const map = new Map();        // key → letzter Wert (wie bisher)
  const multi = new Map();      // key → alle verschiedenen Werte (neuester zuletzt)
  const entries = [];
  const seen = new Set();
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim().toLowerCase();
    const val = line.slice(eq + 1).trim().toUpperCase();
    if (!key || !val) continue;
    map.set(key, val);
    let arr = multi.get(key);
    if (!arr) multi.set(key, arr = []);
    const at = arr.indexOf(val);
    if (at !== -1) arr.splice(at, 1);
    arr.push(val);
    const sig = key + "\u0000" + val;
    if (seen.has(sig)) continue;
    seen.add(sig);
    const nkey = normalizeQ(key);
    entries.push({ key, val, nkey, line: `${key} = ${val}`, toks: tokenize(key), kW: 0 });
  }
  const df = new Map(), index = new Map();
  const byNKey = new Map(), bySKey = new Map(), byCKey = new Map(), valueSet = new Map();
  const push = (m, k, i) => { let a = m.get(k); if (!a) m.set(k, a = []); a.push(i); };
  entries.forEach((e, i) => {
    e.tset = new Set(e.toks);
    for (const t of e.tset) { df.set(t, (df.get(t) || 0) + 1); push(index, t, i); }
    push(byNKey, e.nkey, i);
    if (e.toks.length) push(bySKey, e.toks.slice().sort().join(" "), i);
    push(byCKey, compactQ(e.key), i);
    valueSet.set(compactVal(e.val), e.val);
  });
  const n = entries.length || 1;
  for (const e of entries) for (const t of e.tset) e.kW += Math.log(1 + n / df.get(t));
  return { text, map, multi, entries, df, index, byNKey, bySKey, byCKey, valueSet, vocab: [...df.keys()], n, loadedAt: Date.now() };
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

// ── Teilfragen ────────────────────────────────────────────────
function splitParts(q) {
  let s = String(q).trim();
  const marks = s.match(/(?:^|\s)\d{1,2}[.)]\s+/g);
  if (marks && marks.length >= 2) s = s.replace(/(?:^|\s)\d{1,2}[.)]\s+/g, "\n");
  // "100 + 100" / "5 plus 5" zwischen Zahlen ist Rechnen, kein Trenner
  // Nur wenn die Zahl links wirklich ein Rechen-Anfang ist (Satzanfang, "what is", Operator), nicht bei "update 78 plus 62" / "1 of 1 plus 4".
  const LEAD = String.raw`(?<=(?:^|\b(?:is|are|whats|calculate|solve|compute|calc|equals?|plus|minus|times|over|by)\s+|[(+\-*/^x×÷]\s*))`;
  s = s.replace(new RegExp(LEAD + String.raw`(\d+(?:\.\d+)?)\s*\+\s*(?=\d)`, "gi"), "$1\u0001")
       .replace(new RegExp(LEAD + String.raw`(\d+(?:\.\d+)?)\s+plus\s+(?=\d)`, "gi"), "$1\u0002");
  const parts = s.split(/[?\n;|]+|(?<!\b(?:st|dr|mr|mrs|ms|vs|jr|sr|no))\.\s+(?=\S)|\s+and then\s+|\s+and\s+(?=(?:what|which|who|whom|whose|how|where|when)\b|(?:the\s+)?(?:total\s+)?exists?\b)|\s+plus\s+|\s+\+\s+|\s*(?:->|→|=>)\s*/i)
    .map(x => x.replace(/\u0001/g, "+").replace(/\u0002/g, " plus ").trim()).filter(x => x.length >= 2 || /^\d$/.test(x));
  return parts.length ? parts : [s];
}
// Spätere Teilfrage bezieht sich auf eine frühere ("it", "that brainrot", "its owner") → braucht echtes Schlussfolgern
const REF_RE = /\b(it|its|that|this|those|these|he|she|they|them|their|previous|above|former|latter|same|answer)\b/i;
function needsChaining(parts) {
  return parts.length > 1 && parts.slice(1).some(p => REF_RE.test(p));
}

// ── Typo-Korrektur auf Wort-Ebene (nur gegen Wörter der DB) ───
function correctToken(db, t) {
  if (db.df.has(t) || t.length < 5 || /\d/.test(t)) return t;
  if (!db.corr) db.corr = new Map();
  if (db.corr.has(t)) return db.corr.get(t);
  const r = correctTokenRaw(db, t);
  db.corr.set(t, r);
  return r;
}
function correctTokenRaw(db, t) {
  const maxD = t.length >= 8 ? 2 : 1;
  let best = null, bd = maxD + 1, bdf = 0;
  for (const v of db.vocab) {
    if (Math.abs(v.length - t.length) > maxD) continue;
    const d = levenshtein(t, v, maxD);
    const f = db.df.get(v);
    if (d < bd || (d === bd && f > bdf)) { best = v; bd = d; bdf = f; }
  }
  return best && bd <= maxD ? best : t;
}
function queryTokens(db, text) {
  const out = [];
  let fixed = false;
  for (const t of tokenize(text)) {
    const c = correctToken(db, t);
    if (c !== t) fixed = true;
    if (!out.includes(c)) out.push(c);
  }
  return { toks: out, fixed };
}

// ── Eine Frage deterministisch lösen (kein API-Aufruf) ────────
// Reihenfolge: Live-Memory → exakt → normalisiert → ohne Leerzeichen → gleiche Wörter (Reihenfolge/Füllwörter egal, Typos ok) → Levenshtein
// Rückgabe: { answers:[…], via, conf } oder null (unbekannt oder mehrdeutig)
// ── Taschenrechner: "what is 100+10", "5 times 6", "(2+3)*4" … (nur reine Rechenaufgaben, kein eval) ──
function calcExpr(text) {
  let t = String(text).toLowerCase().trim();
  t = t.replace(/^(?:hey\s+)?(?:what(?:'s|s| is| are)?|how much is|how much are|calculate|compute|solve|calc|whats)\s+/, "");
  t = t.replace(/[\s=?!.]+$/, "").trim();
  if (!t || /\b\d{1,4}-\d{1,2}-\d{1,4}\b/.test(t)) return null;
  t = t.replace(/(\d),(?=\d{3}\b)/g, "$1")
       .replace(/\bto the power of\b|\bpower\b/g, "^")
       .replace(/\bmultiplied by\b|\btimes\b|×/g, "*")
       .replace(/\bdivided by\b|\bover\b|÷/g, "/")
       .replace(/\bplus\b/g, "+").replace(/\bminus\b/g, "-")
       .replace(/(\d)\s*x\s*(?=[\d(])/g, "$1*");
  if (/[^\d\s+\-*/^().]/.test(t)) return null;
  if (!/\d\s*[+\-*/^]\s*[\d(]|\)\s*[+\-*/^]/.test(t) && !/[+\-*/^]\s*\(/.test(t)) return null;
  const tok = t.match(/\d+(?:\.\d+)?|[+\-*/^()]/g);
  if (!tok || tok.join("").length < t.replace(/\s/g, "").length) return null;
  let i = 0;
  const peek = () => tok[i];
  const prim = () => {
    const x = tok[i++];
    if (x === undefined) throw 0;
    if (x === "(") { const v = add(); if (tok[i++] !== ")") throw 0; return v; }
    if (x === "-") return -pow();
    if (x === "+") return pow();
    const n = Number(x); if (!Number.isFinite(n)) throw 0; return n;
  };
  const pow = () => { const b = prim(); if (peek() === "^") { i++; return Math.pow(b, pow()); } return b; };
  const mul = () => { let v = pow(); while (peek() === "*" || peek() === "/") { const o = tok[i++]; const r = pow(); if (o === "/") { if (r === 0) throw 0; v /= r; } else v *= r; } return v; };
  const add = () => { let v = mul(); while (peek() === "+" || peek() === "-") { const o = tok[i++]; const r = mul(); v = o === "+" ? v + r : v - r; } return v; };
  let v;
  try { v = add(); if (i !== tok.length) return null; } catch { return null; }
  if (!Number.isFinite(v) || Math.abs(v) > 1e15) return null;
  if (Number.isInteger(v)) return [String(v)];
  const f = n => String(Number(v.toFixed(n)));
  return [...new Set([f(2), f(4), f(1)])];
}

// ── Exist-Rechnungen aus den Exist-Zeilen der DB ("gold and diamond exist from kitsune", "most exist brainrot", …) ──
const EXIST_MUTS = ["base", "gold", "diamond", "rainbow", "hacker", "eclipse", "crystal", "phantom", "cyber", "divine", "cursed", "radioactive", "yin yang", "galaxy", "lava", "candy", "bloodrot"];
const MUT_WORDS = [["yin yang", "yin yang"], ["ying yang", "yin yang"], ["yinyang", "yin yang"], ["normal", "base"], ...EXIST_MUTS.map(m => [m, m])];
function existTable(db) {
  if (db.exist) return db.exist;
  const names = new Map();                    // name → { total, base, gold, … }
  const re = new RegExp(`^(.+) (total|${EXIST_MUTS.join("|")}) exist$`);
  for (const [key, val] of db.map) {
    if (key.startsWith("how many") || !/^\d+$/.test(val)) continue;
    const m = key.match(re);
    if (!m) continue;
    let row = names.get(m[1]);
    if (!row) names.set(m[1], row = {});
    row[m[2]] = Number(val);
  }
  for (const [n, row] of names) if (row.total === undefined) names.delete(n);
  return (db.exist = { names, sorted: [...names.keys()].sort((a, b) => b.length - a.length) });
}
const ansName = n => n.toUpperCase().replace(/[^A-Z0-9]/g, "");
function existExtra(db, text) {
  let t0 = normalizeQ(text);
  if (!/\bexists?\b/.test(t0)) return null;
  if (/[?\n;|]|\band then\b/i.test(text) || (t0.match(/\bexists?\b/g) || []).length > 1) return null;   // zusammengesetzte Frage → erst zerlegen
  const ex = existTable(db);
  if (!ex.names.size) return null;
  // Tippfehler im Brainrot-Namen ("tacorita biceclta"): Wörter, die in der DB sonst nicht vorkommen, an Namenswörter angleichen
  const mutOnlyName = n => n.split(" ").every(w => w === "and" || MUT_WORDS.some(([x]) => x.split(" ").includes(w)));
  if (!ex.sorted.some(n => !mutOnlyName(n) && ` ${t0} `.includes(` ${n} `))) {
    if (!ex.words) ex.words = [...new Set(ex.sorted.flatMap(n => n.split(" ")))].filter(w => w.length >= 5);
    const FIXOK = new Set(["exist", "exists"]);
    t0 = t0.split(" ").map(w => {
      if (w.length < 5 || /\d/.test(w) || FIXOK.has(w) || db.df.has(w) || ex.words.includes(w) || MUT_WORDS.some(([x]) => x === w)) return w;
      const max = w.length >= 8 ? 2 : 1;
      let best = null, bd = max + 1;
      for (const v of ex.words) {
        if (Math.abs(v.length - w.length) > max) continue;
        const d = levenshtein(w, v, max);
        if (d < bd) { bd = d; best = v; }
      }
      return best && bd <= max ? best : w;
    }).join(" ");
  }
  // Brainrot-Name (längster Treffer) herausnehmen, bevor Mutationswörter gesucht werden
  let t = ` ${t0} `, name = null;
  const found = [];
  for (const n of ex.sorted) {
    const at = t.indexOf(` ${n} `);
    if (at !== -1) { found.push(n); t = t.slice(0, at) + " " + t.slice(at + n.length + 1); }
  }
  // Namen, die nur aus Mutationswörtern bestehen ("gold and diamond"), zählen nur, wenn kein anderer Name da ist – und sind dann mehrdeutig
  const mutOnly = n => n.split(" ").every(w => w === "and" || MUT_WORDS.some(([x]) => x.split(" ").includes(w)));
  const real = found.filter(n => !mutOnly(n));
  if (!real.length && found.length) return null;
  if (real.length > 1) return null;
  name = real[0] || null;
  t = ` ${t0} `;
  if (name) t = t.replace(` ${name} `, " ");
  const mfound = [];
  let rest = t;
  for (const [w, m] of MUT_WORDS) {
    const re = new RegExp(`\\b${w}\\b`, "g");
    const at = rest.search(re);
    if (at !== -1) { if (!mfound.some(f => f[1] === m)) mfound.push([at, m]); rest = rest.replace(re, x => " ".repeat(x.length)); }
  }
  const muts = mfound.sort((x, y) => x[0] - y[0]).map(f => f[1]);   // in der Reihenfolge der Frage
  const has = re => re.test(t0);
  // Bleibt ein fremdes Wort übrig (z.B. "best dlc brainrot plus …"), ist es eine zusammengesetzte Frage → Teilfragen einzeln lösen
  const FILLER = new Set("what which who how many much is are the a an of from for in on to with has have does do did there total overall game exist exists count counts brainrot brainrots most least highest lowest fewest largest biggest smallest common commonest rarest rare max min maximum minimum mutated mutation mutations and plus all across tell me please pls amount number whats whos name give".split(" "));
  const leftover = rest.trim().split(/\s+/).filter(w => w && !FILLER.has(w));
  if (leftover.length) return null;
  if (name) {
    const row = ex.names.get(name);
    // Summe mehrerer Mutationen: "gold and diamond exist from kitsune"
    if (muts.length >= 2 && has(/\b(and|plus|with|\+)\b|&/) && muts.every(m => row[m] !== undefined)) {
      // "gold and diamond exists" = die Zahlen hintereinander (6 und 2 → 62); als Ersatz die Summe (8). Bei "plus/with/+" zuerst die Summe.
      const cat = muts.map(m => row[m]).join(""), sum = String(muts.reduce((a, m) => a + row[m], 0));
      const sumFirst = has(/\bplus\b|\bwith\b|\+/) && !has(/\band\b/);
      return [...new Set(sumFirst ? [sum, cat] : [cat, sum])];
    }
    // alles außer Base: "mutated exist of kitsune"
    if (has(/\bmutated\b|\bmutations?\b/) && !muts.length && row.base !== undefined) return [String(row.total - row.base)];
    return null;
  }
  // Ranglisten ohne Brainrot-Namen
  const hi = has(/\b(most|highest|largest|biggest|max|maximum|commonest|common)\b/), lo = has(/\b(least|lowest|fewest|smallest|rarest|min|minimum|rare)\b/);
  if ((hi || lo) && has(/\bbrainrots?\b/) && muts.length <= 1) {
    const m = muts[0] || "total";
    const list = [...ex.names].filter(([, r]) => r[m] !== undefined && (hi || r[m] > 0));
    if (!list.length) return null;
    const best = list.reduce((a, [, r]) => (hi ? Math.max(a, r[m]) : Math.min(a, r[m])), hi ? -1 : Infinity);
    const winners = list.filter(([, r]) => r[m] === best).map(([n]) => ansName(n));
    return winners.length <= 3 ? winners : null;
  }
  // Summe über alle Brainrots: "how many gold exist in total"
  if (muts.length === 1 && has(/\b(in total|overall|in the game|in game|all brainrots|across)\b/)) {
    let sum = 0;
    for (const [, r] of ex.names) sum += r[muts[0]] || 0;
    return [String(sum)];
  }
  return null;
}


// ── Rätsel-Helfer: Emoji-Zahlen, Namen entwirren, rückwärts, Fremdsprache ─────────────
function normalizeEmoji(q) {
  return String(q)
    .replace(/([0-9])\uFE0F?\u20E3/g, "$1")
    .replace(/\u{1F51F}/gu, "10")
    .replace(/[\u2460-\u2468]/g, c => String(c.charCodeAt(0) - 0x245F))
    .replace(/\u2469/g, "10")
    .replace(/[\uFF10-\uFF19]/g, c => String(c.charCodeAt(0) - 0xFF10))
    .replace(/\s+/g, " ").trim();
}

const anaKey = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "").split("").sort().join("");
const plainKey = s => String(s).toLowerCase().replace(/[^a-z0-9]/g, "");
function anaIndex(db) {
  if (db.ana) return db.ana;
  const m = new Map();
  const add = ans => {
    const c = plainKey(ans);
    if (c.length < 4 || c.length > 40) return;
    const k = anaKey(c);
    let a = m.get(k);
    if (!a) m.set(k, a = new Map());
    a.set(c, ans);
  };
  for (const n of existTable(db).names.keys()) add(ansName(n));
  for (const v of db.valueSet.values()) if (v.length <= 40) add(v);
  return (db.ana = m);
}

const SCRAMBLE_RE = /\b(unscramble[ds]?|scrambled|jumbled|rearrange[ds]?|re-arrange[ds]?|anagram|mixed up|shuffled|unjumble[ds]?)\b/i;
function unscramble(db, q, bare) {
  const words = q.toLowerCase().replace(SCRAMBLE_RE, " ").split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return null;
  const idx = anaIndex(db);
  const tryWin = (i, n) => {
    const c = words.slice(i, i + n).join("");
    if (c.length < 4) return null;
    const hit = idx.get(anaKey(c));
    if (!hit || hit.has(c)) return null;               // nicht durcheinander = kein Rätsel dieser Art
    return [...hit.values()];
  };
  if (bare) {
    if (words.length > 4) return null;
    const r = tryWin(0, words.length);
    return r && plainKey(words.join("")).length >= 6 ? r : null;
  }
  for (let n = Math.min(4, words.length); n >= 1; n--) {
    for (let i = 0; i + n <= words.length; i++) { const r = tryWin(i, n); if (r) return r; }
  }
  return null;
}

// "unscramble xyz and tell me its price": entwirrten Namen einsetzen und Rest der Frage normal beantworten
const SCRAMBLE_FILLER = new Set(["and", "then", "also", "tell", "me", "please", "give", "its", "it", "his", "her", "their", "that", "this", "now", "so", "after", "that"]);
function scrambleRewrite(db, q) {
  if (!SCRAMBLE_RE.test(q)) return null;
  const words = q.toLowerCase().replace(SCRAMBLE_RE, " ").split(/[^a-z0-9]+/).filter(Boolean);
  if (!words.length) return null;
  const idx = anaIndex(db);
  let win = null;
  outer: for (let n = Math.min(4, words.length); n >= 1; n--) {
    for (let i = 0; i + n <= words.length; i++) {
      const c = words.slice(i, i + n).join("");
      if (c.length < 4) continue;
      const hit = idx.get(anaKey(c));
      if (!hit || hit.has(c)) continue;
      win = { i, n, name: [...hit.values()][0] };
      break outer;
    }
  }
  if (!win) return null;
  const rest = [...words.slice(0, win.i), ...words.slice(win.i + win.n)].filter(w => !SCRAMBLE_FILLER.has(w));
  const meaningful = rest.filter(w => w.length >= 3 && !["the", "name", "word", "what", "which", "who", "brainrot", "letters", "scramble"].includes(w));
  if (!meaningful.length) return null;                       // nur "unscramble X": normale Loesung
  const name = win.name.toLowerCase();
  return [...rest.slice(0, win.i), name, ...rest.slice(win.i)].join(" ");
}

const REVERSE_RE = /\b(backwards?|reversed?|in reverse|reverse order|back to front|from right to left|mirrored)\b/i;
const revText = s => String(s).toUpperCase().replace(/[^A-Z0-9]/g, "").split("").reverse().join("");
async function reverseSolve(db, q, memIdx) {
  if (!REVERSE_RE.test(q)) return null;
  const quoted = q.match(/["“”'‘’]([^"“”'‘’]{2,40})["“”'‘’]/);
  if (quoted && revText(quoted[1])) return { answers: [revText(quoted[1])], via: "reverse", conf: 90 };
  let rest = q.replace(REVERSE_RE, " ").replace(/[?!.]+/g, " ").replace(/\s+/g, " ").trim();
  const variants = [rest, rest.replace(/^(please\s+)?(spell|say|write|type|read|tell me|give me)\s+/i, "").replace(/\s+(please|answer|the answer)$/i, "").trim()];
  for (const v of variants) {
    if (!v) continue;
    const r = await resolvePart(db, v, memIdx, true) || await resolvePart(db, v, memIdx);
    if (r && r.answers && r.answers.length) {
      const out = r.answers.map(revText).filter(Boolean);
      if (out.length) return { answers: out, via: "reverse", conf: Math.min(90, r.conf || 90) };
    }
  }
  const w = variants[1].replace(/^(the\s+)?(word|name|text|letters?)\s+/i, "").trim();
  if (/^[a-z0-9]{3,40}$/i.test(w)) return { answers: [revText(w)], via: "reverse", conf: 85 };
  return null;
}
// Frage selbst rückwärts geschrieben ("?sdrawkcab ...") oder Wortreihenfolge gedreht
async function reversedQuestion(db, q, memIdx) {
  const cands = [q.split("").reverse().join(""), q.split(/\s+/).reverse().join(" ")];
  for (const c of cands) {
    if (c === q) continue;
    const r = await resolvePart(db, c, memIdx, true);
    if (r && /^database/.test(r.via) && (r.conf || 0) >= 92) return { answers: r.answers, via: "reversed-question", conf: 85 };
  }
  return null;
}

const FOREIGN_WORDS = new Set(("cual cuál cuales cuáles cuanto cuánto cuantos cuántos cuanta cuántas cuantas quien quién quienes quiénes que qué donde dónde cuando cuándo " +
  "como cómo es son el la los las una del tiene tienen cuesta cuestan precio nombre dueño juego más menos ganancia ingreso ingresos rareza dime dinos hay existen existe " +
  "quanto quantos quantas qual quais quem onde quando é são têm tem custa custam preço nome dono jogo mais menos ganho renda raridade diga existem").split(" "));
function looksForeign(q) {
  const toks = q.toLowerCase().replace(/[^\p{L}\s]/gu, " ").split(/\s+/).filter(Boolean);
  if (toks.length < 2) return false;
  let hits = 0;
  for (const t of toks) if (FOREIGN_WORDS.has(t)) hits++;
  const accents = /[¿¡ñãõçáéíóúâêô]/i.test(q);
  return hits >= 2 || (hits >= 1 && accents && hits / toks.length >= 0.2);
}
const TRANSLATE_PROMPT = `Translate the user's message into plain English. The message is a riddle or question about the Roblox game "Steal a Brainrot" and may be in Spanish or Portuguese, with slang or typos.
Keep brainrot names, player names and numbers unchanged. Turn emoji into the words they stand for when they carry meaning. Output ONLY the English text, nothing else.`;
async function translateToEnglish(question, slots) {
  for (const slot of orderedSlots(slots)) {
    try {
      const resp = await fetch(geminiUrl(GEMINI_MODEL_MAIN, slot.key), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          system_instruction: { parts: [{ text: TRANSLATE_PROMPT }] },
          contents: [{ role: "user", parts: [{ text: question }] }],
          generationConfig: { temperature: 0, maxOutputTokens: 200 },
        }),
      });
      if (!resp.ok) continue;
      const data = await resp.json();
      const out = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("").trim().replace(/^["“]|["”]$/g, "");
      console.log(`[TRANSLATE] "${question.slice(0, 60)}" -> "${out.slice(0, 80)}"`);
      if (out && out.length < 400) return out;
    } catch (e) { console.error(`[TRANSLATE] ${e}`); }
  }
  return null;
}

async function resolvePart(db, text, memIdx, cheap) {
  const q = text.toLowerCase().trim();
  const nq = normalizeQ(text);
  if (!nq) return null;
  const { toks, fixed } = queryTokens(db, text);
  const skey = toks.slice().sort().join(" ");

  if (memIdx) {
    const m = memIdx.byN.get(nq) || (toks.length >= 2 ? memIdx.byS.get(skey) : null);
    if (m) return { answers: [m], via: "temporary-memory", conf: 100 };
  }
  if (db.multi.has(q)) return { answers: db.multi.get(q).slice().reverse(), via: "database", conf: 100 };
  if (!cheap) {
    if (REVERSE_RE.test(text)) { const rv = await reverseSolve(db, text, memIdx); if (rv) return rv; }
    if (SCRAMBLE_RE.test(text)) { const un = unscramble(db, text, false); if (un) return { answers: un, via: "unscramble", conf: 92 }; }
  }
  const calc = calcExpr(text);
  if (calc) return { answers: calc, via: "calculator", conf: 100 };
  const exc = existExtra(db, text);
  if (exc) return { answers: exc, via: "calculator", conf: 95 };

  const valsOf = idxs => {
    const nkeys = new Set(idxs.map(i => db.entries[i].nkey));
    const vals = [...new Set(idxs.map(i => db.entries[i].val))];
    return { nkeys, vals };
  };
  const pick = (idxs, via, conf) => {
    const { nkeys, vals } = valsOf(idxs);
    if (vals.length > 1 && nkeys.size > 1) return null;           // verschiedene Fragen, verschiedene Antworten → mehrdeutig
    const answers = vals.length > 1
      ? (db.multi.get(db.entries[idxs[0]].key) || vals).slice().reverse()
      : vals;
    return { answers, via, conf };
  };
  let hit = db.byNKey.get(nq);
  if (hit) return pick(hit, "database-fuzzy", 97);
  hit = db.byCKey.get(compactQ(text));
  if (hit) return pick(hit, "database-fuzzy", 95);
  if (toks.length >= 2) {
    hit = db.bySKey.get(skey);
    if (hit) { const r = pick(hit, "database-fuzzy", fixed ? 84 : 92); if (r) return r; }
  }
  // alter Levenshtein-Abgleich über die ganze Frage (nur bei längeren Fragen)
  if (cheap) return null;
  const fz = fuzzyScan(db, nq, toks);
  if (fz) return { answers: [fz], via: "database-fuzzy", conf: 80 };
  const bare = unscramble(db, text, true);
  if (bare) return { answers: bare, via: "unscramble", conf: 85 };
  return await reversedQuestion(db, text, memIdx);
}

// Zusatzantworten wie früher die KI ("echter Name vs. Username"): andere DB-Antworten, die zur Frage passen.
// 1) Alias-Verwandte: Antwort enthält die Hauptantwort oder steckt darin (SAMMY ↔ SPYDERSAMMY, AUGUST ↔ AUGUST2026).
// 2) Nur bei nicht-exakten Treffern: die nächstbesten anderen Antworten (Frage + Eintrag müssen zu je ≥ 50 % übereinstimmen).
// Memory-Antworten bleiben bei einer Antwort.
const ALT_MIN = 0.5;
const ALT_MAX = 2;
const ALIAS_MAX_LEN = 24;   // lange Listen-Antworten (ARCABROS…PINEAPLINO) sind keine Aliase
// Alias = eine Antwort steckt in der anderen UND beide sind ähnlich lang (höchstens 2,5×): SAMMY/SPYDERSAMMY, AUGUST/AUGUST2026
function isAlias(a, b) {
  const [s, l] = a.length <= b.length ? [a, b] : [b, a];
  return l.length <= s.length * 2.5 && l.includes(s) && !/[;,]/.test(a + b);
}
function withAlts(db, text, r) {
  if (!r || r.via === "temporary-memory" || r.via === "calculator" || /\bexists?\b/i.test(text)) return r;
  const exact = r.via === "database";
  const { toks } = queryTokens(db, text);
  const have = new Set(r.answers);
  const prim = r.answers.filter(a => a.length >= 4);
  const alias = [], other = [];
  for (const x of scoreTokens(db, toks, 80)) {
    if (x.cq < ALT_MIN) continue;
    const v = db.entries[x.i].val;
    if (have.has(v)) continue;
    if (v.length >= 4 && v.length <= ALIAS_MAX_LEN && prim.some(p => isAlias(v, p))) { alias.push(v); have.add(v); }
    else if (!exact && x.ck >= ALT_MIN) { other.push(v); have.add(v); }
  }
  const extra = [...alias.slice(0, ALT_MAX), ...other].slice(0, ALT_MAX);
  return extra.length ? { ...r, answers: [...r.answers, ...extra] } : r;
}

// Eine Teilfrage aus mehreren bekannten DB-Stücken zusammensetzen ("my name" + "reskin of festivora").
// Jedes Stück muss mindestens 2 Wörter lang und einzeln sicher in der DB sein; alle Wörter müssen abgedeckt sein.
async function segmentPart(db, text, memIdx) {
  const words = text.trim().split(/\s+/);
  if (words.length < 4 || words.length > 14) return null;
  const memo = new Map();
  const chunk = async (i, j) => {
    const k = i + "-" + j;
    if (!memo.has(k)) {
      const r = await resolvePart(db, words.slice(i, j).join(" "), memIdx, true);
      memo.set(k, r && r.answers.length ? r : null);
    }
    return memo.get(k);
  };
  const best = new Array(words.length + 1).fill(undefined);
  best[words.length] = [];
  for (let i = words.length - 2; i >= 0; i--) {
    for (let j = words.length; j >= i + 2; j--) {
      if (best[j] === undefined) continue;
      const r = await chunk(i, j);
      if (!r) continue;
      const cand = [r, ...best[j]];
      if (best[i] === undefined || cand.length < best[i].length) best[i] = cand;
    }
  }
  const segs = best[0];
  if (!segs || segs.length < 2) return null;
  return {
    answers: buildCombos(segs.map(x => ({ live: false, options: x.answers.slice(0, 2).map((a, i) => ({ a, p: i === 0 ? 100 : 30 })) }))),
    via: "database-fuzzy",
    conf: Math.round(Math.min(...segs.map(x => x.conf)) * 0.9),
  };
}

// Levenshtein über die ganze Frage, aber nur wenn sich die WÖRTER nur durch echte Tippfehler unterscheiden.
// Ein anderes echtes Wort (gold ↔ total, 4th ↔ 5th, plants ↔ pants) oder ein zusätzliches/fehlendes Wort zählt NICHT als Tippfehler.
function typoOnly(db, qToks, e) {
  const qSet = new Set(qToks);
  const onlyQ = qToks.filter(t => !e.tset.has(t));
  const onlyE = e.toks.filter(t => !qSet.has(t));
  if (onlyQ.length !== onlyE.length) return false;
  const free = onlyE.slice();
  for (const t of onlyQ) {
    if (db.df.has(t) || /\d/.test(t)) return false;          // echtes Wort bzw. Zahl → kein Tippfehler
    const max = t.length >= 5 ? 2 : 1;
    const at = free.findIndex(u => !/\d/.test(u) && levenshtein(t, u, max) <= max);
    if (at === -1) return false;
    free.splice(at, 1);
  }
  return true;
}

function fuzzyScan(db, q, qToks) {
  const allowFuzzy = q.length >= 8;
  const candidates = [];
  for (const e of db.entries) {
    const maxLen = Math.max(q.length, e.nkey.length);
    const maxDist = allowFuzzy ? Math.floor(maxLen * 0.15) : 0;
    const d = levenshtein(q, e.nkey, maxDist);
    if (d <= maxDist && (d === 0 || typoOnly(db, qToks, e))) candidates.push({ d, val: e.val });
  }
  if (!candidates.length) return null;
  candidates.sort((x, y) => x.d - y.d);
  const best = candidates[0];
  const rival = candidates.find(c => c.val !== best.val);
  if (rival && rival.d - best.d < 1) return null;
  return best.val;
}

// Mehrere Teilfragen: nur wenn JEDE einzeln sicher gelöst ist (und keine sich auf eine andere bezieht)
// "<Vorfrage> total exists from A and B" → Vorfrage + (A total exists) + (B total exists).
// Reihenfolge: zuerst wie gefragt (A vor B), danach umgekehrt (B vor A). Sammy hat beides schon so gewertet (kitsune and polaroidini → 2348).
const LIST_RE = /^(.*?)\s*\b(total\s+exists?|exists?)\s+(?:from|of|for)\s+(.+?)\s*\??$/i;
async function resolveList(db, question, memIdx) {
  const m = String(question).trim().match(LIST_RE);
  if (!m) return null;
  let pre = m[1].trim().replace(/(?:\s+|^)(?:and|both|the|plus|then|of)$/i, "").replace(/(?:\s+|^)(?:and|both|the|plus|then|of)$/i, "").trim();
  const stat = m[2], subj = m[3].trim().split(/\s+/);
  if (subj.length < 3 || subj.length > 14) return null;
  const solve = async t => withAlts(db, t, await resolvePart(db, t, memIdx));
  const slotOf = r => ({ live: false, options: r.answers.slice(0, 2).map((x, i) => ({ a: x, p: i === 0 ? 100 : 30 })) });
  // Teile die Namensliste an "and" / "plus" / "&" / "," so, dass jeder Teil ein bekannter Brainrot ist (Namen mit "and" bleiben ganz)
  const isSep = w => /^(?:and|plus|&|\+)$/i.test(w) || w.endsWith(",");
  const memo = new Map();
  const items = async (a) => {              // a = Startindex im Wortarray; liefert Liste aus {r,end} oder null
    if (memo.has(a)) return memo.get(a);
    let out = null;
    for (let b = subj.length; b > a && !out; b--) {
      let words = subj.slice(a, b).map(w => w.replace(/,$/, ""));
      if (!words.length || words.length > 5) continue;
      const atEnd = b === subj.length;
      if (!atEnd && !isSep(subj[b])) { if (!subj[b - 1].endsWith(",")) continue; }
      const r = await solve(`${words.join(" ")} ${stat}`);
      if (!r) continue;
      if (atEnd) { out = [r]; break; }
      const nextStart = subj[b - 1].endsWith(",") && !isSep(subj[b]) ? b : b + 1;
      const rest = nextStart < subj.length ? await items(nextStart) : null;
      if (rest) out = [r, ...rest];
    }
    memo.set(a, out);
    return out;
  };
  const list = await items(0);
  if (!list || list.length < 2 || list.length > 5) return null;
  let slotsPre = [];
  if (pre.length >= 2) {
    const rp = await solve(pre);
    if (!rp) return null;
    slotsPre = [slotOf(rp)];
  }
  const slots = list.map(slotOf);
  const first = buildCombos([...slotsPre, ...slots]), second = buildCombos([...slotsPre, ...slots.slice().reverse()]);
  const answers = [...new Set([...first, ...second])].slice(0, 4);
  return { answers, via: "database-fuzzy", conf: 90 };
}


// ── Teilfrage "how many exist …" ohne Namen: bezieht sich auf die Antwort der Teilfrage davor ──
const EXIST_MUT = "base|normal|total|gold|diamond|rainbow|bloodrot|candy|lava|galaxy|yin\\s?yang|radioactive|cursed|divine|cyber|phantom|crystal|eclipse|hacker";
const BARE_EXIST_FILLER = new RegExp(`\\b(how|many|much|current|currently|there|are|is|of|the|original|it|that|this|one|ones|exist|exists|existing|in|total|overall|right|now|rn|all|combined|on|server|game|${EXIST_MUT})\\b`, "gi");
function isBareExist(p) {
  const t = String(p || "").toLowerCase();
  if (!/\bexist/.test(t)) return false;
  return t.replace(BARE_EXIST_FILLER, " ").replace(/[^a-z0-9]+/g, "").length === 0;
}
async function existOfAnswer(db, prev, p, memIdx) {
  // Antwort kann Leerzeichen haben ("DRAGON GINGERINI"): fuer den Namen im DB-Schluessel zusammenziehen
  const name = String(prev || "").toLowerCase().replace(/\s+/g, "");
  if (!/^[a-z0-9]{4,}$/.test(name)) return null;
  const m = String(p).toLowerCase().match(new RegExp(`\\b(${EXIST_MUT})\\b`));
  const mut = m ? m[1].replace(/\s/g, "") : "total";
  const r = await resolvePart(db, `how many ${mut === "yinyang" ? "yin yang" : mut} ${name} exist`, memIdx);
  if (!r || !String(r.via).startsWith("database")) return null;
  return { answers: r.answers, via: "database-fuzzy", conf: Math.min(r.conf || 90, 90), chained: true };
}

async function resolveParts(db, question, memIdx) {
  const lst = await resolveList(db, question, memIdx);
  if (lst) return lst;
  const parts = splitParts(question);
  if (parts.length < 2) return null;
  const chain = needsChaining(parts);   // Pronomen wie "that" können Relativsatz sein: nur wenn der Teil exakt in der DB steht, ist er sicher
  const slots = [];
  let conf = 100, via = "database", anyFuzzy = false;
  let prevAns = null;
  for (const p of parts) {
    // reine Zahl als Teilfrage ("... plus 36") = Zahl wird wörtlich angehängt, wie das "+36"-Anhängsel
    // Teilfrage ohne eigenen Namen ("how many exist in total", "how many exist of the original in rainbow") = Exist-Zahl der Antwort davor
    let r = null;
    if (prevAns && isBareExist(p)) {
      r = await existOfAnswer(db, prevAns, p, memIdx);
      if (r && slots.length) slots[slots.length - 1].options = slots[slots.length - 1].options.slice(0, 1);   // Zahl gehört nur zur ersten Antwort davor
    }
    if (!r) r = /^\d{1,9}$/.test(p) ? { answers: [p], via: "database", conf: 90 }
      : withAlts(db, p, (await resolvePart(db, p, memIdx)) || (await resolveList(db, p, memIdx)) || (await segmentPart(db, p, memIdx)));
    if (!r) return null;
    prevAns = r.answers && r.answers.length ? r.answers[0] : null;
    if (chain && REF_RE.test(p) && r.via !== "database" && r.via !== "calculator" && !r.chained) return null;
    conf = Math.min(conf, r.conf);
    if (r.via !== "database") anyFuzzy = true;
    if (r.via === "temporary-memory") via = "temporary-memory";
    slots.push({ live: false, options: r.answers.slice(0, 3).map((a, i) => ({ a, p: i === 0 ? 100 : 30 })) });
  }
  if (anyFuzzy && via === "database") via = "database-fuzzy";
  return { answers: buildCombos(slots), via, conf };
}

// ── Retrieval: nur die passenden DB-Einträge in den Prompt ────
const POSTING_MAX = 1500;     // Wörter, die in mehr Einträgen vorkommen, zählen nur als Zusatz
const STRONG_CK   = 0.6;      // so viel vom Eintrags-Schlüssel muss von der Frage abgedeckt sein
const SUBSET_CAP  = 220;      // höchstens so viele Einträge im Prompt

function idfOf(db, t) {
  const f = db.df.get(t);
  return Math.log(1 + db.n / (f || 1));
}

function scoreTokens(db, toks, limit) {
  if (!toks.length) return [];
  let qW = 0;
  const common = [], acc = new Map();
  for (const t of toks) {
    const w = idfOf(db, t);
    qW += w;
    const post = db.index.get(t);
    if (!post) continue;
    if (post.length > POSTING_MAX) { common.push([t, w]); continue; }
    for (const i of post) acc.set(i, (acc.get(i) || 0) + w);
  }
  const out = [];
  for (const [i, s0] of acc) {
    const e = db.entries[i];
    let shared = s0;
    for (const [t, w] of common) if (e.tset.has(t)) shared += w;
    const cq = shared / qW, ck = shared / e.kW;
    out.push({ i, cq, ck, r: 0.6 * ck + 0.4 * cq });
  }
  out.sort((a, b) => b.r - a.r);
  return out.slice(0, limit);
}

// Liefert den Prompt-Ausschnitt, die Stärke der Treffer und Belege (Support) pro Antwortwert
function retrieveFor(db, question) {
  const parts = splitParts(question);
  const lists = [];
  let strong = true, any = false;
  const whole = queryTokens(db, question).toks;
  const wholeList = scoreTokens(db, whole, 400);
  for (const p of parts.length > 1 ? parts : [question]) {
    const { toks } = queryTokens(db, p);
    if (!toks.length) continue;
    any = true;
    const l = scoreTokens(db, toks, 60);
    lists.push(l);
    if (!l.some(x => x.ck >= STRONG_CK)) strong = false;
  }
  // Support-Tabelle: bester Score je Antwortwert (aus der Gesamtfrage)
  const support = new Map();
  for (const x of wholeList) {
    const c = compactVal(db.entries[x.i].val);
    if (!(support.get(c) >= x.ck)) support.set(c, x.ck);
  }
  // Ausschnitt: jede Teilfrage bekommt ihre besten Treffer, dann Auffüllen mit den besten der Gesamtfrage
  const chosen = [], have = new Set();
  const add = x => {
    if (have.has(x.i) || chosen.length >= SUBSET_CAP) return;
    have.add(x.i); chosen.push(x.i);
    const e = db.entries[x.i];
    for (const j of db.byNKey.get(e.nkey) || []) if (!have.has(j) && chosen.length < SUBSET_CAP + 20) { have.add(j); chosen.push(j); }
  };
  for (let k = 0; k < 40; k++) for (const l of lists) if (l[k]) add(l[k]);
  for (const x of wholeList) add(x);
  const useSubset = any && strong && !needsChaining(parts) && chosen.length > 0;
  return {
    parts, useSubset, support,
    text: chosen.map(i => db.entries[i].line).join("\n"),
    nearest: wholeList.slice(0, 2).filter(x => x.ck >= 0.3).map(x => db.entries[x.i].line),
  };
}

// ── GitHub Unknown Logger ─────────────────────────────────────
async function logUnknown(question, token, note) {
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
    const tail = note ? ` || ${String(note).replace(/\s+/g, " ").slice(0, 300)}` : "";
    const newContent = currentContent
      ? currentContent.trimEnd() + `\n${timestamp} | ${question}${tail}\n`
      : `${timestamp} | ${question}${tail}\n`;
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
// Jede Kategorie bekommt nur ihre eigenen Fragen (vorher bekam z.B. "device" die Standort-Fragen → Widersprüche).
const LOCATION_Q = ["where am i", "where am i going", "where are you", "where is sammy", "where is sammy going", "where is he", "what is my location", "what is sammys location"];
function memoryQuestions(category, hasLocation) {
  switch (category) {
    case "plans":
      return ["what is sammy trying to bring back", "what is sammy trying to do", "what is sammy working on", "what is he trying to bring back", "what is he working on", "what is sammy fixing", "what is being brought back"];
    case "location":
      return LOCATION_Q;
    case "destination":
      // ohne bekannten Standort gilt das Ziel auch als Antwort auf Standort-Fragen
      return ["where am i going", "where are you going", "where is sammy going", "where is he going", "what is my destination", "what is sammys destination"].concat(hasLocation ? [] : LOCATION_Q);
    case "device":
      return ["what device am i on", "what device am i using", "what am i on", "what am i using", "what device is sammy on", "what device is he on", "what device is sammy using"];
    case "currentlywatching":
    case "currently_watching":
      return ["what am i watching", "what are you watching", "what is sammy watching", "what is he watching", "what am i currently watching"];
    default: {
      const c = String(category).replace(/_/g, " ");
      return [`what is my ${c}`, `what is sammys ${c}`];
    }
  }
}

function memoryPhrasings(value, category, hasLocation) {
  return memoryQuestions(category, hasLocation).map(q => `${q} = ${value}`);
}

// memories: neueste zuerst. Bei gleicher Frage gewinnt der erste Eintrag.
function buildMemoryFacts(memories) {
  if (!memories.length) return "";
  const hasLocation = memories.some(m => m.category === "location");
  const lines = [];
  for (const m of memories) lines.push(...memoryPhrasings(m.value, m.category, hasLocation));
  return "\n" + lines.join("\n");
}

// Index für den direkten Abgleich ohne KI: normalisierte Frage / Wortmenge → Wert
function buildMemoryIndex(memories) {
  if (!memories.length) return null;
  const byN = new Map(), byS = new Map();
  const hasLocation = memories.some(m => m.category === "location");
  for (const m of memories) {
    for (const q of memoryQuestions(m.category, hasLocation)) {
      const n = normalizeQ(q);
      if (!byN.has(n)) byN.set(n, m.value);
      const sk = tokenize(q).sort().join(" ");
      if (!byS.has(sk)) byS.set(sk, m.value);
    }
  }
  return { byN, byS };
}

// ── System Prompt ─────────────────────────────────────────────
// kbLabel: "KNOWLEDGE BASE" (volle DB) oder Ausschnitt der passendsten Einträge
function buildPrompt(dbText, memoryFacts, subset, avoid) {
  return `You are a lookup and reasoning tool for the Roblox game "Steal a Brainrot" (riddles by Sammy).
Use ONLY the knowledge base (KB) below. Never guess or invent answers: every answer must be a value stored in the KB.
The question may contain several sub-questions chained together. Output exactly one slot per sub-question, in the same order.
Each slot has "options": candidate answers from the KB, UPPERCASE exactly as stored, best match first.
Reasoning rules:
- Match by meaning, not wording: typos, word order, filler words, slang and different phrasing of the same question are fine.
- The question may be in Spanish or Portuguese, or contain emoji (e.g. a money-bag emoji means money or price, a number emoji is that number). Work out the meaning first, then look it up. Answers stay exactly as stored in the KB.
- Combine clues: if several clues describe one thing, pick the entry that fits ALL of them. A later sub-question may refer to an earlier answer ("it", "that brainrot"): resolve the earlier answer first, then look up the later one with it.
- You may chain facts from several KB entries, but every step must be stored in the KB. Use no outside knowledge.
- If clues contradict each other, or two KB entries answer the same question differently, list both as options and give lower p.
Fields:
- "k" = the KB question text (left of "=") the option comes from, copied exactly. Omit k if the answer was inferred over several entries.
- "p" = chance (0-100) that this option is exactly what the riddle wants. Options of one slot exclude each other, so their p should add up to at most 100.
- Extra options ONLY if they come from the KB and could plausibly fit (e.g. real name vs. username). Max 3 per slot. If only one answer makes sense, give one option.
- "live": true ONLY if the answer comes from the LIVE DATABASE. A live slot has exactly ONE option with p 100.
- If a sub-question cannot be answered from the KB: {"live":false,"options":[{"a":"UNKNOWN","p":0}],"need":"max 8 words: which fact is missing"}
Keep numbers and money amounts exactly as written in the KB (e.g. 240M), do not convert them yourself.${avoid && avoid.length ? `\nThese answers were already tried in the game and are WRONG. Never output them as an option, think again and look for a different reading of the riddle: ${avoid.join(", ")}` : ""}
Output ONLY valid JSON, for example:
{"slots":[{"live":true,"options":[{"a":"BRAZIL","p":100}]},{"live":false,"options":[{"a":"SAMMY","k":"who made the game","p":80},{"a":"SPYDERSAMMY","k":"youtube name of the owner","p":30}]},{"live":false,"options":[{"a":"UNKNOWN","p":0}],"need":"release date of that brainrot"}]}
${subset ? "KNOWLEDGE BASE (the entries most relevant to this question):" : "MAIN DATABASE:"}
${dbText}
${memoryFacts ? `LIVE DATABASE (wins over the KB for the same question; if the same question appears twice, the first line wins):\n${memoryFacts}` : ""}`;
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
  // Nur normale Flash-Modelle (nicht Flash-Lite) bekommen thinkingLevel; bei 400 faellt der Aufruf automatisch auf "ohne" zurueck
  return /flash(?!-lite)/.test(String(model)) ? ["minimal", "low"] : [];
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
    memCache.clear();
    // Angekommen: ist der neue Standort das gespeicherte Ziel, ist das Ziel erledigt (sonst widersprechen sich beide)
    if (category === "location") {
      try {
        const dKey = `mem:${userId}:destination`;
        const d = JSON.parse((await kv.get(dKey)) || "null");
        if (d && String(d.value) === String(value)) await kv.delete(dKey);
      } catch {}
    }
    return true;
  } catch (e) {
    console.error(`[MEMORY] store error: ${e}`);
    return false;
  }
}

// Letzten bekannten Stand der Erinnerungen merken: ist KV gesperrt (Cloudflare-Tageslimit), wird er weiterbenutzt
const memCache = new Map();
async function getAllMemories(kv, userId) {
  if (!kv) return [];
  const hit = memCache.get(userId);
  try {
    const rows = await getAllMemoriesKV(kv, userId);
    memCache.set(userId, { at: Date.now(), rows });
    return rows;
  } catch (e) {
    // KV gesperrt/Fehler: lieber die zuletzt bekannten Erinnerungen (max. 2 h alt) benutzen als gar keine
    if (hit && Date.now() - hit.at < MEMORY_TTL_MS) return hit.rows;
    return [];
  }
}
async function getAllMemoriesKV(kv, userId) {
  if (!kv) return [];
  try {
    const prefix = `mem:${userId}:`;
    const list = await kv.list({ prefix });
    const rows = await Promise.all(list.keys.map(async item => {
      const raw = await kv.get(item.name);
      if (!raw) return null;
      const entry = JSON.parse(raw);
      if (!entry.expiresAt || Date.now() > entry.expiresAt) {
        await kv.delete(item.name).catch(() => {});
        return null;
      }
      return { category: item.name.slice(prefix.length), value: entry.value, createdAt: entry.createdAt || 0 };
    }));
    return rows.filter(Boolean).sort((x, y) => y.createdAt - x.createdAt);
  } catch (e) {
    console.error(`[MEMORY] read error: ${e}`);
    throw e;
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

// Bringt eine Antwort der AI auf die gespeicherte Schreibweise. null = nicht in DB/Memory → erfunden → verwerfen.
function canonicalAnswer(db, a, memMap) {
  const tryOne = v => {
    const c = compactVal(v);
    if (memMap.has(c)) return memMap.get(c);
    if (db.valueSet.has(c)) return db.valueSet.get(c);
    return null;
  };
  let r = tryOne(a);
  if (r) return r;
  if (parseMoney(a) !== null) {
    for (const v of numberVariants(a)) { r = tryOne(v); if (r) return r; }
  }
  return null;
}

// Prüft + kalibriert die Kandidaten eines Slots:
// 1) erfundene Antworten raus  2) p = Mischung aus AI-Angabe und Beleg in der DB  3) Optionen schließen sich aus → Summe ≤ 100
function calibrateOptions(opts, ctx, memMap) {
  const merged = new Map();
  for (const o of opts) {
    const canon = canonicalAnswer(ctx.db, o.a, memMap);
    if (!canon) { ctx.rejected.push(o.a); continue; }
    let e;
    const cv = compactVal(canon);
    let grounded = false;
    if (o.k) {
      for (const i of ctx.db.byNKey.get(normalizeQ(o.k)) || []) {
        if (compactVal(ctx.db.entries[i].val) === cv) { grounded = true; break; }
      }
    }
    if (memMap.has(cv)) e = 0.95;
    else if (grounded) e = 0.95;
    else e = ctx.support.has(cv) ? Math.min(0.9, ctx.support.get(cv)) : 0.3;
    const p = 100 * (0.55 * (o.p / 100) + 0.45 * e);
    if (!merged.has(canon) || merged.get(canon) < p) merged.set(canon, p);
  }
  let list = [...merged].map(([a, p]) => ({ a, p }));
  const sum = list.reduce((t, x) => t + x.p, 0);
  if (sum > 100) list = list.map(x => ({ a: x.a, p: x.p * 100 / sum }));
  return list.map(x => ({ a: x.a, p: Math.round(x.p * 10) / 10 }));
}

function slotsConfidence(slots, unknown) {
  if (!slots.length) return 0;
  let c = 1;
  for (const s of slots) if (!s.live) c *= s.options[0].p / 100;
  const total = slots.length + (unknown || 0);
  return Math.round(100 * c * Math.pow(slots.length / total, 2));
}

// Wandelt die AI-Antwort in Slots um: [{ live, options:[{a,p}] }]
// Teilfragen mit UNKNOWN fallen weg (zählen aber in slots.unknown / slots.needs). Live-Slots bekommen genau EINE Option.
// ctx (optional): { db, support, rejected } → Antworten prüfen und Wahrscheinlichkeiten kalibrieren.
function normalizeSlots(parsed, memoryValues, ctx) {
  const memMap = new Map((memoryValues || []).map(v => [compactVal(v), String(v).toUpperCase()]));
  let rawSlots = [];
  if (Array.isArray(parsed.slots)) {
    rawSlots = parsed.slots;
  } else if (Array.isArray(parsed.answers)) {
    // altes Format als Fallback
    rawSlots = parsed.answers.map(a => ({ live: false, options: [{ a, p: 100 }] }));
  }

  const out = [];
  out.unknown = 0;
  out.needs = [];
  for (const s of rawSlots) {
    const rawOpts = Array.isArray(s?.options) ? s.options : (typeof s === "string" ? [{ a: s, p: 100 }] : []);
    let opts = [];
    for (const o of rawOpts) {
      const a = typeof o === "string" ? o : o?.a;
      if (typeof a !== "string") continue;
      const ans = a.trim().toUpperCase();
      if (!ans || ans === "UNKNOWN") continue;
      let p = typeof o === "object" ? Number(o.p) : 100;
      if (!Number.isFinite(p)) p = 50;
      opts.push({ a: ans, p: Math.max(0, Math.min(100, p)), k: typeof o?.k === "string" ? o.k : "" });
    }
    const aiLive = s?.live === true;
    if (opts.length && ctx && !(aiLive && opts.length === 1 && memMap.has(compactVal(opts[0].a)))) {
      opts = calibrateOptions(opts, ctx, memMap);
    }
    if (!opts.length) {
      out.unknown++;
      if (typeof s?.need === "string" && s.need.trim()) out.needs.push(s.need.trim().slice(0, 80));
      continue;
    }
    opts.sort((x, y) => y.p - x.p);

    // Live-Antwort: von der AI markiert ODER die beste Option ist ein gespeicherter Memory-Wert
    const live = aiLive || memMap.has(compactVal(opts[0].a));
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

function replyAnswers(list, suffix, provider, confidence) {
  const answers = expandAnswers(list, suffix);
  const body = { answer: answers[0], answers, provider };
  if (Number.isFinite(confidence)) body.confidence = Math.max(0, Math.min(100, Math.round(confidence)));
  return json(body, 200);
}

async function askGemini(question, prompt, apiKey, label, model, memoryValues, ctx) {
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
  if (!resp.ok) {
    // Komplette Gemini-Fehlermeldung (z.B. welches Limit bei 429: pro Minute oder pro Tag) mitgeben
    let detail = "";
    try { detail = (await resp.text()).replace(/\s+/g, " ").slice(0, 500); } catch {}
    throw new Error(`${label}: HTTP ${resp.status}${detail ? " " + detail : ""}`);
  }
  const data = await resp.json();
  const raw = data?.candidates?.[0]?.content?.parts?.[0]?.text;
  const parsed = extractJSON(raw);
  if (!parsed || (!Array.isArray(parsed.slots) && !Array.isArray(parsed.answers))) {
    throw new Error(`${label}: invalid JSON`);
  }
  ctx.rejected = [];
  const slots = normalizeSlots(parsed, memoryValues, ctx);
  if (ctx.rejected.length) console.log(`[${label}] rejected (not in DB): ${ctx.rejected.join(", ")}`);
  if (!slots.length) {
    const error = new Error(`${label}: no answer found`);
    error.noAnswer = true;
    error.needs = slots.needs;
    throw error;
  }
  const answers = buildCombos(slots);
  const confidence = slotsConfidence(slots, slots.unknown);
  console.log(`[${label}] ✓ Answers: ${answers.join(" | ")} (conf ${confidence}%${slots.unknown ? `, ${slots.unknown} unknown` : ""})`);
  return { answer: answers[0], answers, provider: label.toLowerCase(), slots, confidence, unknown: slots.unknown, needs: slots.needs };
}

// ── Gemini Keys ───────────────────────────────────────────────
const GEMINI_KEY_NAMES = ["GEMINI_KEY", "GEMINI_KEY2"];
const KEY_COOLDOWN_MS = 60 * 1000;
const keyCooldown = new Map();

function pickModel(v, fallback) {
  const m = typeof v === "string" ? v.trim() : "";
  return /^[a-z0-9][a-z0-9.\-]{2,60}$/.test(m) ? m : fallback;
}

function getGeminiSlots(env) {
  return GEMINI_KEY_NAMES.map((name, i) => ({
    key: env[name],
    label: `GEMINI-${i + 1}`,
    // Modelle koennen in Cloudflare ohne neuen Code geaendert werden: Variablen GEMINI_MODEL_1 / GEMINI_MODEL_2
    model: pickModel(i === 0 ? env.GEMINI_MODEL_1 : env.GEMINI_MODEL_2, i === 0 ? GEMINI_MODEL_MAIN : GEMINI_MODEL_BACKUP),
  })).filter(s => s.key && s.key.length > 5);
}

function orderedSlots(slots) {
  const now = Date.now();
  const ready = slots.filter(s => (keyCooldown.get(s.label) || 0) <= now);
  return ready.length ? ready : slots;
}

// Stufen: 1) Ausschnitt der passenden DB-Einträge (wenige Tokens) → reicht das Ergebnis nicht, 2) komplette DB beim nächsten Modell.
// Gratis-Gemini erlaubt nur 250.000 Eingabe-Tokens pro Minute und Modell: eine komplette 1-MB-Datenbank sprengt das allein.
// Ist die DB groesser als cap (Zeichen), gehen die zur Frage passendsten Zeilen (+ die obersten/neuesten) in den Prompt.
function capDbText(db, question, cap) {
  if (db.text.length <= cap) return db.text;
  const picked = new Set(), out = [];
  let size = 0;
  const add = i => {
    if (picked.has(i)) return true;
    const l = db.entries[i].line;
    if (size + l.length + 1 > cap) return false;
    picked.add(i); out.push(l); size += l.length + 1;
    return true;
  };
  try {
    const toks = queryTokens(db, question).toks;
    for (const x of scoreTokens(db, toks, 4000)) {
      add(x.i);
      for (const j of db.byNKey.get(db.entries[x.i].nkey) || []) add(j);
      if (size >= cap * 0.8) break;
    }
  } catch (e) { console.error(`[CAP] ${e}`); }
  for (let i = 0; i < db.entries.length; i++) if (!add(i)) break;
  return out.join("\n");
}

async function askAI(question, env, memoryFacts, memoryValues, ctx) {
  const slots = orderedSlots(getGeminiSlots(env));
  if (!slots.length) throw new Error("No AI provider configured");
  // Standard: zuerst ein kleiner Ausschnitt (spart Tokens, Gratis-Limit!); nur bei Unsicherheit die (gekappte) Datenbank. AI_SUBSET=0 schaltet den Ausschnitt ab.
  const FULL_CAP = Number(env.FULL_CAP) > 50000 ? Number(env.FULL_CAP) : 300000;
  const subsetPrompt = (ctx.retr.useSubset && env.AI_SUBSET !== "0") ? buildPrompt(ctx.retr.text, memoryFacts, true, ctx.avoid) : null;
  let fullPrompt = null;
  const promptFor = tier => tier === "subset" ? subsetPrompt : (fullPrompt || (fullPrompt = buildPrompt(capDbText(ctx.db, question, FULL_CAP), memoryFacts, false, ctx.avoid)));

  const queue = slots.slice();
  let tier = subsetPrompt ? "subset" : "full";
  let escalated = false, best = null, lastError = null;
  const allErrors = [];
  const needs = [];
  const escalate = slot => {
    if (tier !== "subset") return;
    tier = "full";
    if (!queue.length && !escalated) queue.push(slot);   // nur ein Key: dasselbe Modell nochmal mit voller DB
    escalated = true;
  };
  while (queue.length) {
    const slot = queue.shift();
    try {
      const res = await askGemini(question, promptFor(tier), slot.key, slot.label, slot.model, memoryValues, ctx);
      res.tier = tier;
      needs.push(...(res.needs || []));
      // Aus der vollen DB wird immer akzeptiert; aus dem Ausschnitt nur ein vollständiges, halbwegs sicheres Ergebnis
      if (tier === "full" || (!res.unknown && res.confidence >= 50)) return res;
      if (!best || res.confidence > best.confidence) best = res;
      escalate(slot);
    } catch (e) {
      lastError = e;
      allErrors.push(String(e.message || e).slice(0, 700));
      if (/HTTP (429|403)/.test(e.message)) keyCooldown.set(slot.label, Date.now() + KEY_COOLDOWN_MS);
      if (e.noAnswer) { needs.push(...(e.needs || [])); escalate(slot); }
    }
  }
  if (best) { best.needs = [...new Set(needs)]; return best; }
  if (lastError) {
    lastError.needs = [...new Set(needs)];
    // Alle Fehler zeigen (nicht nur den letzten), damit man sieht, warum z.B. Gemini 1 ausfaellt
    if (allErrors.length > 1) lastError.message = allErrors.join(" || ");
  }
  throw lastError || new Error("No AI provider configured");
}

// Kurze Analyse für unbekannte Fragen: Teilfragen, fehlende Fakten (laut AI), nächstliegende DB-Einträge
function analyzeUnknown(retr, needs) {
  const bits = [];
  if (retr.parts.length > 1) bits.push(`parts=${retr.parts.length}`);
  if (needs && needs.length) bits.push(`missing: ${[...new Set(needs)].join("; ")}`);
  bits.push(retr.nearest.length ? `nearest: ${retr.nearest.join(" ; ")}` : "nearest: none");
  return bits.join(" | ");
}

// ── Live-Datenbank per KI: Sammys Ansagen -> feste DB-Zeilen "frage = ANTWORT" (KV "live_db") ──
const LIVE_AI_PROMPT = `You read ONE chat announcement written by Sammy, the owner of the Roblox game "Steal a Brainrot".
Turn explicit, lasting facts in it into riddle database lines. Riddles later ask things like "where is sammy going after admin abuse", "what will be added in the next update", "how many X exist", "what does the Y machine do".
Output ONLY JSON: {"lines":[{"q":"...","a":"..."}]}
Rules:
- q = a short lowercase English question as a riddle would ask it, without a question mark. Give 1-3 different phrasings per fact.
- a = the short answer taken from the message (a name, place, number or short phrase, max 4 words). Never invent anything.
- Only explicit facts. Ignore greetings, thanks, opinions, jokes, guesses, countdowns, "X has been activated" notices, questions and riddles.
- If there is nothing worth storing return {"lines":[]}.
Examples:
"after admin abuse im going to the gym" -> {"lines":[{"q":"where is sammy going after admin abuse","a":"GYM"},{"q":"after admin abuse","a":"GYM"}]}
"next update will add the dragon egg" -> {"lines":[{"q":"what will be added in the next update","a":"DRAGON EGG"},{"q":"what is coming in the next update","a":"DRAGON EGG"}]}
"the candy cane shop closes after christmas" -> {"lines":[{"q":"when does the candy cane shop close","a":"AFTER CHRISTMAS"}]}
"good morning guys" -> {"lines":[]}`;
const LIVE_AI_MAXLINES = 6;
// Prueft die KI-Zeilen streng: nur kurze, saubere Frage/Antwort-Paare
function cleanLiveAI(parsed) {
  const arr = Array.isArray(parsed?.lines) ? parsed.lines : [];
  const out = [];
  for (const it of arr) {
    if (!it || typeof it.q !== "string" || typeof it.a !== "string") continue;
    const k = it.q.toLowerCase().replace(/[’`]/g, "'").replace(/\s*\?+$/, "").replace(/\s+/g, " ").trim();
    const v = liveVal(it.a);
    if (k.length < 6 || k.length > 120 || !/^[a-z0-9' ,.&-]+$/.test(k) || k.includes("=")) continue;
    if (v.length < 2 || v.length > 60 || ["YES", "NO", "NONE", "NULL", "UNKNOWN"].includes(v)) continue;
    if (!out.some(o => o.k === k)) out.push({ k, v, ai: 1 });
    if (out.length >= LIVE_AI_MAXLINES) break;
  }
  return out;
}
async function detectLiveLines(text, apiKey, label, model) {
  const resp = await fetch(geminiUrl(model || GEMINI_MODEL_MAIN, apiKey), {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      system_instruction: { parts: [{ text: LIVE_AI_PROMPT }] },
      contents: [{ role: "user", parts: [{ text }] }],
      generationConfig: { temperature: 0, maxOutputTokens: 400, responseMimeType: "application/json" },
    }),
  });
  if (!resp.ok) throw new Error(`[LIVE-AI][${label}] HTTP ${resp.status}`);
  const data = await resp.json();
  const raw = (data?.candidates?.[0]?.content?.parts || []).map(p => p.text || "").join("");
  console.log(`[LIVE-AI][${label}] "${text.slice(0, 80)}" -> ${String(raw).slice(0, 200)}`);
  return cleanLiveAI(extractJSON(raw));
}

// ── Listener: eigene KI-Abfrage nur zum Speichern ────────────
let lastListenAt = 0;
const seenListen = new Map();
async function listenAndStore(env, userId, text) {
  const kv = env.TEMP_MEMORY || null;
  // Live-Datenbank: eindeutige Aussagen (Exists, "after X i'm going to Y") ohne KI speichern
  if (kv && env.LIVE_OFF !== "1") {
    try {
      const liveLines = extractLiveLines(text);
      if (liveLines.length) {
        const saved = await addLiveLines(env, liveLines);
        console.log(`[LIVE] ${saved ? "stored" : "unchanged"}: ${liveLines.slice(0, 2).map(l => `${l.k} = ${l.v}`).join(" ; ")}`);
        return;
      }
    } catch (e) { console.error(`[LIVE] ${e}`); }
  }
  const slots = getGeminiSlots(env);
  const ownKey = env.GEMINI_KEY_LISTEN && env.GEMINI_KEY_LISTEN.length > 5 ? env.GEMINI_KEY_LISTEN : null;
  const liveAi = env.LIVE_AI_OFF !== "1" && (!!ownKey || env.LISTEN_ON === "1");   // KI-Live-Datenbank: laeuft mit eigenem Listen-Key (schont die Riddle-Keys) oder mit LISTEN_ON = 1
  const memAi = env.LISTEN_ON === "1";                                              // Merkliste (2 h, pro Nutzer) per Gemini ist standardmaessig AUS (spart Gratis-Limit)
  if (!kv || (!slots.length && !ownKey) || (!liveAi && !memAi)) return;
  text = String(text).replace(/\s+/g, " ").trim().slice(0, 300);
  if (text.length < 8 || text.includes("?")) return; // Fragen/Riddles nie speichern
  if (await isGameNotice(text)) return;               // Spiel-/System-Ansagen enthalten keine Fakten fuer die DB
  const now = Date.now();
  if (now - lastListenAt < 8000) return; // Drosselung: hoechstens eine Auswertung alle 8 s (schont Gemini-Limit und KV)
  lastListenAt = now;

  // Dieselbe Nachricht nicht doppelt auswerten (60 s) - im Arbeitsspeicher, nicht in KV
  const seenKey = `${userId}:${text.toLowerCase().slice(0, 80)}`;
  const seenAny = `*:${text.toLowerCase().slice(0, 80)}`;      // alle Kaeufer schicken dieselbe Ansage: nur einmal auswerten
  for (const [k, t] of seenListen) if (now - t > 60000) seenListen.delete(k);
  if (seenListen.has(seenKey) || seenListen.has(seenAny)) return;
  seenListen.set(seenKey, now);
  seenListen.set(seenAny, now);

  // 1) KI erkennt feste Fakten -> Live-Datenbank (KV, bleibt gespeichert, Owner kann sie in der GUI loeschen)
  if (liveAi) {
    const liveOrder = ownKey ? [{ key: ownKey, label: "GEMINI-LISTEN", model: GEMINI_MODEL_MAIN }] : orderedSlots(slots).slice().reverse();
    for (const slot of liveOrder) {
      if (slot.label === "GEMINI-LISTEN" && (keyCooldown.get(slot.label) || 0) > Date.now()) continue;
      try {
        const lines = await detectLiveLines(text, slot.key, slot.label, slot.model);
        if (lines.length) {
          const saved = await addLiveLines(env, lines);
          console.log(`[LIVE-AI] ${saved ? "stored" : "unchanged"}: ${lines.slice(0, 3).map(l => `${l.k} = ${l.v}`).join(" ; ")}`);
          return;
        }
        break;   // KI hat geantwortet, aber nichts Speicherbares gefunden
      } catch (e) {
        console.error(`[LIVE-AI] ${e}`);
        if (/HTTP (429|403)/.test(String(e.message || e))) keyCooldown.set(slot.label, Date.now() + KEY_COOLDOWN_MS);
      }
    }
  }
  if (!memAi) return;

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

// ── Live-Exists: der Exist-Tracker (Lua-Script im Trade Plaza) schickt alle Exist-Zahlen, der Worker legt sie in KV ab ──
// snapshot = { ts, data: { "Brainrot Name": { t: total, m: { Gold: n, None: n, YinYang: n, … } } } }
const SNAP_KEY = "exist_snapshot";
let snapCache = { at: 0, snap: null };
async function getExistSnapshot(env) {
  if (!env || !env.TEMP_MEMORY || env.EXIST_LIVE !== "1") return null;   // Live-Exists nur, wenn die Variable EXIST_LIVE = 1 gesetzt ist
  if (Date.now() - snapCache.at < 30000) return snapCache.snap;
  snapCache.at = Date.now();
  try { snapCache.snap = await env.TEMP_MEMORY.get(SNAP_KEY, "json"); } catch (e) { console.error(`[SNAP] ${e}`); }
  return snapCache.snap;
}
const SNAP_MUT = { none: "base", yinyang: "yin yang" };
function snapMutWord(m) { const k = String(m).toLowerCase(); return SNAP_MUT[k] || k; }
// Schreibt die Live-Zahlen in die vorhandenen Exist-Zeilen der DB (gleiche Schlüssel, nur der Wert wird ersetzt).
function applyExistSnapshot(text, snap) {
  const norm = n => String(n).toLowerCase().replace(/['’`]/g, "").replace(/\s+/g, " ").trim();
  const rows = new Map();                                    // name → { total, base, gold, … }
  for (const [n, v] of Object.entries(snap.data || {})) {
    if (!v || !Number.isFinite(Number(v.t))) continue;
    const row = { total: Number(v.t) };
    for (const [m, c] of Object.entries(v.m || {})) if (Number.isFinite(Number(c))) row[snapMutWord(m)] = Number(c);
    rows.set(norm(n), row);
  }
  const names = [...rows.keys()].sort((x, y) => y.length - x.length);
  const MUTS = ["yin yang", "ying yang", "yinyang", ...EXIST_MUTS.filter(m => m !== "base" && m !== "yin yang"), "base", "normal"];
  const FILL = new Set("how many much total exist exists does do have has what are is the of from for in a an".split(" "));
  const seen = new Set();
  const out = [];
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq === -1) { out.push(line); continue; }
    const key = norm(line.slice(0, eq));
    const val = line.slice(eq + 1).trim();
    if (!/\bexists?\b/.test(key) || !/^\d+$/.test(val)) { out.push(line); continue; }
    // Brainrot-Name in der Frage suchen (laengster Name zuerst), Rest muss nur aus Fuellwoertern + EINER Mutation bestehen
    const padded = ` ${key} `;
    let name = null, rest = "";
    for (const n of names) {
      const at = padded.indexOf(` ${n} `);
      if (at !== -1) { name = n; rest = (padded.slice(0, at) + " " + padded.slice(at + n.length + 1)).replace(/\s+/g, " ").trim(); break; }
    }
    if (!name) { out.push(line); continue; }
    let r = ` ${rest} `, mut = null, bad = false;
    for (const mw of MUTS) {
      if (r.includes(` ${mw} `)) { if (mut) { bad = true; break; } mut = mw === "normal" ? "base" : (mw === "ying yang" || mw === "yinyang") ? "yin yang" : mw; r = r.replace(` ${mw} `, " "); }
    }
    if (bad) { out.push(line); continue; }
    if (r.trim().split(" ").filter(Boolean).some(w => !FILL.has(w))) { out.push(line); continue; }
    seen.add(name);
    const row = rows.get(name);
    const nv = mut ? (row[mut] || 0) : row.total;
    out.push(`${line.slice(0, eq).trimEnd()} = ${nv}`);
  }
  // Brainrots, die noch gar nicht in der DB stehen
  for (const [name, row] of rows) {
    if (seen.has(name)) continue;
    out.push(`${name} exist = ${row.total}`, `${name} total exist = ${row.total}`, `${name} total exists = ${row.total}`, `${name} exists total = ${row.total}`);
    out.push(`${name} base exist = ${row.base || 0}`, `${name} normal exist = ${row.base || 0}`);
    for (const mw of EXIST_MUTS) if (mw !== "base") out.push(`${name} ${mw} exist = ${row[mw] || 0}`);
  }
  return out.join("\n");
}

// ── Live-Datenbank: Sammys Aussagen im Chat ("festivora has 143 exists", "after admin abuse i'm going to the gym") ──
// werden als zusätzliche DB-Zeilen gespeichert (KV "live_db") und überschreiben gleiche Schlüssel der db.txt.
const LIVE_KEY = "live_db";
const LIVE_MAX = 600;
const LIVE_ABBR = [["mini admin abuse", "maa"], ["admin abuse", "aa"], ["limited stock", "ls"], ["krampus refresh", "kr"]];
let liveCache = { at: 0, lines: null };
const liveVal = v => String(v).toUpperCase().replace(/[^A-Z0-9]/g, "");
function parseCount(num, suf) {
  let n = String(num).replace(/,/g, "");
  if ((n.match(/\./g) || []).length > 1) n = n.replace(/\./g, "");            // "1.500.000"
  let v = Number(n);
  if (!Number.isFinite(v)) return null;
  const f = { k: 1e3, m: 1e6, b: 1e9 }[String(suf || "").toLowerCase()];
  if (f) v *= f;
  v = Math.round(v);
  return v >= 0 && v < 1e12 ? v : null;
}
const BAD_NAME_WORDS = new Set("i we you he she they it there that this my our your his her their who what which how when where why is are was were has have had and or the a an of to in on at for with not no yes".split(" "));
function okName(n) {
  const w = n.split(" ").filter(Boolean);
  return w.length >= 1 && w.length <= 5 && n.length >= 3 && n.length <= 40 && !w.some(x => BAD_NAME_WORDS.has(x)) && /^[a-z0-9' ]+$/.test(n);
}
// Gibt [{ k, v }] zurück (Schlüssel klein, Wert GROSS ohne Leerzeichen) – nur eindeutige Muster, keine KI
function extractLiveLines(text) {
  const t = String(text || "").toLowerCase().replace(/[’`]/g, "'").replace(/[!.]+$/g, "").replace(/\s+/g, " ").trim();
  if (t.length < 8 || t.includes("?")) return [];
  const out = [];
  const add = (k, v) => { k = k.replace(/\s+/g, " ").trim(); v = liveVal(v); if (k && v && !out.some(o => o.k === k)) out.push({ k, v }); };
  let m;
  // 1) Exists: "festivora has 143 exists", "festivora now has 1.5k exist", "there are 143 festivora exist"
  let name = null, cnt = null;
  if ((m = t.match(/^(?:ok |so |btw |guys |yo )?(.+?) (?:now |currently |only )?(?:has|have|got) (?:about |around |only |over )?(\d[\d,.]*) ?(k|m|b)? (?:total )?(?:exists?|existing)\b/))) { name = m[1]; cnt = parseCount(m[2], m[3]); }
  else if ((m = t.match(/^there (?:are|is) (?:now |currently |only )?(?:about |around )?(\d[\d,.]*) ?(k|m|b)? (.+?) (?:exists?|existing)\b/))) { name = m[3]; cnt = parseCount(m[1], m[2]); }
  if (name && cnt !== null && okName(name)) {
    for (const k of [`${name} exist`, `${name} exists`, `${name} total exist`, `${name} total exists`, `${name} exists total`, `how many ${name} exist`]) add(k, String(cnt));
    return out;
  }
  // 2) "after admin abuse i'm going to the gym" / "i'm going to the gym after admin abuse"
  const GO = "(?:i'?m|im|i am|i will|i'?ll|we'?re|we are|we will|we'?ll|sammy is|i'?m gonna|im gonna|i am gonna|gonna)";
  const TO = "(?:going to|go to|gonna go to|heading to|head to|going|gonna|be at|be in)";
  let event = null, place = null;
  if ((m = t.match(new RegExp(`^(?:after|once) (.{2,40}?)[,;:]? ${GO} ${TO} (?:the )?(.{2,30})$`)))) { event = m[1]; place = m[2]; }
  else if ((m = t.match(new RegExp(`^${GO} ${TO} (?:the )?(.{2,30}?) after (.{2,40})$`)))) { place = m[1]; event = m[2]; }
  if (event && place && okName(event.replace(/[^a-z0-9' ]/g, "")) && /^[a-z0-9' ]+$/.test(place)) {
    const evs = [event];
    for (const [full, ab] of LIVE_ABBR) if (event.includes(full)) evs.push(event.replace(full, ab));
    for (const e of evs) for (const k of [`after ${e}`, `where is sammy going after ${e}`, `where will sammy be after ${e}`, `where is sammy after ${e}`, `what is sammy doing after ${e}`, `where are we going after ${e}`, `where does sammy go after ${e}`]) add(k, place);
    return out;
  }
  return out;
}
async function getLiveLines(env, fresh) {
  if (!env || !env.TEMP_MEMORY) return [];
  if (!fresh && liveCache.lines && Date.now() - liveCache.at < 15000) return liveCache.lines;
  try {
    const v = await env.TEMP_MEMORY.get(LIVE_KEY, { type: "json", cacheTtl: 30 }); // kuerzer als der KV-Standard (60 s): Aenderungen/Loeschungen kommen schneller an
    liveCache = { at: Date.now(), lines: Array.isArray(v) ? v : [] };
  } catch (e) {
    console.error(`[LIVE] read error: ${e}`);
    if (!liveCache.lines) liveCache = { at: Date.now(), lines: [] };
  }
  return liveCache.lines;
}
async function addLiveLines(env, newLines) {
  if (!env || !env.TEMP_MEMORY || !newLines.length) return false;
  const cur = (await getLiveLines(env, true)).slice();
  let changed = false;
  for (const nl of newLines) {
    const at = cur.findIndex(x => x.k === nl.k);
    if (at !== -1 && cur[at].v === nl.v) continue;           // schon genau so gespeichert → kein Schreibzugriff
    if (at !== -1 && nl.ai && !cur[at].ai) continue;         // KI-Zeile ueberschreibt nie eine von Hand/per Muster gespeicherte Zeile
    if (at !== -1) cur.splice(at, 1);
    cur.push(nl.ai ? { k: nl.k, v: nl.v, t: Date.now(), ai: 1 } : { k: nl.k, v: nl.v, t: Date.now() });
    changed = true;
  }
  if (!changed) return false;
  while (cur.length > LIVE_MAX) cur.shift();
  try {
    await env.TEMP_MEMORY.put(LIVE_KEY, JSON.stringify(cur));
    liveCache = { at: Date.now(), lines: cur };
    return true;
  } catch (e) { console.error(`[LIVE] write error: ${e}`); return false; }
}
function applyLiveLines(text, lines) {
  const have = new Set();
  for (const line of text.split("\n")) { const eq = line.indexOf("="); if (eq !== -1) have.add(line.slice(0, eq).trim().toLowerCase()); }
  // KI-Zeilen (ai) fuellen nur Luecken: sie ersetzen nie eine vorhandene Zeile der db.txt
  const use = lines.filter(l => !l.ai || !have.has(l.k.toLowerCase()));
  const keys = new Set(use.map(l => l.k.toLowerCase()));
  const out = [];
  for (const line of text.split("\n")) {
    const eq = line.indexOf("=");
    if (eq !== -1 && keys.has(line.slice(0, eq).trim().toLowerCase())) continue;   // alte Zeile mit gleichem Schlüssel wird ersetzt
    out.push(line);
  }
  for (const l of use) out.push(`${l.k} = ${l.v}`);
  return out.join("\n");
}
async function loadDBLive(env, ctx) {
  const base = await loadBaseText(ctx);
  let snap = null, lines = [];
  try { snap = await getExistSnapshot(env); } catch (e) { console.error(`[SNAP] ${e}`); }
  try { lines = await getLiveLines(env); } catch (e) { console.error(`[LIVE] ${e}`); }
  const hasSnap = !!(snap && snap.data);
  const key = `${base.ver}|${hasSnap ? snap.ts : 0}|${lines.length}|${lines.length ? lines[lines.length - 1].t : 0}|${lines.reduce((a, l) => a + l.v.length, 0)}`;
  if (effCache && effCache.key === key) return effCache.db;
  let text = base.text;
  try {
    if (hasSnap) text = applyExistSnapshot(text, snap);
    if (lines.length) text = applyLiveLines(text, lines);
  } catch (e) { console.error(`[LIVE] merge failed: ${e}`); text = base.text; }
  effCache = null;                       // alten Index zuerst freigeben, dann den neuen bauen (hoechstens EINE Datenbank im Speicher)
  const db = buildDB(text);
  effCache = { key, db };
  return db;
}

// ── Live-Event-Board: der Redeemer schickt das Board (aus dem Spiel gelesen) mit der Frage mit ──
// board = [{ name, state: "active"|"start", startsIn (Sek.), endsIn, clock }]
function boardAnswer(question, board) {
  if (!Array.isArray(board) || !board.length) return null;
  const q = String(question).toLowerCase();
  if (!/\bevents?\b/.test(q)) return null;
  if (/\b(update|added|mutation|mutations|gives?|obtain|obtainable|reskin|brainrots?|exist)\b/.test(q)) return null;
  const evs = board.filter(e => e && typeof e.name === "string").slice(0, 80);
  const compact = n => n.toUpperCase().replace(/[^A-Z0-9]/g, "");
  const uniq = list => [...new Set(list.map(e => compact(e.name)).filter(Boolean))];
  const startEvs = evs.filter(e => e.state === "start" && Number.isFinite(e.startsIn));
  const h = q.match(/(\d+)\s*(?:h|hr|hrs|hour|hours)\b/);
  const m = q.match(/(\d+)\s*(?:m|min|mins|minute|minutes)\b/);
  const dur = (h || m) ? (h ? Number(h[1]) * 3600 : 0) + (m ? Number(m[1]) * 60 : 0) : null;

  // "which event is happening in 1h and 10 mins" -> Event, dessen Start-Countdown am naechsten an dieser Zeit liegt
  if (dur !== null && startEvs.length && /(happen|start|begin|on the board|will be|going to|next|upcoming|\bin\b)/.test(q)) {
    let best = null, bestDiff = Infinity;
    for (const e of startEvs) {
      const d = Math.abs(e.startsIn - dur);
      if (d < bestDiff) { bestDiff = d; best = e; }
    }
    if (!best) return null;
    const group = startEvs.filter(e => e.startsIn === best.startsIn);
    const out = uniq(group);
    return out.length ? out : null;
  }

  // "what is the next event" -> frueheste Startzeit
  if (dur === null && startEvs.length && /\b(next|upcoming)\b/.test(q)) {
    const first = Math.min(...startEvs.map(e => e.startsIn));
    const out = uniq(startEvs.filter(e => e.startsIn === first));
    return out.length ? out : null;
  }

  // "which event is active right now"
  if (dur === null && /(right now|\bnow\b|\bcurrently\b|\bcurrent event\b|\bactive event\b)/.test(q) && /\b(which|what)\b/.test(q)) {
    const out = uniq(evs.filter(e => e.state === "active"));
    return out.length ? out : null;
  }
  return null;
}

// ── Live-Stock (Limited-Items): der Redeemer schickt die im Spiel gelesenen Limited-Anzeigen mit der Frage mit ──
// stock = [{ name, kind: "stock"|"left"|"sold", left, total }]   (Santatron #1323: left 1178, total 2500)
// exists = total - left (so viele wurden schon gekauft); "left/remaining/available" = left. Sold out mit bekanntem Total: exists = total.
function stockAnswer(question, stock) {
  if (!Array.isArray(stock) || !stock.length) return null;
  const q = " " + String(question).toLowerCase().replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim() + " ";
  if (/\b(time|long|timer|restock|restocking|drop|when|cost|costs|price|robux|stock)\b/.test(q)) return null;
  if (/\b(gold|golden|diamond|rainbow|lava|candy|bloodrot|radioactive|galaxy|yin|yang|yinyang|cursed|divine|celestial|base|normal|mutation|mutations)\b/.test(q)) return null;
  const wantLeft = /\b(left|remaining|remain|available|still)\b/.test(q);
  const wantExist = /\b(exist|exists|existing|sold|bought|purchased)\b/.test(q);
  if (!wantLeft && !wantExist) return null;
  let best = null;
  for (const e of stock.slice(0, 60)) {
    if (!e || typeof e.name !== "string") continue;
    const base = e.name.toLowerCase().replace(/#\s*\d+/g, "").replace(/[^a-z0-9 ]+/g, " ").replace(/\s+/g, " ").trim();
    if (base.length < 3 || !q.includes(" " + base + " ")) continue;
    if (!best || base.length > best.base.length) best = { base, e };
  }
  if (!best) return null;
  const e = best.e;
  const left = Number(e.left), total = Number(e.total);
  if (e.kind === "sold") {
    if (wantExist && !wantLeft && Number.isFinite(total) && total > 0) return [String(total)];
    if (wantLeft && !wantExist) return ["0"];
    return null;
  }
  if (!Number.isFinite(left) || left < 0) return null;
  if (wantLeft) return [String(Math.floor(left))];
  if (Number.isFinite(total) && total >= left && total > 0) return [String(Math.floor(total - left))];
  return null;
}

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
    if (request.method === "GET" && new URL(request.url).pathname === "/live") {
      if (!env.TEMP_MEMORY) return new Response("KV NICHT VERBUNDEN: In Cloudflare beim Worker unter Settings > Bindings ein KV-Namespace mit dem Variablennamen TEMP_MEMORY hinzufuegen.\n", { status: 500, headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
      const lines = await getLiveLines(env, true);
      const raw = new URL(request.url).searchParams.get("raw");
      const body = raw ? lines.map(l => `${l.k} = ${l.v}`).join("\n")
        : lines.length ? lines.map(l => `${l.k} = ${l.v}   (${new Date(l.t).toISOString().slice(0, 16).replace("T", " ")} UTC${l.ai ? ", KI" : ""})`).join("\n") : "(noch nichts gespeichert)";
      return new Response(body + "\n", { headers: { "Content-Type": "text/plain; charset=utf-8", "Access-Control-Allow-Origin": "*" } });
    }
    if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });

    let body;
    try { body = await request.json(); }
    catch { return json({ error: "Invalid JSON" }, 400); }

    // Live-Datenbank von Hand ergänzen (Owner-Version des Redeemers): {mode:"live_add", key:<ADMIN_KEY>, line:"frage = ANTWORT"}
    if (body.mode === "live_add") {
      if (!env.ADMIN_KEY || body.key !== env.ADMIN_KEY) return json({ error: "forbidden" }, 403);
      if (!env.TEMP_MEMORY) return json({ error: "no kv" }, 500);
      const line = String(body.line || "");
      const eq = line.indexOf("=");
      if (eq === -1) return json({ error: "format: frage = ANTWORT" }, 400);
      const k = line.slice(0, eq).toLowerCase().replace(/\s+/g, " ").trim().replace(/\s*\?+$/, "").trim();
      const v = line.slice(eq + 1).toUpperCase().replace(/\s+/g, "").trim();
      if (k.length < 2 || k.length > 120 || !v || v.length > 120) return json({ error: "bad length" }, 400);
      const saved = await addLiveLines(env, [{ k, v }]);
      return json({ ok: true, saved, key: k, value: v, count: (await getLiveLines(env)).length }, 200);
    }

    // Scanner (Owner): viele Zeilen auf einmal: {mode:"live_add_many", key:<ADMIN_KEY>, lines:["frage = ANTWORT", ...]}
    if (body.mode === "live_add_many") {
      if (!env.ADMIN_KEY || body.key !== env.ADMIN_KEY) return json({ error: "forbidden" }, 403);
      if (!env.TEMP_MEMORY) return json({ error: "no kv" }, 500);
      const raw = Array.isArray(body.lines) ? body.lines.slice(0, 150) : [];
      const parsed = [];
      for (const l of raw) {
        const line = String(l || "");
        const eq = line.indexOf("=");
        if (eq === -1) continue;
        const k = line.slice(0, eq).toLowerCase().replace(/\s+/g, " ").trim().replace(/\s*\?+$/, "").trim();
        const v = line.slice(eq + 1).toUpperCase().replace(/\s+/g, "").trim();
        if (k.length < 2 || k.length > 120 || !v || v.length > 120) continue;
        parsed.push({ k, v });
      }
      const changed = await addLiveLines(env, parsed);
      return json({ ok: true, sent: raw.length, valid: parsed.length, changed, count: (await getLiveLines(env)).length }, 200);
    }

    // Live-Datenbank aufräumen: {mode:"live_delete", key:<ADMIN_KEY>, line:"festivora exist"} oder {…, all:true}
    if (body.mode === "live_delete") {
      if (!env.ADMIN_KEY || body.key !== env.ADMIN_KEY) return json({ error: "forbidden" }, 403);
      if (!env.TEMP_MEMORY) return json({ error: "no kv" }, 500);
      const cur = await getLiveLines(env, true);
      const kept = body.all ? [] : cur.filter(l => l.k !== String(body.line || "").toLowerCase().trim());
      await env.TEMP_MEMORY.put(LIVE_KEY, JSON.stringify(kept));
      liveCache = { at: Date.now(), lines: kept };
      return json({ ok: true, removed: cur.length - kept.length, left: kept.length }, 200);
    }

    // Exist-Tracker: Lua-Script schickt alle Exist-Zahlen (Trade Plaza), landet in KV
    if (body.mode === "exist_snapshot") {
      if (env.SCAN_KEY && body.key !== env.SCAN_KEY) return json({ error: "forbidden" }, 403);
      if (!env.TEMP_MEMORY) return json({ error: "no kv" }, 500);
      const d = body.data;
      if (!d || typeof d !== "object" || Array.isArray(d)) return json({ error: "no data" }, 400);
      const names = Object.keys(d);
      if (names.length < 5 || names.length > 600) return json({ error: "bad size" }, 400);
      const clean = {};
      for (const n of names) {
        const v = d[n];
        if (!v || !Number.isFinite(Number(v.t))) continue;
        const m = {};
        for (const [k, c] of Object.entries(v.m || {})) if (Number.isFinite(Number(c))) m[String(k).slice(0, 20)] = Number(c);
        clean[String(n).slice(0, 60)] = { t: Number(v.t), m };
      }
      const snap = { ts: Date.now(), data: clean };
      await env.TEMP_MEMORY.put(SNAP_KEY, JSON.stringify(snap));
      snapCache = { at: Date.now(), snap };
      return json({ ok: true, names: Object.keys(clean).length, ts: snap.ts }, 200);
    }

    let question = typeof body.question === "string" ? body.question.trim() : "";
    if (!question) return json({ error: "No question provided" }, 400);

    const userId = typeof body.userId === "string" && body.userId.trim()
      ? body.userId.trim().toLowerCase()
      : "sammy";

    // Spiel-Meldungen ("Sammy added … stock", "You locked your base …"): keine KI, kein unknown.txt, leere Antwort
    if (await isGameNotice(question, ctx)) {
      return json({ ignored: true, answer: "", answers: [], provider: "ignored", confidence: 0 }, 200);
    }

    // ── Listener-Modus: Sammys Nachrichten still mitlesen und Fakten speichern ──
    // Antwortet sofort, die KI arbeitet im Hintergrund (ctx.waitUntil) und blockiert keine Riddle-Antworten.
    if (body.mode === "listen") {
      ctx.waitUntil(listenAndStore(env, userId, question).catch(e => console.error(`[LISTEN] ${e}`)));
      return json({ ok: true }, 200);
    }

    let suffix = "";
    // "+123" am Ende = Anhängsel (OTEX Sender). Ist die ganze Frage aber eine Rechenaufgabe ("what is 100+32"), ist das KEIN Anhängsel.
    const match = calcExpr(question) ? null : question.match(/\s*\+(\d+)\s*$/);
    if (match) {
      suffix = match[1];
      question = question.slice(0, match.index).trim();
    }

    // Live-Event-Board (vom Redeemer mitgeschickt)
    if (body.board) {
      const bAns = boardAnswer(question, body.board);
      if (bAns) return replyAnswers(bAns, suffix, "event-board", 100);
    }

    // Live-Stock der Limited-Items (vom Redeemer mitgeschickt)
    if (body.stock) {
      const sAns = stockAnswer(question, body.stock);
      if (sAns) return replyAnswers(sAns, suffix, "limited-stock", 100);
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

    question = normalizeEmoji(question);
    if (slots.length && looksForeign(question)) {
      const tr = await translateToEnglish(question, slots);
      if (tr) question = tr;
    }

    const rejectedRaw = Array.isArray(body.rejected) ? body.rejected.slice(0, 12) : [];
    const rej = new Set(rejectedRaw.map(x => String(x).toUpperCase().replace(/[^A-Z0-9]/g, "")).filter(Boolean));
    const notRej = base => !rej.size || expandAnswers([base], suffix).some(x => !rej.has(String(x).toUpperCase().replace(/[^A-Z0-9]/g, "")));

    const memories = await getAllMemories(kv, userId);
    const memoryFacts = buildMemoryFacts(memories);

    if (memories.length && intent?.action === "query") {
      const requested = memories.find(m =>
        !intent.category || m.category === String(intent.category).toLowerCase()
      );
      if (requested) return replyAnswers([requested.value], suffix, "temporary-memory", 100);
    }

    // Direkter Abgleich ohne KI: Live-Memory → exakt → gleiche Bedeutung/Wörter → Typos → mehrere Teilfragen einzeln
    let db = null;
    try {
      db = await loadDBLive(env, ctx);
      const memIdx = buildMemoryIndex(memories);
      { const rw = scrambleRewrite(db, question); if (rw) question = rw; }
      let direct = withAlts(db, question, await resolvePart(db, question, memIdx));
      // Steht die ganze Frage nicht exakt in der DB, aber sie hat mehrere Teilfragen (; | ? usw.), gewinnt die Zerlegung vor dem unscharfen Gesamt-Treffer
      if ((!direct || direct.via !== "database") && splitParts(question).length > 1) direct = (await resolveParts(db, question, memIdx)) || direct;
      if (!direct) direct = await resolveParts(db, question, memIdx);
      // "What is the new op limited quantity": Steht "new/latest/current" nicht in der DB-Zeile, ohne dieses Wort noch einmal suchen
      if (!direct && /\b(new|newest|newer|latest|current|currently)\b/i.test(question)) {
        const alt = question.replace(/\b(new|newest|newer|latest|current|currently)\b\s*/gi, "").replace(/\s+/g, " ").trim();
        if (alt && alt !== question) direct = withAlts(db, alt, await resolvePart(db, alt, memIdx)) || await resolveParts(db, alt, memIdx);
      }
      if (direct) {
        const fresh = direct.answers.filter(notRej);
        if (fresh.length) return replyAnswers(fresh, suffix, direct.via, direct.conf);
      }
    } catch (e) {
      console.error(`[OTEX] direct lookup error: ${e}`);
    }

    let retr = { parts: [question], useSubset: false, support: new Map(), text: "", nearest: [] };
    try { if (db) retr = retrieveFor(db, question); } catch (e) { console.error(`[RETRIEVE] ${e}`); }

    try {
      if (!db) db = await loadDBLive(env, ctx);
      const result = await askAI(question, env, memoryFacts, memories.map(m => m.value), { db, retr, support: retr.support, rejected: [], avoid: [...rej] });
      if (rej.size) {
        result.answers = result.answers.filter(a => !rej.has(String(a).toUpperCase().replace(/[^A-Z0-9]/g, "")));
        if (!result.answers.length) throw new Error("only already rejected answers");
      }
      // Teilweise gelöst: Rest zur Analyse loggen
      if (result.unknown && env.GITHUB_TOKEN) ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN, analyzeUnknown(retr, result.needs)));
      return replyAnswers(result.answers, suffix, result.provider, result.confidence);
    } catch (err) {
      console.error(`[OTEX] AI failed: ${err}`);
      if (env.GITHUB_TOKEN) ctx.waitUntil(logUnknown(question, env.GITHUB_TOKEN, analyzeUnknown(retr, err.needs)));
      if (intent?.action === "query" && memories.length) {
        return replyAnswers([memories[0].value], suffix, "temporary-memory", 100);
      }
      const out = { error: "All providers failed", detail: String(err) };
      if (err.needs && err.needs.length) out.missing = err.needs;
      return json(out, 502);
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
