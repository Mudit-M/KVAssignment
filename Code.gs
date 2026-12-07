/**
 * =========================================================================
 * KID'S QUEST STUDIO — v5.3 (Stable — Merged Edition)
 * =========================================================================
 * - Single Source of Truth: Update model IDs strictly in MODEL_CONFIG below.
 * - Parameter-Safe Payloads: Omits deprecated sampling/thinking parameters
 *   (temperature, thinkingBudget, OpenAI max_tokens) to prevent HTTP 400s.
 * - Direct synchronous execution with adaptive light-first routing.
 * - v5.1: connected story-arc prompting; locked-identity guest builder
 *   (Index.html shared between parent and guest views, admin controls
 *   hidden by mode); guest feedback capture; non-blocking guest usage/
 *   token logging; AI routing reorganized by cost tier.
 * - v5.2: Speed Mode (Kumon/Kangaroo-style, orthogonal to RSM Rigor);
 *   About page explaining difficulty + the three modes; admin access now
 *   requires its own secret ?admin= token (a bare/stripped URL no longer
 *   means "owner"); web-based Guest Access panel (create/list/revoke
 *   guest links without touching the Apps Script editor); unified Usage
 *   Log covering owner AND guest generations; per-question structured
 *   diagrams (bar/number-line/icon/array) and a themed mission
 *   illustration, both rendered client-side with no added API cost.
 * - v5.3: reconciled with the parallel "main" branch's independently-built
 *   mastery-tracking system — LockService around every publish/submit
 *   (prevents code/ID race conditions); quests archived to Drive with a
 *   lightweight Script-Property pointer (QUEST_PTR_, legacy ASSIGNMENT_
 *   fallback preserved) instead of storing full quest JSON in Properties;
 *   per-question hints + a numeric question type; a deterministic,
 *   code-verified question generator for the seeded curriculum node
 *   G3-MATH-BAR-01 (used by the nightly planner, not the manual UI);
 *   real QuestionAttempts/MasteryState logging and a 3 AM nightly
 *   pre-build trigger. webapp access changed to ANYONE_ANONYMOUS so guest
 *   links actually work for parents without a Google account tied to this
 *   project — the secret ?admin= token is now the only thing standing
 *   between a visitor and the admin console, not account identity.
 * =========================================================================
 */

const DEFAULT_SPREADSHEET_ID = "1UIKs1VK9YQED9WqbUDRjlzT-mkvL_Ux8BwGe906C9uU";
const DEFAULT_COURSE_ID = "876498128301";
const DEFAULT_FOLDER_ID = "1IOQNJA88pGzgsF7xrBd_YxaL9HkJxuIe";
const DEFAULT_PARENT_PIN = "2026";

/**
 * 1. CENTRAL MODEL REGISTRY
 */
const MODEL_CONFIG = {
  gemini: {
    light: "gemini-3.5-flash-lite",
    heavy: "gemini-3.8-flash",
    backup: "gemini-3.1-flash-lite"
  },
  openai: {
    light: "gpt-6-luna",            // Standard quests & open-ended grading
    heavy: "gpt-6.2-astra"          // RSM/AoPS, Difficulty 7+, or 20-Q quests (upgraded from gpt-6.1-terra)
  },
  claude: {
    light: "claude-haiku-5-5",      // Standard quests & open-ended grading
    heavy: "claude-opus-5-5"        // RSM/AoPS, Difficulty 7+, or 20-Q quests (upgraded from claude-haiku-5-5)
  }
};

function assertOwner_(pin) {
  const savedPin = PropertiesService.getScriptProperties().getProperty("PARENT_PIN") || DEFAULT_PARENT_PIN;
  if (String(pin || "").trim() !== String(savedPin).trim()) {
    throw new Error("Invalid Parent PIN. Check the PIN box in the top-right header.");
  }
}

/**
 * GUEST BUILDER AUTH (separate from the parent PIN — never exposed to guests).
 * A guest key is a personal, hard-to-guess token bound to exactly one student
 * name, minted ONLY from the Apps Script editor via addGuestKey(). Any web
 * call carrying a guestKey has its studentName *derived from the key*, never
 * trusted from the client — this is what stops a guest link from being used
 * to spoof "Kavya" and reach Classroom posting or the master tracking sheet.
 */
const GUEST_WEEKLY_CAP = 3; // soft cap on guest-initiated generations per week, protects your free LLM quota

function getGuestKeyMap_() {
  const raw = PropertiesService.getScriptProperties().getProperty("GUEST_KEYS");
  return raw ? JSON.parse(raw) : {};
}

/**
 * Guest key map values used to be plain strings (just the name). Reading
 * through this helper means older keys (e.g. Naissa's, created before grade
 * support existed) keep working without a migration step.
 */
function resolveGuestEntry_(map, key) {
  const entry = map[String(key || "").trim()];
  if (!entry) return null;
  if (typeof entry === "string") {
    return { studentName: entry, gradeLevel: "3rd Grade" };
  }
  return { studentName: entry.studentName, gradeLevel: entry.gradeLevel || "3rd Grade" };
}

/**
 * The bare web app URL (no params) used to mean "owner" — so stripping a
 * guest's ?build= key off their link handed them your whole admin console.
 * Now owner access needs its OWN secret token, generated once and stored in
 * Script Properties, never guessable like a dropped query param would be.
 */
const ADMIN_KEY_PROP = "ADMIN_ACCESS_KEY";

function getAdminKey_() {
  const props = PropertiesService.getScriptProperties();
  let key = props.getProperty(ADMIN_KEY_PROP);
  if (!key) {
    key = Utilities.getUuid().replace(/-/g, "").slice(0, 20);
    props.setProperty(ADMIN_KEY_PROP, key);
  }
  return key;
}

/**
 * ADMIN ONLY — run manually from the Apps Script editor once, then check
 * View > Executions (or Logger) for the logged URL. That's your private
 * admin link going forward — bookmark it instead of the bare /exec or /dev
 * URL. Safe to run again any time; it won't change the token once it exists.
 */
function showAdminLink() {
  const url = ScriptApp.getService().getUrl();
  Logger.log(`🔐 Your private admin link:\n${url}?admin=${getAdminKey_()}`);
}

/**
 * ADMIN ONLY — invalidates your current admin link (e.g. if you think it
 * leaked) and generates a fresh one. Run this, then run showAdminLink()
 * again to get the new URL.
 */
function rotateAdminKey() {
  PropertiesService.getScriptProperties().deleteProperty(ADMIN_KEY_PROP);
  Logger.log("🔄 Admin key rotated. Run showAdminLink() to get your new URL.");
}

/**
 * ADMIN ONLY — run manually from the Apps Script editor, never from a web page.
 * Example: addGuestKey("naissa2026", "Naissa")
 * Then share: <web app URL>?build=naissa2026
 */
function addGuestKey(key, studentName, gradeLevel) {
  if (!key || !studentName) throw new Error("addGuestKey(key, studentName) needs both arguments.");
  if (String(studentName).trim().toLowerCase() === "kavya") {
    throw new Error("Guest keys cannot be bound to 'Kavya'.");
  }
  const map = getGuestKeyMap_();
  map[String(key).trim()] = {
    studentName: String(studentName).trim(),
    gradeLevel: (gradeLevel && String(gradeLevel).trim()) || "3rd Grade"
  };
  PropertiesService.getScriptProperties().setProperty("GUEST_KEYS", JSON.stringify(map));
  Logger.log(`✅ Guest key "${key}" -> "${studentName}" registered.`);
}

/**
 * ADMIN ONLY — one-time setup wrapper. The editor's Run button always calls
 * the selected function with zero arguments, so addGuestKey(key, name) can't
 * be run directly from the picker. Select THIS function and Run instead.
 * Safe to delete after running once — it's not used anywhere else.
 */
function setupNaissaKey() {
  addGuestKey("naissa2026", "Naissa");
}

function assertGuestKey_(guestKey) {
  const entry = resolveGuestEntry_(getGuestKeyMap_(), guestKey);
  if (!entry) {
    throw new Error("This practice link isn't recognized. Ask Kavya's dad for a fresh one.");
  }
  return entry.studentName;
}

function normalizePublishedWebAppUrl_(value) {
  const url = String(value || "").trim();
  const match = url.match(/^https:\/\/script\.google\.com\/(?:macros|a\/macros\/[A-Za-z0-9.-]+|a\/[A-Za-z0-9.-]+\/macros)\/s\/[A-Za-z0-9_-]+\/exec\/?$/);
  return match ? url.replace(/\/$/, "") : "";
}

function guestLinkBaseUrl_(serviceUrl) {
  return normalizePublishedWebAppUrl_(serviceUrl) ||
    normalizePublishedWebAppUrl_(PropertiesService.getScriptProperties().getProperty("PUBLISHED_WEB_APP_URL"));
}

function setPublishedGuestUrlFromWebApp(parentPin, url) {
  assertOwner_(parentPin);
  const publishedUrl = normalizePublishedWebAppUrl_(url);
  if (!publishedUrl) {
    throw new Error("Enter the Web app URL ending in /exec from Deploy → Manage deployments.");
  }
  PropertiesService.getScriptProperties().setProperty("PUBLISHED_WEB_APP_URL", publishedUrl);
  return publishedUrl;
}

/**
 * WEB-UI VERSION of addGuestKey — callable from the admin page's "Guest
 * Access" box instead of the Apps Script editor. PIN-gated (owner only).
 * Auto-generates a short, URL-safe key from the name + a random suffix so
 * two friends with the same first name never collide.
 */
function createGuestLinkFromWebApp(parentPin, studentName, gradeLevel) {
  assertOwner_(parentPin);
  if (!guestLinkBaseUrl_(ScriptApp.getService().getUrl())) {
    throw new Error("Set the published Web app URL before creating a guest link.");
  }
  const name = String(studentName || "").trim();
  if (!name) throw new Error("Enter a name for the friend first.");
  if (name.toLowerCase() === "kavya") throw new Error("Guest keys cannot be bound to 'Kavya'.");

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16) || "friend";
  const suffix = Math.random().toString(36).slice(2, 6);
  const key = `${slug}${suffix}`;
  const grade = (gradeLevel && String(gradeLevel).trim()) || "3rd Grade";

  addGuestKey(key, name, grade);
  return { key: key, studentName: name, gradeLevel: grade };
}

/**
 * Returns every active guest key -> name pair so the admin page can show a
 * "who already has a link" list without digging through Script Properties.
 * PIN-gated (owner only) — guests never see other guests' links.
 */
function listGuestLinksFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const map = getGuestKeyMap_();
  const keys = Object.keys(map);
  const usageByKey = summarizeGuestUsage_(keys);
  return keys.map(function(key) {
    const entry = resolveGuestEntry_(map, key);
    return { key: key, studentName: entry.studentName, gradeLevel: entry.gradeLevel, usage: usageByKey.get(key) || null };
  });
}

