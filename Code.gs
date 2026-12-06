/**
 * =========================================================================
 * KIDS QUEST STUDIO — v5.2 (Stable)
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
 * =========================================================================
 */

const DEFAULT_SPREADSHEET_ID = "1UIKs1VK9YQED9WqbUDRjlzT-mkvL_Ux8BwGe906C9uU";
const DEFAULT_COURSE_ID = "876498128301";
const DEFAULT_FOLDER_ID = "1IOQNJA88pGzgsF7xrBd_YxaL9HkJxuIe";
const DEFAULT_PARENT_PIN = "2026";

/**
 * =========================================================================
 * CENTRAL MODEL REGISTRY (Update model names here only)
 * =========================================================================
 */
const MODEL_CONFIG = {
  gemini: {
    light: "gemini-3.5-flash-lite", // Standard quests & open-ended grading
    heavy: "gemini-3.8-flash",      // RSM/AoPS, Difficulty 7+, or 20-Q quests
    backup: "gemini-3.1-flash-lite" // Secondary free-tier fallback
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
function addGuestKey(key, studentName) {
  if (!key || !studentName) throw new Error("addGuestKey(key, studentName) needs both arguments.");
  if (String(studentName).trim().toLowerCase() === "kavya") {
    throw new Error("Guest keys cannot be bound to 'Kavya'.");
  }
  const map = getGuestKeyMap_();
  map[String(key).trim()] = String(studentName).trim();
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
  const name = getGuestKeyMap_()[String(guestKey || "").trim()];
  if (!name) {
    throw new Error("This practice link isn't recognized. Ask Kavya's dad for a fresh one.");
  }
  return name;
}

/**
 * WEB-UI VERSION of addGuestKey — callable from the admin page's "Guest
 * Access" box instead of the Apps Script editor. PIN-gated (owner only).
 * Auto-generates a short, URL-safe key from the name + a random suffix so
 * two friends with the same first name never collide.
 */
function createGuestLinkFromWebApp(parentPin, studentName) {
  assertOwner_(parentPin);
  const name = String(studentName || "").trim();
  if (!name) throw new Error("Enter a name for the friend first.");
  if (name.toLowerCase() === "kavya") throw new Error("Guest keys cannot be bound to 'Kavya'.");

  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "").slice(0, 16) || "friend";
  const suffix = Math.random().toString(36).slice(2, 6);
  const key = `${slug}${suffix}`;

  addGuestKey(key, name);
  return { key: key, studentName: name };
}

/**
 * Returns every active guest key -> name pair so the admin page can show a
 * "who already has a link" list without digging through Script Properties.
 * PIN-gated (owner only) — guests never see other guests' links.
 */
function listGuestLinksFromWebApp(parentPin) {
  assertOwner_(parentPin);
  const map = getGuestKeyMap_();
  return Object.keys(map).map(key => ({ key: key, studentName: map[key] }));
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
 * - ?quest=A15  -> QuestPlayer.html (Student/Guest standalone page)
 * - ?about=1    -> About.html (static, no-auth info page for any viewer)
 * - (no param)  -> Index.html (Parent Architect creator page)
 */
function doGet(e) {
  const questId = e && e.parameter && e.parameter.quest ? String(e.parameter.quest).trim() : "";

  if (questId) {
    const template = HtmlService.createTemplateFromFile("QuestPlayer");
    template.questId = questId;
    return template.evaluate()
      .setTitle("Agent Mission Briefing 🚀")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }

  if (e && e.parameter && e.parameter.about) {
    return HtmlService.createHtmlOutputFromFile("About")
      .setTitle("About Kids Quest Studio 🧭")
      .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
      .addMetaTag("viewport", "width=device-width, initial-scale=1");
  }

  const buildKey = e && e.parameter && e.parameter.build ? String(e.parameter.build).trim() : "";
  const adminKey = e && e.parameter && e.parameter.admin ? String(e.parameter.admin).trim() : "";
  const isOwner = adminKey && adminKey === getAdminKey_();
  const boundName = buildKey ? (getGuestKeyMap_()[buildKey] || "") : "";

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

  return template.evaluate()
    .setTitle(mode === "owner" ? "Kids Quest Studio 🧭✨" : "Practice Quest Builder 🧭")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/**
 * UNIFIED ADAPTIVE LIGHT-FIRST MULTI-PROVIDER LLM ROUTER
 * routingMode: "gemini_only" | "openai_only" | "claude_only" | "gemini_openai" | "gemini_claude" | "all"
 * isComplex  : boolean (true when RSM ON, Difficulty >= 7, or 20 questions)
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

  // 1. Gemini stage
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

  // 2. OpenAI stage
  if (usesOpenAi && openaiKey) {
    const openaiModel = complex ? MODEL_CONFIG.openai.heavy : MODEL_CONFIG.openai.light;
    try {
      return fetchOpenAi_(openaiKey, openaiModel, systemInstruction, userPrompt, responseSchema);
    } catch (e) {
      errors.push(e.message);
    }
  }

  // 3. Anthropic Claude stage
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
  if (code !== 200) {
    throw new Error(`Gemini (${code}) on ${model}: ${body}`);
  }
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
  if (code !== 200) {
    throw new Error(`OpenAI (${code}) on ${model}: ${body}`);
  }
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
  if (code !== 200) {
    throw new Error(`Claude (${code}) on ${model}: ${body}`);
  }
  const parsed = JSON.parse(body);
  const blocks = Array.isArray(parsed.content) ? parsed.content : [];
  const textBlock = blocks.find(function(b) { return b && b.type === "text" && typeof b.text === "string"; });
  if (!textBlock) {
    throw new Error(`Claude returned no text block (stop_reason: ${parsed.stop_reason}). Raw: ${body.slice(0, 300)}`);
  }
  const rawText = textBlock.text.replace(/^```json\s*/i, "").replace(/```\s*$/, "").trim();
  const u = parsed.usage || {};
  return {
    data: JSON.parse(rawText),
    model: model,
    usage: { promptTokens: u.input_tokens || 0, completionTokens: u.output_tokens || 0, totalTokens: (u.input_tokens || 0) + (u.output_tokens || 0) }
  };
}

/**
 * PARENT STEP 1: Generates structured quest JSON directly.
 */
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
  const focus = params.focus || "Multi-step word problems & money math";
const validModes = ["mcq_only", "hybrid", "written_only"];
  const questionMode = validModes.indexOf(params.questionMode) !== -1 ? params.questionMode : "mcq_only";
  const aiRouting = params.aiRouting || "gemini_only";
  const theme = (params.theme && params.theme.trim())
    ? params.theme.trim()
    : `Invent a fresh, colorful ${gradeLevel} adventure theme (dolphins, fantasy, sci-fi, animals, bakery, gymnastics, or ocean mystery)`;
  const difficultyNum = parseInt(params.difficulty || "5", 10);
  const questionCount = parseInt(params.questionCount || "10", 10);
  const rsmMode = Boolean(params.rsmMode) && subject === "Math";
  // Speed Mode (Kumon/Kangaroo-style drills) and RSM Rigor (deep multi-step reasoning)
  // are contradictory instructions to give the model — mutually exclusive, RSM wins
  // defensively if somehow both arrive true.
  const speedMode = Boolean(params.speedMode) && !rsmMode;
  const timeLimitSeconds = speedMode ? Math.max(60, questionCount * 20) : null;

  // Automatically step up from light to heavy tier on RSM, Difficulty >= 7, or 20-question runs
  const isComplex = rsmMode || difficultyNum >= 7 || questionCount >= 20;

  let diffLabel = "medium";
  if (difficultyNum <= 3) diffLabel = "easy";
  else if (difficultyNum >= 7) diffLabel = "hard";

  const rigorInstruction = rsmMode
    ? `RSM / AoPS Competition Rigor ON: Emphasize multi-step deduction, working backwards, parity/invariants, and bar-model logic calibrated to ${gradeLevel}—never rote drill.`
    : `Standard ${gradeLevel} Enrichment: Balance conceptual fluency with engaging narrative problem solving.`;

  const storyArcInstruction = speedMode
    ? [
        `SPEED DRILL MODE (Kumon/Kangaroo style): Do NOT write a story, characters, setting, or any narrative continuity whatsoever.`,
        `'story' = exactly ONE short, energizing sentence introducing a timed practice round (e.g. "Ready, set, solve as many as you can!") — no characters, no plot, no setting, no mention of ${studentName} doing anything beyond solving.`,
        `Each question's 'question' text must be a short, completely standalone, self-contained prompt — no connecting sentence, no reference to any other question. Favor quick mental-math, pattern-recognition, and fluency-building problems appropriate to ${gradeLevel}. Prioritize speed and repetition over multi-step depth.`
      ].join("\n")
    : [
        `CONNECTED STORY ARC (CRITICAL): Do not write ${questionCount} disconnected word problems. Write ONE continuous mission with a single cast of characters and setting from start to finish.`,
        `'story' = the opening scene that sets up the whole mission (who ${studentName} is helping, where they are, what the goal is).`,
        `Each question's 'question' text is the NEXT scene/beat of that same mission — open it with 1 short connecting sentence referencing what just happened narratively (e.g. "With the hatch sealed, Agent ${studentName} moves toward the engine room...") before posing the math.`,
        `STRICT BOUNDARY: Continue the STORY (setting, characters, situation) across questions, but NEVER reference, reuse, or imply a numeric result, count, or answer from a previous question. Each question's math must stand alone and be independently correct — only the narrative connects, never the numbers. Do not write phrases like "using the X you found earlier" or "with the remaining Y".`
      ].join("\n");

  let formatInstruction;
  if (questionMode === "hybrid") {
    formatInstruction = [
      `QUESTION FORMAT (HYBRID): Generate ~60% 'mcq' (for Warm-up and early Core Challenge) and ~40% 'open_ended' short-answer questions (for late Core Challenge and Boss Level).`,
      `For 'mcq': provide 4 distinct choices in 'options', with exactly ONE matching 'answer' verbatim.`,
      `For 'open_ended': set 'options' to an empty array [], ask a focused short-answer question requiring 1-2 sentences or a clear numeric/step explanation, and put the model reference answer + key rubric points in 'answer'.`
    ].join("\n");
  } else if (questionMode === "written_only") {
    formatInstruction = [
      `QUESTION FORMAT (100% WRITTEN / OPEN-ENDED): Every single question MUST have type = 'open_ended'.`,
      `Set 'options' to an empty array [] for every question, ask a focused short-answer question requiring 1-2 sentences or a clear numeric/step explanation, and put the model reference answer + key rubric points in 'answer'.`
    ].join("\n");
  } else {
    formatInstruction = [
      `QUESTION FORMAT (100% MULTIPLE CHOICE): Every single question MUST have type = 'mcq'.`,
      `Provide 4 distinct choices in 'options' for every question, with exactly ONE matching 'answer' verbatim. Realistic distractors only.`
    ].join("\n");
  }

  const systemInstruction = [
    `You are The Quest Architect building an interactive ${gradeLevel} mission for ${studentName}.`,
    `GRADE CALIBRATION: Strictly match vocabulary, sentence complexity, number ranges, and curriculum standards to ${gradeLevel}.`,
    `PERSONALIZATION: Address "Agent ${studentName}" or "${studentName}" naturally in the story and problems. Never mention "Kavya" unless the student's name is Kavya.`,
    "ACCURACY RULE: Double-check every arithmetic step and factual detail before writing the question and answer.",
    `PACING across ${questionCount} questions: first ~30% Warm-up, middle ~40% Core Challenge, final ~30% Boss Level.`,
    rigorInstruction,
    storyArcInstruction,
    formatInstruction,
    "In 'explanation', write a friendly, clear 1-2 sentence explanation directly to " + studentName + " showing why the answer is right.",
    `VISUAL DIAGRAMS: For each question, decide if a simple diagram would help a ${gradeLevel} student picture the problem — comparisons, parts of a whole, differences, counting, multiplication/area, or a sequence of values almost always benefit. Set 'diagram.kind' to exactly ONE of:`,
    `  - "bar_model": comparing or combining quantities. Give 2-4 'bars' as {label, value}, using the SAME units as the problem (no invented numbers).`,
    `  - "icon_group": counting a small concrete set. Give 'iconEmoji' (a single emoji matching the theme, e.g. 🐬 or 🍎) and 'iconCount' (the actual quantity, max 20).`,
    `  - "array_grid": multiplication, area, or rows/columns. Give 'gridRows' and 'gridCols' matching the actual factors (max 12 each).`,
    `  - "number_line": ordering, sequencing, or a range of values. Give 'lineMin', 'lineMax', and 'linePoints' (the key values to mark).`,
    `  - "none": the problem is abstract, reading/science/social-science text, or a diagram would add clutter rather than clarity — this is a valid and common choice, do not force one.`,
    `Every diagram's numbers must exactly match the numbers in that question's text — never invent placeholder figures. Set 'diagram.label' to a short caption (or omit for icon/array if obvious).`
  ].join("\n");

  const userPrompt = [
    `Create a ${questionCount}-question quest for Agent ${studentName} (${gradeLevel}).`,
    `Subject: ${subject} | Focus: ${focus} | Theme: ${theme} | Difficulty: ${difficultyNum}/10 (${diffLabel}) | Mode: ${questionMode}.`
  ].join("\n");

  const responseSchema = {
    type: "OBJECT",
    properties: {
      title: { type: "STRING" },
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
            type: { type: "STRING", enum: ["mcq", "open_ended"] },
            question: { type: "STRING" },
            options: { type: "ARRAY", items: { type: "STRING" } },
            answer: { type: "STRING" },
            explanation: { type: "STRING" },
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
          required: ["stage", "type", "question", "options", "answer", "explanation"]
        }
      }
    },
    required: ["title", "topic", "style", "difficulty", "story", "questions"]
  };

  const result = callLlmJson_(aiRouting, systemInstruction, userPrompt, responseSchema, isComplex);
  const questData = result.data;

  questData.source = result.model;
  questData.aiRouting = aiRouting;
  questData.studentName = studentName;
  questData.gradeLevel = gradeLevel;
  questData.subject = subject;
  questData.questionMode = questionMode;
  questData.difficultyRating = difficultyNum;
  questData.speedMode = speedMode;
  questData.timeLimitSeconds = timeLimitSeconds;
  questData.guestKey = params.guestKey || null;
  questData.guestUsage = logUsage_(params.guestKey || "", studentName, result.model, result.usage, isComplex);

  return questData;
}

