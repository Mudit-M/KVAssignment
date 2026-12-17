/**
 * Kid's Quest Studio Apps Script backend.
 * Builder: doGet → generateQuestDraft → publishQuestFromWebApp.
 * Player: doGet → getQuestForStudent → submitStudentQuest.
 * Nightly trigger: nightlyPrebuildKavyaQuest generates a draft for the owner to review.
 * Drive stores quests, Script Properties indexes them, and Sheets records usage and results.
 * Model IDs are configured in MODEL_CONFIG.
 */
const DEFAULT_SPREADSHEET_ID = "1UIKs1VK9YQED9WqbUDRjlzT-mkvL_Ux8BwGe906C9uU";
const DEFAULT_COURSE_ID = "876498128301";
/**
 * Release shown in both portals. Set it to the GitHub PR number before merging an app update to main.
 * Apps Script serves this label from the deployed code.
 */
const APP_RELEASE = "Release 104";

// One hint per question. The cost rises with each hint used in the quest: the 1st hinted question keeps full
// points (only the star is lost), the 2nd gets half, the 3rd a quarter, the 4th and later none.
// Right without a hint earns a star.
const HINT_POINT_MULTIPLIERS = [1, 0.5, 0.25, 0];
// The explanation after submitting does the main teaching. false hides hints completely.
const HINTS_ENABLED = true;
/** Engine used when a request names none, and the choices a parent portal may send. */
const GUEST_AI_ROUTING = "gemini_claude";
const ALLOWED_AI_ROUTING = ["gemini_only", "gemini_openai", "gemini_claude", "openai_only", "claude_only", "all"];

/** Accepts only a known engine choice; anything else falls back to the default. */
function cleanRouting_(value) {
  return ALLOWED_AI_ROUTING.indexOf(String(value || "")) !== -1 ? String(value) : GUEST_AI_ROUTING;
}

/** Turns a model ID such as "claude-haiku-5-5" into "Claude Haiku 5.5". */
function prettyModel_(id) {
  const parts = String(id || "").split("-");
  const out = [];
  parts.forEach(function(p) {
    if (/^\d+(\.\d+)?$/.test(p) && out.length && out[out.length - 1] === "GPT") {
      out[out.length - 1] += "-" + p;
    } else if (/^\d+(\.\d+)?$/.test(p) && out.length && /^\d+(\.\d+)*$/.test(out[out.length - 1])) {
      out[out.length - 1] += "." + p;
    } else if (p.toLowerCase() === "gpt") {
      out.push("GPT");
    } else {
      out.push(p.charAt(0).toUpperCase() + p.slice(1));
    }
  });
  return out.join(" ");
}

/** Plain-language labels for the engine picker, built from MODEL_CONFIG so they stay current. */
/** The routing preselected for anyone without a saved choice. Sorting by price doesn't change it. */
const DEFAULT_ROUTING = "gemini_claude";

/**
 * Typical quest used to rank the AI model choices by cost: tokens from Kavya's Usage Log (Dec 2026 median,
 * about 900 in and 2,500 out) and the share of quests that use the heavy model (about 1 in 10).
 */
const TYPICAL_QUEST = { inputTokens: 900, outputTokens: 2500, heavyShare: 0.1 };

/** Estimated USD for one quest with this routing, from its first-choice models. Fallbacks run only on failure. */
function estimateRoutingCostUsd_(value) {
  const providers = { claude_only: MODEL_CONFIG.claude, openai_only: MODEL_CONFIG.openai };
  const p = providers[value] || MODEL_CONFIG.gemini;
  const rates = modelRates_();
  const one = function(model) {
    const r = rateFor_(rates, model);
    return r ? (TYPICAL_QUEST.inputTokens * r.input + TYPICAL_QUEST.outputTokens * r.output) / 1000000 : NaN;
  };
  return (1 - TYPICAL_QUEST.heavyShare) * one(p.light) + TYPICAL_QUEST.heavyShare * one(p.heavy);
}

/** Lists model routes. The Admin Portal adds estimated prices and sorts by cost. */
function engineChoices_(showPrices) {
  const g = MODEL_CONFIG.gemini, o = MODEL_CONFIG.openai, c = MODEL_CONFIG.claude;
  const pair = function(light, heavy) { return prettyModel_(light) + " (" + prettyModel_(heavy) + " for harder quests)"; };
  const choices = [
    { value: "gemini_claude", label: "Google " + pair(g.light, g.heavy) + ", then Anthropic " + prettyModel_(c.light) + " if needed" },
    { value: "gemini_openai", label: "Google " + pair(g.light, g.heavy) + ", then OpenAI " + prettyModel_(o.light) + " if needed" },
    { value: "gemini_only", label: "Google " + pair(g.light, g.heavy) + " only" },
    { value: "claude_only", label: "Anthropic " + pair(c.light, c.heavy) },
    { value: "openai_only", label: "OpenAI " + pair(o.light, o.heavy) },
    { value: "all", label: "Gemini, then " + prettyModel_(o.light) + ", then " + prettyModel_(c.light) + " (most reliable)" }
  ];
  choices.forEach(function(choice) {
    choice.isDefault = choice.value === DEFAULT_ROUTING;
  });
  if (!showPrices) return choices;

  choices.forEach(function(choice, i) {
    const usd = estimateRoutingCostUsd_(choice.value);
    choice.order = i;
    choice.cost = Number.isFinite(usd) ? usd : Infinity;
    if (Number.isFinite(usd)) choice.label += usd === 0 ? " · free" : " · ~" + (usd * 100).toFixed(2) + "¢/quest";
  });
  return choices.sort(function(a, b) { return a.cost - b.cost || a.order - b.order; });
}

const DEFAULT_FOLDER_ID = "1IOQNJA88pGzgsF7xrBd_YxaL9HkJxuIe";

// Fallback public /exec address (not secret). The address the app is served from takes priority.
const PUBLISHED_WEB_APP_URL_FALLBACK = "https://script.google.com/macros/s/AKfycby6u5vNtiHQQttYSkyAhpNLWKZ2XBEML1qTe5NybEXsf7EawG8ZFiGCRULPtocs22Nz/exec";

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

/**
 * MODEL PRICES: edit here. USD per 1 million tokens, from each provider's pricing page.
 * input = prompt tokens, output = completion tokens (including thinking). Use 0 for a free model.
 * Leave a model as null to show its tokens without a cost. Add a line for any model not listed.
 * Cost estimates appear on the Admin page (Kavya and each family) once at least one model has a price.
 * Prices apply to all past Usage Log rows too, so changing one re-prices history.
 */
// Prices checked 2026-12-14. Anthropic: platform.claude.com pricing (list rates).
// Google and OpenAI: third-party price trackers, not the providers' own pages. Recheck before relying on them.
/**
 * GEMINI FREE TIER: true while the GEMINI_API_KEY's Google project has no billing account linked.
 * Free-tier calls cost nothing (they are capped by rate limits instead), so Gemini models count as $0.
 * Set to false if you link billing; the paid prices below then apply. Note: on the free tier Google may use
 * prompts and responses to improve its products, and quest prompts include the child's first name.
 */
const GEMINI_FREE_TIER = true;

const MODEL_PRICES_USD = {
  "gpt-6-luna":            { input: 0.10, output: 0.50 },
  "claude-haiku-5-5":      { input: 0.10, output: 0.50 },   // Prompts over 100K tokens: 0.50 / 2.50 (quests stay far below).
  "gemini-3.5-flash-lite": { input: 0.30, output: 2.50 },
  "gemini-3.8-flash":      { input: 0.75, output: 3.75 },   // INTRO RATE. Rises to 1.50 / 7.50 on 2027-01-01: update then.
  "claude-opus-5-5":       { input: 4.00, output: 20.00 },
  "gpt-6.2-astra":         { input: 8.00, output: 40.00 },
  "gemini-3.1-flash-lite": null                              // Backup only; no paid price found. Free while GEMINI_FREE_TIER.
};

/**
 * Setup and maintenance helpers are run by hand from the Apps Script editor. Every public function in this project can also be
 * called from the browser by anyone who opens the web app, so these helpers check who is calling.
 * A visitor to the web app has no email address in this runtime; only the owner running the helper matches the deploying account.
 * If the email cannot be read, the check fails closed.
 */
function assertEditorRun_() {
  let active = "";
  let owner = "";
  try {
    active = Session.getActiveUser().getEmail();
    owner = Session.getEffectiveUser().getEmail();
  } catch (e) {
    active = "";
  }
  if (!active || active !== owner) {
    throw new Error("This helper can only be run by the project owner from the Apps Script editor.");
  }
}

/**
 * Checks the Parent PIN for owner actions called by the builder.
 */
function assertOwner_(pin) {
  const savedPin = PropertiesService.getScriptProperties().getProperty("PARENT_PIN");
  if (!savedPin) {
    throw new Error("No Parent PIN is set. Run setParentPin('your-pin') once in the Apps Script editor.");
  }

  // Lock owner actions for 15 minutes after 20 wrong PINs (the admin page makes 3 calls per attempt).
  const cache = CacheService.getScriptCache();
  const failures = Number(cache.get("PIN_FAILURES") || 0);
  if (failures >= 20) {
    throw new Error("Too many wrong PIN attempts. Wait 15 minutes and try again.");
  }
  if (String(pin || "").trim() !== String(savedPin).trim()) {
    cache.put("PIN_FAILURES", String(failures + 1), 900);
    throw new Error("Invalid Parent PIN. Check the PIN box in the top-right header.");
  }
  if (failures) cache.remove("PIN_FAILURES");
}

/**
 * Loads the guest keys and learner profiles from Script Properties.
 */
function getGuestKeyMap_() {
  const raw = PropertiesService.getScriptProperties().getProperty("GUEST_KEYS");
  return raw ? JSON.parse(raw) : {};
}

/**
 * Normalizes a guest profile. Legacy entries store only the learner name.
 */
function resolveGuestEntry_(map, key) {
  const entry = map[String(key || "").trim()];
  if (!entry) return null;
  if (typeof entry === "string") {
    return { studentName: entry, gradeLevel: "3rd Grade", token: "" };
  }
  return { studentName: entry.studentName, gradeLevel: entry.gradeLevel || "3rd Grade", token: entry.token || "" };
}

/** A random 128-bit link token, 32 hex characters. */
function newFamilyToken_() {
  return Utilities.getUuid().replace(/-/g, "").toLowerCase();
}

/**
 * Gives every family link a random token and saves the map if anything changed.
 * Older links used the child's name plus 4 characters; those addresses stop working once a token exists.
 */
function ensureFamilyTokens_(map) {
  let changed = false;
  Object.keys(map).forEach(function(key) {
    let entry = map[key];
    if (typeof entry === "string") { entry = { studentName: entry, gradeLevel: "3rd Grade" }; map[key] = entry; changed = true; }
    if (!entry.token) { entry.token = newFamilyToken_(); changed = true; }
  });
  if (changed) PropertiesService.getScriptProperties().setProperty("GUEST_KEYS", JSON.stringify(map));
  return map;
}

/** Finds the family behind a link token. Only tokens are accepted from pages, never the internal key. */
function familyKeyFromRef_(ref) {
  const token = String(ref || "").trim().toLowerCase();
  if (!/^[a-f0-9]{32}$/.test(token)) return "";
  const map = getGuestKeyMap_();
  return Object.keys(map).find(function(key) { return map[key] && map[key].token === token; }) || "";
}

function familyKeyOrThrow_(ref) {
  const key = familyKeyFromRef_(ref);
  if (!key) throw new Error("This practice link isn't recognized. Ask Kavya's dad for a fresh one.");
  return key;
}

/**
 * Script Property for the private owner link key.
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
 * Logs the owner link in the Apps Script execution log.
 */
function showAdminLink() {
  assertEditorRun_();
  const serviceUrl = ScriptApp.getService().getUrl();
  const base = guestLinkBaseUrl_(serviceUrl) || serviceUrl;
  Logger.log("🔐 Your private admin link (bookmark it, never share it):\n" + base + "?admin=" + getAdminKey_());
}

/**
 * Removes the current owner key. showAdminLink creates the replacement.
 */
function rotateAdminKey() {
  assertEditorRun_();
  PropertiesService.getScriptProperties().deleteProperty(ADMIN_KEY_PROP);
  Logger.log("🔄 Admin key rotated. Run showAdminLink() to get your new URL.");
}

/**
 * Stores a guest key with its learner name and default grade.
 */
function addGuestKey(key, studentName, gradeLevel) {
  assertEditorRun_();
  addGuestKey_(key, studentName, gradeLevel);
}