function summarizeGuestUsage_(keys) {
  const summaries = new Map();
  if (!keys.length) return summaries;

  try {
    const props = PropertiesService.getScriptProperties();
    const rates = readGuestModelRates_(props.getProperty("GUEST_MODEL_RATES_USD"));
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName("Usage Log");
    keys.forEach(function(key) {
      summaries.set(key, {
        generations: 0, recentGenerations: 0, higherCostGenerations: 0,
        tokens: 0, missingTokens: 0, pricedGenerations: 0, estimatedUsd: 0, modelCounts: []
      });
    });
    if (!sheet) return summaries;

    const cutoff = Utilities.formatDate(new Date(Date.now() - 7 * 86400000), "America/New_York", "yyyy-MM-dd HH:mm");
    const countsByKey = new Map(keys.map(function(key) { return [key, new Map()]; }));
    sheet.getDataRange().getValues().slice(1).forEach(function(row) {
      const key = String(row[2] || "");
      const usage = summaries.get(key);
      if (row[1] !== "Guest" || !usage) return;

      const model = String(row[4] || "Unknown model");
      const input = Math.max(0, Number(row[6]) || 0);
      const output = Math.max(0, Number(row[7]) || 0);
      const total = Math.max(input + output, Number(row[8]) || 0);
      const date = row[0] instanceof Date
        ? Utilities.formatDate(row[0], "America/New_York", "yyyy-MM-dd HH:mm")
        : String(row[0] || "").replace(/^'/, "");

      usage.generations++;
      if (date >= cutoff) usage.recentGenerations++;
      if (/^(?:gpt-|claude-)/i.test(model) || model === MODEL_CONFIG.gemini.heavy) usage.higherCostGenerations++;
      usage.tokens += total;
      if (!total) usage.missingTokens++;

      const rate = rates.get(model);
      if (rate && input + output > 0) {
        usage.pricedGenerations++;
        usage.estimatedUsd += (input * rate.input + output * rate.output) / 1000000;
      }

      const modelCounts = countsByKey.get(key);
      modelCounts.set(model, (modelCounts.get(model) || 0) + 1);
    });

    summaries.forEach(function(usage, key) {
      usage.modelCounts = Array.from(countsByKey.get(key), function(pair) {
        return { model: pair[0], count: pair[1] };
      }).sort(function(a, b) { return b.count - a.count; });
    });
    return summaries;
  } catch (e) {
    Logger.log("Could not summarize guest usage: " + e.message);
    return new Map();
  }
}

function readGuestModelRates_(raw) {
  const rates = new Map();
  if (!raw) return rates;
  try {
    const config = JSON.parse(raw) || {};
    Object.keys(config).forEach(function(model) {
      const rate = config[model];
      if (rate && Number.isFinite(rate.input) && rate.input >= 0 &&
          Number.isFinite(rate.output) && rate.output >= 0) {
        rates.set(model, rate);
      }
    });
  } catch (e) {
    Logger.log("Could not read guest model rates: " + e.message);
  }
  return rates;
}

/**
 * ADMIN QUICK LINKS — resolves the Drive quest-archive folder and the key
 * tabs inside the tracking spreadsheet to real URLs at call time (so this
 * never goes stale if the spreadsheet/folder is ever recreated). PIN-gated.
 */
function getAdminQuickLinksFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const folderId = props.getProperty("ASSIGNMENTS_FOLDER_ID") || DEFAULT_FOLDER_ID;

  const links = [
    { label: "📁 Quest Archive", url: `https://drive.google.com/drive/folders/${folderId}` }
  ];

  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    links.push({ label: "📊 Spreadsheet", url: ss.getUrl() });

    [
      ["Assignments Tracker", "📝 Assignments Tracker"],
      ["Usage Log", "📈 Usage Log"],
      ["Guest Tracker", "👥 Guest Tracker"],
      ["MasteryState", "🎯 Mastery State"]
    ].forEach(function(pair) {
      const sheet = ss.getSheetByName(pair[0]);
      if (sheet) {
        links.push({ label: pair[1], url: `${ss.getUrl()}#gid=${sheet.getSheetId()}` });
      }
    });
  } catch (e) {
    Logger.log("⚠️ Could not resolve spreadsheet quick links: " + e.message);
  }

  return links;
}

/**
 * Revokes a guest key so its link stops working. PIN-gated (owner only).
 */
function removeGuestLinkFromWebApp(parentPin, key) {
  assertOwner_(parentPin);
  const map = getGuestKeyMap_();
  delete map[String(key || "").trim()];
  PropertiesService.getScriptProperties().setProperty("GUEST_KEYS", JSON.stringify(map));
}

/**
 * Logs EVERY generation — yours and guests' — (date, who, model, token usage)
 * to a "Usage Log" sheet. The soft weekly cap/counter only tracks GUEST
 * generations (your own runs never count against it or inflate it). Never
 * throws/blocks. Returns { weekCount, capLimit, overCap } for guest calls so
 * the guest page can show a non-blocking warning once the soft cap is
 * passed; returns null for owner calls (no cap applies to you).
 */
function logUsage_(guestKey, studentName, model, usage, isComplex) {
  const props = PropertiesService.getScriptProperties();
  const isGuest = Boolean(guestKey);
  let weekCount = null;
  if (isGuest) {
    const weekKey = "GUEST_GEN_COUNT_" + Utilities.formatDate(new Date(), "America/New_York", "YYYY-ww");
    weekCount = parseInt(props.getProperty(weekKey) || "0", 10) + 1;
    props.setProperty(weekKey, String(weekCount));
  }

  try {
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let sheet = ss.getSheetByName("Usage Log");
    if (!sheet) {
      sheet = ss.insertSheet("Usage Log");
      sheet.appendRow(["Date", "Who", "Guest Key", "Student Name", "Model", "Complex Tier", "Prompt Tokens", "Completion Tokens", "Total Tokens", "Guest Week Count So Far"]);
    }
    // Leading apostrophe forces Sheets to store this as literal text instead
    // of auto-detecting it as a date/time value and re-rendering it with the
    // spreadsheet's own (non-zero-padded) date format — same idiom as typing
    // '06:33 manually in the Sheets UI. The apostrophe itself is never shown.
    const date = "'" + Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");
    const u = usage || {};
    sheet.appendRow([
      date, isGuest ? "Guest" : "Owner", guestKey || "", studentName || "", model || "", Boolean(isComplex),
      u.promptTokens || 0, u.completionTokens || 0, u.totalTokens || 0, weekCount === null ? "" : weekCount
    ]);
  } catch (e) {
    Logger.log("⚠️ Could not log usage: " + e.message);
  }

  return isGuest ? { weekCount: weekCount, capLimit: GUEST_WEEKLY_CAP, overCap: weekCount > GUEST_WEEKLY_CAP } : null;
}

function setGeminiApiKey(apiKey) {
  if (!apiKey || (!apiKey.startsWith("AIza") && !apiKey.startsWith("AQ."))) {
    throw new Error("Invalid Gemini API key format. Expected key starting with 'AQ.' or 'AIza'.");
  }
  PropertiesService.getScriptProperties().setProperty("GEMINI_API_KEY", apiKey.trim());
  Logger.log("✅ GEMINI_API_KEY updated.");
}

function setOpenAiApiKey(apiKey) {
  if (!apiKey || !apiKey.startsWith("sk-")) {
    throw new Error("Invalid OpenAI API key format. Expected key starting with 'sk-'.");
  }
  PropertiesService.getScriptProperties().setProperty("OPENAI_API_KEY", apiKey.trim());
  Logger.log("✅ OPENAI_API_KEY updated.");
}

function setClaudeApiKey(apiKey) {
  if (!apiKey || !apiKey.startsWith("sk-ant-")) {
    throw new Error("Invalid Anthropic Claude API key format. Expected key starting with 'sk-ant-'.");
  }
  PropertiesService.getScriptProperties().setProperty("ANTHROPIC_API_KEY", apiKey.trim());
  Logger.log("✅ ANTHROPIC_API_KEY updated.");
}

function setParentPin(newPin) {
  if (!newPin || String(newPin).trim().length < 4) {
    throw new Error("Parent PIN must be at least 4 characters.");
  }
  PropertiesService.getScriptProperties().setProperty("PARENT_PIN", String(newPin).trim());
  Logger.log("✅ PARENT_PIN updated.");
}

/**
 * DUAL-PAGE ROUTER
 */
/**
 * DUAL-PAGE ROUTER
 * - ?page=about -> About.html (Architecture & how-it-works page)
 * - ?quest=A15  -> QuestPlayer.html (Student/Guest standalone page)
 * - ?about=1    -> About.html (static, no-auth info page for any viewer)
 * - ?admin=key  -> Index.html (owner quest builder)
 * - ?build=key  -> Index.html (guest quest builder)
 */
function doGet(e) {
  const params = (e && e.parameter) || {};
  const page = String(params.page || "").trim().toLowerCase();
  if (page === "about" || params.about === "1") {
    return HtmlService.createHtmlOutputFromFile("About")
      .setTitle("About Kid's Quest Studio")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }

  const questId = e && e.parameter && e.parameter.quest ? String(e.parameter.quest).trim() : "";
  if (questId) {
    const template = HtmlService.createTemplateFromFile("QuestPlayer");
    template.questId = questId;
    return template.evaluate()
      .setTitle("Kid's Quest Studio | Quest")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }

  const buildKey = e && e.parameter && e.parameter.build ? String(e.parameter.build).trim() : "";
  const adminKey = e && e.parameter && e.parameter.admin ? String(e.parameter.admin).trim() : "";
  const isOwner = adminKey && adminKey === getAdminKey_();
  const boundEntry = buildKey ? resolveGuestEntry_(getGuestKeyMap_(), buildKey) : null;
  const boundName = boundEntry ? boundEntry.studentName : "";
  const boundGrade = boundEntry ? boundEntry.gradeLevel : "3rd Grade";

  // Bare URL (no admin token, no guest key — including a guest link with its
  // ?build= stripped off) now lands on the locked screen, NOT the console.
  let mode;
  if (isOwner) {
    mode = "owner";
  } else if (buildKey) {
    mode = boundName ? "guest" : "guest_invalid";
  } else {
    mode = "guest_invalid";
  }

  // Single shared template (Index.html) for both the parent and the guest
  // builder — same generation options maintained in one place; mode just
  // controls which admin-only controls (PIN, Classroom button) render.
  const template = HtmlService.createTemplateFromFile("Index");
  template.mode = mode;
  template.guestKey = buildKey;
  template.lockedName = boundName;
  template.lockedGrade = boundGrade;
  const appUrl = ScriptApp.getService().getUrl();
  template.appUrl = appUrl;
  template.guestLinkBaseUrl = isOwner ? guestLinkBaseUrl_(appUrl) : "";
  template.showGuestUrlSettings = isOwner && !normalizePublishedWebAppUrl_(appUrl);

  return template.evaluate()
    .setTitle(mode === "owner" ? "Kid's Quest Studio 🧭✨" : "Practice Quest Builder 🧭")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/**
 * =========================================================================
 * 2. DETERMINISTIC SEED GENERATORS & 1,000-RUN INVARIANT UNIT TEST
 * =========================================================================
 */
function randInt_(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randChoice_(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

/**
 * Deterministic generator for G3-MATH-BAR-01:
 * B = k * u + d (k in {2,3,4}, u in [6,15], d in {0,4,5,6,8,9,10,12})
 * T = (k + 1) * u + d (always given)
 * targetType in {"B", "diff"}
 */
function generateBar01Seed_(stageIndex, totalCount) {
  const ratio = totalCount > 1 ? stageIndex / (totalCount - 1) : 0.5;
  let stage = "Core Challenge";
  if (ratio < 0.3) stage = "Warm-up";
  else if (ratio >= 0.7) stage = "Boss Level";

  let u, k, d;
  if (stage === "Warm-up") {
    u = randInt_(6, 10);
    k = randChoice_([2, 3]);
    d = 0;
  } else if (stage === "Core Challenge") {
    u = randInt_(7, 13);
    k = randChoice_([2, 3]);
    d = randChoice_([4, 5, 6, 8]);
  } else {
    u = randInt_(9, 15);
    k = randChoice_([3, 4]);
    d = randChoice_([6, 8, 9, 10, 12]);
  }

  const A = u;
  const B = k * u + d;
  const T = A + B;
  const targetType = (stage === "Warm-up") ? "B" : randChoice_(["B", "diff"]);
  const answer = (targetType === "B") ? B : (B - A);

  const visualSpec = {
    type: "bar_model",
    bars: [
      { label: "Smaller (A)", units: 1, unitValue: "?", offset: 0, offsetLabel: "" },
      { label: "Larger (B)", units: k, unitValue: "?", offset: d, offsetLabel: d > 0 ? ("+" + d) : "" }
    ],
    totalBracket: { value: String(T) },
    targetLabel: targetType === "B" ? "Find Larger (B)" : "Find Difference (B − A)"
  };

  return {
    subskillId: "G3-MATH-BAR-01",
    archetype: "multiplicative_comparison_known_total",
    stage: stage,
    params: { u: u, k: k, d: d, T: T, A: A, B: B, targetType: targetType },
    answer: String(answer),
    visualSpec: visualSpec
  };
}

/**
 * Run ONCE in Apps Script Editor to prove 1,000 BAR-01 generations pass every bound.
 */
function test_bar01Seed1000() {
  for (let i = 0; i < 1000; i++) {
    const seed = generateBar01Seed_(i % 10, 10);
    const p = seed.params;
    const ans = Number(seed.answer);

    if (!Number.isInteger(p.u) || p.u < 6 || p.u > 15) {
      throw new Error("Run " + i + ": u out of bounds -> " + p.u);
    }
    if ([2, 3, 4].indexOf(p.k) === -1) {
      throw new Error("Run " + i + ": k out of bounds -> " + p.k);
    }
    if (p.d < 0 || !Number.isInteger(p.d)) {
      throw new Error("Run " + i + ": d invalid -> " + p.d);
    }
    if (p.B <= p.A) {
      throw new Error("Run " + i + ": B must be > A -> A=" + p.A + ", B=" + p.B);
    }
    if (p.A + p.B !== p.T) {
      throw new Error("Run " + i + ": A + B != T");
    }
    if (!Number.isInteger(ans) || ans <= 0) {
      throw new Error("Run " + i + ": answer invalid -> " + ans);
    }
    if (p.targetType === "B" && ans !== p.B) {
      throw new Error("Run " + i + ": target B mismatch");
    }
    if (p.targetType === "diff" && ans !== (p.B - p.A)) {
      throw new Error("Run " + i + ": target diff mismatch");
    }
  }
  Logger.log("✅ PASS: All 1,000 G3-MATH-BAR-01 seed generations passed every integer & bound invariant.");
  return "PASS: 1,000 runs verified.";
}

/**
 * =========================================================================
 * 3. OPTION 2: CODE-FIRST GATE + CONDITIONAL LLM REPAIR VERIFIER
 * =========================================================================
 */
function containsBannedPhrasing_(text) {
  const bannedPatterns = [
    /\btimes\s+more\s+than\b/i,
    /\btimes\s+greater\s+than\b/i,
    /\btimes\s+fewer\s+than\b/i,
    /\btimes\s+less\s+than\b/i,
    /\bgave\s+away\s+a\s+third\b/i
  ];
  for (let i = 0; i < bannedPatterns.length; i++) {
    if (bannedPatterns[i].test(text)) {
      return bannedPatterns[i].toString();
    }
  }
  return null;
}

/**
 * Zero-cost, 0ms deterministic QA check for G3-MATH-BAR-01 stories.
 */
function verifyBar01StoryDeterministic_(seed, questionText) {
  const q = String(questionText || "");
  if (!q || q.indexOf("?") === -1) return "Missing question mark";

  const banned = containsBannedPhrasing_(q);
  if (banned) return "Banned phrasing (" + banned + ")";

  const totalRegex = new RegExp("\\b" + seed.params.T + "\\b");
  if (!totalRegex.test(q)) return "Missing total T=" + seed.params.T;

  if (seed.params.d > 0) {
    const offsetRegex = new RegExp("\\b" + seed.params.d + "\\b");
    if (!offsetRegex.test(q)) return "Missing offset d=" + seed.params.d;
  }

  const kWords = {
    2: ["2", "twice", "two times", "double"],
    3: ["3", "three times", "triple"],
    4: ["4", "four times"]
  };
  const allowedK = kWords[seed.params.k] || [String(seed.params.k)];
  const hasK = allowedK.some(function(w) {
    return new RegExp("\\b" + w + "\\b", "i").test(q);
  });
  if (!hasK) return "Missing multiplier k=" + seed.params.k;

  return null;
}

/**
 * Batched LLM repair called ONLY for the subset of items that failed deterministic check.
 */
function repairFailedBar01Items_(routingMode, theme, studentName, failedEntries) {
  const systemInstruction = [
    `You are rewriting defective Grade 3 math word problems for ${studentName}.`,
    "Fix ONLY the listed failed items so each problem strictly satisfies its exact (k, d, T, targetType) parameters:",
    "- Use '<k> times as many <items> as' (NEVER 'times more than').",
    "- Include exact integer T and (if d > 0) exact integer d.",
    "- If targetType == 'B', ask for the larger entity's total. If targetType == 'diff', ask how many more the larger entity has than the smaller entity."
  ].join("\n");

  const promptText = `Theme: ${theme}\nRewrite these failed items:\n` + failedEntries.map(function(entry) {
    return JSON.stringify({
      index: entry.index,
      reasonItFailed: entry.reason,
      requiredParams: entry.seed.params,
      previousDraft: entry.item.question
    });
  }).join("\n");

  const schema = {
    type: "OBJECT",
    properties: {
      repaired: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            index: { type: "INTEGER" },
            entityA: { type: "STRING" },
            entityB: { type: "STRING" },
            question: { type: "STRING" },
            hints: { type: "ARRAY", items: { type: "STRING" } },
            explanation: { type: "STRING" }
          },
          required: ["index", "entityA", "entityB", "question", "hints", "explanation"]
        }
      }
    },
    required: ["repaired"]
  };

  const res = callLlmJson_(routingMode, systemInstruction, promptText, schema, false);
  return res.data.repaired || [];
}