/**
 * PARENT STEP 2: Saves Quest for QuestPlayer.html & returns student URL.
 */
function publishQuestFromWebApp(data) {
  if (!data || !Array.isArray(data.questions) || data.questions.length === 0) {
    throw new Error("Cannot publish an empty quest.");
  }
  let studentName;
  if (data.guestKey) {
    studentName = assertGuestKey_(data.guestKey); // re-validated + re-locked at publish time too
  } else {
    assertOwner_(data.parentPin);
    studentName = (data.studentName && data.studentName.trim()) ? data.studentName.trim() : "Kavya";
  }

  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const courseId = props.getProperty("CLASSROOM_COURSE_ID") || props.getProperty("COURSE_ID") || DEFAULT_COURSE_ID;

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
    gradeLevel: data.gradeLevel || "3rd Grade",
    aiRouting: data.aiRouting || "gemini_only",
    isGuest: isGuest,
    subject: data.subject || "Math",
    topic: data.topic || "",
    difficulty: data.difficulty || "medium",
    difficultyRating: data.difficultyRating || 5,
    speedMode: Boolean(data.speedMode),
    timeLimitSeconds: data.timeLimitSeconds || null,
    story: data.story || "",
    questions: data.questions,
    courseWorkId: courseWorkId,
    courseId: courseId
  };
  props.setProperty("ASSIGNMENT_" + questId, JSON.stringify(storedQuest));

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
}

