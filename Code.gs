/**
 * =========================================================================
 * KAVYA QUEST ARCHITECT — v3.2 (Multi-Retry 503 + Dual-Page Router)
 * =========================================================================
 * - Retries gemini-3.8-flash up to 4 times with exponential backoff on
 *   503/429 spikes before falling back to lite/2.5-flash.
 * - Dual-page router: ?quest=A15 -> QuestPlayer.html | (none) -> Index.html.
 * - Protected by Parent PIN (ScriptProperty 'PARENT_PIN' or default '2026').
 * - Guest Mode (name != "Kavya"): G# prefix, skips Classroom, logs to
 *   'Guest Tracker', and never skews Kavya's 'Assignments Tracker'.
 * - Self-cleaning: deletes ASSIGNMENT_<questId> immediately upon grading.
 * =========================================================================
 */

const DEFAULT_SPREADSHEET_ID = "1UIKs1VK9YQED9WqbUDRjlzT-mkvL_Ux8BwGe906C9uU";
const DEFAULT_COURSE_ID = "876498128301";
const DEFAULT_FOLDER_ID = "1IOQNJA88pGzgsF7xrBd_YxaL9HkJxuIe";
const DEFAULT_PARENT_PIN = "2026";

function assertOwner_(pin) {
  const savedPin = PropertiesService.getScriptProperties().getProperty("PARENT_PIN") || DEFAULT_PARENT_PIN;
  if (String(pin || "").trim() !== String(savedPin).trim()) {
    throw new Error("Invalid Parent PIN. Check the PIN box in the top-right header.");
  }
}

function setGeminiApiKey(apiKey) {
  if (!apiKey || (!apiKey.startsWith("AIza") && !apiKey.startsWith("AQ."))) {
    throw new Error("Invalid API key format. Expected key starting with 'AQ.' or 'AIza'.");
  }
  PropertiesService.getScriptProperties().setProperty("GEMINI_API_KEY", apiKey.trim());
  Logger.log("✅ GEMINI_API_KEY updated.");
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

  return HtmlService.createHtmlOutputFromFile("Index")
    .setTitle("Kavya Quest Architect 🧭✨")
    .setXFrameOptionsMode(HtmlService.XFrameOptionsMode.ALLOWALL)
    .addMetaTag("viewport", "width=device-width, initial-scale=1");
}

/**
 * PARENT STEP 1: Generates structured quest JSON via Gemini 3.8 Flash with 503 retry loop.
 */