/**
 * =========================================================================
 * UNIFIED ADAPTIVE LIGHT-FIRST MULTI-PROVIDER LLM ROUTER
 * =========================================================================
 */
function callLlmJson_(routingMode, systemInstruction, userPrompt, responseSchema, isComplex) {
  const mode = routingMode || "gemini_only";
  const complex = Boolean(isComplex);
  const props = PropertiesService.getScriptProperties();
  const geminiKey = (props.getProperty("GEMINI_API_KEY") || "").trim();
  const openaiKey = (props.getProperty("OPENAI_API_KEY") || "").trim();
  const claudeKey = (props.getProperty("ANTHROPIC_API_KEY") || "").trim();

  const usesGemini = ["gemini_only", "gemini_openai", "gemini_claude", "all"].indexOf(mode) !== -1;
  const usesOpenAi = ["openai_only", "gemini_openai", "all"].indexOf(mode) !== -1;
  const usesClaude = ["claude_only", "gemini_claude", "all"].indexOf(mode) !== -1;

  if (usesGemini && (!geminiKey || geminiKey === "PASTE_YOUR_AI_STUDIO_API_KEY_HERE")) {
    throw new Error("GEMINI_API_KEY is missing in Project Settings > Script Properties.");
  }
  if ((mode === "openai_only" || mode === "gemini_openai") && !openaiKey) {
    throw new Error("OPENAI_API_KEY is missing in Project Settings > Script Properties.");
  }
  if ((mode === "claude_only" || mode === "gemini_claude") && !claudeKey) {
    throw new Error("ANTHROPIC_API_KEY is missing in Project Settings > Script Properties.");
  }

  const errors = [];

  if (usesGemini) {
    const primaryGemini = complex ? MODEL_CONFIG.gemini.heavy : MODEL_CONFIG.gemini.light;
    const geminiModels = (mode === "gemini_only")
      ? [primaryGemini, MODEL_CONFIG.gemini.backup]
      : [primaryGemini];

    for (let i = 0; i < geminiModels.length; i++) {
      try {
        return fetchGemini_(geminiKey, geminiModels[i], systemInstruction, userPrompt, responseSchema);
      } catch (e) {
        errors.push(e.message);
        if (geminiModels.length > 1 && i < geminiModels.length - 1) {
          Utilities.sleep(1000);
        }
      }
    }
  }

  if (usesOpenAi && openaiKey) {
    const openaiModel = complex ? MODEL_CONFIG.openai.heavy : MODEL_CONFIG.openai.light;
    try {
      return fetchOpenAi_(openaiKey, openaiModel, systemInstruction, userPrompt, responseSchema);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (usesClaude && claudeKey) {
    const claudeModel = complex ? MODEL_CONFIG.claude.heavy : MODEL_CONFIG.claude.light;
    try {
      return fetchClaude_(claudeKey, claudeModel, systemInstruction, userPrompt, responseSchema);
    } catch (e) {
      errors.push(e.message);
    }
  }

  throw new Error("AI Generation failed across configured providers:\n" + errors.join("\n"));
}

function fetchGemini_(apiKey, model, systemInstruction, userPrompt, responseSchema) {
  const url = "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent?key=" + encodeURIComponent(apiKey);
  const res = UrlFetchApp.fetch(url, {
    method: "post",
    contentType: "application/json",
    payload: JSON.stringify({
      systemInstruction: { parts: [{ text: systemInstruction }] },
      contents: [{ role: "user", parts: [{ text: userPrompt }] }],
      generationConfig: {
        responseMimeType: "application/json",
        responseSchema: responseSchema
      }
    }),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const body = res.getContentText();
  if (code !== 200) throw new Error(`Gemini (${code}) on ${model}: ${body}`);
  const parsed = JSON.parse(body);
  const um = parsed.usageMetadata || {};
  return {
    data: JSON.parse(parsed.candidates[0].content.parts[0].text),
    model: model,
    usage: { promptTokens: um.promptTokenCount || 0, completionTokens: um.candidatesTokenCount || 0, totalTokens: um.totalTokenCount || 0 }
  };
}

function fetchOpenAi_(apiKey, model, systemInstruction, userPrompt, responseSchema) {
  const schemaHint = "\n\nReturn ONLY valid JSON matching this exact structure:\n" + JSON.stringify(responseSchema);
  const res = UrlFetchApp.fetch("https://api.openai.com/v1/chat/completions", {
    method: "post",
    contentType: "application/json",
    headers: { Authorization: "Bearer " + apiKey },
    payload: JSON.stringify({
      model: model,
      response_format: { type: "json_object" },
      messages: [
        { role: "system", content: systemInstruction + schemaHint },
        { role: "user", content: userPrompt }
      ]
    }),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const body = res.getContentText();
  if (code !== 200) throw new Error(`OpenAI (${code}) on ${model}: ${body}`);
  const parsed = JSON.parse(body);
  const u = parsed.usage || {};
  return {
    data: JSON.parse(parsed.choices[0].message.content),
    model: model,
    usage: { promptTokens: u.prompt_tokens || 0, completionTokens: u.completion_tokens || 0, totalTokens: u.total_tokens || 0 }
  };
}

function fetchClaude_(apiKey, model, systemInstruction, userPrompt, responseSchema) {
  const schemaHint = "\n\nRespond with ONLY raw valid JSON (no markdown fences or commentary) matching this schema:\n" + JSON.stringify(responseSchema);
  const res = UrlFetchApp.fetch("https://api.anthropic.com/v1/messages", {
    method: "post",
    contentType: "application/json",
    headers: {
      "x-api-key": apiKey,
      "anthropic-version": "2023-06-01"
    },
    payload: JSON.stringify({
      model: model,
      max_tokens: 8192,
      system: systemInstruction + schemaHint,
      messages: [{ role: "user", content: userPrompt }]
    }),
    muteHttpExceptions: true
  });
  const code = res.getResponseCode();
  const body = res.getContentText();
  if (code !== 200) throw new Error(`Claude (${code}) on ${model}: ${body}`);
  const parsed = JSON.parse(body);
  const blocks = Array.isArray(parsed.content) ? parsed.content : [];
  const textBlock = blocks.find(function(b) { return b && b.type === "text" && typeof b.text === "string"; });
  if (!textBlock) throw new Error(`Claude returned no text block (stop_reason: ${parsed.stop_reason}).`);
  const rawText = textBlock.text.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
  const u = parsed.usage || {};
  return {
    data: JSON.parse(rawText),
    model: model,
    usage: { promptTokens: u.input_tokens || 0, completionTokens: u.output_tokens || 0, totalTokens: (u.input_tokens || 0) + (u.output_tokens || 0) }
  };
}

/**
 * =========================================================================
 * 4. OPTION 4: OVERNIGHT PRE-BUILDER & INSTANT LOADER
 * =========================================================================
 */
function setupNightlyPrebuildTrigger() {
  const fnName = "nightlyPrebuildKavyaQuest";
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === fnName) {
      ScriptApp.deleteTrigger(t);
    }
  });

  ScriptApp.newTrigger(fnName)
    .timeBased()
    .everyDays(1)
    .atHour(3)
    .inTimezone("America/New_York")
    .create();

  Logger.log("✅ Scheduled nightlyPrebuildKavyaQuest at 3:00 AM America/New_York.");
}

function nightlyPrebuildKavyaQuest() {
  const props = PropertiesService.getScriptProperties();
  const folderId = props.getProperty("ASSIGNMENTS_FOLDER_ID") || DEFAULT_FOLDER_ID;
  const savedPin = props.getProperty("PARENT_PIN") || DEFAULT_PARENT_PIN;

  const plan = getPlannerRecommendation(savedPin);
  const draft = generateQuestDraft({
    parentPin: savedPin,
    studentName: "Kavya",
    gradeLevel: "3rd Grade",
    subject: plan.recommendedSubject || "Math",
    focus: plan.recommendedFocus,
    difficulty: "5",
    questionCount: plan.recommendedCount || "5",
    questionMode: "numeric_only",
    aiRouting: "gemini_only",
    theme: "",
    rsmMode: true
  });

  draft.prebuiltAt = new Date().toISOString();
  const folder = DriveApp.getFolderById(folderId);
  const file = folder.createFile("PREBUILT_KAVYA_NEXT.json", JSON.stringify(draft, null, 2), MimeType.PLAIN_TEXT);
  props.setProperty("PREBUILT_NEXT_FILE_ID", file.getId());
  Logger.log("✅ Pre-built overnight quest: " + draft.title);
}

function getPrebuiltQuestDraft(pin) {
  assertOwner_(pin);
  const props = PropertiesService.getScriptProperties();
  const fileId = props.getProperty("PREBUILT_NEXT_FILE_ID");
  if (!fileId) return null;

  try {
    const raw = DriveApp.getFileById(fileId).getBlob().getDataAsString();
    const draft = JSON.parse(raw);
    draft.verifierStatus = (draft.verifierStatus || "Code QA") + " • Pre-Built Overnight ⚡";
    return draft;
  } catch (e) {
    props.deleteProperty("PREBUILT_NEXT_FILE_ID");
    return null;
  }
}

/**
 * DETERMINISTIC RULE-BASED PLANNER
 */
function getPlannerRecommendation(pin) {
  assertOwner_(pin);
  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const node = CURRICULUM_NODES["G3-MATH-BAR-01"];

  let stats = {
    subskillId: node.subskillId,
    label: node.label,
    unassistedItems: 0,
    unassistedCorrect: 0,
    unassistedPct: null,
    sessionsCount: 0,
    status: "Active Vertical Slice",
    rationale: "Start or continue the verified G3-MATH-BAR-01 slice (target: >= 80% unassisted across >= 8 items over >= 2 sessions)."
  };

  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const mSheet = ss.getSheetByName("MasteryState");
    if (mSheet) {
      const rows = mSheet.getDataRange().getValues();
      for (let i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === "Kavya" && String(rows[i][1]) === node.subskillId) {
          stats.unassistedItems = Number(rows[i][2]) || 0;
          stats.unassistedCorrect = Number(rows[i][3]) || 0;
          stats.unassistedPct = Number(rows[i][4]) || 0;
          stats.sessionsCount = Number(rows[i][5]) || 0;
          stats.status = String(rows[i][6] || "In Progress");
          stats.rationale = `${stats.unassistedCorrect}/${stats.unassistedItems} unassisted correct (${stats.unassistedPct}%) across ${stats.sessionsCount} session(s). Status: ${stats.status}.`;
          break;
        }
      }
    }
  } catch (e) {
    Logger.log("Planner read fallback: " + e.message);
  }

  return {
    recommendedSubject: "Math",
    recommendedFocus: node.label,
    recommendedSubskillId: node.subskillId,
    recommendedRsmMode: true,
    recommendedCount: "5",
    stats: stats
  };
}

/**
 * PARENT STEP 1: Generates structured quest JSON.
 */
function learnerRoleForTheme_(theme) {
  const roles = [
    [/\b(?:gymnast\w*|gymnastic\w*)\b/i, "Gymnast"],
    [/\bcricket\w*\b.*\bbowl\w*\b|\bbowl\w*\b.*\bcricket\w*\b/i, "Bowler"],
    [/\bcricket\w*\b.*\b(?:batter|batting|hitter)\b|\b(?:batter|batting|hitter)\b.*\bcricket\w*\b/i, "Batter"],
    [/\bcricket\w*\b/i, "Cricketer"],
    [/\b(?:swim\w*|swimmer)\b/i, "Swimmer"],
    [/\bbakery\b/i, "Baker"],
    [/\bchess\w*\b/i, "Chess player"],
    [/\bdolphin\w*\b/i, "Ocean rescuer"],
    [/\btime[- ]train\b/i, "Time traveler"],
    [/\bmars\b/i, "Astronaut"],
    [/\blibrary\b/i, "Librarian"],
    [/\bdragon\b.*\bvet\b/i, "Dragon vet"],
    [/\bmuseum\b/i, "Detective"],
    [/\b(?:concert|symphony)\b/i, "Musician"]
  ];
  const match = roles.find(function(entry) { return entry[0].test(theme); });
  return match ? match[1] : "";
}

function learnerRoleInstruction_(studentName, role) {
  const direction = role
    ? `Make ${studentName} the ${role.toLowerCase()} in the story and return "${role}" as learnerRole.`
    : `Choose a short role that fits the actual story for ${studentName}. Return just the role as learnerRole, or an empty string if the name alone sounds more natural.`;
  return direction + ` Give ${studentName} a real job or decision in the story. Let the math help them act in that role, such as comparing routines as a gymnast or deciding a batting order as a cricketer. Refer to the student by name naturally, using their role where relevant. Avoid generic titles such as Agent. Use only the supplied learner's name for the main character.`;
}

function cleanLearnerRole_(role) {
  const clean = typeof role === "string" ? role.trim() : "";
  return /^[\p{L}][\p{L} -]{0,29}$/u.test(clean) && !/\bagent\b/i.test(clean) ? clean : "";
}

function applyLearnerRole_(draft, studentName, role) {
  const escapedName = studentName.replace(/[.*+?^$(){}|[\]\\]/g, "\\$&");
  const genericTitle = new RegExp("\\bagent\\s+" + escapedName + "(?![\\p{L}\\p{N}_])", "giu");
  const learner = role ? role + " " + studentName : studentName;
  const personalize = function(text) {
    return typeof text === "string" ? text.replace(genericTitle, function() { return learner; }) : text;
  };
  draft.learnerRole = role;
  draft.title = personalize(draft.title);
  draft.story = personalize(draft.story);
  (draft.questions || []).forEach(function(question) {
    question.question = personalize(question.question);
    question.explanation = personalize(question.explanation);
    if (Array.isArray(question.hints)) question.hints = question.hints.map(personalize);
  });
  return draft;
}

function generateQuestDraft(params) {
  params = params || {};

  let studentName;
  if (params.guestKey) {
    studentName = assertGuestKey_(params.guestKey);
  } else {
    assertOwner_(params.parentPin);
    studentName = (params.studentName && params.studentName.trim()) ? params.studentName.trim() : "Kavya";
  }

  const gradeLevel = (params.gradeLevel && params.gradeLevel.trim()) ? params.gradeLevel.trim() : "3rd Grade";
  const subject = params.subject || "Math";
  const focus = params.focus || CURRICULUM_NODES["G3-MATH-BAR-01"].label;

  const validModes = ["mcq_only", "hybrid", "written_only"];
  let questionMode = validModes.indexOf(params.questionMode) !== -1 ? params.questionMode : "mcq_only";
  const aiRouting = params.aiRouting || "gemini_only";
  const theme = (params.theme && params.theme.trim())
    ? params.theme.trim()
    : `Invent a fresh, colorful ${gradeLevel} adventure theme (dolphins, gymnastics, bakery, time-train, or chess kingdom)`;
  const preferredRole = learnerRoleForTheme_(params.theme || "");
  const difficultyNum = parseInt(params.difficulty || "5", 10);
  const questionCount = parseInt(params.questionCount || "10", 10);
  const rsmMode = Boolean(params.rsmMode) && subject === "Math";
  // Speed Mode (Kumon/Kangaroo-style drills) and RSM Rigor (deep multi-step reasoning)
  // are contradictory instructions to give the model — mutually exclusive, RSM wins
  // defensively if somehow both arrive true.
  const speedMode = Boolean(params.speedMode) && !rsmMode;
  const timeLimitSeconds = speedMode ? Math.max(60, questionCount * 20) : null;

  // Deterministic, code-verified generator for the one seeded curriculum node
  // (G3-MATH-BAR-01). Only the nightly planner currently supplies this exact
  // focus string, so this never fires from the ordinary UI dropdowns — but
  // when it does, math correctness is checked in code, not trusted to the LLM.
  const isSeededBar01 = rsmMode && subject === "Math" && focus.indexOf("G3-MATH-BAR-01") !== -1;
  if (isSeededBar01) {
    const seededData = generateSeededBar01Quest_({
      studentName: studentName,
      gradeLevel: gradeLevel,
      subject: subject,
      focus: focus,
      aiRouting: aiRouting,
      theme: theme,
      preferredRole: preferredRole,
      difficultyNum: difficultyNum,
      questionCount: questionCount
    });
    seededData.guestKey = params.guestKey || null;
    seededData.speedMode = false;
    seededData.timeLimitSeconds = null;
    seededData.guestUsage = logUsage_(params.guestKey || "", studentName, seededData.source, seededData.primaryUsage, true);
    delete seededData.primaryUsage;
    return seededData;
  }

  if (rsmMode) {
    questionMode = "numeric_only";
  }

  // Standard multi-subject fallback
  const isComplex = rsmMode || difficultyNum >= 7 || questionCount >= 20;
  let diffLabel = "medium";
  if (difficultyNum <= 3) diffLabel = "easy";
  else if (difficultyNum >= 7) diffLabel = "hard";

  const rigorInstruction = rsmMode
    ? `RSM / AoPS Competition Rigor ON: Emphasize multi-step deduction, working backwards, and bar-model logic calibrated to ${gradeLevel}. Provide 3 progressive hints per question.`
    : `Standard ${gradeLevel} Enrichment: Balance conceptual fluency with engaging narrative problem solving. Provide 3 progressive hints per question.`;

  const storyArcInstruction = speedMode
    ? [
        `SPEED DRILL MODE (Kumon/Kangaroo style): Do NOT write a story, characters, setting, or any narrative continuity whatsoever.`,
        `'story' = exactly ONE short, energizing sentence introducing a timed practice round (e.g. "Ready, set, solve as many as you can!") — no characters, no plot, no setting, no mention of ${studentName} doing anything beyond solving.`,
        `Each question's 'question' text must be a short, completely standalone, self-contained prompt — no connecting sentence, no reference to any other question. Favor quick mental-math, pattern-recognition, and fluency-building problems appropriate to ${gradeLevel}. Prioritize speed and repetition over multi-step depth.`
      ].join("\n")
    : [
        `CONNECTED STORY ARC (CRITICAL): Do not write ${questionCount} disconnected word problems. Write ONE continuous mission with a single cast of characters and setting from start to finish.`,
        `'story' = the opening scene that sets up the whole mission (who ${studentName} is helping, where they are, what the goal is).`,
        `Each question's 'question' text is the NEXT scene/beat of that same mission — open it with 1 short connecting sentence referencing what just happened narratively before posing a math decision that follows naturally from what ${studentName} is doing.`,
        `STRICT BOUNDARY: Continue the STORY (setting, characters, situation) across questions, but NEVER reference, reuse, or imply a numeric result, count, or answer from a previous question. Each question's math must stand alone and be independently correct — only the narrative connects, never the numbers. Do not write phrases like "using the X you found earlier" or "with the remaining Y".`
      ].join("\n");

  let formatInstruction;
  if (rsmMode) {
    formatInstruction = "QUESTION FORMAT (RSM ZERO-MCQ MODE): Every question MUST have type = 'numeric' (exact number/value, options = []).";
  } else if (questionMode === "hybrid") {
    formatInstruction = "QUESTION FORMAT (HYBRID): Generate ~60% 'mcq' (4 options) and ~40% 'open_ended' (options = []).";
  } else if (questionMode === "written_only") {
    formatInstruction = "QUESTION FORMAT (100% WRITTEN): Every question MUST have type = 'open_ended', options = [].";
  } else {
    formatInstruction = "QUESTION FORMAT (100% MULTIPLE CHOICE): Every question MUST have type = 'mcq' with 4 distinct choices in 'options' and ONE matching 'answer' verbatim.";
  }

  const systemInstruction = [
    `You are The Quest Architect building an interactive ${gradeLevel} mission for ${studentName}.`,
    `GRADE CALIBRATION: Strictly match vocabulary, sentence complexity, and standards to ${gradeLevel}.`,
    speedMode ? "Return an empty string for learnerRole." : learnerRoleInstruction_(studentName, preferredRole),
    `PACING across ${questionCount} questions: first ~30% Warm-up, middle ~40% Core Challenge, final ~30% Boss Level.`,
    rigorInstruction,
    storyArcInstruction,
    formatInstruction,
    "In 'explanation', write a friendly, clear 1-2 sentence explanation directly to " + studentName + " showing why the answer is right.",
    "HINTS RULE: Provide an array 'hints' of exactly 3 progressive hints per question (Hint 1 = gentle nudge, Hint 2 = structural strategy, Hint 3 = the first concrete calculation step) — never the final answer.",
    `VISUAL DIAGRAMS: For each question, decide if a simple diagram would help a ${gradeLevel} student picture the problem — comparisons, parts of a whole, differences, counting, multiplication/area, or a sequence of values almost always benefit. Set 'diagram.kind' to exactly ONE of:`,
    `  - "bar_model": comparing or combining quantities. Give 2-4 'bars' as {label, value}, using the SAME units as the problem (no invented numbers).`,
    `  - "icon_group": counting a small concrete set. Give 'iconEmoji' (a single emoji matching the theme, e.g. 🐬 or 🍎) and 'iconCount' (the actual quantity, max 20).`,
    `  - "array_grid": multiplication, area, or rows/columns. Give 'gridRows' and 'gridCols' matching the actual factors (max 12 each).`,
    `  - "number_line": ordering, sequencing, or a range of values. Give 'lineMin', 'lineMax', and 'linePoints' (the key values to mark).`,
    `  - "none": the problem is abstract, reading/science/social-science text, or a diagram would add clutter rather than clarity — this is a valid and common choice, do not force one.`,
    `Every diagram's numbers must exactly match the numbers in that question's text — never invent placeholder figures. Set 'diagram.label' to a short caption (or omit for icon/array if obvious).`
  ].join("\n");

  const userPrompt = [
    `Create a ${questionCount}-question quest for ${studentName} (${gradeLevel}).`,
    `Subject: ${subject} | Focus: ${focus} | Theme: ${theme} | Difficulty: ${difficultyNum}/10 (${diffLabel}) | Mode: ${questionMode}.`
  ].join("\n");

  const responseSchema = {
    type: "OBJECT",
    properties: {
      title: { type: "STRING" },
      learnerRole: { type: "STRING" },
      topic: { type: "STRING" },
      style: { type: "STRING", enum: ["puzzle", "regular"] },
      difficulty: { type: "STRING", enum: ["easy", "medium", "hard"] },
      story: { type: "STRING" },
      questions: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            stage: { type: "STRING", enum: ["Warm-up", "Core Challenge", "Boss Level"] },
            type: { type: "STRING", enum: ["mcq", "open_ended", "numeric"] },
            question: { type: "STRING" },
            options: { type: "ARRAY", items: { type: "STRING" } },
            answer: { type: "STRING" },
            explanation: { type: "STRING" },
            hints: { type: "ARRAY", items: { type: "STRING" } },
            diagram: {
              type: "OBJECT",
              properties: {
                kind: { type: "STRING", enum: ["none", "bar_model", "icon_group", "array_grid", "number_line"] },
                label: { type: "STRING" },
                bars: {
                  type: "ARRAY",
                  items: {
                    type: "OBJECT",
                    properties: { label: { type: "STRING" }, value: { type: "NUMBER" } },
                    required: ["label", "value"]
                  }
                },
                iconEmoji: { type: "STRING" },
                iconCount: { type: "NUMBER" },
                gridRows: { type: "NUMBER" },
                gridCols: { type: "NUMBER" },
                lineMin: { type: "NUMBER" },
                lineMax: { type: "NUMBER" },
                linePoints: { type: "ARRAY", items: { type: "NUMBER" } }
              },
              required: ["kind"]
            }
          },
          required: ["stage", "type", "question", "options", "answer", "hints", "explanation"]
        }
      }
    },
    required: ["title", "learnerRole", "topic", "style", "difficulty", "story", "questions"]
  };

  const result = callLlmJson_(aiRouting, systemInstruction, userPrompt, responseSchema, isComplex);
  const questData = result.data;

  questData.source = result.model;
  questData.verifierStatus = questData.verifierStatus || "Standard LLM";
  questData.subskillId = questData.subskillId || "";
  questData.rsmMode = rsmMode;
  questData.aiRouting = aiRouting;
  questData.studentName = studentName;
  questData.gradeLevel = gradeLevel;
  questData.subject = subject;
  questData.subskillId = "";
  questData.questionMode = questionMode;
  questData.rsmMode = rsmMode;
  questData.difficultyRating = difficultyNum;
  questData.speedMode = speedMode;
  questData.timeLimitSeconds = timeLimitSeconds;
  questData.guestKey = params.guestKey || null;
  questData.guestUsage = logUsage_(params.guestKey || "", studentName, result.model, result.usage, isComplex);

  return applyLearnerRole_(questData, studentName, speedMode ? "" : preferredRole || cleanLearnerRole_(questData.learnerRole));
}