/**
 * STUDENT PLAYER ENDPOINT 1: Fetches sanitized quest (WITHOUT answers/explanations).
 */
function getQuestForStudent(questId) {
  const props = PropertiesService.getScriptProperties();
  const raw = props.getProperty("ASSIGNMENT_" + String(questId).trim());
  if (!raw) {
    return { found: false };
  }
  const quest = JSON.parse(raw);

  const safeQuestions = quest.questions.map(function(q, idx) {
    return {
      index: idx,
      stage: q.stage || "",
      type: q.type,
      question: q.question,
      options: q.type === "mcq" ? (q.options || []) : [],
      diagram: q.diagram || null
    };
  });

  return {
    found: true,
    questId: quest.questId,
    title: quest.title,
    studentName: quest.studentName,
    gradeLevel: quest.gradeLevel || "3rd Grade",
    subject: quest.subject,
    topic: quest.topic,
    difficulty: quest.difficulty,
    speedMode: Boolean(quest.speedMode),
    timeLimitSeconds: quest.timeLimitSeconds || null,
    story: quest.story,
    questions: safeQuestions
  };
}

/**
 * Batched LLM Evaluator for 'open_ended' responses with 0 / 5 / 10 partial credit.
 * Uses the light tier (isComplex = false) for fast, low-cost grading.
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
 * STUDENT PLAYER ENDPOINT 2: Grades MCQ deterministically + Open-Ended via batched LLM
 * with 0 / 5 / 10 partial credit and graceful fallback.
 */
