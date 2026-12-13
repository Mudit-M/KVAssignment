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
// AI engine used for every friend link (free tier only). Change here to allow failover.
const GUEST_AI_ROUTING = "gemini_only";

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
    return { studentName: entry, gradeLevel: "3rd Grade" };
  }
  return { studentName: entry.studentName, gradeLevel: entry.gradeLevel || "3rd Grade" };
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
  map[String(key).trim()] = {
    studentName: String(studentName).trim(),
    gradeLevel: (gradeLevel && String(gradeLevel).trim()) || "3rd Grade"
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
  return { key: key, studentName: name, gradeLevel: grade };
}

/**
 * Returns active guest profiles and their usage for the owner dashboard.
 */
function listGuestLinksFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const map = getGuestKeyMap_();
  const keys = Object.keys(map);
  const usageByKey = summarizeGuestUsage_(keys);
  const props = PropertiesService.getScriptProperties();
  return keys.map(function(key) {
    const entry = resolveGuestEntry_(map, key);
    return {
      key: key,
      studentName: entry.studentName,
      gradeLevel: entry.gradeLevel,
      usage: usageByKey.get(key) || null,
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

/**
 * Reads input and output USD rates per million tokens, keyed by model ID.
 */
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
 * Builds the owner's links: the progress report and guest feedback.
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
    // PROGRESS_SPREADSHEET_ID points at the new progress Sheet once it exists; until then the tracker tab is used.
    const progressId = props.getProperty("PROGRESS_SPREADSHEET_ID");
    const progressUrl = progressId ? SpreadsheetApp.openById(progressId).getUrl() : (tabUrl("Assignments Tracker") || ss.getUrl());
    links.push({ id: "progress", label: "Progress Report", url: progressUrl });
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
 * Records model and token usage for successful quest generations.
 * Reporting failures do not interrupt quest generation.
 */
function logUsage_(guestKey, studentName, model, usage, isComplex) {
  try {
    const props = PropertiesService.getScriptProperties();
    const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let sheet = ss.getSheetByName("Usage Log");
    if (!sheet) {
      sheet = ss.insertSheet("Usage Log");
      sheet.appendRow(["Date", "Who", "Guest Key", "Student Name", "Model", "Complex Tier", "Prompt Tokens", "Completion Tokens", "Total Tokens"]);
    }
    // Store the timestamp as text to preserve its format across sheet locales.
    const date = "'" + Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");
    const u = usage || {};
    sheet.appendRow([
      date, guestKey ? "Guest" : "Owner", guestKey || "", guestKey ? "" : (studentName || ""), model || "", Boolean(isComplex),
      u.promptTokens || 0, u.completionTokens || 0, u.totalTokens || 0
    ]);
  } catch (e) {
    Logger.log("⚠️ Could not log usage: " + e.message);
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
 * Sets the USD price per million tokens for each model so the owner dashboard can show dollar estimates.
 * Example: setGuestModelRates({"gemini-3.5-flash-lite": {input: 0.10, output: 0.40}})
 * Use the current prices from each provider's pricing page; models without a rate show tokens only.
 */
function setGuestModelRates(rates) {
  assertEditorRun_();
  const parsed = typeof rates === "string" ? JSON.parse(rates) : rates;
  const checked = readGuestModelRates_(JSON.stringify(parsed || {}));
  if (!checked.size) throw new Error("Pass {modelId: {input: <USD per 1M>, output: <USD per 1M>}}.");
  PropertiesService.getScriptProperties().setProperty("GUEST_MODEL_RATES_USD", JSON.stringify(parsed));
  Logger.log("✅ Saved rates for " + checked.size + " model(s).");
}

/**
 * Serves About, the quest player, or the builder based on the request parameters.
 * About: ?page=about or ?about=1. Player: ?quest=<id>.
 * Builder: ?admin=<owner key> or ?build=<guest key>.
 */
function doGet(e) {
  const params = (e && e.parameter) || {};
  // Any visit to the public /exec address saves it, so guest links can be built from every admin page.
  try { guestLinkBaseUrl_(ScriptApp.getService().getUrl(), true); } catch (err) { Logger.log("URL not saved: " + err.message); }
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
  template.guestKey = buildKey;
  template.lockedName = boundName;
  template.lockedGrade = boundGrade;
  const guestControls = mode === "guest"
    ? readGuestControls_(PropertiesService.getScriptProperties(), buildKey)
    : null;
  template.guestNotice = guestControls && guestControls.enabled ? guestControls.message : "";
  template.guestGenerationPaused = Boolean(guestControls && guestControls.paused);
  const appUrl = ScriptApp.getService().getUrl();
  template.appUrl = appUrl;
  // Refresh the saved public address so a new deployment URL is picked up.
  template.guestLinkBaseUrl = isOwner ? guestLinkBaseUrl_(appUrl, true, true) : "";

  return template.evaluate()
    .setTitle(mode === "owner" ? "Kid's Quest Studio 🧭✨" : "Practice Quest Builder 🧭")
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
function generateQuestDraft(params) {
  params = params || {};

  let studentName;
  if (params.guestKey) {
    studentName = assertGuestKey_(params.guestKey);
    const key = String(params.guestKey).trim();
    if (readGuestControls_(PropertiesService.getScriptProperties(), key).paused) {
      throw new Error("New quest drafts are paused for this guest link.");
    }
  } else {
    assertOwner_(params.parentPin);
    studentName = (params.studentName && params.studentName.trim()) ? params.studentName.trim() : "Kavya";
  }

  const gradeLevel = (params.gradeLevel && params.gradeLevel.trim()) ? params.gradeLevel.trim() : "3rd Grade";
  const subject = params.subject || "Math";
  const focus = params.focus || CURRICULUM_NODES["G3-MATH-BAR-01"].label;

  const validModes = ["mcq_only", "hybrid", "written_only"];
  let questionMode = validModes.indexOf(params.questionMode) !== -1 ? params.questionMode : "mcq_only";
  // Guests always use GUEST_AI_ROUTING; only the owner chooses the engine.
  const aiRouting = params.guestKey ? GUEST_AI_ROUTING : (params.aiRouting || "gemini_only");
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

  // The BAR-01 focus routes to the code-seeded generator used by the nightly planner.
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
    logUsage_(params.guestKey || "", studentName, seededData.source, seededData.primaryUsage, true);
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
  logUsage_(params.guestKey || "", studentName, result.model, result.usage, isComplex);

  return applyLearnerRole_(questData, studentName, speedMode ? "" : preferredRole || cleanLearnerRole_(questData.learnerRole));
}

/**
 * Accepts the approved draft, checks owner or guest credentials, and allocates a quest ID.
 * Creates Classroom coursework when enabled, saves the quest, and returns the player URL.
 */
function publishQuestFromWebApp(data) {
  let studentName;
  if (data.guestKey) {
    studentName = assertGuestKey_(data.guestKey); // Re-resolve the learner at publish time.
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

    // Keep code allocation and quest writes inside the same script lock.
    const codeInfo = isGuest ? util_getNextGuestCode_() : util_getNextAssignmentCode_();
    const questId = codeInfo.code;
    const fullTitle = questId + " " + codeInfo.icon + " " + data.title;
    data.title = fullTitle;

    // Links go to children and parents, so they must use the public /exec URL, never the owner-only /dev URL.
    const serviceUrl = ScriptApp.getService().getUrl();
    const webAppBaseUrl = guestLinkBaseUrl_(serviceUrl) || serviceUrl;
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
      aiRouting: data.guestKey ? GUEST_AI_ROUTING : (data.aiRouting || "gemini_only"),
      source: data.source || "",
      verifierStatus: data.verifierStatus || "",
      isGuest: isGuest,
      familyKey: data.guestKey ? String(data.guestKey).trim() : "",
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

    // Clear the nightly draft pointer once the primary learner’s draft is published.
    if (!isGuest && data.prebuiltAt) {
      props.deleteProperty("PREBUILT_NEXT_FILE_ID");
    }

    if (!isGuest) {
      logToMasterSpreadsheet_(spreadsheetId, questId, data, studentUrl);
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

/**
 * Loads an active quest and sends the player its questions without the answer key.
 */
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

  // The attempt is graded at this point. Record-keeping failures must not lose the child's result.
  function safely_(label, fn) {
    try { fn(); } catch (err) { Logger.log("⚠️ " + label + " failed: " + err.message); }
  }
  let familySheet = "none";
  if (quest.isGuest) {
    safely_("Family Sheet log", function() {
      const sheetId = getFamilySheetId_(quest.familyKey);
      if (!sheetId) return;
      familySheet = logResultToProgressSheet_(sheetId, quest, results, totalScore, maxScore, completedDate, totalTimeSec, aiFallbackUsed) ? "saved" : "failed";
    });
    safely_("Guest quest cleanup", function() {
      if (pointer && pointer.driveFileId) DriveApp.getFileById(pointer.driveFileId).setTrashed(true);
    });
  } else {
    safely_("Master sheet update", function() {
      updateMasterSpreadsheet_(spreadsheetId, quest.questId, equivalentCorrect, accuracyPct, completedDate, aiFallbackUsed, totalTimeSec);
    });
    safely_("Mastery log", function() {
      logQuestionAttemptsAndMastery_(spreadsheetId, quest, results, completedDate);
    });
    safely_("Progress Sheet", function() {
      const progressId = props.getProperty("PROGRESS_SPREADSHEET_ID");
      if (progressId) logResultToProgressSheet_(progressId, quest, results, totalScore, maxScore, completedDate, totalTimeSec, aiFallbackUsed);
    });
    if (courseId) {
      safely_("Classroom score", function() {
        postScoreToClassroom_(courseId, quest.title, totalScore, maxScore, accuracyPct, summaryLines.join("\n"));
      });
    }
    if (quest.courseWorkId && quest.courseId) {
      safely_("Classroom completion", function() {
        markCourseworkCompleted_(quest.courseId, quest.courseWorkId, quest.title);
      });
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
    const cleanId = String(questId || "").trim();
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
    assertGuestKey_(guestKey);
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
const PROGRESS_QUESTS_HEADER = ["Date", "Quest ID", "Child", "Subject", "Skill", "Topic", "Grade", "Level", "Level name", "Mode", "Engine", "Questions", "Correct", "Score %", "Unassisted %", "Boss %", "Hints", "Time (s)", "Source", "Notes"];
const PROGRESS_QUESTIONS_HEADER = ["Date", "Quest ID", "Q#", "Subject", "Skill", "Stage", "Type", "Result", "Points", "Hints", "Time (s)", "Rushed", "Question", "Answer given", "Right answer"];
const PROGRESS_MILESTONES_HEADER = ["Date", "Milestone", "Domain", "Level", "Score %", "Strengths", "Growth areas", "Source"];
const RUSHED_SECONDS = 5;

/** Pulls the Sheet ID out of a pasted Google Sheets link, or accepts a bare ID. */
function parseSheetId_(value) {
  const text = String(value || "").trim();
  const fromUrl = text.match(/^https:\/\/docs\.google\.com\/spreadsheets\/d\/([A-Za-z0-9_-]{20,})(?:[\/?#].*)?$/);
  if (fromUrl) return fromUrl[1];
  return /^[A-Za-z0-9_-]{20,}$/.test(text) ? text : "";
}

/** Returns the Sheet ID a family connected, or an empty string. */
function getFamilySheetId_(guestKey) {
  const key = String(guestKey || "").trim();
  if (!key) return "";
  return PropertiesService.getScriptProperties().getProperty("GUEST_SHEET_" + key) || "";
}

/** The account a family must share their Sheet with. Empty if this runtime cannot tell. */
function familyShareEmail_() {
  try { return Session.getEffectiveUser().getEmail() || ""; } catch (e) { return ""; }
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
  if (!ss.getSheetByName(PROGRESS_DASHBOARD_TAB)) buildProgressDashboard_(ss, childName || "");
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
  const prev5 = `QUERY(FILTER({ROW(${scores}),${scores}},${scores}<>""),"select Col2 order by Col1 desc limit 5 offset 5")`;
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

  d.getRange("A7:H7").merge().setFontWeight("bold").setFontColor("#123450").setFormula(
    `=IF(COUNT(${scores})<10,"Trends appear after 10 quests ("&COUNT(${scores})&" so far).",` +
    `"Last 5 quests averaged "&TEXT(AVERAGE(${last5}),"0%")&", compared with "&TEXT(AVERAGE(${prev5}),"0%")&" for the 5 before, at level "&E5&".")`);

  // Chart data lives in hidden columns: quest number, score, level and boss accuracy.
  d.getRange("M9:P9").setValues([["Quest", "Score", "Level", "Boss questions"]]);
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
function progressRows_(quest, results, score, maxPoints, date, totalTimeSec, pending) {
  const n = results.length;
  const correct = results.filter(function(r) { return r.status === "correct"; }).length;
  const unassisted = results.filter(function(r) { return r.status === "correct" && !(Number(r.hintsUsed) > 0); }).length;
  const boss = results.filter(function(r, i) { return /boss/i.test(String((quest.questions[i] || {}).stage || "")); });
  const bossCorrect = boss.filter(function(r) { return r.status === "correct"; }).length;
  const hints = results.reduce(function(sum, r) { return sum + (Number(r.hintsUsed) || 0); }, 0);
  const level = Number(quest.difficultyRating) || "";
  const mode = quest.speedMode ? "Speed" : (quest.rsmMode ? "Math reasoning" : "Standard");
  const subject = quest.subject || "Math";
  const skill = neutralizeSheetText_(quest.subskillId || quest.topic || "", 80);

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
      date, quest.questId, i + 1, subject, neutralizeSheetText_(r.subskillId || skill, 80),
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

const FAMILY_SHEET_ERROR = "Couldn't write to that Sheet. Open it, choose Share, add the address shown above as an Editor, then try again.";

/** True when another child's link, or Kavya's progress Sheet, already uses this Sheet. */
function sheetUsedElsewhere_(sheetId, ownKey) {
  const all = PropertiesService.getScriptProperties().getProperties();
  if (all.PROGRESS_SPREADSHEET_ID === sheetId) return true;
  return Object.keys(all).some(function(k) {
    return k.indexOf("GUEST_SHEET_") === 0 && k !== "GUEST_SHEET_" + ownKey && all[k] === sheetId;
  });
}

/**
 * Connects a family's own Sheet to their link and sets up the progress tabs and dashboard.
 * The app only writes its own four tabs and never reads other tabs.
 */
function connectFamilySheet(guestKey, sheetLink) {
  const key = String(guestKey || "").trim();
  const childName = assertGuestKey_(key);

  const cache = CacheService.getScriptCache();
  const attemptsKey = "SHEETCONN_" + key;
  const attempts = Number(cache.get(attemptsKey) || 0);
  if (attempts >= 10) return { ok: false, message: "Too many tries. Please wait an hour and try again." };
  cache.put(attemptsKey, String(attempts + 1), 3600);

  const id = parseSheetId_(sheetLink);
  if (!id) return { ok: false, message: "That doesn't look like a Google Sheets link. Copy it from the address bar of your Sheet." };

  const props = PropertiesService.getScriptProperties();
  const ownerSheetIds = [props.getProperty("SPREADSHEET_ID"), DEFAULT_SPREADSHEET_ID];
  if (ownerSheetIds.indexOf(id) !== -1) return { ok: false, message: FAMILY_SHEET_ERROR };
  if (sheetUsedElsewhere_(id, key)) return { ok: false, message: "That Sheet is already used for another child. Please use a separate Sheet for each child." };

  try {
    ensureProgressSheet_(SpreadsheetApp.openById(id), childName);
  } catch (e) {
    return { ok: false, message: FAMILY_SHEET_ERROR };
  }
  props.setProperty("GUEST_SHEET_" + key, id);
  return { ok: true, message: "Connected. Each finished quest will be added to your Sheet." };
}

/** Stops writing to a family's Sheet. The Sheet and its rows stay with the family. */
function disconnectFamilySheet(guestKey) {
  const key = String(guestKey || "").trim();
  assertGuestKey_(key);
  PropertiesService.getScriptProperties().deleteProperty("GUEST_SHEET_" + key);
  return { ok: true };
}

/** Tells a guest page whether a Sheet is connected and which address to share it with. */
function getFamilySheetStatus(guestKey) {
  const key = String(guestKey || "").trim();
  assertGuestKey_(key);
  return { connected: Boolean(getFamilySheetId_(key)), shareEmail: familyShareEmail_() };
}

/** Normalizes a Sheets date cell or "yyyy-MM-dd HH:mm" text to "yyyy-MM-dd". */
function dayOf_(value) {
  if (value instanceof Date) return Utilities.formatDate(value, "America/New_York", "yyyy-MM-dd");
  return String(value || "").trim().split(/[ T]/)[0];
}

function pctValue_(value) {
  if (typeof value === "number") return value > 1 ? value / 100 : value;
  const m = String(value || "").match(/([\d.]+)\s*%/);
  return m ? Number(m[1]) / 100 : "";
}

/**
 * Turns the old Assignments Tracker, QuestionAttempts and Evaluations Log rows into progress-Sheet rows.
 * Quest codes were reused, so per-question attempts are matched to the newest tracker row with the same
 * code on or before the attempt date. Tracker rows whose score belonged to a later quest are skipped.
 */
function buildImportedHistory_(trackerRows, attemptRows, evalRows, childName) {
  const report = { quests: 0, questions: 0, skipped: [], milestones: 0 };
  const tracker = trackerRows.slice(1).filter(function(r) { return String(r[0]).trim(); }).map(function(r, i) {
    return { idx: i, code: String(r[0]).trim(), day: dayOf_(r[1]), title: String(r[2] || ""), style: String(r[3] || ""),
      topic: String(r[4] || ""), oldLevel: Number(r[5]) || 0, problems: Number(r[6]) || 0, correct: r[7],
      accuracy: r[8], status: String(r[9] || ""), notes: String(r[11] || ""), used: false };
  });

  const groups = [];
  const byKey = {};
  attemptRows.slice(1).forEach(function(r) {
    const code = String(r[1] || "").trim();
    if (!code) return;
    const key = code + "|" + dayOf_(r[0]);
    if (!byKey[key]) {
      byKey[key] = { code: code, day: dayOf_(r[0]), stamp: r[0], rows: [] };
      groups.push(byKey[key]);
    }
    byKey[key].rows.push(r);
  });

  function describe(t) {
    const topicMatch = t.topic.match(/^\[([^\]]+)\]\s*(.*)$/);
    const level = { 1: 3, 2: 5, 3: 7 }[t.oldLevel] || "";
    const engine = (t.notes.match(/Engine:\s*([^|]+)/) || [])[1] || "";
    const grade = (t.notes.match(/Grade:\s*([^|]+)/) || [])[1] || "";
    return {
      subject: topicMatch ? topicMatch[1].trim() : "Math",
      topic: topicMatch ? topicMatch[2].trim() : t.topic,
      level: level, engine: engine.trim(), grade: grade.trim(),
      mode: /puzzle/i.test(t.style) ? "Puzzle" : "Standard"
    };
  }

  const questRows = [];
  const questionRows = [];
  groups.forEach(function(g) {
    const candidates = tracker.filter(function(t) { return t.code === g.code && t.day <= g.day; });
    const t = candidates.length ? candidates[candidates.length - 1] : null;
    if (t) t.used = true;
    const info = t ? describe(t) : { subject: "", topic: "", level: "", engine: "", grade: "", mode: "" };
    const timeKnown = g.rows.some(function(r) { return Number(r[10]) > 0; });
    const n = g.rows.length;
    const correct = g.rows.filter(function(r) { return String(r[7]) === "correct"; }).length;
    const unassisted = g.rows.filter(function(r) { return String(r[7]) === "correct" && String(r[9]) !== "YES"; }).length;
    const skillId = String(g.rows[0][3] || "");
    const skill = skillId && skillId !== "UNSPECIFIED" ? skillId : info.topic;
    const points = g.rows.reduce(function(s, r) { return s + (Number(r[6]) || 0); }, 0);
    const date = g.day + (String(g.stamp).match(/\d{1,2}:\d{2}/) ? " " + String(g.stamp).match(/\d{1,2}:\d{2}/)[0] : "");
    const notes = ["Imported"];
    if (info.level) notes.push("level estimated from the old easy/medium/hard setting");
    if (!timeKnown) notes.push("time and hints were not recorded");
    questRows.push([date, g.code, childName, info.subject, skill, info.topic, info.grade, info.level, levelName_(info.level), info.mode, info.engine,
      n, correct, n ? points / (n * 10) : "", timeKnown && n ? unassisted / n : "", "",
      timeKnown ? g.rows.reduce(function(s, r) { return s + (Number(r[8]) || 0); }, 0) : "",
      timeKnown ? g.rows.reduce(function(s, r) { return s + (Number(r[10]) || 0); }, 0) : "",
      "Imported", notes.join("; ")]);
    g.rows.forEach(function(r) {
      const secs = Number(r[10]) || 0;
      questionRows.push([date, g.code, Number(r[4]) || "", info.subject, skill, "", String(r[5] || ""), String(r[7] || ""), Number(r[6]) || 0,
        timeKnown ? Number(r[8]) || 0 : "", timeKnown ? secs : "", timeKnown && secs > 0 ? (secs < RUSHED_SECONDS ? "Yes" : "No") : "",
        "", String(r[11] || ""), String(r[12] || "")]);
    });
  });

  tracker.forEach(function(t) {
    if (t.used || !/completed/i.test(t.status)) return;
    if (/^[AG]\d+$/.test(t.code)) {
      report.skipped.push(t.code + " (" + t.day + "): its score belonged to a later quest with the same code");
      return;
    }
    const info = describe(t);
    const pct = pctValue_(t.accuracy);
    questRows.push([t.day, t.code, childName, info.subject, info.topic, info.topic, info.grade, info.level, levelName_(info.level), info.mode, info.engine,
      t.problems, Number(t.correct) || "", pct, "", "", "", "", "Imported",
      "Imported; summary only" + (info.level ? "; level estimated from the old easy/medium/hard setting" : "")]);
  });

  questRows.sort(function(a, b) { return String(a[0]) < String(b[0]) ? -1 : (String(a[0]) > String(b[0]) ? 1 : 0); });

  const milestoneRows = (evalRows || []).slice(1).filter(function(r) { return String(r[0]).trim(); }).map(function(r) {
    return [dayOf_(r[1]), String(r[2] || ""), String(r[3] || ""), String(r[4] || ""), pctValue_(r[7]), String(r[10] || ""), String(r[11] || ""), String(r[12] || "")];
  });

  report.quests = questRows.length;
  report.questions = questionRows.length;
  report.milestones = milestoneRows.length;
  return { questRows: questRows, questionRows: questionRows, milestoneRows: milestoneRows, report: report };
}

/**
 * Run once from the editor. Creates "Kavya's Progress Report" next to the admin spreadsheet, fills it with her history
 * in the new format, copies the Skill Progression Roadmap and Longitudinal Evolution tabs, and points the app (and the Progress Report button) at it. The old tabs are not changed.
 */
function createKavyaProgressSheet() {
  assertEditorRun_();
  const props = PropertiesService.getScriptProperties();
  const existing = props.getProperty("PROGRESS_SPREADSHEET_ID");
  if (existing) throw new Error("Kavya's progress Sheet already exists: https://docs.google.com/spreadsheets/d/" + existing);

  const adminId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const admin = SpreadsheetApp.openById(adminId);
  const read = function(name) {
    const sheet = admin.getSheetByName(name);
    return sheet && sheet.getLastRow() > 0 ? sheet.getDataRange().getValues() : [[]];
  };
  const history = buildImportedHistory_(read("Assignments Tracker"), read("QuestionAttempts"), read("Evaluations Log"), "Kavya");

  const ss = SpreadsheetApp.create("Kavya's Progress Report");
  try {
    const parent = DriveApp.getFileById(adminId).getParents();
    if (parent.hasNext()) DriveApp.getFileById(ss.getId()).moveTo(parent.next());
  } catch (e) {
    Logger.log("⚠️ Left the new Sheet in My Drive: " + e.message);
  }
  const tabs = ensureProgressSheet_(ss, "Kavya");
  appendRows_(tabs.questions, history.questionRows);
  appendRows_(tabs.quests, history.questRows);
  appendRows_(ss.getSheetByName(PROGRESS_MILESTONES_TAB), history.milestoneRows);
  ss.getSheetByName(PROGRESS_MILESTONES_TAB).getRange("E2:E").setNumberFormat("0%");

  // Your hand-kept planning tabs move across unchanged.
  ["Skill Progression Roadmap", "Longitudinal Evolution"].forEach(function(name) {
    const source = admin.getSheetByName(name);
    if (source && !ss.getSheetByName(name)) source.copyTo(ss).setName(name);
  });

  props.setProperty("PROGRESS_SPREADSHEET_ID", ss.getId());
  Logger.log("✅ Created " + ss.getUrl());
  Logger.log("Imported " + history.report.quests + " quests, " + history.report.questions + " questions, " + history.report.milestones + " milestones.");
  history.report.skipped.forEach(function(s) { Logger.log("Skipped " + s); });
  return ss.getUrl();
}

/**
 * Returns the next quest code. Codes must never repeat: results are matched to the tracker row by code, and
 * the counter can be lost when Script Properties are cleared or the project is redeployed.
 * A code is skipped when a quest pointer still uses it or, for the owner, when the Assignments Tracker already has it.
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

/** Quest codes already in column A of the owner's Assignments Tracker. */
function trackerCodes_() {
  const used = {};
  try {
    const id = PropertiesService.getScriptProperties().getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
    const sheet = SpreadsheetApp.openById(id).getSheetByName("Assignments Tracker");
    if (!sheet || sheet.getLastRow() < 2) return used;
    sheet.getRange(2, 1, sheet.getLastRow() - 1, 1).getValues().forEach(function(r) { used[String(r[0]).trim()] = true; });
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

/**
 * Creates an Assigned row for the primary learner’s quest.
 */
function logToMasterSpreadsheet_(spreadsheetId, questId, data, url) {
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

/**
 * Updates the existing assignment row by quest ID after grading.
 */
function updateMasterSpreadsheet_(spreadsheetId, questId, equivalentCorrect, pct, date, isPending, totalTimeSec) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const sheet = ss.getSheetByName("Assignments Tracker");
    if (!sheet) return;

    const data = sheet.getDataRange().getValues();
    // Search from the bottom so an older row with a reused code is never overwritten.
    for (let i = data.length - 1; i >= 1; i--) {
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
 * Runs 1,000 BAR-01 seeds through the integer, range, and answer checks.
 */
function test_bar01Seed1000() {
  assertEditorRun_();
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
 * Asks the provider to rewrite only the items that failed the wording checks.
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
 * Computes the math before asking the provider for story text and hints.
 * Repairs and rechecks failed wording, then uses the seed for each answer and block model.
 */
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

/**
 * Writes the quest JSON to Drive and returns its file ID. An empty ID tells the publisher to use Script Properties.
 */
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
 * Appends item results and rebuilds MasteryState from the full QuestionAttempts sheet.
 */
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
        if (ptr.status === "completed" && !isNaN(doneAt) && now - doneAt > 30 * DAY) drop(key, "donePointers");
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