/** Registers a guest key. Called after the owner’s PIN is checked, or by addGuestKey from the editor. */
function addGuestKey_(key, studentName, gradeLevel) {
  if (!key || !studentName) throw new Error("addGuestKey(key, studentName) needs both arguments.");
  if (String(studentName).trim().toLowerCase() === "kavya") {
    throw new Error("Guest keys cannot be bound to 'Kavya'.");
  }
  const map = getGuestKeyMap_();
  const previous = map[String(key).trim()];
  map[String(key).trim()] = {
    studentName: String(studentName).trim(),
    gradeLevel: (gradeLevel && String(gradeLevel).trim()) || "3rd Grade",
    token: (previous && previous.token) || newFamilyToken_()
  };
  PropertiesService.getScriptProperties().setProperty("GUEST_KEYS", JSON.stringify(map));
  Logger.log("✅ Guest link registered.");
}

/**
 * Resolves the learner name from the supplied guest key or rejects the request.
 */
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

/**
 * Uses the active /exec URL or the saved URL when the builder is running on /dev.
 */
function guestLinkBaseUrl_(serviceUrl, rememberPublishedUrl, overwriteSaved) {
  const publishedUrl = normalizePublishedWebAppUrl_(serviceUrl);
  if (publishedUrl && !rememberPublishedUrl) return publishedUrl;

  const props = PropertiesService.getScriptProperties();
  const savedUrl = normalizePublishedWebAppUrl_(props.getProperty("PUBLISHED_WEB_APP_URL"));
  if (publishedUrl && (!savedUrl || (overwriteSaved && savedUrl !== publishedUrl))) {
    props.setProperty("PUBLISHED_WEB_APP_URL", publishedUrl);
  }
  return publishedUrl || savedUrl || normalizePublishedWebAppUrl_(PUBLISHED_WEB_APP_URL_FALLBACK);
}

/**
 * Checks the Parent PIN and registers a guest profile with a generated key.
 */
function createGuestLinkFromWebApp(parentPin, studentName, gradeLevel) {
  assertOwner_(parentPin);
  const name = String(studentName || "").trim();
  if (!name) throw new Error("Enter a name for the friend first.");
  if (name.toLowerCase() === "kavya") throw new Error("Guest keys cannot be bound to 'Kavya'.");

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16) || "friend";
  const suffix = Math.random().toString(36).slice(2, 6);
  const key = `${slug}${suffix}`;
  const grade = (gradeLevel && String(gradeLevel).trim()) || "3rd Grade";

  addGuestKey_(key, name, grade);
  try { ensureFamilySheet_(key, name); } catch (e) { Logger.log("⚠️ Family report not created yet: " + e.message); }
  return { key: key, studentName: name, gradeLevel: grade, token: resolveGuestEntry_(getGuestKeyMap_(), key).token };
}

/**
 * Returns active guest profiles and their usage for the owner dashboard.
 */
function listGuestLinksFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const map = ensureFamilyTokens_(getGuestKeyMap_());
  // Atharv is the test guest, so he is always listed first.
  const isTestGuest = function(key) { return /^atharv/i.test(resolveGuestEntry_(map, key).studentName || ""); };
  const keys = Object.keys(map).filter(isTestGuest).concat(Object.keys(map).filter(function(k) { return !isTestGuest(k); }));
  const usageByKey = summarizeGuestUsage_(keys);
  const props = PropertiesService.getScriptProperties();
  return keys.map(function(key) {
    const entry = resolveGuestEntry_(map, key);
    // Backfill report Sheets for families whose links predate report creation.
    let reportId = "";
    try {
      reportId = ensureFamilySheet_(key, entry.studentName);
    } catch (e) {
      Logger.log("⚠️ Family report not available: " + e.message);
    }
    const usage = addFinishedQuests_(usageByKey.get(key) || null, reportId);
    return {
      key: key,
      token: entry.token,
      studentName: entry.studentName,
      gradeLevel: entry.gradeLevel,
      reportUrl: reportId ? "https://docs.google.com/spreadsheets/d/" + reportId + "/edit" : "",
      usage: usage,
      controls: readGuestControls_(props, key)
    };
  });
}

/** Reads the message and generation settings for one guest link. */
function readGuestControls_(props, key) {
  const raw = props.getProperty("GUEST_CONTROLS_" + key);
  return raw ? JSON.parse(raw) : { enabled: false, message: "", paused: false };
}

/** Saves the message and generation settings for an active guest link. */
function saveGuestControlsFromWebApp(parentPin, key, enabled, message, paused) {
  assertOwner_(parentPin);
  const cleanKey = String(key || "").trim();
  assertGuestKey_(cleanKey);
  const text = String(message || "").trim();
  if (text.length > 400) throw new Error("Keep the message to 400 characters.");
  if (enabled === true && !text) throw new Error("Enter a message before turning it on.");

  const controls = { enabled: enabled === true, message: text, paused: paused === true };
  PropertiesService.getScriptProperties().setProperty("GUEST_CONTROLS_" + cleanKey, JSON.stringify(controls));
  return controls;
}

/** Counts saved feedback entries for the owner dashboard. */
function getGuestFeedbackSummaryFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const spreadsheetId = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const ss = SpreadsheetApp.openById(spreadsheetId);
  const sheet = ss.getSheetByName("Guest Feedback");
  if (!sheet) return { count: 0 };

  const rowCount = Math.max(0, sheet.getLastRow() - 1);
  const count = rowCount
    ? sheet.getRange(2, 1, rowCount, 1).getValues().filter(function(row) { return row[0] !== ""; }).length
    : 0;
  return { count: count };
}

function summarizeGuestUsage_(keys) {
  return summarizeUsage_(keys, function(row) { return row[1] === "Guest" ? String(row[2] || "") : ""; });
}

/** Kavya's usage: owner rows logged for her. Rows the owner made for other names are left out. */
function getKavyaUsageFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const isKavya = function(row) {
    return row[1] === "Owner" && String(row[3] || "").trim().toLowerCase() === "kavya" ? "kavya" : "";
  };
  const usage = summarizeUsage_(["kavya"], isKavya).get("kavya") || null;
  return addFinishedQuests_(usage, PropertiesService.getScriptProperties().getProperty("PROGRESS_SPREADSHEET_ID"));
}

/**
 * Adds finished quests (rows in the child's progress Sheet dated on or after their first logged generation)
 * and the estimated cost per finished quest. Drafts that were never finished are part of that cost.
 */
function addFinishedQuests_(usage, sheetId) {
  if (!usage) return usage;
  usage.finishedQuests = 0;
  usage.costPerFinishedUsd = null;
  if (!sheetId || !usage.firstDate) return usage;
  try {
    const since = usage.firstDate.slice(0, 10);
    usage.finishedQuests = readProgressRows_(sheetId).quests.filter(function(row) {
      return String(cellText_(row[0])).slice(0, 10) >= since;
    }).length;
    if (usage.finishedQuests && usage.pricedGenerations) usage.costPerFinishedUsd = usage.estimatedUsd / usage.finishedQuests;
  } catch (e) {
    Logger.log("⚠️ Could not count finished quests: " + e.message);
  }
  return usage;
}

/**
 * Totals Usage Log rows by the key rowKey returns ("" skips the row). Quest counts include generations only;
 * tokens and estimates also include grading and repair calls.
 */
function summarizeUsage_(keys, rowKey) {
  const summaries = new Map();
  if (!keys.length) return summaries;

  try {
    const props = PropertiesService.getScriptProperties();
    const rates = modelRates_();
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const sheet = SpreadsheetApp.openById(spreadsheetId).getSheetByName("Usage Log");
    keys.forEach(function(key) {
      summaries.set(key, {
        generations: 0, recentGenerations: 0, tokens: 0, missingTokens: 0,
        pricedGenerations: 0, estimatedUsd: 0, supportCalls: 0, supportTokens: 0, firstDate: "", modelCounts: []
      });
    });
    if (!sheet) return summaries;

    const cutoff = Utilities.formatDate(new Date(Date.now() - 7 * 86400000), "America/New_York", "yyyy-MM-dd HH:mm");
    const countsByKey = new Map(keys.map(function(key) { return [key, new Map()]; }));
    sheet.getDataRange().getValues().slice(1).forEach(function(row) {
      const key = rowKey(row);
      const usage = key ? summaries.get(key) : null;
      if (!usage) return;
      const purpose = String(row[9] || "generate");
      const isGeneration = purpose === "generate";

      const model = String(row[4] || "Unknown model");
      const input = Math.max(0, Number(row[6]) || 0);
      const output = Math.max(0, Number(row[7]) || 0);
      const total = Math.max(input + output, Number(row[8]) || 0);
      const date = row[0] instanceof Date
        ? Utilities.formatDate(row[0], "America/New_York", "yyyy-MM-dd HH:mm")
        : String(row[0] || "").replace(/^'/, "");

      usage.tokens += total;
      if (date && (!usage.firstDate || date < usage.firstDate)) usage.firstDate = date;
      if (isGeneration) {
        usage.generations++;
        if (date >= cutoff) usage.recentGenerations++;
        if (!total) usage.missingTokens++;
      } else {
        usage.supportCalls++;
        usage.supportTokens += total;
      }

      const modelCounts = countsByKey.get(key);
      if (!modelCounts.has(model)) {
        modelCounts.set(model, { model: model, count: 0, tokens: 0, pricedGenerations: 0, estimatedUsd: 0 });
      }
      const modelUsage = modelCounts.get(model);
      if (isGeneration) modelUsage.count++;
      modelUsage.tokens += total;

      // Older rows can have a total without the input/output split needed for pricing.
      const rate = rateFor_(rates, model);
      // Grading and repair calls add to the estimate but not to the quest counts used for "unpriced".
      if (rate && input + output > 0) {
        const usd = (input * rate.input + output * rate.output) / 1000000;
        usage.estimatedUsd += usd;
        modelUsage.estimatedUsd += usd;
        if (isGeneration) {
          usage.pricedGenerations++;
          modelUsage.pricedGenerations++;
        }
      }
    });

    summaries.forEach(function(usage, key) {
      usage.modelCounts = Array.from(countsByKey.get(key).values()).sort(function(a, b) {
        return b.estimatedUsd - a.estimatedUsd || b.count - a.count;
      });
    });
    return summaries;
  } catch (e) {
    Logger.log("Could not summarize usage: " + e.message);
    return new Map();
  }
}


/** The rate for one model. Any Gemini model is free while GEMINI_FREE_TIER is true, listed or not. */
function rateFor_(rates, model) {
  if (GEMINI_FREE_TIER && /^gemini-/.test(String(model))) return { input: 0, output: 0 };
  return rates.get(model);
}

/** Valid prices from MODEL_PRICES_USD, keyed by model ID. A model with a missing or negative rate stays unpriced. */
function modelRates_() {
  const rates = new Map();
  Object.keys(MODEL_PRICES_USD).forEach(function(model) {
    const rate = MODEL_PRICES_USD[model];
    if (rate && Number.isFinite(rate.input) && rate.input >= 0 &&
        Number.isFinite(rate.output) && rate.output >= 0) {
      rates.set(model, rate);
    } else if (rate) {
      Logger.log("⚠️ MODEL_PRICES_USD for " + model + " needs a nonnegative input and output; left unpriced.");
    }
  });
  return rates;
}

/**
 * Builds the owner's links: the progress report, the admin dashboard and guest feedback.
 */
function getAdminQuickLinksFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const links = [];

  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const tabUrl = function(name) {
      const sheet = ss.getSheetByName(name);
      return sheet ? `${ss.getUrl()}#gid=${sheet.getSheetId()}` : "";
    };
    const errors = ss.getSheetByName("Errors");
    if (errors && errors.getLastRow() > 1) {
      links.push({
        id: "errors", label: "Generation errors (" + (errors.getLastRow() - 1) + ")",
        url: ss.getUrl() + "#gid=" + errors.getSheetId()
      });
    }
    // Kavya's progress Sheet.
    const progressId = props.getProperty("PROGRESS_SPREADSHEET_ID");
    const progressUrl = progressId ? SpreadsheetApp.openById(progressId).getUrl() : ss.getUrl();
    links.push({ id: "progress", label: "Progress Report", url: progressUrl });
    links.push({ id: "admin", label: "Admin Dashboard", url: tabUrl("Admin Dashboard") || ss.getUrl() });
    [["feedback", "Guest Feedback"]].forEach(function(pair) {
      const url = tabUrl(pair[1]);
      if (url) links.push({ id: pair[0], label: pair[1], url: url });
    });
  } catch (e) {
    Logger.log("⚠️ Could not resolve spreadsheet quick links: " + e.message);
  }

  return links;
}

/**
 * Revokes a guest’s builder access by removing their key.
 */