/**
 * Publishes an approved quest draft and stores it for the student player.
 */
function publishQuestFromWebApp(data) {
  let studentName;
  if (data.guestKey) {
    studentName = assertGuestKey_(data.guestKey); // re-validated + re-locked at publish time too
  } else {
    assertOwner_(data.parentPin);
    studentName = (data.studentName && data.studentName.trim()) ? data.studentName.trim() : "Kavya";
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);

  try {
    const props = PropertiesService.getScriptProperties();
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const courseId = props.getProperty("CLASSROOM_COURSE_ID") || props.getProperty("COURSE_ID") || DEFAULT_COURSE_ID;
    const folderId = props.getProperty("ASSIGNMENTS_FOLDER_ID") || DEFAULT_FOLDER_ID;

    const isGuest = studentName.toLowerCase() !== "kavya";
    const skipClassroom = Boolean(data.skipClassroom) || isGuest;

    const codeInfo = isGuest ? util_getNextGuestCode_() : util_getNextAssignmentCode_();
    const questId = codeInfo.code;
    const fullTitle = questId + " " + codeInfo.icon + " " + data.title;
    data.title = fullTitle;

    const webAppBaseUrl = ScriptApp.getService().getUrl();
    const studentUrl = `${webAppBaseUrl}?quest=${encodeURIComponent(questId)}`;

    let courseWorkId = null;
    if (courseId && !skipClassroom) {
      const greeting = data.story || `🌟 New Quest: ${fullTitle}!`;
      const totalPoints = data.questions.length * 10;
      courseWorkId = publishClassroomAssignment_(courseId, greeting, fullTitle, studentUrl, totalPoints);
    }

    const storedQuest = {
      questId: questId,
      title: fullTitle,
      studentName: studentName,
      learnerRole: cleanLearnerRole_(data.learnerRole),
      gradeLevel: data.gradeLevel || "3rd Grade",
      aiRouting: data.aiRouting || "gemini_only",
      source: data.source || "",
      verifierStatus: data.verifierStatus || "",
      isGuest: isGuest,
      subject: data.subject || "Math",
      subskillId: data.subskillId || "",
      topic: data.topic || "",
      rsmMode: Boolean(data.rsmMode),
      difficulty: data.difficulty || "medium",
      difficultyRating: data.difficultyRating || 5,
      speedMode: Boolean(data.speedMode),
      timeLimitSeconds: data.timeLimitSeconds || null,
      story: data.story || "",
      questions: data.questions,
      courseWorkId: courseWorkId,
      courseId: courseId,
      createdAt: new Date().toISOString()
    };

    const driveFileId = archiveQuestToDrive_(folderId, storedQuest);
    if (driveFileId) {
      props.setProperty("QUEST_PTR_" + questId, JSON.stringify({
        questId: questId,
        driveFileId: driveFileId,
        status: "assigned"
      }));
    } else {
      props.setProperty("ASSIGNMENT_" + questId, JSON.stringify(storedQuest));
    }

    // Consume overnight pre-built cache if this was Kavya's prebuilt draft
    if (!isGuest && data.prebuiltAt) {
      props.deleteProperty("PREBUILT_NEXT_FILE_ID");
    }

    if (!isGuest) {
      logToMasterSpreadsheet(spreadsheetId, questId, data, studentUrl);
    }

    return {
      success: true,
      questId: questId,
      title: fullTitle,
      studentName: studentName,
      isGuest: isGuest,
      skippedClassroom: skipClassroom,
      publishedUrl: studentUrl,
      courseWorkId: courseWorkId
    };
  } finally {
    lock.releaseLock();
  }
}