function generateQuestDraft(params) {
  params = params || {};
  assertOwner_(params.parentPin);

  const props = PropertiesService.getScriptProperties();
  const apiKey = props.getProperty("GEMINI_API_KEY");
  if (!apiKey || apiKey === "PASTE_YOUR_AI_STUDIO_API_KEY_HERE") {
    throw new Error("GEMINI_API_KEY is missing in Project Settings > Script Properties.");
  }

  const studentName = (params.studentName && params.studentName.trim()) ? params.studentName.trim() : "Kavya";
  const subject = params.subject || "Math";
  const focus = params.focus || "Multi-step word problems & money math";
  const theme = (params.theme && params.theme.trim())
    ? params.theme.trim()
    : "Invent a fresh, colorful 3rd-grade adventure theme (fantasy, sci-fi, animals, bakery, gymnastics, or ocean mystery)";
  const difficultyNum = parseInt(params.difficulty || "5", 10);
  const questionCount = parseInt(params.questionCount || "10", 10);
  const rsmMode = Boolean(params.rsmMode) && subject === "Math";

  let diffLabel = "medium";
  if (difficultyNum <= 3) diffLabel = "easy";
  else if (difficultyNum >= 7) diffLabel = "hard";

  const rigorInstruction = rsmMode
    ? "RSM / AoPS Competition Rigor ON: Emphasize multi-step deduction, working backwards, parity/invariants, and bar-model logic—never rote drill."
    : "Standard 3rd-Grade Enrichment: Balance conceptual fluency with fun narrative problem solving.";

  const systemInstruction = [
    `You are The Quest Architect building a 3rd-grade mission for 8-year-old ${studentName}.`,
    `Address "Agent ${studentName}" or "${studentName}" in the story and word problems. Never mention "Kavya" unless the student's name is Kavya.`,
    "Verify every arithmetic step. Each MCQ needs 4 distinct options with exactly ONE matching 'answer' verbatim.",
    `Pacing across ${questionCount} questions: first ~30% Warm-up, middle ~40% Core Challenge, final ~30% Boss Level.`,
    rigorInstruction,
    "For 'numeric' questions, 'answer' must be a pure number (specify units in question text). Keep 'explanation' to 1-2 crisp sentences."
  ].join("\n");

  const userPrompt = [
    `Create a ${questionCount}-question quest for Agent ${studentName}.`,
    `Subject: ${subject} | Focus: ${focus} | Theme: ${theme} | Difficulty: ${difficultyNum}/10 (${diffLabel}).`,
    `Mix ~60% 'mcq' and ~40% 'numeric' (use 100% 'mcq' for Reading Comprehension, Science, or Social Science).`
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
            type: { type: "STRING", enum: ["mcq", "numeric"] },
            question: { type: "STRING" },
            options: { type: "ARRAY", items: { type: "STRING" } },
            answer: { type: "STRING" },
            explanation: { type: "STRING" }
          },
          required: ["stage", "type", "question", "options", "answer", "explanation"]
        }
      }
    },
    required: ["title", "topic", "style", "difficulty", "story", "questions"]
  };

  const payload = {
    systemInstruction: { parts: [{ text: systemInstruction }] },
    contents: [{ role: "user", parts: [{ text: userPrompt }] }],
    generationConfig: {
      temperature: 0.7,
      responseMimeType: "application/json",
      responseSchema: responseSchema,
      thinkingConfig: { thinkingBudget: 0 }
    }
  };

  const modelsToTry = [
    "gemini-3.8-flash",
    "gemini-3.8-flash",
    "gemini-3.8-flash",
    "gemini-3.8-flash",
    "gemini-3.8-flash-lite",
    "gemini-2.5-flash"
  ];
  let bodyText = "";
  let usedModel = modelsToTry[0];
  let succeeded = false;

  for (let i = 0; i < modelsToTry.length; i++) {
    usedModel = modelsToTry[i];
    const url = "https://generativelanguage.googleapis.com/v1beta/models/" + usedModel + ":generateContent?key=" + encodeURIComponent(apiKey.trim());
    const res = UrlFetchApp.fetch(url, {
      method: "post",
      contentType: "application/json",
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });

    const code = res.getResponseCode();
    bodyText = res.getContentText();
    if (code === 200) {
      succeeded = true;
      break;
    }
    if ((code === 503 || code === 429 || code === 404) && i < modelsToTry.length - 1) {
      Utilities.sleep(Math.min(6000, 1500 * (i + 1)));
      continue;
    }
    throw new Error(`Gemini API Error (${code}) on ${usedModel}: ${bodyText}`);
  }

  if (!succeeded) {
    throw new Error("All Gemini models temporarily busy. Please try again in a few seconds.");
  }

  const parsedResponse = JSON.parse(bodyText);
  const rawJsonText = parsedResponse.candidates[0].content.parts[0].text;
  const questData = JSON.parse(rawJsonText);

  questData.source = usedModel;
  questData.studentName = studentName;
  questData.subject = subject;
  questData.difficultyRating = difficultyNum;

  return questData;
}

/**
 * PARENT STEP 2: Saves Quest for QuestPlayer.html & returns student URL.
 */
function publishQuestFromWebApp(data) {
  if (!data || !Array.isArray(data.questions) || data.questions.length === 0) {
    throw new Error("Cannot publish an empty quest.");
  }
  assertOwner_(data.parentPin);

  const props = PropertiesService.getScriptProperties();
  const spreadsheetId = props.getProperty("SPREADSHEET_ID") || DEFAULT_SPREADSHEET_ID;
  const courseId = props.getProperty("CLASSROOM_COURSE_ID") || props.getProperty("COURSE_ID") || DEFAULT_COURSE_ID;

  const studentName = (data.studentName && data.studentName.trim()) ? data.studentName.trim() : "Kavya";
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
    isGuest: isGuest,
    subject: data.subject || "Math",
    topic: data.topic || "",
    difficulty: data.difficulty || "medium",
    difficultyRating: data.difficultyRating || 5,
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
      options: q.type === "mcq" ? (q.options || []) : []
    };
  });

  return {
    found: true,
    questId: quest.questId,
    title: quest.title,
    studentName: quest.studentName,
    subject: quest.subject,
    topic: quest.topic,
    difficulty: quest.difficulty,
    story: quest.story,
    questions: safeQuestions
  };
}