function removeGuestLinkFromWebApp(parentPin, key) {
  assertOwner_(parentPin);
  const cleanKey = String(key || "").trim();
  const map = getGuestKeyMap_();
  delete map[cleanKey];
  const props = PropertiesService.getScriptProperties();
  props.setProperty("GUEST_KEYS", JSON.stringify(map));
  props.deleteProperty("GUEST_CONTROLS_" + cleanKey);
  props.deleteProperty("GUEST_SHEET_" + cleanKey);
}

/**
 * Records model and token usage for successful provider calls. Purpose is "generate" for a quest draft,
 * "grade" for written-answer grading and "repair" for a BAR-01 wording repair.
 * Reporting failures do not interrupt quest generation or grading.
 */
function logUsage_(guestKey, studentName, model, usage, isComplex, purpose) {
  try {
    const props = PropertiesService.getScriptProperties();
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let sheet = ss.getSheetByName("Usage Log");
    if (!sheet) {
      sheet = ss.insertSheet("Usage Log");
      sheet.appendRow(["Date", "Who", "Guest Key", "Student Name", "Model", "Complex Tier", "Prompt Tokens", "Completion Tokens", "Total Tokens", "Purpose"]);
    } else if (!sheet.getRange(1, 10).getValue()) {
      sheet.getRange(1, 10).setValue("Purpose"); // Older logs: rows without a purpose are generations.
    }
    // Store the timestamp as text to preserve its format across sheet locales.
    const date = "'" + Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");
    const u = usage || {};
    sheet.appendRow([
      date, guestKey ? "Guest" : "Owner", guestKey || "", guestKey ? "" : (studentName || ""), model || "", Boolean(isComplex),
      u.promptTokens || 0, u.completionTokens || 0, u.totalTokens || 0, purpose || "generate"
    ]);
  } catch (e) {
    Logger.log("⚠️ Could not log usage: " + e.message);
  }
}

/** Records a failed quest generation: who, which engine and subject, and a short reason. No child names are stored. */
function logGenerationFailure_(params, error) {
  try {
    const p = params || {};
    const id = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(id);
    let sheet = ss.getSheetByName("Errors");
    if (!sheet) {
      sheet = ss.insertSheet("Errors");
      sheet.appendRow(["Date", "Who", "Guest Key", "Engine", "Subject", "Questions", "Reason"]);
      sheet.setFrozenRows(1);
    }
    const message = String((error && error.message) || "");
    const providerStatuses = message.match(/(?:Gemini|OpenAI|Claude) \(\d{3}\)/g);
    const missingKey = message.match(/^(?:GEMINI_API_KEY|OPENAI_API_KEY|ANTHROPIC_API_KEY) is missing/m);
    const reason = providerStatuses ? Array.from(new Set(providerStatuses)).join(", ")
      : missingKey ? missingKey[0]
      : message.indexOf("Story verification failed") === 0 ? "Story verification failed after repair"
      : "Generation failed before a draft was ready.";
    sheet.appendRow([
      "'" + Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm"),
      p.guestKey ? "Guest" : "Owner",
      "", // Keep the existing column without recording the bearer key.
      neutralizeSheetText_(cleanRouting_(p.aiRouting), 40),
      ["Math", "Reading Comprehension", "Science", "Social Science"].indexOf(p.subject) >= 0 ? p.subject : "",
      [5, 10, 20].indexOf(Number(p.questionCount)) >= 0 ? Number(p.questionCount) : "",
      neutralizeSheetText_(reason, 300)
    ]);
  } catch (e) {
    Logger.log("⚠️ Could not log a generation failure: " + e.message);
  }
}

function setGeminiApiKey(apiKey) {
  assertEditorRun_();
  if (!apiKey || (!apiKey.startsWith("AIza") && !apiKey.startsWith("AQ."))) {
    throw new Error("Invalid Gemini API key format. Expected key starting with 'AQ.' or 'AIza'.");
  }
  PropertiesService.getScriptProperties().setProperty("GEMINI_API_KEY", apiKey.trim());
  Logger.log("✅ GEMINI_API_KEY updated.");
}

function setOpenAiApiKey(apiKey) {
  assertEditorRun_();
  if (!apiKey || !apiKey.startsWith("sk-")) {
    throw new Error("Invalid OpenAI API key format. Expected key starting with 'sk-'.");
  }
  PropertiesService.getScriptProperties().setProperty("OPENAI_API_KEY", apiKey.trim());
  Logger.log("✅ OPENAI_API_KEY updated.");
}

function setClaudeApiKey(apiKey) {
  assertEditorRun_();
  if (!apiKey || !apiKey.startsWith("sk-ant-")) {
    throw new Error("Invalid Anthropic Claude API key format. Expected key starting with 'sk-ant-'.");
  }
  PropertiesService.getScriptProperties().setProperty("ANTHROPIC_API_KEY", apiKey.trim());
  Logger.log("✅ ANTHROPIC_API_KEY updated.");
}

function setParentPin(newPin) {
  assertEditorRun_();
  const pin = newPin;
  if (!pin || String(pin).trim().length < 6) {
    throw new Error("Parent PIN must be at least 6 characters.");
  }
  PropertiesService.getScriptProperties().setProperty("PARENT_PIN", String(pin).trim());
  Logger.log("✅ PARENT_PIN updated.");
}

/**
 * Sets or updates PUBLISHED_WEB_APP_URL in Script Properties from the Apps Script editor.
 * Run once from the editor with the /exec URL from Deploy > Manage deployments:
 *   setPublishedWebAppUrl("https://script.google.com/macros/s/.../exec")
 * @param {string} webAppUrl The published /exec Web App URL.
 */
function setPublishedWebAppUrl(webAppUrl) {
  assertEditorRun_();
  if (webAppUrl === undefined) {
    Logger.log("Nothing to do: the app saves its public address the first time you open your /exec admin link. Run showAdminLink for that link.");
    return;
  }
  const normalized = normalizePublishedWebAppUrl_(webAppUrl);
  if (!normalized) {
    throw new Error("That is not a /exec URL. Copy it from Deploy > Manage deployments.");
  }
  PropertiesService.getScriptProperties().setProperty("PUBLISHED_WEB_APP_URL", normalized);
  Logger.log("✅ PUBLISHED_WEB_APP_URL updated: " + normalized);
}

/**
 * Serves About, the quest player, or the builder based on the request parameters.
 * About: ?page=about or ?about=1. Technical design (owner only): ?page=tech&admin=<owner key>. Player: ?quest=<link token> (older links: ?quest=<code>).
 * Builder: ?admin=<owner key> or ?build=<family link token>. Download: ?export=csv with either.
 */