function getQuestForStudent(questId) {
  const cleanId = String(questId || "").trim();
  const loaded = loadArchivedQuest_(cleanId);
  if (!loaded || !loaded.quest) {
    return { found: false };
  }
  const quest = loaded.quest;

  const safeQuestions = quest.questions.map(function(q, idx) {
    return {
      index: idx,
      stage: q.stage || "",
      subskillId: q.subskillId || quest.subskillId || "",
      type: q.type,
      question: q.question,
      options: q.type === "mcq" ? (q.options || []) : [],
      hints: Array.isArray(q.hints) ? q.hints : [],
      diagram: q.diagram || null,
      visualSpec: q.visualSpec || null
    };
  });

  return {
    found: true,
    questId: quest.questId,
    title: quest.title,
    studentName: quest.studentName,
    learnerRole: quest.learnerRole || "",
    gradeLevel: quest.gradeLevel || "3rd Grade",
    subject: quest.subject,
    subskillId: quest.subskillId || "",
    rsmMode: Boolean(quest.rsmMode),
    topic: quest.topic,
    difficulty: quest.difficulty,
    speedMode: Boolean(quest.speedMode),
    timeLimitSeconds: quest.timeLimitSeconds || null,
    story: quest.story,
    questions: safeQuestions
  };
}

function isNumericEquivalent_(studentRaw, expectedRaw) {
  const s = String(studentRaw || "").trim().toLowerCase();
  const e = String(expectedRaw || "").trim().toLowerCase();
  if (s === e) return true;

  const sMatch = s.match(/-?\d+(\.\d+)?/);
  const eMatch = e.match(/-?\d+(\.\d+)?/);
  if (sMatch && eMatch) {
    return Math.abs(Number(sMatch[0]) - Number(eMatch[0])) < 1e-6;
  }
  return false;
}

function evaluateOpenEndedBatch_(quest, openItems) {
  if (!openItems || openItems.length === 0) return {};

  const systemInstruction = [
    `You are a warm, encouraging ${quest.gradeLevel || "3rd Grade"} teacher grading short-answer responses from ${quest.studentName}.`,
    "PARTIAL CREDIT RUBRIC (points must be strictly 10, 5, or 0):",
    "- 10 points: Correct answer and sound reasoning/understanding.",
    "- 5 points: Partial credit — right final answer without requested explanation, OR right method/steps with a minor arithmetic/detail slip.",
    "- 0 points: Incorrect, off-topic, or blank.",
    "FAIRNESS RULE: Ignore minor spelling, capitalization, or grammar mistakes appropriate for " + (quest.gradeLevel || "3rd Grade") + ".",
    "FEEDBACK RULE: Write 1-2 encouraging sentences directly to " + quest.studentName + " highlighting what they did well and clarifying any missed step."
  ].join("\n");

  const itemsText = openItems.map(function(item) {
    return [
      `Question Index: ${item.index}`,
      `Question: ${item.question}`,
      `Reference Answer: ${item.expectedAnswer}`,
      `Student Response: "${item.studentAnswer}"`
    ].join("\n");
  }).join("\n---\n");

  const responseSchema = {
    type: "OBJECT",
    properties: {
      grades: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            index: { type: "INTEGER" },
            points: { type: "INTEGER", enum: [0, 5, 10] },
            feedback: { type: "STRING" }
          },
          required: ["index", "points", "feedback"]
        }
      }
    },
    required: ["grades"]
  };

  const res = callLlmJson_(quest.aiRouting || "gemini_only", systemInstruction, itemsText, responseSchema, false);
  const map = {};
  (res.data.grades || []).forEach(function(g) {
    map[g.index] = {
      points: [0, 5, 10].indexOf(g.points) !== -1 ? g.points : 0,
      feedback: g.feedback || ""
    };
  });
  return map;
}

/**
 * STUDENT PLAYER ENDPOINT 2: Grades MCQ deterministically + Open-Ended via batched LLM
 * with 0 / 5 / 10 partial credit and graceful fallback.
 */