function submitStudentQuest(questId, studentResponses) {
  const props = PropertiesService.getScriptProperties();
  const key = "ASSIGNMENT_" + String(questId).trim();
  const raw = props.getProperty(key);
  if (!raw) {
    throw new Error("This mission has already been submitted or expired.");
  }

  const quest = JSON.parse(raw);
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const courseId = props.getProperty("CLASSROOM_COURSE_ID") || props.getProperty("COURSE_ID") || DEFAULT_COURSE_ID;

  const openItems = [];
  quest.questions.forEach(function(q, idx) {
    if (q.type === "open_ended") {
      openItems.push({
        index: idx,
        question: q.question,
        expectedAnswer: String(q.answer).trim(),
        studentAnswer: String((studentResponses && studentResponses[idx]) || "").trim()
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
    const studentAns = String((studentResponses && studentResponses[idx]) || "").trim();
    const expected = String(q.answer).trim();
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
        summaryLines.push(`${icon} Q${idx + 1} (${points}/10 pts): ${q.question}\n   Submitted: "${studentAns}" | Reference: "${expected}"\n   AI Feedback: ${feedbackText}`);
      }
    } else {
      const isMatch = studentAns.toLowerCase() === expected.toLowerCase();
      points = isMatch ? 10 : 0;
      status = isMatch ? "correct" : "wrong";
      if (isMatch) fullCorrectCount++;
      summaryLines.push(`${isMatch ? "✅" : "❌"} Q${idx + 1} (${points}/10 pts): ${q.question}\n   Submitted: "${studentAns}" | Expected: "${expected}"`);
    }

    totalScore += points;

    return {
      index: idx,
      type: q.type,
      question: q.question,
      studentAnswer: studentAns || "(No answer)",
      expectedAnswer: expected,
      points: points,
      status: status,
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
    logGuestResult_(spreadsheetId, quest, equivalentCorrect, accuracyPct, completedDate, summaryLines.join("\n"));
  } else {
    updateMasterSpreadsheet(spreadsheetId, quest.questId, equivalentCorrect, accuracyPct, completedDate, aiFallbackUsed);
    if (courseId) {
      postScoreToClassroom_(courseId, quest.title, totalScore, maxScore, accuracyPct, summaryLines.join("\n"));
    }
    if (quest.courseWorkId && quest.courseId) {
      markCourseworkCompleted_(quest.courseId, quest.courseWorkId, quest.title);
    }
  }

  props.deleteProperty(key);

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

function logGuestResult_(spreadsheetId, quest, equivalentCorrect, pct, date, summaryText) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let guestSheet = ss.getSheetByName("Guest Tracker");
    if (!guestSheet) {
      guestSheet = ss.insertSheet("Guest Tracker");
      guestSheet.appendRow(["Completed Date", "Guest Name", "Grade", "Quest Title", "Score (out of Qs)", "Accuracy", "Breakdown"]);
    }
    guestSheet.appendRow([date, quest.studentName, quest.gradeLevel || "3rd Grade", quest.title, equivalentCorrect, pct, summaryText]);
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
      `Grade: ${data.gradeLevel || "3rd Grade"} | Mode: ${data.questionMode || "mcq_only"} | Engine: ${data.source} | Quest: ${url}`
    ]);
  } catch (e) {
    Logger.log("❌ Error appending to Master Spreadsheet: " + e.message);
  }
}

function updateMasterSpreadsheet(spreadsheetId, questId, equivalentCorrect, pct, date, isPending) {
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
            : `Score: ${equivalentCorrect}/${totalQuestions} pts (${pct})`
        );
        break;
      }
    }
  } catch (e) {
    Logger.log("❌ Error updating Master Spreadsheet: " + e.message);
  }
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
    "SPREADSHEET_ID"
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