function doGet(e) {
  const params = (e && e.parameter) || {};
  // Any visit to the public /exec address saves it, so guest links can be built from every admin page.
  try { guestLinkBaseUrl_(ScriptApp.getService().getUrl(), true); } catch (err) { Logger.log("URL not saved: " + err.message); }
  const page = String(params.page || "").trim().toLowerCase();
  // Technical design page: owner only, so it needs the admin key like the Admin Portal.
  if (page === "tech") {
    if (!(params.admin && String(params.admin).trim() === getAdminKey_())) {
      return HtmlService.createHtmlOutput("<p>This link isn't recognized.</p>").setTitle("Kid's Quest Studio");
    }
    return HtmlService.createHtmlOutputFromFile("Tech")
      .setTitle("Technical design – Kid's Quest Studio")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }
  if (page === "about" || params.about === "1") {
    return HtmlService.createHtmlOutputFromFile("About")
      .setTitle("About Kid's Quest Studio")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }

  // Download detailed data: Kavya's with the admin key, a family's with their link token.
  if (params.export === "csv") {
    let sheetId = "";
    let name = "";
    if (params.admin && String(params.admin).trim() === getAdminKey_()) {
      sheetId = PropertiesService.getScriptProperties().getProperty("PROGRESS_SPREADSHEET_ID") || "";
      name = "Kavya";
    } else {
      const familyKey = familyKeyFromRef_(params.build);
      if (familyKey) {
        sheetId = getFamilySheetId_(familyKey);
        name = resolveGuestEntry_(getGuestKeyMap_(), familyKey).studentName;
      }
    }
    if (!name) return HtmlService.createHtmlOutput("<p>This link isn't recognized.</p>").setTitle("Kid's Quest Studio");
    return ContentService.createTextOutput(progressCsv_(sheetId))
      .setMimeType(ContentService.MimeType.CSV)
      .downloadAsFile(name.replace(/[^A-Za-z0-9 _-]/g, "") + " progress.csv");
  }

  const questId = e && e.parameter && e.parameter.quest ? String(e.parameter.quest).trim() : "";
  if (questId) {
    const template = HtmlService.createTemplateFromFile("QuestPlayer");
    template.questId = questId;
    // Links shared to Google Classroom add src=classroom so the results screen can point back to Classroom.
    template.fromClassroom = e.parameter.src === "classroom";
    template.hintsEnabled = HINTS_ENABLED;
    return template.evaluate()
      .setTitle("Assignment – Kid's Quest Studio")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }

  const buildKey = e && e.parameter && e.parameter.build ? String(e.parameter.build).trim() : "";
  const adminKey = e && e.parameter && e.parameter.admin ? String(e.parameter.admin).trim() : "";
  const isOwner = adminKey && adminKey === getAdminKey_();
  const boundKey = buildKey ? familyKeyFromRef_(buildKey) : "";
  const boundEntry = boundKey ? resolveGuestEntry_(getGuestKeyMap_(), boundKey) : null;
  const boundName = boundEntry ? boundEntry.studentName : "";
  const boundGrade = boundEntry ? boundEntry.gradeLevel : "3rd Grade";

  // The builder renders the locked screen when neither key resolves.
  let mode;
  if (isOwner) {
    mode = "owner";
  } else if (buildKey) {
    mode = boundName ? "guest" : "guest_invalid";
  } else {
    mode = "guest_invalid";
  }

  // Index.html uses mode to render the owner, guest, or locked view.
  const template = HtmlService.createTemplateFromFile("Index");
  template.mode = mode;
  const studioName = mode === "owner" ? "Kavya" : boundName;
  const studioTitle = studioName ? studioName + "’s Quest Studio" : "Kid’s Quest Studio";
  template.studioTitle = studioTitle;
  template.engineChoices = engineChoices_(mode === "owner");
  template.appRelease = APP_RELEASE;
  template.showPricing = mode === "owner" && (GEMINI_FREE_TIER || modelRates_().size > 0);
  template.guestKey = buildKey;
  template.lockedName = boundName;
  template.lockedGrade = boundGrade;
  const guestControls = mode === "guest"
    ? readGuestControls_(PropertiesService.getScriptProperties(), boundKey)
    : null;
  template.guestNotice = guestControls && guestControls.enabled ? guestControls.message : "";
  template.guestGenerationPaused = Boolean(guestControls && guestControls.paused);
  const appUrl = ScriptApp.getService().getUrl();
  template.appUrl = appUrl;
  const exportBase = guestLinkBaseUrl_(appUrl) || appUrl;
  template.techUrl = mode === "owner" ? exportBase + "?page=tech&admin=" + encodeURIComponent(adminKey) : "";
  template.exportUrl = mode === "owner" ? exportBase + "?export=csv&admin=" + encodeURIComponent(adminKey)
    : (mode === "guest" ? exportBase + "?export=csv&build=" + encodeURIComponent(buildKey) : "");
  // Refresh the saved public address so a new deployment URL is picked up.
  template.guestLinkBaseUrl = isOwner ? guestLinkBaseUrl_(appUrl, true, true) : "";

  return template.evaluate()
    .setTitle(studioTitle)
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/**
 * Tries the providers in the selected routing mode and returns the first parsed response.
 * The complexity flag selects the model tier. Provider helpers normalize model and token metadata.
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

  const hasGeminiKey = Boolean(geminiKey && geminiKey !== "PASTE_YOUR_AI_STUDIO_API_KEY_HERE");
  const errors = [];
  if (usesGemini && !hasGeminiKey) errors.push("GEMINI_API_KEY is missing in Project Settings > Script Properties.");
  if (usesOpenAi && !openaiKey) errors.push("OPENAI_API_KEY is missing in Project Settings > Script Properties.");
  if (usesClaude && !claudeKey) errors.push("ANTHROPIC_API_KEY is missing in Project Settings > Script Properties.");

  if (usesGemini && hasGeminiKey) {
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
    // As a backup behind Gemini, always use the lighter model so a failover never costs a premium model.
    const openaiModel = complex && mode === "openai_only" ? MODEL_CONFIG.openai.heavy : MODEL_CONFIG.openai.light;
    try {
      return fetchOpenAi_(openaiKey, openaiModel, systemInstruction, userPrompt, responseSchema);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (usesClaude && claudeKey) {
    const claudeModel = complex && mode === "claude_only" ? MODEL_CONFIG.claude.heavy : MODEL_CONFIG.claude.light;
    try {
      return fetchClaude_(claudeKey, claudeModel, systemInstruction, userPrompt, responseSchema);
    } catch (e) {
      errors.push(e.message);
    }
  }

  if (errors.length === 1) throw new Error(errors[0]);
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
    usage: {
      promptTokens: um.promptTokenCount || 0,
      completionTokens: (um.candidatesTokenCount || 0) + (um.thoughtsTokenCount || 0),
      totalTokens: um.totalTokenCount || 0
    }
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

/**
 * Builder entry point. Resolves the learner and practice mode, then generates a draft.
 * BAR-01 uses a deterministic seed. Other topics use the general provider prompt.
 * Records usage and returns the draft to the preview. Publishing is a separate call.
 */
/**
 * Builds a quest draft. Any failure is recorded on the admin sheet's Errors tab, then shown to the parent as before.
 */
function generateQuestDraft(params) {
  params = params || {};
  let studentName;
  if (params.guestKey) {
    // Pages send the link token; usage is still logged under the family's internal key.
    const key = familyKeyOrThrow_(params.guestKey);
    params.familyKey = key;
    studentName = assertGuestKey_(key);
    if (readGuestControls_(PropertiesService.getScriptProperties(), key).paused) {
      throw new Error("New quest drafts are paused for this guest link.");
    }
  } else {
    assertOwner_(params.parentPin);
    studentName = (params.studentName && params.studentName.trim()) ? params.studentName.trim() : "Kavya";
  }

  try {
    return generateQuestDraft_(params, studentName);
  } catch (e) {
    logGenerationFailure_(params, e);
    throw e;
  }
}

function generateQuestDraft_(params, studentName) {
  const gradeLevel = (params.gradeLevel && params.gradeLevel.trim()) ? params.gradeLevel.trim() : "3rd Grade";
  const subject = params.subject || "Math";
  const focus = params.focus || CURRICULUM_NODES["G3-MATH-BAR-01"].label;

  const validModes = ["mcq_only", "hybrid", "written_only"];
  let questionMode = validModes.indexOf(params.questionMode) !== -1 ? params.questionMode : "mcq_only";
  const aiRouting = cleanRouting_(params.aiRouting);
  const theme = (params.theme && params.theme.trim())
    ? params.theme.trim()
    : `Invent a fresh, colorful ${gradeLevel} adventure theme (dolphins, gymnastics, bakery, time-train, or chess kingdom)`;
  const preferredRole = learnerRoleForTheme_(params.theme || "");
  const difficultyNum = parseInt(params.difficulty || "5", 10);
  const questionCount = parseInt(params.questionCount || "10", 10);
  const rsmMode = Boolean(params.rsmMode) && subject === "Math";
  // Reasoning mode takes precedence if both mode flags are set.
  const speedMode = Boolean(params.speedMode) && !rsmMode;
  const timeLimitSeconds = speedMode ? Math.max(60, questionCount * 20) : null;

  // An explicit BAR-01 choice always uses the seeded generator.
  const isSeededBar01 = subject === "Math" && (rsmMode || params.focus) && focus.indexOf("G3-MATH-BAR-01") === 0;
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
      questionCount: questionCount,
      familyKey: params.familyKey || ""
    });
    seededData.guestKey = params.guestKey || null;
    seededData.speedMode = false;
    seededData.timeLimitSeconds = null;
    logUsage_(params.familyKey || "", studentName, seededData.source, seededData.primaryUsage, true);
    delete seededData.primaryUsage;
    return seededData;
  }

  if (rsmMode) {
    questionMode = "numeric_only";
  } else if (speedMode && (questionMode === "written_only" || questionMode === "hybrid")) {
    // Speed rounds need answers a child can give in seconds: no written answers.
    questionMode = subject === "Math" ? "numeric_only" : "mcq_only";
  }

  // Standard multi-subject fallback
  const isComplex = rsmMode || difficultyNum >= 7 || questionCount >= 20;
  let diffLabel = "medium";
  if (difficultyNum <= 3) diffLabel = "easy";
  else if (difficultyNum >= 7) diffLabel = "hard";

  const rigorInstruction = rsmMode
    ? [
        `RSM / AoPS REASONING MODE (this must change the questions, not just the wording):`,
        `- Every question needs at least 2 reasoning steps. Never ask for a single direct calculation ("What is 7 × 8?" or "How many in all?" with one operation).`,
        `- Keep the numbers friendly for ${gradeLevel}; the difficulty comes from the reasoning, not from big arithmetic.`,
        `- Use these problem-solving strategies, and tag each question's 'strategy': working_backwards (start from the end result), bar_model (parts, wholes, "times as many", differences), systematic_list (count all the ways or combinations in an organized way), pattern (find and extend a rule), guess_and_check (try, compare, adjust), logic (clues and elimination), multi_step (a chain of linked operations).`,
        `- Use at least ${Math.min(4, questionCount)} different strategies across the quest, and do not use the same strategy more than twice in a row.`,
        `- Challenge questions must be non-routine: a twist, an extra condition, or a question that asks "how many ways", "what is the smallest/largest", or "what must be true".`,
        `- Avoid keyword giveaways ("in all", "left") that let a child pick the operation without thinking.`,
        `- Provide exactly 1 hint per question.`
      ].join("\n")
    : `Standard ${gradeLevel} Enrichment: Balance conceptual fluency with engaging narrative problem solving. Provide exactly 1 hint per question.`;

  const storyArcInstruction = speedMode
    ? [
        `SPEED DRILL MODE (Kumon/Kangaroo style): Do NOT write a story, characters, setting, or any narrative continuity whatsoever.`,
        `Each question must be solvable in about 20 seconds, at most 20 words, with no multi-sentence setup. Answers are a single number or one of the given choices.`,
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
  } else if (questionMode === "numeric_only") {
    formatInstruction = "QUESTION FORMAT (NUMBER ANSWERS): Every question MUST have type = 'numeric' (exact number/value, options = []).";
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
    `PACING across ${questionCount} questions: first ~30% Warm-up, middle ~40% Practice, final ~30% Challenge.`,
    rigorInstruction,
    storyArcInstruction,
    formatInstruction,
    "In 'explanation', write a friendly, clear 1-2 sentence explanation directly to " + studentName + " showing why the answer is right.",
    "HINTS RULE: Provide an array 'hints' with exactly 1 hint per question: one short nudge, ideally a question the child can ask themselves (for example 'What do you already know, and what are you trying to find?'). Do not assume one method, and do not mention boxes, bars, pictures or diagrams unless the question itself shows them. Never give the final answer.",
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
            stage: { type: "STRING", enum: ["Warm-up", "Practice", "Challenge"] },
            type: { type: "STRING", enum: ["mcq", "open_ended", "numeric"] },
            question: { type: "STRING" },
            options: { type: "ARRAY", items: { type: "STRING" } },
            answer: { type: "STRING" },
            explanation: { type: "STRING" },
            hints: { type: "ARRAY", items: { type: "STRING" } },
            strategy: { type: "STRING", enum: ["working_backwards", "bar_model", "systematic_list", "pattern", "guess_and_check", "logic", "multi_step", "none"] },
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
          required: rsmMode
            ? ["stage", "type", "question", "options", "answer", "hints", "explanation", "strategy"]
            : ["stage", "type", "question", "options", "answer", "hints", "explanation"]
        }
      }
    },
    required: ["title", "learnerRole", "topic", "style", "difficulty", "story", "questions"]
  };

  const result = callLlmJson_(aiRouting, systemInstruction, userPrompt, responseSchema, isComplex);
  const questData = result.data;

  questData.source = result.model;
  questData.verifierStatus = questData.verifierStatus || "Standard LLM";
  questData.aiRouting = aiRouting;
  questData.studentName = studentName;
  questData.gradeLevel = gradeLevel;
  questData.subject = subject;
  questData.subskillId = "";
  questData.practiceFocus = focus;
  questData.questionMode = questionMode;
  questData.rsmMode = rsmMode;
  questData.difficultyRating = difficultyNum;
  questData.speedMode = speedMode;
  questData.timeLimitSeconds = timeLimitSeconds;
  questData.guestKey = params.guestKey || null;
  logUsage_(params.familyKey || "", studentName, result.model, result.usage, isComplex);

  return applyLearnerRole_(questData, studentName, speedMode ? "" : preferredRole || cleanLearnerRole_(questData.learnerRole));
}

/**
 * Accepts the approved draft, checks owner or guest credentials, and allocates a quest ID.
 * Creates Classroom coursework when enabled, saves the quest, and returns the player URL.
 */
function publishQuestFromWebApp(data) {
  let studentName;
  let familyKey = "";
  if (data.guestKey) {
    familyKey = familyKeyOrThrow_(data.guestKey);
    studentName = assertGuestKey_(familyKey); // Re-resolve the learner at publish time.
  } else {
    assertOwner_(data.parentPin);
    studentName = (data.studentName && data.studentName.trim()) ? data.studentName.trim() : "Kavya";
  }

  const lock = LockService.getScriptLock();
  lock.waitLock(15000);

  try {
    const props = PropertiesService.getScriptProperties();
    const courseId = props.getProperty("CLASSROOM_COURSE_ID") || props.getProperty("COURSE_ID") || DEFAULT_COURSE_ID;
    const folderId = props.getProperty("ASSIGNMENTS_FOLDER_ID") || DEFAULT_FOLDER_ID;

    const isGuest = studentName.toLowerCase() !== "kavya";
    const skipClassroom = Boolean(data.skipClassroom) || isGuest;

    // Keep code allocation and quest writes inside the same script lock.
    const codeInfo = isGuest ? util_getNextGuestCode_() : util_getNextAssignmentCode_();
    const questId = codeInfo.code;
    const fullTitle = questId + " " + codeInfo.icon + " " + data.title;
    data.title = fullTitle;

    // Links go to children and parents, so they must use the public /exec URL, never the owner-only /dev URL.
    const serviceUrl = ScriptApp.getService().getUrl();
    const webAppBaseUrl = guestLinkBaseUrl_(serviceUrl) || serviceUrl;
    // The link carries a random 128-bit token, not the readable code, so links can't be guessed.
    const linkToken = Utilities.getUuid().replace(/-/g, "");
    const studentUrl = `${webAppBaseUrl}?quest=${linkToken}`;

    let courseWorkId = null;
    let classroomError = "";
    if (courseId && !skipClassroom) {
      const greeting = data.story || `🌟 New Quest: ${fullTitle}!`;
      const totalPoints = data.questions.length * 10;
      const posted = publishClassroomAssignment_(courseId, greeting, fullTitle, studentUrl, totalPoints);
      courseWorkId = posted.id;
      classroomError = posted.error;
    }

    const storedQuest = {
      questId: questId,
      title: fullTitle,
      studentName: studentName,
      learnerRole: cleanLearnerRole_(data.learnerRole),
      gradeLevel: data.gradeLevel || "3rd Grade",
      aiRouting: cleanRouting_(data.aiRouting),
      source: data.source || "",
      verifierStatus: data.verifierStatus || "",
      isGuest: isGuest,
      familyKey: familyKey,
      subject: data.subject || "Math",
      subskillId: data.subskillId || "",
      practiceFocus: data.practiceFocus || "",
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
        token: linkToken,
        status: "assigned"
      }));
    } else {
      storedQuest.linkToken = linkToken;
      props.setProperty("ASSIGNMENT_" + questId, JSON.stringify(storedQuest));
    }
    props.setProperty("QUEST_TOK_" + linkToken, questId);

    // Clear the nightly draft pointer once the primary learner’s draft is published.
    if (!isGuest && data.prebuiltAt) {
      props.deleteProperty("PREBUILT_NEXT_FILE_ID");
    }

    return {
      success: true,
      questId: questId,
      title: fullTitle,
      studentName: studentName,
      isGuest: isGuest,
      skippedClassroom: skipClassroom,
      classroomFailed: Boolean(courseId && !skipClassroom && !courseWorkId),
      classroomError: classroomError,
      publishedUrl: studentUrl,
      courseWorkId: courseWorkId
    };
  } finally {
    lock.releaseLock();
  }
}

/**
 * Loads an active quest and sends the player its questions without the answer key.
 */