function submitStudentQuest(questId, submissionPayload) {
  const cleanId = String(questId || "").trim();
  const lock = LockService.getScriptLock();
  lock.waitLock(15000);

  let quest, pointer, props;
  try {
    props = PropertiesService.getScriptProperties();
    const loaded = loadArchivedQuest_(cleanId);
    if (!loaded || !loaded.quest) {
      throw new Error("This mission has already been submitted or expired.");
    }
    quest = loaded.quest;
    pointer = loaded.pointer;

    if (pointer && !pointer.legacy) {
      pointer.status = "completed";
      pointer.completedAt = new Date().toISOString();
      props.setProperty("QUEST_PTR_" + cleanId, JSON.stringify(pointer));
    } else {
      props.deleteProperty("ASSIGNMENT_" + cleanId);
    }
  } finally {
    lock.releaseLock();
  }

  // Back-compat: QuestPlayer.html currently sends a plain array of responses
  // (no per-question hint/time tracking yet) — both shapes are accepted.
  const studentResponses = Array.isArray(submissionPayload)
    ? submissionPayload
    : (submissionPayload && submissionPayload.responses) || [];
  const hintsUsedArr = (!Array.isArray(submissionPayload) && submissionPayload && submissionPayload.hintsUsed) || [];
  const timeSpentArr = (!Array.isArray(submissionPayload) && submissionPayload && submissionPayload.timeSpentSec) || [];
  const totalTimeSec = (!Array.isArray(submissionPayload) && submissionPayload && Number(submissionPayload.totalTimeSec)) || 0;

  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const courseId = props.getProperty("CLASSROOM_COURSE_ID") || props.getProperty("COURSE_ID") || DEFAULT_COURSE_ID;

  const openItems = [];
  quest.questions.forEach(function(q, idx) {
    if (q.type === "open_ended") {
      openItems.push({
        index: idx,
        question: q.question,
        expectedAnswer: String(q.answer).trim(),
        studentAnswer: String(studentResponses[idx] || "").trim()
      });
    }
  });

  let aiGradesMap = {};
  let aiFallbackUsed = false;
  if (openItems.length > 0) {
    try {
      aiGradesMap = evaluateOpenEndedBatch_(quest, openItems);
    } catch (e) {
      Logger.log("⚠️ AI Grader fallback triggered: " + e.message);
      aiFallbackUsed = true;
    }
  }

  let totalScore = 0;
  const maxScore = quest.questions.length * 10;
  let fullCorrectCount = 0;
  const summaryLines = [];

  const results = quest.questions.map(function(q, idx) {
    const studentAns = String(studentResponses[idx] || "").trim();
    const expected = String(q.answer).trim();
    const hintsUsed = Number(hintsUsedArr[idx]) || 0;
    const timeSec = Number(timeSpentArr[idx]) || 0;
    const assisted = hintsUsed > 0;

    let points = 0;
    let status = "wrong";
    let feedbackText = q.explanation || "";

    if (q.type === "open_ended") {
      if (aiFallbackUsed || !aiGradesMap[idx]) {
        status = "pending";
        points = 0;
        feedbackText = `Saved for Parent Review! Reference answer: ${expected}. (${q.explanation || ""})`;
        summaryLines.push(`⏳ Q${idx + 1} [Pending Review]: ${q.question}\n   Submitted: "${studentAns}" | Reference: "${expected}"`);
      } else {
        points = aiGradesMap[idx].points;
        feedbackText = aiGradesMap[idx].feedback || q.explanation || "";
        if (points === 10) {
          status = "correct";
          fullCorrectCount++;
        } else if (points === 5) {
          status = "partial";
        } else {
          status = "wrong";
        }
        const icon = points === 10 ? "✅" : (points === 5 ? "🌗" : "❌");
        summaryLines.push(`${icon} Q${idx + 1} (${points}/10 pts, ${timeSec}s, hints:${hintsUsed}): ${q.question}\n   Submitted: "${studentAns}" | Reference: "${expected}"`);
      }
    } else if (q.type === "numeric") {
      const isMatch = isNumericEquivalent_(studentAns, expected);
      points = isMatch ? 10 : 0;
      status = isMatch ? "correct" : "wrong";
      if (isMatch) fullCorrectCount++;
      summaryLines.push(`${isMatch ? "✅" : "❌"} Q${idx + 1} (${points}/10 pts): ${q.question}\n   Submitted: "${studentAns}" | Expected: "${expected}"`);
    } else {
      const isMatch = studentAns.toLowerCase() === expected.toLowerCase();
      points = isMatch ? 10 : 0;
      status = isMatch ? "correct" : "wrong";
      if (isMatch) fullCorrectCount++;
      summaryLines.push(`${isMatch ? "✅" : "❌"} Q${idx + 1} (${points}/10 pts, ${timeSec}s, hints:${hintsUsed}): ${q.question}\n   Submitted: "${studentAns}" | Expected: "${expected}"`);
    }

    totalScore += points;

    return {
      index: idx,
      subskillId: q.subskillId || quest.subskillId || "",
      type: q.type,
      question: q.question,
      studentAnswer: studentAns || "(No answer)",
      expectedAnswer: expected,
      points: points,
      status: status,
      hintsUsed: hintsUsed,
      assisted: assisted,
      timeSpentSec: timeSec,
      explanation: feedbackText
    };
  });

  const equivalentCorrect = totalScore / 10;
  const pctNum = maxScore > 0 ? Math.round((totalScore / maxScore) * 100) : 0;
  const accuracyPct = aiFallbackUsed
    ? "Pending Review"
    : (maxScore > 0 ? ((totalScore / maxScore) * 100).toFixed(1) + "%" : "0%");
  const completedDate = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");

  if (quest.isGuest) {
    logGuestResult_(spreadsheetId, quest, equivalentCorrect, accuracyPct, completedDate, totalTimeSec, summaryLines.join("\n"));
  } else {
    updateMasterSpreadsheet(spreadsheetId, quest.questId, equivalentCorrect, accuracyPct, completedDate, aiFallbackUsed, totalTimeSec);
    logQuestionAttemptsAndMastery_(spreadsheetId, quest, results, completedDate);
    if (courseId) {
      postScoreToClassroom_(courseId, quest.title, totalScore, maxScore, accuracyPct, summaryLines.join("\n"));
    }
    if (quest.courseWorkId && quest.courseId) {
      markCourseworkCompleted_(quest.courseId, quest.courseWorkId, quest.title);
    }
  }

  return {
    success: true,
    studentName: quest.studentName,
    title: quest.title,
    isGuest: Boolean(quest.isGuest),
    totalScore: totalScore,
    maxScore: maxScore,
    fullCorrectCount: fullCorrectCount,
    totalQuestions: quest.questions.length,
    pctNum: pctNum,
    accuracyPct: accuracyPct,
    totalTimeSec: totalTimeSec,
    aiFallbackUsed: aiFallbackUsed,
    results: results
  };
}

/**
 * GUEST FEEDBACK: Lightweight 1-click "how fun was this?" capture, logged to its
 * own sheet. Additive only — does not touch Guest Tracker or any existing row.
 * Best-effort: never throws back to the student-facing client on failure.
 */
function submitGuestFeedback(questId, title, studentName, rating, comment) {
  try {
    const props = PropertiesService.getScriptProperties();
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let sheet = ss.getSheetByName("Guest Feedback");
    if (!sheet) {
      sheet = ss.insertSheet("Guest Feedback");
      sheet.appendRow(["Date", "Guest Name", "Quest ID", "Quest Title", "Fun Rating", "Comment"]);
    }
    const date = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");
    const safeComment = String(comment || "").trim().slice(0, 500);
    sheet.appendRow([date, studentName || "", questId || "", title || "", rating || "", safeComment]);
    return { success: true };
  } catch (e) {
    Logger.log("⚠️ Could not log guest feedback: " + e.message);
    return { success: false };
  }
}

function logGuestResult_(spreadsheetId, quest, equivalentCorrect, pct, date, totalTimeSec, summaryText) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let guestSheet = ss.getSheetByName("Guest Tracker");
    if (!guestSheet) {
      guestSheet = ss.insertSheet("Guest Tracker");
      guestSheet.appendRow(["Completed Date", "Guest Name", "Grade", "Quest Title", "Score (out of Qs)", "Accuracy", "Total Time (s)", "Breakdown"]);
    }
    guestSheet.appendRow([date, quest.studentName, quest.gradeLevel || "3rd Grade", quest.title, equivalentCorrect, pct, totalTimeSec, summaryText]);
  } catch (e) {
    Logger.log("⚠️ Could not log guest result: " + e.message);
  }
}

function util_getNextAssignmentCode_() {
  const props = PropertiesService.getScriptProperties();
  const counter = parseInt(props.getProperty("ASSIGNMENT_CODE_COUNTER") || "0", 10) + 1;
  props.setProperty("ASSIGNMENT_CODE_COUNTER", String(counter));
  const icons = ["🚀", "🎯", "🧩", "⭐", "🔥", "🎨", "🐾", "🧁", "🐬", "🏆", "🎲", "🔍"];
  return { code: "A" + counter, icon: icons[(counter - 1) % icons.length] };
}

function util_getNextGuestCode_() {
  const props = PropertiesService.getScriptProperties();
  const counter = parseInt(props.getProperty("GUEST_CODE_COUNTER") || "0", 10) + 1;
  props.setProperty("GUEST_CODE_COUNTER", String(counter));
  const icons = ["🐬", "🌟", "🎯", "🧩", "🚀", "🎨", "🏆", "🎲"];
  return { code: "G" + counter, icon: icons[(counter - 1) % icons.length] };
}

function postScoreToClassroom_(courseId, title, score, maxScore, pct, detailText) {
  try {
    const body = `📊 Results for "${title}"\n\nScore: ${score}/${maxScore} (${pct})\n\n${detailText}`;
    Classroom.Courses.Announcements.create({ text: body, state: "PUBLISHED" }, courseId);
  } catch (e) {
    Logger.log("❌ Error posting score announcement: " + e.message);
  }
}

function markCourseworkCompleted_(courseId, courseWorkId, title) {
  try {
    if (title.indexOf("✅") === 0) return;
    Classroom.Courses.CourseWork.patch(
      { title: "✅ " + title },
      courseId,
      courseWorkId,
      { updateMask: "title" }
    );
  } catch (e) {
    Logger.log("⚠️ Could not rename coursework: " + e.message);
  }
}

function publishClassroomAssignment_(courseId, greeting, title, questUrl, maxPoints) {
  try {
    const dueDate = new Date();
    dueDate.setDate(dueDate.getDate() + 7);

    const courseWork = {
      title: title,
      description: `${greeting}\n\n📌 Instructions: Click the Quest Portal link below to launch your interactive mission!`,
      materials: [{ link: { url: questUrl, title: title } }],
      workType: "ASSIGNMENT",
      state: "PUBLISHED",
      assigneeMode: "ALL_STUDENTS",
      maxPoints: maxPoints || 100,
      submissionModificationMode: "MODIFIABLE_UNTIL_TURNED_IN",
      dueDate: {
        year: dueDate.getFullYear(),
        month: dueDate.getMonth() + 1,
        day: dueDate.getDate()
      },
      dueTime: { hours: 23, minutes: 59 }
    };

    let created = Classroom.Courses.CourseWork.create(courseWork, courseId);
    if (created.state !== "PUBLISHED") {
      created = Classroom.Courses.CourseWork.patch(
        { state: "PUBLISHED" },
        courseId,
        created.id,
        { updateMask: "state" }
      );
    }
    return created.id;
  } catch (e) {
    Logger.log("❌ Error publishing CourseWork to Classroom: " + e.message);
    return null;
  }
}

function logToMasterSpreadsheet(spreadsheetId, questId, data, url) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const sheet = ss.getSheetByName("Assignments Tracker");
    if (!sheet) return;

    const today = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd");
    const topicLabel = data.subject && data.subject !== "Math"
      ? `[${data.subject}] ${data.topic}`
      : data.topic;

    sheet.appendRow([
      questId,
      today,
      data.title,
      data.style || "puzzle",
      topicLabel,
      data.difficulty === "hard" ? 3 : (data.difficulty === "easy" ? 1 : 2),
      data.questions.length,
      "",
      "",
      "Assigned",
      "",
      `Grade: ${data.gradeLevel || "3rd Grade"} | Subskill: ${data.subskillId || "General"} | Verifier: ${data.verifierStatus || "Standard"} | Engine: ${data.source} | Quest: ${url}`
    ]);
  } catch (e) {
    Logger.log("❌ Error appending to Master Spreadsheet: " + e.message);
  }
}