/**
 * STUDENT PLAYER ENDPOINT 2: Grades responses, logs & self-cleans property.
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

  let totalScore = 0;
  const maxScore = quest.questions.length * 10;
  let correctCount = 0;
  const summaryLines = [];

  const results = quest.questions.map(function(q, idx) {
    const studentAns = String((studentResponses && studentResponses[idx]) || "").trim();
    const expected = String(q.answer).trim();
    let isCorrect = false;

    if (q.type === "numeric") {
      const numS = parseFloat(studentAns.replace(/[^0-9.-]/g, ""));
      const numE = parseFloat(expected.replace(/[^0-9.-]/g, ""));
      isCorrect = !isNaN(numS) && !isNaN(numE) && Math.abs(numS - numE) < 0.0001;
    } else {
      isCorrect = studentAns.toLowerCase() === expected.toLowerCase();
    }

    if (isCorrect) {
      totalScore += 10;
      correctCount++;
    }

    summaryLines.push(`${isCorrect ? "✅" : "❌"} Q${idx + 1}: ${q.question}\n   Submitted: "${studentAns}" | Expected: "${expected}"`);

    return {
      index: idx,
      question: q.question,
      studentAnswer: studentAns || "(No answer)",
      expectedAnswer: expected,
      isCorrect: isCorrect,
      explanation: q.explanation || ""
    };
  });

  const pctNum = maxScore > 0 ? Math.round((totalScore / maxScore) * 100) : 0;
  const accuracyPct = maxScore > 0 ? ((totalScore / maxScore) * 100).toFixed(1) + "%" : "0%";
  const completedDate = Utilities.formatDate(new Date(), "America/New_York", "yyyy-MM-dd HH:mm");

  if (quest.isGuest) {
    logGuestResult_(spreadsheetId, quest, correctCount, accuracyPct, completedDate, summaryLines.join("\n"));
  } else {
    updateMasterSpreadsheet(spreadsheetId, quest.questId, correctCount, accuracyPct, completedDate);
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
    totalScore: totalScore,
    maxScore: maxScore,
    correctCount: correctCount,
    totalQuestions: quest.questions.length,
    pctNum: pctNum,
    accuracyPct: accuracyPct,
    results: results
  };
}

function logGuestResult_(spreadsheetId, quest, correctCount, pct, date, summaryText) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    let guestSheet = ss.getSheetByName("Guest Tracker");
    if (!guestSheet) {
      guestSheet = ss.insertSheet("Guest Tracker");
      guestSheet.appendRow(["Completed Date", "Guest Name", "Quest Title", "Correct", "Accuracy", "Breakdown"]);
    }
    guestSheet.appendRow([date, quest.studentName, quest.title, correctCount, pct, summaryText]);
  } catch (e) {
    Logger.log("⚠️ Could not log guest result: " + e.message);
  }
}

function util_getNextAssignmentCode_() {
  const props = PropertiesService.getScriptProperties();
  const counter = parseInt(props.getProperty("ASSIGNMENT_CODE_COUNTER") || "0", 10) + 1;
  props.setProperty("ASSIGNMENT_CODE_COUNTER", String(counter));
  const icons = ["🚀", "🎯", "🧩", "⭐", "🔥", "🎨", "🐾", "🧁", "🌟", "🏆", "🎲", "🔍"];
  return { code: "A" + counter, icon: icons[(counter - 1) % icons.length] };
}

function util_getNextGuestCode_() {
  const props = PropertiesService.getScriptProperties();
  const counter = parseInt(props.getProperty("GUEST_CODE_COUNTER") || "0", 10) + 1;
  props.setProperty("GUEST_CODE_COUNTER", String(counter));
  const icons = ["🌟", "🎯", "🧩", "🚀", "🎨", "🐾", "🏆", "🎲"];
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
      `Engine: ${data.source} | Quest: ${url}`
    ]);
  } catch (e) {
    Logger.log("❌ Error appending to Master Spreadsheet: " + e.message);
  }
}

function updateMasterSpreadsheet(spreadsheetId, questId, correctCount, pct, date) {
  try {
    const ss = SpreadsheetApp.openById(spreadsheetId);
    const sheet = ss.getSheetByName("Assignments Tracker");
    if (!sheet) return;

    const data = sheet.getDataRange().getValues();
    for (let i = 1; i < data.length; i++) {
      if (String(data[i][0]) === String(questId)) {
        const totalQuestions = data[i][6];
        sheet.getRange(i + 1, 8).setValue(correctCount);
        sheet.getRange(i + 1, 9).setValue(pct);
        sheet.getRange(i + 1, 10).setValue("Completed");
        sheet.getRange(i + 1, 12).setValue(`Score: ${correctCount}/${totalQuestions} correct (${pct})`);
        break;
      }
    }
  } catch (e) {
    Logger.log("❌ Error updating Master Spreadsheet: " + e.message);
  }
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