function getQuestForStudent(questId) {
  const cleanId = resolveQuestRef_(questId);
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
      strategy: quest.rsmMode && q.strategy && q.strategy !== "none" ? q.strategy : "",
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

/**
 * Sends written answers in one grading request and indexes returned grades by question number.
 */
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
  logUsage_(quest.familyKey || "", quest.studentName, res.model, res.usage, false, "grade");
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
 * Claims the active quest under a script lock, then grades and returns per-question results.
 * Scores numeric and choice answers locally. Written answers use the batch grader and can be marked pending.
 * Guest results go only to the family’s own Sheet, when they connected one. Primary learner results also update mastery and Classroom when configured.
 */
function submitStudentQuest(questId, submissionPayload) {
  const cleanId = resolveQuestRef_(questId);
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

    // Mark the quest as claimed before releasing the lock and calling the grader.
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

  // Accept the player’s response array or a payload with optional hints and timing.
  try {
  const studentResponses = Array.isArray(submissionPayload)
    ? submissionPayload
    : (submissionPayload && submissionPayload.responses) || [];
  const hintsUsedArr = (!Array.isArray(submissionPayload) && submissionPayload && submissionPayload.hintsUsed) || [];
  const timeSpentArr = (!Array.isArray(submissionPayload) && submissionPayload && submissionPayload.timeSpentSec) || [];
  const totalTimeSec = (!Array.isArray(submissionPayload) && submissionPayload && Number(submissionPayload.totalTimeSec)) || 0;
  // The order hints were opened in sets each hinted question's place on the cost ladder (1st, 2nd, 3rd, ...).
  const hintOrderIn = (!Array.isArray(submissionPayload) && submissionPayload && submissionPayload.hintOrder) || [];
  const hintRank = {};
  let nextRank = 1;
  hintOrderIn.concat(quest.questions.map(function(q, i) { return i; })).forEach(function(raw) {
    const idx = Math.round(Number(raw));
    if (idx >= 0 && idx < quest.questions.length && !hintRank[idx] && Number(hintsUsedArr[idx]) > 0) hintRank[idx] = nextRank++;
  });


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
  let starCount = 0;

  const results = quest.questions.map(function(q, idx) {
    const studentAns = String(studentResponses[idx] || "").trim();
    const expected = String(q.answer).trim();
    const hintsUsed = Math.min(Math.max(Math.round(Number(hintsUsedArr[idx]) || 0), 0), 10);
    const timeSec = Math.min(Math.max(Math.round(Number(timeSpentArr[idx]) || 0), 0), 3600);
    const assisted = hintsUsed > 0;

    let points = 0;
    let status = "wrong";
    let feedbackText = q.explanation || "";

    if (q.type === "open_ended") {
      if (aiFallbackUsed || !aiGradesMap[idx]) {
        status = "pending";
        points = 0;
        feedbackText = `Saved for Parent Review! Reference answer: ${expected}. (${q.explanation || ""})`;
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
      }
    } else if (q.type === "numeric") {
      const isMatch = isNumericEquivalent_(studentAns, expected);
      points = isMatch ? 10 : 0;
      status = isMatch ? "correct" : "wrong";
      if (isMatch) fullCorrectCount++;
    } else {
      const isMatch = studentAns.toLowerCase() === expected.toLowerCase();
      points = isMatch ? 10 : 0;
      status = isMatch ? "correct" : "wrong";
      if (isMatch) fullCorrectCount++;
    }

    // Cost ladder across the quest: 1st hinted question full points, then half, quarter, nothing.
    const multiplier = assisted ? HINT_POINT_MULTIPLIERS[Math.min(hintRank[idx] - 1, HINT_POINT_MULTIPLIERS.length - 1)] : 1;
    if (points > 0) points = Math.round(points * multiplier * 10) / 10;
    const star = status === "correct" && !assisted;
    if (star) starCount++;

    totalScore += points;

    return {
      index: idx,
      star: star,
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

  const pctNum = maxScore > 0 ? Math.round((totalScore / maxScore) * 100) : 0;
  const accuracyPct = aiFallbackUsed
    ? "Pending Review"
    : (maxScore > 0 ? ((totalScore / maxScore) * 100).toFixed(1) + "%" : "0%");
  const completedDate = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");

  // The attempt is graded at this point. Record-keeping failures must not lose the child's result.
  function safely_(label, fn) {
    try { fn(); } catch (err) { Logger.log("⚠️ " + label + " failed: " + err.message); }
  }
  let familySheet = "none";
  if (quest.isGuest) {
    safely_("Family Sheet log", function() {
      if (!quest.familyKey || !resolveGuestEntry_(getGuestKeyMap_(), quest.familyKey)) return; // Link was removed.
      const sheetId = ensureFamilySheet_(quest.familyKey, quest.studentName);
      familySheet = logResultToProgressSheet_(sheetId, quest, results, totalScore, maxScore, completedDate, totalTimeSec, aiFallbackUsed) ? "saved" : "failed";
    });
    safely_("Guest quest cleanup", function() {
      if (pointer && pointer.driveFileId) DriveApp.getFileById(pointer.driveFileId).setTrashed(true);
    });
  } else {
    safely_("Progress Sheet", function() {
      const progressId = props.getProperty("PROGRESS_SPREADSHEET_ID");
      if (progressId) logResultToProgressSheet_(progressId, quest, results, totalScore, maxScore, completedDate, totalTimeSec, aiFallbackUsed);
    });
    if (quest.courseWorkId && quest.courseId && !aiFallbackUsed) {
      safely_("Classroom grade", function() {
        gradeClassroomSubmission_(quest.courseId, quest.courseWorkId, totalScore);
      });
    }
    if (quest.courseWorkId && quest.courseId) {
      safely_("Classroom completion", function() {
        markCourseworkCompleted_(quest.courseId, quest.courseWorkId, quest.title);
      });
    }
  }

  if (!pointer || pointer.legacy) {
    // Older assignments are deleted when claimed. Keep a completed pointer so their players can send feedback.
    safely_("Legacy quest completion", function() {
      props.setProperty("QUEST_PTR_" + cleanId, JSON.stringify({
        status: "completed",
        completedAt: new Date().toISOString(),
        token: quest.linkToken || ""
      }));
    });
  }

  return {
    success: true,
    studentName: quest.studentName,
    title: quest.title,
    isGuest: Boolean(quest.isGuest),
    totalScore: totalScore,
    maxScore: maxScore,
    fullCorrectCount: fullCorrectCount,
    stars: starCount,
    totalQuestions: quest.questions.length,
    pctNum: pctNum,
    accuracyPct: accuracyPct,
    totalTimeSec: totalTimeSec,
    aiFallbackUsed: aiFallbackUsed,
    familySheet: familySheet,
    results: results
  };
  } catch (gradingError) {
    // Grading crashed before a result existed: release the claim so the child can retry.
    if (pointer && !pointer.legacy) {
      pointer.status = "assigned";
      delete pointer.completedAt;
      props.setProperty("QUEST_PTR_" + cleanId, JSON.stringify(pointer));
    } else {
      props.setProperty("ASSIGNMENT_" + cleanId, JSON.stringify(quest));
    }
    throw gradingError;
  }
}

/**
 * Appends the child’s rating and optional comment to the Guest Feedback sheet. Names, quest titles and quest IDs are not stored.
 */
function submitGuestFeedback(questId, title, studentName, rating, comment) {
  try {
    const props = PropertiesService.getScriptProperties();
    const cleanId = resolveQuestRef_(questId);
    // Only accept feedback for a quest this app actually issued.
    if (!cleanId || (!props.getProperty("QUEST_PTR_" + cleanId) && !props.getProperty("ASSIGNMENT_" + cleanId))) {
      return { success: false };
    }
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let sheet = ss.getSheetByName("Guest Feedback");
    if (!sheet) {
      sheet = ss.insertSheet("Guest Feedback");
      sheet.appendRow(["Date", "Guest Name", "Quest ID", "Quest Title", "Fun Rating", "Comment"]);
    }
    const date = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");
    sheet.appendRow([
      date,
      "",
      "CHILD",
      "",
      neutralizeSheetText_(rating, 20),
      neutralizeSheetText_(comment, 500)
    ]);
    return { success: true };
  } catch (e) {
    Logger.log("⚠️ Could not log guest feedback: " + e.message);
    return { success: false };
  }
}

/**
 * Saves feedback from a parent's builder link into the same Guest Feedback sheet, without names.
 * Quest ID is "PARENT" so these rows are easy to tell apart from kid feedback ("CHILD").
 */
function submitParentFeedback(guestKey, rating, comment) {
  try {
    assertGuestKey_(familyKeyOrThrow_(guestKey));
    const cleanRating = String(rating || "").trim();
    const cleanComment = String(comment || "").trim();
    if (!cleanRating && !cleanComment) return { success: false };
    const props = PropertiesService.getScriptProperties();
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let sheet = ss.getSheetByName("Guest Feedback");
    if (!sheet) {
      sheet = ss.insertSheet("Guest Feedback");
      sheet.appendRow(["Date", "Guest Name", "Quest ID", "Quest Title", "Fun Rating", "Comment"]);
    }
    const date = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");
    sheet.appendRow([
      date,
      "",
      "PARENT",
      "",
      neutralizeSheetText_(cleanRating, 20),
      neutralizeSheetText_(cleanComment, 500)
    ]);
    return { success: true };
  } catch (e) {
    Logger.log("⚠️ Could not log parent feedback: " + e.message);
    return { success: false };
  }
}

/**
 * Trims text and stops Sheets from running it as a formula (values starting with = + - @).
 */
function neutralizeSheetText_(value, maxLength) {
  const text = String(value || "").trim().slice(0, maxLength);
  return /^[=+\-@]/.test(text) ? "'" + text : text;
}

/** Every child's progress Sheet (Kavya's and each family's) uses these tabs, so one dashboard works for all of them. */
const PROGRESS_QUESTS_TAB = "Quests";
const PROGRESS_QUESTIONS_TAB = "Questions";
const PROGRESS_MILESTONES_TAB = "Milestones";
const PROGRESS_DASHBOARD_TAB = "Dashboard";
const PROGRESS_QUESTS_HEADER = ["Date", "Quest ID", "Child", "Subject", "Skill", "Topic", "Grade", "Level", "Level name", "Mode", "Engine", "Questions", "Correct", "Score %", "Unassisted %", "Challenge %", "Hints", "Time (s)", "Source", "Notes"];
const PROGRESS_QUESTIONS_HEADER = ["Date", "Quest ID", "Q#", "Subject", "Skill", "Stage", "Type", "Result", "Points", "Hints", "Time (s)", "Rushed", "Question", "Answer given", "Right answer"];
const PROGRESS_MILESTONES_HEADER = ["Date", "Milestone", "Domain", "Level", "Score %", "Strengths", "Growth areas", "Source"];
const RUSHED_SECONDS = 5;

/** Returns the ID of a family's progress Sheet, or an empty string. */
function getFamilySheetId_(guestKey) {
  const key = String(guestKey || "").trim();
  if (!key) return "";
  return PropertiesService.getScriptProperties().getProperty("GUEST_SHEET_" + key) || "";
}

function levelName_(level) {
  const n = Number(level) || 0;
  if (!n) return "";
  if (n <= 3) return "Easy";
  if (n <= 5) return "Standard";
  if (n <= 7) return "Advanced";
  return "Genius";
}

/** Finds or creates a data tab with a styled, frozen header row. */
function ensureProgressTab_(ss, name, header, color) {
  let sheet = ss.getSheetByName(name);
  if (!sheet) {
    sheet = ss.insertSheet(name);
    sheet.getRange(1, 1, 1, header.length).setValues([header])
      .setFontWeight("bold").setFontColor("#ffffff").setBackground(color);
    sheet.setFrozenRows(1);
  } else {
    // Rewriting the first header cell also proves the app can edit the Sheet.
    const first = sheet.getRange(1, 1);
    first.setValue(first.getValue() || header[0]);
  }
  return sheet;
}

/**
 * Makes sure a Sheet has the three data tabs and the dashboard. Safe to call on every write.
 * The dashboard is built once from formulas, so it updates itself as rows are added.
 */
function ensureProgressSheet_(ss, childName) {
  const quests = ensureProgressTab_(ss, PROGRESS_QUESTS_TAB, PROGRESS_QUESTS_HEADER, "#0e7c74");
  const questions = ensureProgressTab_(ss, PROGRESS_QUESTIONS_TAB, PROGRESS_QUESTIONS_HEADER, "#3a5a98");
  ensureProgressTab_(ss, PROGRESS_MILESTONES_TAB, PROGRESS_MILESTONES_HEADER, "#8a5a00");
  quests.getRange("N2:P").setNumberFormat("0%");
  const dashboard = ss.getSheetByName(PROGRESS_DASHBOARD_TAB);
  if (dashboard) updateProgressTrend_(dashboard);
  else buildProgressDashboard_(ss, childName || "");
  // A brand-new spreadsheet starts with an empty "Sheet1".
  const blank = ss.getSheetByName("Sheet1");
  if (blank && blank.getLastRow() === 0 && ss.getSheets().length > 1) ss.deleteSheet(blank);
  return { quests: quests, questions: questions };
}

/** Builds the Dashboard tab: KPI tiles, a score-and-level trend, tables by level, subject and recent quests. */
function buildProgressDashboard_(ss, childName) {
  const d = ss.insertSheet(PROGRESS_DASHBOARD_TAB, 0);
  d.setHiddenGridlines(true);
  d.setColumnWidths(1, 8, 130);

  d.getRange("A1").setValue((childName ? childName + "'s " : "") + "Progress").setFontSize(20).setFontWeight("bold").setFontColor("#123450");
  d.getRange("A2").setValue("Updates by itself after every quest.").setFontColor("#6b7c7a");

  const Q = PROGRESS_QUESTS_TAB;
  const scores = `${Q}!N2:N`;
  const last5 = `QUERY(FILTER({ROW(${scores}),${scores}},${scores}<>""),"select Col2 order by Col1 desc limit 5")`;
  const tiles = [
    ["Quests done", `=COUNTA(${Q}!B2:B)`, "0", "#e3f4f1"],
    ["Average score", `=IFERROR(AVERAGE(${scores}),"–")`, "0%", "#e6eefb"],
    ["Last 5 quests", `=IFERROR(AVERAGE(${last5}),"–")`, "0%", "#fff1d6"],
    ["Latest score", `=IFERROR(INDEX(FILTER(${scores},${scores}<>""),COUNT(${scores})),"–")`, "0%", "#fde5dc"],
    ["Current level", `=IFERROR(INDEX(FILTER(${Q}!I2:I,${Q}!I2:I<>""),COUNTA(FILTER(${Q}!I2:I,${Q}!I2:I<>""))),"–")`, "@", "#ece6fb"],
    ["Rushed answers", `=IFERROR(COUNTIF(Questions!L2:L,"Yes")/COUNTIF(Questions!L2:L,"?*"),"–")`, "0%", "#f1f1f1"]
  ];
  tiles.forEach(function(t, i) {
    d.getRange(4, i + 1).setValue(t[0]).setFontColor("#4a5a58").setFontSize(9).setBackground(t[3]);
    d.getRange(5, i + 1).setFormula(t[1]).setNumberFormat(t[2]).setFontSize(18).setFontWeight("bold").setBackground(t[3]);
  });

  d.getRange("A7:H7").merge().setFontWeight("bold").setFontColor("#123450");
  updateProgressTrend_(d);

  // Chart data lives in hidden columns: quest number, score, level and Challenge-question accuracy.
  d.getRange("M9:P9").setValues([["Quest", "Score", "Level", "Challenge questions"]]);
  d.getRange("M10").setFormula(`=IFERROR(SEQUENCE(COUNT(${scores})),"")`);
  d.getRange("N10").setFormula(`=IFERROR(QUERY(${Q}!A2:T,"select N, H, P where N is not null",0),"")`);
  d.hideColumns(13, 4);

  d.getRange("A9").setValue("Score and level over time").setFontWeight("bold").setFontColor("#123450");
  const chart = d.newChart()
    .asLineChart()
    .addRange(d.getRange("M9:P510"))
    .setNumHeaders(1)
    .setPosition(10, 1, 0, 0)
    .setOption("width", 860)
    .setOption("height", 300)
    .setOption("legend", { position: "top" })
    .setOption("vAxes", { 0: { title: "Score", format: "0%", viewWindow: { min: 0, max: 1 } }, 1: { title: "Level", viewWindow: { min: 0, max: 10 } } })
    .setOption("series", {
      0: { targetAxisIndex: 0, color: "#0e7c74", lineWidth: 3 },
      1: { targetAxisIndex: 1, color: "#b89bf0", lineWidth: 2, lineDashStyle: [4, 4] },
      2: { targetAxisIndex: 0, color: "#e8814f", lineWidth: 2 }
    })
    .setOption("hAxis", { title: "Quest number" })
    .setOption("interpolateNulls", true)
    .build();
  d.insertChart(chart);

  d.getRange("A27").setValue("By level").setFontWeight("bold").setFontColor("#123450");
  d.getRange("A28").setFormula(`=IFERROR(QUERY(${Q}!A1:T,"select I, count(B), avg(N) where N is not null and I <> '' group by I label count(B) 'Quests', avg(N) 'Average score'",1),"No quests yet")`);
  d.getRange("E27").setValue("By subject").setFontWeight("bold").setFontColor("#123450");
  d.getRange("E28").setFormula(`=IFERROR(QUERY(${Q}!A1:T,"select D, count(B), avg(N) where N is not null group by D label count(B) 'Quests', avg(N) 'Average score'",1),"No quests yet")`);
  d.getRange("C29:C34").setNumberFormat("0%");
  d.getRange("G29:G40").setNumberFormat("0%");

  d.getRange("A37").setValue("Recent quests").setFontWeight("bold").setFontColor("#123450");
  d.getRange("A38").setFormula(`=IFERROR(QUERY(${Q}!A1:T,"select A, D, F, I, N where B is not null order by A desc limit 8",1),"No quests yet")`);
  d.getRange("E39:E46").setNumberFormat("0%");

  d.getRange("A49").setValue("School milestones").setFontWeight("bold").setFontColor("#123450");
  d.getRange("A50").setFormula(`=IFERROR(QUERY(${PROGRESS_MILESTONES_TAB}!A1:E,"select A, B, E where A is not null order by A desc limit 6",1),"Add report cards and diagnostics on the Milestones tab.")`);

  const scoreRanges = [d.getRange("C29:C34"), d.getRange("G29:G40"), d.getRange("E39:E46")];
  const rules = [
    SpreadsheetApp.newConditionalFormatRule().whenNumberGreaterThanOrEqualTo(0.8).setBackground("#d6f2e4").setRanges(scoreRanges).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberBetween(0.6, 0.7999).setBackground("#fff1d6").setRanges(scoreRanges).build(),
    SpreadsheetApp.newConditionalFormatRule().whenNumberLessThan(0.6).setBackground("#fde0dc").setRanges(scoreRanges).build()
  ];
  d.setConditionalFormatRules(rules);
  return d;
}

/** Builds the Quests-tab row and Questions-tab rows for one finished quest. */
function updateProgressTrend_(dashboard) {
  const scores = PROGRESS_QUESTS_TAB + "!N2:N";
  const recent = 'QUERY(FILTER({ROW(' + scores + '),' + scores + '},ISNUMBER(' + scores + ')),"select Col2 order by Col1 desc limit 5",0)';
  const previous = recent.replace("limit 5", "limit 5 offset 5");
  const formula = '=IF(COUNT(' + scores + ')<10,"Trends appear after 10 scored quests.",' +
    '"Last 5 scored quests averaged "&TEXT(AVERAGE(' + recent + '),"0%")&", compared with "&' +
    'TEXT(AVERAGE(' + previous + '),"0%")&" for the prior 5. These groups can include different levels.")';
  const trend = dashboard.getRange("A7");
  if (trend.getFormula() !== formula) trend.setFormula(formula);
}

function progressRows_(quest, results, score, maxPoints, date, totalTimeSec, pending) {
  const n = results.length;
  const correct = results.filter(function(r) { return r.status === "correct"; }).length;
  const unassisted = results.filter(function(r) { return r.status === "correct" && !(Number(r.hintsUsed) > 0); }).length;
  // Older quests used "Boss Level" for the final stage.
  const boss = results.filter(function(r, i) {
    const stage = String((quest.questions[i] || {}).stage || "");
    return stage === "Challenge" || /boss/i.test(stage);
  });
  const bossCorrect = boss.filter(function(r) { return r.status === "correct"; }).length;
  const hints = results.reduce(function(sum, r) { return sum + (Number(r.hintsUsed) || 0); }, 0);
  const level = Number(quest.difficultyRating) || "";
  const mode = quest.speedMode ? "Speed" : (quest.rsmMode ? "Math reasoning" : "Standard");
  const subject = quest.subject || "Math";
  const skill = neutralizeSheetText_(quest.subskillId || quest.practiceFocus || quest.topic || "", 120);

  const questRow = [
    date, quest.questId, neutralizeSheetText_(quest.studentName, 80), subject, skill,
    neutralizeSheetText_(quest.topic || "", 120), quest.gradeLevel || "", level, levelName_(level), mode,
    neutralizeSheetText_(quest.source || "", 60), n, correct,
    pending || !maxPoints ? "" : score / maxPoints,
    pending || !n ? "" : unassisted / n,
    boss.length ? bossCorrect / boss.length : "",
    hints, Number(totalTimeSec) || 0, "App", pending ? "Written answers waiting for review" : ""
  ];
  const questionRows = results.map(function(r, i) {
    const source = quest.questions[i] || {};
    const secs = Number(r.timeSpentSec) || 0;
    return [
      date, quest.questId, i + 1, subject, neutralizeSheetText_(r.subskillId || skill, 120),
      neutralizeSheetText_(source.stage, 40), r.type || "", r.status || "", Number(r.points) || 0,
      Number(r.hintsUsed) || 0, secs, secs > 0 ? (secs < RUSHED_SECONDS ? "Yes" : "No") : "",
      neutralizeSheetText_(r.question, 300), neutralizeSheetText_(r.studentAnswer, 200), neutralizeSheetText_(r.expectedAnswer, 200)
    ];
  });
  return { questRow: questRow, questionRows: questionRows };
}

function appendRows_(sheet, rows) {
  if (!rows.length) return;
  sheet.getRange(sheet.getLastRow() + 1, 1, rows.length, rows[0].length).setValues(rows);
}

/** Appends one finished quest to a child's progress Sheet. Returns true only when every write succeeds. */
function logResultToProgressSheet_(sheetId, quest, results, score, maxPoints, date, totalTimeSec, pending) {
  try {
    const ss = SpreadsheetApp.openById(sheetId);
    const tabs = ensureProgressSheet_(ss, quest.studentName);
    const rows = progressRows_(quest, results, score, maxPoints, date, totalTimeSec, pending);
    appendRows_(tabs.questions, rows.questionRows);
    appendRows_(tabs.quests, [rows.questRow]);
    return true;
  } catch (e) {
    Logger.log("⚠️ Could not write to a progress Sheet: " + e.message);
    return false;
  }
}

const FAMILY_REPORTS_FOLDER_PROP = "FAMILY_REPORTS_FOLDER_ID";

/** The "Family Reports" folder next to the quest archive. Created once. */
function familyReportsFolder_() {
  const props = PropertiesService.getScriptProperties();
  const saved = props.getProperty(FAMILY_REPORTS_FOLDER_PROP);
  if (saved) {
    try { return DriveApp.getFolderById(saved); } catch (e) { Logger.log("Family Reports folder missing, creating a new one."); }
  }
  const archive = DriveApp.getFolderById(props.getProperty("ASSIGNMENTS_FOLDER_ID") || DEFAULT_FOLDER_ID);
  const parents = archive.getParents();
  const home = parents.hasNext() ? parents.next() : DriveApp.getRootFolder();
  const existing = home.getFoldersByName("Family Reports");
  const folder = existing.hasNext() ? existing.next() : home.createFolder("Family Reports");
  props.setProperty(FAMILY_REPORTS_FOLDER_PROP, folder.getId());
  return folder;
}

/**
 * Returns the family's progress Sheet, creating "<Child>'s Progress Report" in the app's Drive the first time.
 * Each child gets a separate file, so results never mix.
 */
function ensureFamilySheet_(key, childName) {
  const props = PropertiesService.getScriptProperties();
  const existing = props.getProperty("GUEST_SHEET_" + key);
  if (existing) return existing;
  const lock = LockService.getScriptLock();
  lock.waitLock(20000);
  try {
    const again = props.getProperty("GUEST_SHEET_" + key);
    if (again) return again;
    const ss = SpreadsheetApp.create(childName + "'s Progress Report");
    ensureProgressSheet_(ss, childName);
    try { DriveApp.getFileById(ss.getId()).moveTo(familyReportsFolder_()); } catch (e) { Logger.log("⚠️ Report left in My Drive: " + e.message); }
    props.setProperty("GUEST_SHEET_" + key, ss.getId());
    return ss.getId();
  } finally {
    lock.releaseLock();
  }
}

/** Turns a cell value into plain text the page can receive (Dates cannot cross google.script.run). */
function cellText_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, "America/New_York", "yyyy-MM-dd HH:mm");
  return value === null || value === undefined ? "" : value;
}

function readProgressRows_(sheetId) {
  const ss = SpreadsheetApp.openById(sheetId);
  const read = function(name, width) {
    const sheet = ss.getSheetByName(name);
    if (!sheet || sheet.getLastRow() < 2) return [];
    return sheet.getRange(2, 1, sheet.getLastRow() - 1, width).getValues()
      .filter(function(row) { return row[1] !== ""; });
  };
  return { quests: read(PROGRESS_QUESTS_TAB, PROGRESS_QUESTS_HEADER.length), questions: read(PROGRESS_QUESTIONS_TAB, PROGRESS_QUESTIONS_HEADER.length) };
}

function average_(values) {
  return values.length ? values.reduce(function(a, b) { return a + b; }, 0) / values.length : null;
}

/** The numbers behind the progress panel on both portals. */
function summarizeProgress_(quests, questions) {
  const scored = quests.filter(function(row) { return typeof row[13] === "number"; });
  const last10 = scored.slice(-10);
  const prior10 = scored.slice(-20, -10);
  const unassisted = last10.map(function(row) { return row[14]; }).filter(function(v) { return typeof v === "number"; });

  const skills = {};
  questions.forEach(function(row) {
    const result = row[7];
    if (["correct", "wrong", "partial"].indexOf(result) === -1) return;
    const skill = String(row[4] || "Other");
    const s = skills[skill] || (skills[skill] = { skill: skill, subject: String(row[3] || ""), answered: 0, right: 0 });
    s.answered++;
    if (result === "correct") s.right++;
  });

  return {
    quests: quests.length,
    questions: questions.length,
    avgRecent: average_(last10.map(function(row) { return row[13]; })),
    avgPrior: prior10.length >= 3 ? average_(prior10.map(function(row) { return row[13]; })) : null,
    unassistedRecent: average_(unassisted),
    minutes: Math.round(quests.reduce(function(sum, row) { return sum + (Number(row[17]) || 0); }, 0) / 60),
    trend: scored.slice(-20).map(function(row) {
      return { date: String(cellText_(row[0])).slice(0, 10), score: row[13], levelName: String(row[8] || ""), topic: String(row[5] || "") };
    }),
    skills: Object.keys(skills).map(function(k) { return skills[k]; })
      .sort(function(a, b) { return b.answered - a.answered; }).slice(0, 6),
    recent: quests.slice(-8).reverse().map(function(row) {
      return {
        date: String(cellText_(row[0])).slice(0, 10), subject: String(row[3] || ""), topic: String(row[5] || row[4] || ""),
        levelName: String(row[8] || ""), mode: String(row[9] || ""), questions: Number(row[11]) || 0, correct: Number(row[12]) || 0,
        score: typeof row[13] === "number" ? row[13] : null, hints: Number(row[16]) || 0, minutes: Math.round((Number(row[17]) || 0) / 60),
        pending: /waiting for review/i.test(String(row[19] || ""))
      };
    }),
    suggestion: suggestNextFromProgress_(quests, questions)
  };
}

function progressFor_(sheetId) {
  if (!sheetId) return { quests: 0 };
  try {
    const rows = readProgressRows_(sheetId);
    return summarizeProgress_(rows.quests, rows.questions);
  } catch (e) {
    Logger.log("⚠️ Could not read progress: " + e.message);
    return { quests: 0, unavailable: true };
  }
}

/** One row per answered question, with the quest's details, for the Download button. */
function progressCsv_(sheetId) {
  const rows = sheetId ? readProgressRows_(sheetId) : { quests: [], questions: [] };
  const byId = {};
  rows.quests.forEach(function(q) { byId[String(q[1])] = q; });
  const header = ["Date", "Quest ID", "Subject", "Skill", "Topic", "Grade", "Level", "Mode", "Quest score %",
    "Q#", "Stage", "Type", "Result", "Points", "Hints", "Time (s)", "Question", "Answer given", "Right answer"];
  const lines = [header].concat(rows.questions.map(function(r) {
    const q = byId[String(r[1])] || [];
    return [cellText_(r[0]), r[1], r[3], r[4], q[5] || "", q[6] || "", q[8] || "", q[9] || "",
      typeof q[13] === "number" ? Math.round(q[13] * 100) : "", r[2], r[5], r[6], r[7], r[8], r[9], r[10], r[12], r[13], r[14]];
  }));
  return lines.map(function(line) {
    return line.map(function(cell) {
      const text = String(cellText_(cell)).replace(/^[=+\-@]/, "'$&");
      return /[",\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    }).join(",");
  }).join("\n");
}

/** Progress panel for a Parent Portal. Only the family's own Sheet is read. */
function getFamilyProgress(guestRef) {
  const key = familyKeyOrThrow_(guestRef);
  return progressFor_(getFamilySheetId_(key));
}


/** Progress panel for Kavya on the Admin Portal. */
function getOwnerProgress(parentPin) {
  assertOwner_(parentPin);
  return progressFor_(PropertiesService.getScriptProperties().getProperty("PROGRESS_SPREADSHEET_ID"));
}


/**
 * Recommends one level step using the ten latest comparable, scored questions:
 * up when 8 or more are right without hints across 2+ quests; down when 5 or fewer are right, or hints were used on
 * more than half; otherwise stay.
 */
function suggestNextFromProgress_(quests, questions) {
  const levels = [3, 5, 7, 9];
  const eligible = quests.filter(function(row) {
    return row[1] && row[3] && row[4] && row[9] !== "Speed" && row[18] === "App" &&
      typeof row[13] === "number" && Number(row[17]) > 0 && levels.indexOf(Number(row[7])) >= 0;
  });
  const latest = eligible[eligible.length - 1];
  if (!latest) return { status: "insufficient" };

  const level = Number(latest[7]);
  const comparable = new Set(eligible.filter(function(row) {
    return row[2] === latest[2] && row[3] === latest[3] && row[4] === latest[4] && row[6] === latest[6] &&
      Number(row[7]) === level && row[9] === latest[9];
  }).map(function(row) { return String(row[1]); }));

  const seen = new Set();
  const sessions = new Set();
  let correct = 0;
  let right = 0;
  let hinted = 0;
  for (let i = questions.length - 1; i >= 0 && seen.size < 10; i--) {
    const row = questions[i];
    const id = String(row[1]);
    const itemId = id + ":" + row[2];
    if (!comparable.has(id) || row[3] !== latest[3] || row[4] !== latest[4] ||
        seen.has(itemId) || !["correct", "wrong", "partial"].includes(row[7]) ||
        typeof row[9] !== "number" || row[9] < 0) continue;
    seen.add(itemId);
    sessions.add(id);
    if (row[7] === "correct" && row[9] === 0) correct++;
    if (row[7] === "correct") right++;
    if (row[9] > 0) hinted++;
  }
  const enough = seen.size === 10 && sessions.size >= 2;
  const idx = levels.indexOf(level);
  let action = "stay";
  if (enough && correct >= 8 && idx < levels.length - 1) action = "up";
  else if (enough && (right <= 5 || hinted > 5) && idx > 0) action = "down";
  const next = action === "up" ? levels[idx + 1] : (action === "down" ? levels[idx - 1] : level);
  return {
    status: "ready", subject: String(latest[3]), skill: String(latest[4]), grade: String(latest[6] || ""),
    reasoning: latest[9] === "Math reasoning", level: next, currentLevel: level,
    items: seen.size, sessions: sessions.size, correctWithoutHints: correct, correct: right, hinted: hinted, action: action
  };
}

/**
 * Returns the next quest code. Codes must never repeat: results are matched to the tracker row by code, and
 * the counter can be lost when Script Properties are cleared or the project is redeployed.
 * A code is skipped when a quest pointer still uses it or, for the owner, when Kavya's progress Sheet already has it.
 */
function util_nextUnusedCode_(counterKey, prefix, usedCodes) {
  const props = PropertiesService.getScriptProperties();
  let counter = parseInt(props.getProperty(counterKey) || "0", 10);
  let code;
  do {
    counter++;
    code = prefix + counter;
  } while (usedCodes[code] || props.getProperty("QUEST_PTR_" + code) || props.getProperty("ASSIGNMENT_" + code));
  props.setProperty(counterKey, String(counter));
  return { code: code, counter: counter };
}

/** Quest codes already in the Quests tab of Kavya's progress Sheet. */
function trackerCodes_() {
  const used = {};
  try {
    const id = PropertiesService.getScriptProperties().getProperty("PROGRESS_SPREADSHEET_ID");
    if (!id) return used;
    const sheet = SpreadsheetApp.openById(id).getSheetByName(PROGRESS_QUESTS_TAB);
    if (!sheet || sheet.getLastRow() < 2) return used;
    sheet.getRange(2, 2, sheet.getLastRow() - 1, 1).getValues().forEach(function(r) { used[String(r[0]).trim()] = true; });
  } catch (e) {
    Logger.log("⚠️ Could not read existing quest codes: " + e.message);
  }
  return used;
}

function util_getNextAssignmentCode_() {
  const next = util_nextUnusedCode_("ASSIGNMENT_CODE_COUNTER", "A", trackerCodes_());
  const icons = ["🚀", "🎯", "🧩", "⭐", "🔥", "🎨", "🐾", "🧁", "🐬", "🏆", "🎲", "🔍"];
  return { code: next.code, icon: icons[(next.counter - 1) % icons.length] };
}

function util_getNextGuestCode_() {
  const next = util_nextUnusedCode_("GUEST_CODE_COUNTER", "G", {});
  const icons = ["🐬", "🌟", "🎯", "🧩", "🚀", "🎨", "🏆", "🎲"];
  return { code: next.code, icon: icons[(next.counter - 1) % icons.length] };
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

/** Finds or creates the "Kid's Quest Studio" topic so quests are grouped on the Classwork page. Returns "" on failure. */
function classroomTopicId_(courseId) {
  const props = PropertiesService.getScriptProperties();
  const cacheKey = "CLASSROOM_TOPIC_" + courseId;
  const cached = props.getProperty(cacheKey);
  if (cached) return cached;
  try {
    const name = "Kid's Quest Studio";
    const existing = (Classroom.Courses.Topics.list(courseId).topic || []).filter(function(t) { return t.name === name; })[0];
    const topic = existing || Classroom.Courses.Topics.create({ name: name }, courseId);
    props.setProperty(cacheKey, topic.topicId);
    return topic.topicId;
  } catch (e) {
    Logger.log("⚠️ Could not use a Classroom topic: " + e.message);
    return "";
  }
}

/** Records the quest score as the grade on Kavya's Classroom submission and returns it so she can see it. */
function gradeClassroomSubmission_(courseId, courseWorkId, score) {
  const subs = Classroom.Courses.CourseWork.StudentSubmissions.list(courseId, courseWorkId).studentSubmissions || [];
  subs.forEach(function(sub) {
    Classroom.Courses.CourseWork.StudentSubmissions.patch(
      { draftGrade: score, assignedGrade: score },
      courseId, courseWorkId, sub.id,
      { updateMask: "draftGrade,assignedGrade" }
    );
    try {
      Classroom.Courses.CourseWork.StudentSubmissions["return"]({}, courseId, courseWorkId, sub.id);
    } catch (e) {
      Logger.log("⚠️ Grade saved but the submission could not be returned: " + e.message);
    }
  });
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
    const topicId = classroomTopicId_(courseId);
    if (topicId) courseWork.topicId = topicId;

    let created = Classroom.Courses.CourseWork.create(courseWork, courseId);
    if (created.state !== "PUBLISHED") {
      created = Classroom.Courses.CourseWork.patch(
        { state: "PUBLISHED" },
        courseId,
        created.id,
        { updateMask: "state" }
      );
    }
    return { id: created.id, error: "" };
  } catch (e) {
    Logger.log("❌ Error publishing CourseWork to Classroom: " + e.message);
    return { id: null, error: String(e.message || e).slice(0, 200) };
  }
}

/**
 * Curriculum and deterministic bar-model quests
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

/**
 * Compares trimmed answers, then falls back to comparing their first numeric values.
 */
function isNumericEquivalent_(studentRaw, expectedRaw) {
  const s = String(studentRaw || "").trim().toLowerCase();
  const e = String(expectedRaw || "").trim().toLowerCase();
  if (s === e) return true;

  const sVal = parseNumericAnswer_(s);
  const eVal = parseNumericAnswer_(e);
  if (sVal === null || eVal === null) return false;
  return Math.abs(sVal - eVal) < 1e-9;
}

/**
 * Reads the first number in an answer: mixed number (1 1/2), fraction (2/12), decimal or integer.
 * Commas are ignored. Returns null if there is no number or a fraction has a zero denominator.
 */
function parseNumericAnswer_(text) {
  const t = String(text || "").replace(/,/g, "");
  const m = t.match(/(-?\d+)\s+(\d+)\s*\/\s*(\d+)|(-?\d+)\s*\/\s*(\d+)|-?\d*\.?\d+/);
  if (!m) return null;
  if (m[1] !== undefined) {
    const den = Number(m[3]);
    if (den === 0) return null;
    const whole = Number(m[1]);
    const frac = Number(m[2]) / den;
    return t.trim().charAt(m.index) === "-" || whole < 0 ? whole - frac : whole + frac;
  }
  if (m[4] !== undefined) {
    const den = Number(m[5]);
    return den === 0 ? null : Number(m[4]) / den;
  }
  return Number(m[0]);
}

/**
 * Computes the comparison, total, answer, and block model for one BAR-01 question.
 */
/**
 * Number ranges for each difficulty level and stage. u is one block, k is how many blocks the larger bar has,
 * d is the extra amount. Every total is (k + 1) × u + d, so every answer is a whole number at every level.
 */
const BAR01_RANGES = {
  easy:     { "Warm-up": { u: [3, 6],   k: [2],       d: [0] }, "Practice": { u: [4, 8],   k: [2, 3],    d: [2, 3, 4] },       "Challenge": { u: [5, 10],  k: [2, 3],    d: [3, 4, 5, 6] } },
  standard: { "Warm-up": { u: [6, 10],  k: [2, 3],    d: [0] }, "Practice": { u: [7, 13],  k: [2, 3],    d: [4, 5, 6, 8] },    "Challenge": { u: [9, 15],  k: [3, 4],    d: [6, 8, 9, 10, 12] } },
  advanced: { "Warm-up": { u: [8, 14],  k: [3, 4],    d: [0] }, "Practice": { u: [10, 18], k: [3, 4],    d: [6, 8, 10, 12] },  "Challenge": { u: [12, 22], k: [4, 5],    d: [8, 10, 12, 15, 20] } },
  genius:   { "Warm-up": { u: [12, 20], k: [4, 5],    d: [0] }, "Practice": { u: [15, 25], k: [4, 5, 6], d: [10, 12, 15, 20] }, "Challenge": { u: [20, 35], k: [5, 6, 7], d: [12, 15, 20, 25, 30] } }
};

/** Maps the 1–10 difficulty setting to a range band: 3 Easy, 5 Standard, 7 Advanced, 9 Genius. */
function bar01Band_(difficulty) {
  const n = Number(difficulty) || 5;
  if (n <= 3) return "easy";
  if (n <= 5) return "standard";
  if (n <= 7) return "advanced";
  return "genius";
}

function generateBar01Seed_(stageIndex, totalCount, difficulty) {
  const ratio = totalCount > 1 ? stageIndex / (totalCount - 1) : 0.5;
  let stage = "Practice";
  if (ratio < 0.3) stage = "Warm-up";
  else if (ratio >= 0.7) stage = "Challenge";

  const range = BAR01_RANGES[bar01Band_(difficulty)][stage];
  const u = randInt_(range.u[0], range.u[1]);
  const k = randChoice_(range.k);
  const d = randChoice_(range.d);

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
 * Runs 1,000 BAR-01 seeds through the integer, range, and answer checks.
 */
function test_bar01Seed1000() {
  assertEditorRun_();
  [3, 5, 7, 9].forEach(function(level) {
    const band = BAR01_RANGES[bar01Band_(level)];
    for (let i = 0; i < 1000; i++) {
      const seed = generateBar01Seed_(i % 10, 10, level);
      const p = seed.params;
      const r = band[seed.stage];
      const ans = Number(seed.answer);
      const where = "Level " + level + ", run " + i + ": ";
      if (!Number.isInteger(p.u) || p.u < r.u[0] || p.u > r.u[1]) throw new Error(where + "u out of bounds -> " + p.u);
      if (r.k.indexOf(p.k) === -1) throw new Error(where + "k out of bounds -> " + p.k);
      if (r.d.indexOf(p.d) === -1) throw new Error(where + "d out of bounds -> " + p.d);
      if (p.B <= p.A) throw new Error(where + "B must be > A -> A=" + p.A + ", B=" + p.B);
      if (p.A + p.B !== p.T) throw new Error(where + "A + B != T");
      if ((p.T - p.d) % (p.k + 1) !== 0) throw new Error(where + "total does not split into whole blocks");
      if (!Number.isInteger(ans) || ans <= 0) throw new Error(where + "answer invalid -> " + ans);
      if (p.targetType === "B" && ans !== p.B) throw new Error(where + "target B mismatch");
      if (p.targetType === "diff" && ans !== (p.B - p.A)) throw new Error(where + "target diff mismatch");
    }
  });
  Logger.log("✅ PASS: 4,000 G3-MATH-BAR-01 seeds (1,000 per level) passed every whole-number and range check.");
  return "PASS: 4,000 runs verified.";
}

/**
 * Checks for the expected numbers and required wording cues in the generated question.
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
    4: ["4", "four times"],
    5: ["5", "five times"],
    6: ["6", "six times"],
    7: ["7", "seven times"]
  };
  const allowedK = kWords[seed.params.k] || [String(seed.params.k)];
  const hasK = allowedK.some(function(w) {
    return new RegExp("\\b" + w + "\\b", "i").test(q);
  });
  if (!hasK) return "Missing multiplier k=" + seed.params.k;

  return null;
}

/**
 * Asks the provider to rewrite only the items that failed the wording checks.
 */
function repairFailedBar01Items_(routingMode, theme, studentName, failedEntries, familyKey) {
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
  logUsage_(familyKey || "", studentName, res.model, res.usage, false, "repair");
  return res.data.repaired || [];
}

/**
 * Computes the math before asking the provider for story text and hints.
 * Repairs and rechecks failed wording, then uses the seed for each answer and block model.
 */
function generateSeededBar01Quest_(cfg) {
  const seeds = [];
  for (let i = 0; i < cfg.questionCount; i++) {
    seeds.push(generateBar01Seed_(i, cfg.questionCount, cfg.difficultyNum));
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
    "7. Provide exactly 1 short hint per item: a nudge about how the two amounts are related (what the total is made of), phrased as a question, without naming a method and without the final answer."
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
    const repairedList = repairFailedBar01Items_(cfg.aiRouting, cfg.theme, cfg.studentName, failedEntries, cfg.familyKey);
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
      hints: Array.isArray(item.hints) && item.hints.length >= 1
        ? item.hints.slice(0, 1)
        : ["One amount is " + seed.params.k + " times the other" + (seed.params.d > 0 ? (" plus " + seed.params.d) : "") + ". What is the total of " + seed.params.T + " made of?"],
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

/**
 * Writes the quest JSON to Drive and returns its file ID. An empty ID tells the publisher to use Script Properties.
 */
function archiveQuestToDrive_(folderId, questObj) {
  try {
    const folder = DriveApp.getFolderById(folderId);
    // No child name in the file name.
    const fileName = `${questObj.questId}.json`;
    const file = folder.createFile(fileName, JSON.stringify(questObj), MimeType.PLAIN_TEXT);
    return file.getId();
  } catch (e) {
    Logger.log("⚠️ Could not archive quest to Drive: " + e.message);
    return "";
  }
}

/**
 * Turns the value in a quest link into the quest code. New links carry a random token. A bare code is accepted only
 * for quests created before tokens existed, so a guessed code never opens a newer quest.
 */
function resolveQuestRef_(ref) {
  const value = String(ref || "").trim();
  if (!value) return "";
  const props = PropertiesService.getScriptProperties();
  if (/^[a-f0-9]{32}$/.test(value)) return props.getProperty("QUEST_TOK_" + value) || "";
  const ptrRaw = props.getProperty("QUEST_PTR_" + value);
  if (ptrRaw) {
    try { if (JSON.parse(ptrRaw).token) return ""; } catch (e) { return ""; }
    return value;
  }
  const legacyRaw = props.getProperty("ASSIGNMENT_" + value);
  if (legacyRaw) {
    try { if (JSON.parse(legacyRaw).linkToken) return ""; } catch (e) { return ""; }
    return value;
  }
  return "";
}

/**
 * Loads an active quest through its Drive pointer or falls back to a legacy inline assignment.
 */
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

/**
 * Reads the current BAR-01 mastery summary and returns the planner’s fixed BAR-01 recommendation.
 */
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

/**
 * Loads the saved nightly draft for preview and consumes its pointer.
 */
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

/**
 * Reads the planner recommendation, generates a draft, and stores its Drive file ID for later preview.
 */
function nightlyPrebuildKavyaQuest() {
  assertEditorRun_();
  const props = PropertiesService.getScriptProperties();
  const savedPin = props.getProperty("PARENT_PIN");
  if (!savedPin) { Logger.log("⚠️ Nightly prebuild skipped: no PARENT_PIN set."); return; }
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

/**
 * Replaces the nightly prebuild trigger with a daily trigger in the 3 a.m. New York hour.
 */
function setupNightlyPrebuildTrigger() {
  assertEditorRun_();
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

/**
 * Deletes every trigger returned by Apps Script for the current project and user.
 */
function util_deleteAllTriggers() {
  assertEditorRun_();
  const triggers = ScriptApp.getProjectTriggers();
  triggers.forEach(function(t) { ScriptApp.deleteTrigger(t); });
  Logger.log("✅ Deleted " + triggers.length + " triggers.");
}

/**
 * Deletes all Script Properties outside the local allowlist, including quest pointers and guest keys.
 */
function util_purgeEverythingExceptCore() {
  assertEditorRun_();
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
 * Self-cleaning for Script Properties (500 KB total cap). Safe by design:
 *  - finished quest pointers older than 30 days (the quest file stays in Drive)
 *  - guest settings whose guest link was removed
 * Never touches quests still waiting to be done, the PIN, keys, counters, guest links or IDs.
 * Run cleanupScriptProperties(true) first for a dry run that only logs what it would delete.
 */
function cleanupScriptProperties(dryRun) {
  const props = PropertiesService.getScriptProperties();
  const all = props.getProperties();
  const now = Date.now();
  const DAY = 86400000;
  const guestKeys = getGuestKeyMap_();
  const stats = { donePointers: 0, orphanGuestSettings: 0, bytesFreed: 0 };

  function drop(key, bucket) {
    stats[bucket]++;
    stats.bytesFreed += key.length + String(all[key]).length;
    if (!dryRun) props.deleteProperty(key);
  }

  Object.keys(all).forEach(function(key) {
    try {
      if (key.indexOf("QUEST_PTR_") === 0) {
        const ptr = JSON.parse(all[key]);
        const doneAt = ptr.completedAt ? Date.parse(ptr.completedAt) : NaN;
        if (ptr.status === "completed" && !isNaN(doneAt) && now - doneAt > 30 * DAY) {
          drop(key, "donePointers");
          if (ptr.token && all["QUEST_TOK_" + ptr.token]) drop("QUEST_TOK_" + ptr.token, "donePointers");
        }
      } else if (key.indexOf("QUEST_TOK_") === 0) {
        if (!all["QUEST_PTR_" + all[key]] && !all["ASSIGNMENT_" + all[key]]) drop(key, "donePointers");
      } else if (key.indexOf("GUEST_CONTROLS_") === 0) {
        if (!guestKeys[key.slice("GUEST_CONTROLS_".length)]) drop(key, "orphanGuestSettings");
      } else if (key.indexOf("GUEST_SHEET_") === 0) {
        if (!guestKeys[key.slice("GUEST_SHEET_".length)]) drop(key, "orphanGuestSettings");
      }
    } catch (e) {
      Logger.log("⚠️ Skipped " + key + ": " + e.message);
    }
  });

  Logger.log((dryRun ? "🔍 DRY RUN — would remove " : "🧹 Removed ") +
    stats.donePointers + " finished quest pointers and " + stats.orphanGuestSettings +
    " orphan guest settings (~" + Math.round(stats.bytesFreed / 1024) + " KB).");
  return stats;
}

/**
 * Runs cleanupScriptProperties every Sunday at 4 AM. Run this once to turn on automatic cleanup.
 */
function setupWeeklyCleanupTrigger() {
  assertEditorRun_();
  ScriptApp.getProjectTriggers().forEach(function(t) {
    if (t.getHandlerFunction() === "cleanupScriptProperties") ScriptApp.deleteTrigger(t);
  });
  ScriptApp.newTrigger("cleanupScriptProperties")
    .timeBased()
    .onWeekDay(ScriptApp.WeekDay.SUNDAY)
    .atHour(4)
    .inTimezone("America/New_York")
    .create();
  Logger.log("✅ Weekly Script Properties cleanup set for Sundays 4:00 AM America/New_York.");
}