function updateMasterSpreadsheet(spreadsheetId, questId, equivalentCorrect, pct, date, isPending, totalTimeSec) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const sheet = ss.getSheetByName("Assignments Tracker");
    if (!sheet) return;

    const data = sheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(questId)) {
        const totalQuestions = data[i][6];
        sheet.getRange(i + 1, 8).setValue(isPending ? "" : equivalentCorrect);
        sheet.getRange(i + 1, 9).setValue(pct);
        sheet.getRange(i + 1, 10).setValue(isPending ? "Pending Review" : "Completed");
        sheet.getRange(i + 1, 12).setValue(
          isPending
            ? `Submitted ${date} — AI grader busy; review in Classroom/logs`
            : `Score: ${equivalentCorrect}/${totalQuestions} pts (${pct}) | Time: ${totalTimeSec}s`
        );
        break;
      }
    }
  } catch (e) {
    Logger.log("❌ Error updating Master Spreadsheet: " + e.message);
  }
}

/**
 * ===== MASTERY TRACKING / CURRICULUM / NIGHTLY PRE-BUILD (merged from main) =====
 */
const CURRICULUM_NODES = {
  "G3-MATH-BAR-01": {
    subskillId: "G3-MATH-BAR-01",
    grade: "3rd Grade",
    subject: "Math",
    skill: "Bar Modeling",
    subskill: "Multiplicative Comparison (Known Total)",
    label: "G3-MATH-BAR-01 • Bar Modeling: Multiplicative Comparison (Seeded + Verified)",
    prerequisites: ["G3-MATH-MUL-01"],
    seeded: true,
    masteryMinUnassistedPct: 80,
    masteryMinItems: 8,
    masteryMinSessions: 2
  }
};

function randChoice_(arr) {
  return arr[Math.floor(Math.random() * arr.length)];
}

function randInt_(min, max) {
  return Math.floor(Math.random() * (max - min + 1)) + min;
}

function containsBannedPhrasing_(text) {
  const bannedPatterns = [
    /\btimes\s+more\s+than\b/i,
    /\btimes\s+greater\s+than\b/i,
    /\btimes\s+fewer\s+than\b/i,
    /\btimes\s+less\s+than\b/i,
    /\bgave\s+away\s+a\s+third\b/i
  ];
  for (let i = 0; i < bannedPatterns.length; i++) {
    if (bannedPatterns[i].test(text)) {
      return bannedPatterns[i].toString();
    }
  }
  return null;
}

function isNumericEquivalent_(studentRaw, expectedRaw) {
  const s = String(studentRaw || "").trim().toLowerCase();
  const e = String(expectedRaw || "").trim().toLowerCase();
  if (s === e) return true;

  const sMatch = s.match(/-?\d+(\.\d+)?/);
  const eMatch = e.match(/-?\d+(\.\d+)?/);
  if (sMatch && eMatch) {
    return Math.abs(Number(sMatch[0]) - Number(eMatch[0])) < 1e-6;
  }
  return false;
}

function generateBar01Seed_(stageIndex, totalCount) {
  const ratio = totalCount > 1 ? stageIndex / (totalCount - 1) : 0.5;
  let stage = "Core Challenge";
  if (ratio < 0.3) stage = "Warm-up";
  else if (ratio >= 0.7) stage = "Boss Level";

  let u, k, d;
  if (stage === "Warm-up") {
    u = randInt_(6, 10);
    k = randChoice_([2, 3]);
    d = 0;
  } else if (stage === "Core Challenge") {
    u = randInt_(7, 13);
    k = randChoice_([2, 3]);
    d = randChoice_([4, 5, 6, 8]);
  } else {
    u = randInt_(9, 15);
    k = randChoice_([3, 4]);
    d = randChoice_([6, 8, 9, 10, 12]);
  }

  const A = u;
  const B = k * u + d;
  const T = A + B;
  const targetType = (stage === "Warm-up") ? "B" : randChoice_(["B", "diff"]);
  const answer = (targetType === "B") ? B : (B - A);

  const visualSpec = {
    type: "bar_model",
    bars: [
      { label: "Smaller (A)", units: 1, unitValue: "?", offset: 0, offsetLabel: "" },
      { label: "Larger (B)", units: k, unitValue: "?", offset: d, offsetLabel: d > 0 ? ("+" + d) : "" }
    ],
    totalBracket: { value: String(T) },
    targetLabel: targetType === "B" ? "Find Larger (B)" : "Find Difference (B − A)"
  };

  return {
    subskillId: "G3-MATH-BAR-01",
    archetype: "multiplicative_comparison_known_total",
    stage: stage,
    params: { u: u, k: k, d: d, T: T, A: A, B: B, targetType: targetType },
    answer: String(answer),
    visualSpec: visualSpec
  };
}

function verifyBar01StoryDeterministic_(seed, questionText) {
  const q = String(questionText || "");
  if (!q || q.indexOf("?") === -1) return "Missing question mark";

  const banned = containsBannedPhrasing_(q);
  if (banned) return "Banned phrasing (" + banned + ")";

  const totalRegex = new RegExp("\\b" + seed.params.T + "\\b");
  if (!totalRegex.test(q)) return "Missing total T=" + seed.params.T;

  if (seed.params.d > 0) {
    const offsetRegex = new RegExp("\\b" + seed.params.d + "\\b");
    if (!offsetRegex.test(q)) return "Missing offset d=" + seed.params.d;
  }

  const kWords = {
    2: ["2", "twice", "two times", "double"],
    3: ["3", "three times", "triple"],
    4: ["4", "four times"]
  };
  const allowedK = kWords[seed.params.k] || [String(seed.params.k)];
  const hasK = allowedK.some(function(w) {
    return new RegExp("\\b" + w + "\\b", "i").test(q);
  });
  if (!hasK) return "Missing multiplier k=" + seed.params.k;

  return null;
}

function repairFailedBar01Items_(routingMode, theme, studentName, failedEntries) {
  const systemInstruction = [
    `You are rewriting defective Grade 3 math word problems for ${studentName}.`,
    "Fix ONLY the listed failed items so each problem strictly satisfies its exact (k, d, T, targetType) parameters:",
    "- Use '<k> times as many <items> as' (NEVER 'times more than').",
    "- Include exact integer T and (if d > 0) exact integer d.",
    "- If targetType == 'B', ask for the larger entity's total. If targetType == 'diff', ask how many more the larger entity has than the smaller entity."
  ].join("\n");

  const promptText = `Theme: ${theme}\nRewrite these failed items:\n` + failedEntries.map(function(entry) {
    return JSON.stringify({
      index: entry.index,
      reasonItFailed: entry.reason,
      requiredParams: entry.seed.params,
      previousDraft: entry.item.question
    });
  }).join("\n");

  const schema = {
    type: "OBJECT",
    properties: {
      repaired: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            index: { type: "INTEGER" },
            entityA: { type: "STRING" },
            entityB: { type: "STRING" },
            question: { type: "STRING" },
            hints: { type: "ARRAY", items: { type: "STRING" } },
            explanation: { type: "STRING" }
          },
          required: ["index", "entityA", "entityB", "question", "hints", "explanation"]
        }
      }
    },
    required: ["repaired"]
  };

  const res = callLlmJson_(routingMode, systemInstruction, promptText, schema, false);
  return res.data.repaired || [];
}

function generateSeededBar01Quest_(cfg) {
  const seeds = [];
  for (let i = 0; i < cfg.questionCount; i++) {
    seeds.push(generateBar01Seed_(i, cfg.questionCount));
  }

  const systemInstruction = [
    `You are The Quest Architect writing a Grade 3 narrative wrapper for ${cfg.studentName}.`,
    learnerRoleInstruction_(cfg.studentName, cfg.preferredRole),
    "CRITICAL MATH INTEGRITY RULES:",
    "1. You are given exact pre-computed parameters (k, d, T, targetType) for each item. NEVER change any number.",
    "2. Express multiplication strictly as '<k> times as many <items> as' (or 'twice as many'). NEVER write 'times more than' or 'times greater than'.",
    "3. If d > 0, express it as '<d> more <items> than <k> times as many...'. If d == 0, omit any additive offset.",
    "4. Always state the combined total T clearly (e.g., 'Together they have <T> <items>.').",
    "5. Use countable whole discrete items (stickers, shells, star-gems, lap tokens, pastries).",
    "6. Match targetType strictly: if targetType == 'B', ask for the larger entity's amount. If targetType == 'diff', ask 'How many more <items> does <Entity B> have than <Entity A>?'",
    "7. Provide 3 concise progressive hints per item (Hint 1 = box-drawing nudge, Hint 2 = subtract d from T before dividing by k+1, Hint 3 = worked first step without stating the final answer)."
  ].join("\n");

  const seedSpecsText = seeds.map(function(s, idx) {
    return JSON.stringify({
      index: idx,
      stage: s.stage,
      k: s.params.k,
      d: s.params.d,
      T: s.params.T,
      targetType: s.params.targetType,
      referenceSolutionForHintsOnly: { u: s.params.u, B: s.params.B, answer: s.answer }
    });
  }).join("\n");

  const userPrompt = [
    `Theme: ${cfg.theme}`,
    `Student: ${cfg.studentName} (${cfg.gradeLevel})`,
    `Write a mission title, a 2-3 sentence opening story, and ${seeds.length} word problems matching these exact parameter specs:`,
    seedSpecsText
  ].join("\n\n");

  const responseSchema = {
    type: "OBJECT",
    properties: {
      title: { type: "STRING" },
      learnerRole: { type: "STRING" },
      story: { type: "STRING" },
      items: {
        type: "ARRAY",
        items: {
          type: "OBJECT",
          properties: {
            index: { type: "INTEGER" },
            entityA: { type: "STRING" },
            entityB: { type: "STRING" },
            question: { type: "STRING" },
            hints: { type: "ARRAY", items: { type: "STRING" } },
            explanation: { type: "STRING" }
          },
          required: ["index", "entityA", "entityB", "question", "hints", "explanation"]
        }
      }
    },
    required: ["title", "learnerRole", "story", "items"]
  };

  const genRes = callLlmJson_(cfg.aiRouting, systemInstruction, userPrompt, responseSchema, false);
  const generatorModel = genRes.model;
  const draftMeta = genRes.data;
  const rawItems = draftMeta.items || [];

  const failedEntries = [];
  seeds.forEach(function(seed, idx) {
    const item = rawItems.find(function(x) { return x.index === idx; }) || rawItems[idx] || {};
    const err = verifyBar01StoryDeterministic_(seed, item.question);
    if (err) {
      failedEntries.push({ index: idx, seed: seed, item: item, reason: err });
    }
  });

  let verifierStatus = "Code-Computed + 0ms Code QA";
  if (failedEntries.length > 0) {
    const repairedList = repairFailedBar01Items_(cfg.aiRouting, cfg.theme, cfg.studentName, failedEntries);
    repairedList.forEach(function(rep) {
      const targetSlot = rawItems.findIndex(function(x) { return x.index === rep.index; });
      if (targetSlot !== -1) rawItems[targetSlot] = rep;
      else rawItems[rep.index] = rep;
    });

    const stillBroken = [];
    seeds.forEach(function(seed, idx) {
      const item = rawItems.find(function(x) { return x.index === idx; }) || rawItems[idx] || {};
      const err = verifyBar01StoryDeterministic_(seed, item.question);
      if (err) stillBroken.push(`Q${idx + 1}: ${err}`);
    });
    if (stillBroken.length > 0) {
      throw new Error("Story verification failed after repair: " + stillBroken.join("; "));
    }
    verifierStatus = `Code-Computed + Repaired (${failedEntries.length} item)`;
  }

  const finalQuestions = seeds.map(function(seed, idx) {
    const item = rawItems.find(function(x) { return x.index === idx; }) || rawItems[idx] || {};
    const vis = JSON.parse(JSON.stringify(seed.visualSpec));
    if (item.entityA) vis.bars[0].label = item.entityA;
    if (item.entityB) vis.bars[1].label = item.entityB;

    return {
      stage: seed.stage,
      subskillId: seed.subskillId,
      archetype: seed.archetype,
      type: "numeric",
      question: item.question || "",
      options: [],
      answer: seed.answer,
      seedParams: seed.params,
      visualSpec: vis,
      hints: Array.isArray(item.hints) && item.hints.length >= 3
        ? item.hints.slice(0, 3)
        : [
            "Draw 1 equal box for the smaller amount, and " + seed.params.k + " equal boxes" + (seed.params.d > 0 ? (" plus " + seed.params.d) : "") + " for the larger amount.",
            "Look at the bar model above! Subtract " + seed.params.d + " from the total " + seed.params.T + " so only equal-sized boxes remain.",
            seed.params.T + " - " + seed.params.d + " = " + (seed.params.T - seed.params.d) + ". Split equally across " + (seed.params.k + 1) + " boxes to get 1 box = " + seed.params.u + "."
          ],
      explanation: item.explanation || `1 unit = ${seed.params.u}, Larger = ${seed.params.B}, Answer = ${seed.answer}.`
    };
  });

  const draft = {
    title: draftMeta.title || "Bar-Model Reasoning Mission",
    topic: "G3-MATH-BAR-01 • Multiplicative Comparison",
    style: "puzzle",
    difficulty: cfg.difficultyNum >= 7 ? "hard" : "medium",
    story: draftMeta.story || `Welcome, ${cfg.studentName}! Solve each bar-model puzzle to unlock the vault.`,
    questions: finalQuestions,
    source: generatorModel,
    primaryUsage: genRes.usage,
    verifierStatus: verifierStatus,
    aiRouting: cfg.aiRouting,
    studentName: cfg.studentName,
    gradeLevel: cfg.gradeLevel,
    subject: cfg.subject,
    subskillId: "G3-MATH-BAR-01",
    questionMode: "numeric_only",
    rsmMode: true,
    difficultyRating: cfg.difficultyNum
  };
  return applyLearnerRole_(draft, cfg.studentName, cfg.preferredRole || cleanLearnerRole_(draftMeta.learnerRole));
}

function archiveQuestToDrive_(folderId, questObj) {
  try {
    const folder = DriveApp.getFolderById(folderId);
    const safeName = String(questObj.studentName || "student").replace(/[^a-zA-Z0-9]/g, "");
    const fileName = `${questObj.questId}_${safeName}.json`;
    const file = folder.createFile(fileName, JSON.stringify(questObj), MimeType.PLAIN_TEXT);
    return file.getId();
  } catch (e) {
    Logger.log("⚠️ Could not archive quest to Drive: " + e.message);
    return "";
  }
}

function loadArchivedQuest_(questId) {
  const props = PropertiesService.getScriptProperties();
  const ptrRaw = props.getProperty("QUEST_PTR_" + questId);
  if (ptrRaw) {
    const pointer = JSON.parse(ptrRaw);
    if (pointer.status === "completed") return null;
    try {
      const file = DriveApp.getFileById(pointer.driveFileId);
      const quest = JSON.parse(file.getBlob().getDataAsString());
      return { quest: quest, pointer: pointer };
    } catch (e) {
      Logger.log("⚠️ Could not load archived quest from Drive: " + e.message);
      return null;
    }
  }
  const legacyRaw = props.getProperty("ASSIGNMENT_" + questId);
  if (!legacyRaw) return null;
  return { quest: JSON.parse(legacyRaw), pointer: { legacy: true } };
}

function logQuestionAttemptsAndMastery_(spreadsheetId, quest, results, completedDate) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let qSheet = ss.getSheetByName("QuestionAttempts");
    if (!qSheet) {
      qSheet = ss.insertSheet("QuestionAttempts");
      qSheet.appendRow([
        "Timestamp", "QuestId", "Student", "SubskillId", "QuestionIdx",
        "Type", "Points", "Status", "HintsUsed", "Assisted", "TimeSpentSec", "StudentAnswer", "ExpectedAnswer"
      ]);
    }

    results.forEach(function(r) {
      qSheet.appendRow([
        completedDate,
        quest.questId,
        quest.studentName,
        r.subskillId || "UNSPECIFIED",
        r.index + 1,
        r.type,
        r.points,
        r.status,
        r.hintsUsed,
        r.assisted ? "YES" : "NO",
        r.timeSpentSec,
        r.studentAnswer,
        r.expectedAnswer
      ]);
    });

    const allRows = qSheet.getDataRange().getValues();
    const agg = {};
    for (let i = 1; i < allRows.length; i++) {
      const stu = String(allRows[i][2]);
      const sub = String(allRows[i][3]);
      if (!sub || sub === "UNSPECIFIED") continue;
      const key = stu + "||" + sub;
      if (!agg[key]) {
        agg[key] = {
          student: stu,
          subskillId: sub,
          totalItems: 0,
          unassistedItems: 0,
          unassistedCorrect: 0,
          totalTimeUnassisted: 0,
          sessions: {}
        };
      }
      const rec = agg[key];
      rec.totalItems++;
      rec.sessions[String(allRows[i][1])] = true;
      const isAssisted = String(allRows[i][9]) === "YES";
      const pts = Number(allRows[i][6]) || 0;
      const sec = Number(allRows[i][10]) || 0;

      if (!isAssisted) {
        rec.unassistedItems++;
        if (pts === 10) rec.unassistedCorrect++;
        rec.totalTimeUnassisted += sec;
      }
    }

    let mSheet = ss.getSheetByName("MasteryState");
    if (!mSheet) {
      mSheet = ss.insertSheet("MasteryState");
    } else {
      mSheet.clearContents();
    }
    mSheet.appendRow([
      "Student", "SubskillId", "UnassistedItems", "UnassistedCorrect",
      "UnassistedPct", "SessionsCount", "Status", "AvgUnassistedSec", "LastUpdated"
    ]);

    Object.keys(agg).forEach(function(key) {
      const rec = agg[key];
      const node = CURRICULUM_NODES[rec.subskillId] || { masteryMinUnassistedPct: 80, masteryMinItems: 8, masteryMinSessions: 2 };
      const pct = rec.unassistedItems > 0 ? Math.round((rec.unassistedCorrect / rec.unassistedItems) * 100) : 0;
      const sessCount = Object.keys(rec.sessions).length;
      const avgSec = rec.unassistedItems > 0 ? Math.round(rec.totalTimeUnassisted / rec.unassistedItems) : 0;
      const isMastered = (
        rec.unassistedItems >= node.masteryMinItems &&
        sessCount >= node.masteryMinSessions &&
        pct >= node.masteryMinUnassistedPct
      );
      mSheet.appendRow([
        rec.student,
        rec.subskillId,
        rec.unassistedItems,
        rec.unassistedCorrect,
        pct,
        sessCount,
        isMastered ? "MASTERED" : "IN_PROGRESS",
        avgSec,
        completedDate
      ]);
    });
  } catch (e) {
    Logger.log("⚠️ Could not log QuestionAttempts/MasteryState: " + e.message);
  }
}

function getPlannerRecommendation(pin) {
  assertOwner_(pin);
  const node = CURRICULUM_NODES["G3-MATH-BAR-01"];
  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const stats = {
    unassistedItems: 0,
    unassistedCorrect: 0,
    unassistedPct: 0,
    sessionsCount: 0,
    status: "IN_PROGRESS",
    rationale: "No attempts logged yet."
  };
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const mSheet = ss.getSheetByName("MasteryState");
    if (mSheet) {
      const rows = mSheet.getDataRange().getValues();
      for (let i = 1; i < rows.length; i++) {
        if (String(rows[i][0]) === "Kavya" && String(rows[i][1]) === node.subskillId) {
          stats.unassistedItems = Number(rows[i][2]) || 0;
          stats.unassistedCorrect = Number(rows[i][3]) || 0;
          stats.unassistedPct = Number(rows[i][4]) || 0;
          stats.sessionsCount = Number(rows[i][5]) || 0;
          stats.status = rows[i][6] || "IN_PROGRESS";
          stats.rationale = `${stats.unassistedItems} unassisted items, ${stats.unassistedPct}% correct across ${stats.sessionsCount} sessions.`;
          break;
        }
      }
    }
  } catch (e) {
    Logger.log("⚠️ Could not read MasteryState: " + e.message);
  }
  return {
    recommendedSubject: "Math",
    recommendedFocus: node.label,
    recommendedSubskillId: node.subskillId,
    recommendedRsmMode: true,
    recommendedCount: "5",
    stats: stats
  };
}

function getPrebuiltQuestDraft(pin) {
  assertOwner_(pin);
  const props = PropertiesService.getScriptProperties();
  const fileId = props.getProperty("PREBUILT_NEXT_FILE_ID");
  if (!fileId) return null;
  try {
    const file = DriveApp.getFileById(fileId);
    const draft = JSON.parse(file.getBlob().getDataAsString());
    draft.verifierStatus = (draft.verifierStatus || "") + " • Pre-Built Overnight ⚡";
    props.deleteProperty("PREBUILT_NEXT_FILE_ID");
    return draft;
  } catch (e) {
    Logger.log("⚠️ Could not load pre-built quest draft: " + e.message);
    props.deleteProperty("PREBUILT_NEXT_FILE_ID");
    return null;
  }
}

function nightlyPrebuildKavyaQuest() {
  const props = PropertiesService.getScriptProperties();
  const savedPin = props.getProperty("PARENT_PIN") || DEFAULT_PARENT_PIN;
  const folderId = props.getProperty("ASSIGNMENTS_FOLDER_ID") || DEFAULT_FOLDER_ID;
  try {
    const plan = getPlannerRecommendation(savedPin);
    const draft = generateQuestDraft({
      parentPin: savedPin,
      studentName: "Kavya",
      gradeLevel: "3rd Grade",
      subject: plan.recommendedSubject || "Math",
      focus: plan.recommendedFocus,
      difficulty: "5",
      questionCount: plan.recommendedCount || "5",
      questionMode: "numeric_only",
      aiRouting: "gemini_only",
      theme: "",
      rsmMode: true
    });
    draft.prebuiltAt = new Date().toISOString();
    const folder = DriveApp.getFolderById(folderId);
    const file = folder.createFile("PREBUILT_KAVYA_NEXT.json", JSON.stringify(draft), MimeType.PLAIN_TEXT);
    props.setProperty("PREBUILT_NEXT_FILE_ID", file.getId());
    Logger.log("✅ Nightly pre-build complete: " + file.getId());
  } catch (e) {
    Logger.log("❌ Nightly pre-build failed: " + e.message);
  }
}

function setupNightlyPrebuildTrigger() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function(t) {
    if (t.getHandlerFunction() === "nightlyPrebuildKavyaQuest") {
      ScriptApp.deleteTrigger(t);
    }
  });
  ScriptApp.newTrigger("nightlyPrebuildKavyaQuest")
    .timeBased()
    .atHour(3)
    .everyDays(1)
    .inTimezone("America/New_York")
    .create();
  Logger.log("✅ Nightly pre-build trigger set for 3:00 AM America/New_York.");
}

function util_deleteAllTriggers() {
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function(t) { ScriptApp.deleteTrigger(t); });
  Logger.log("✅ Deleted " + triggers.length + " triggers.");
}

function util_purgeEverythingExceptCore() {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const ALLOWLIST = [
    "ASSIGNMENT_CODE_COUNTER",
    "GUEST_CODE_COUNTER",
    "ASSIGNMENTS_FOLDER_ID",
    "CLASSROOM_COURSE_ID",
    "COURSE_ID",
    "GEMINI_API_KEY",
    "OPENAI_API_KEY",
    "ANTHROPIC_API_KEY",
    "PARENT_PIN",
    "PUBLISHED_WEB_APP_URL",
    "GUEST_MODEL_RATES_USD",
    "SPREADSHEET_ID",
    "PREBUILT_NEXT_FILE_ID"
  ];

  let deleted = 0;
  Object.keys(all).forEach(function(key) {
    if (ALLOWLIST.indexOf(key) === -1) {
      props.deleteProperty(key);
      deleted++;
    }
  });
  Logger.log("✅ Done. Deleted " + deleted + " stale properties.");
}
/**
 * Fetches a quest JSON payload from Google Drive by questId (e.g., "A12" or "G1").
 * Returns the full object whether status is "ACTIVE" or "COMPLETED" so QuestPlayer
 * can render a read-only scorecard for completed links.
 */
function getQuestPayload(questId) {
  if (!questId) return null;
  const cleanId = String(questId).trim().toUpperCase();
  const folder = getOrCreateQuestFolder_();
  const files = folder.getFilesByName(cleanId + ".json");
  if (!files.hasNext()) return null;

  try {
    const raw = files.next().getBlob().getDataAsString();
    const payload = JSON.parse(raw);
    return payload;
  } catch (err) {
    Logger.log("Error parsing quest JSON for " + cleanId + ": " + err);
    return null;
  }
}     
