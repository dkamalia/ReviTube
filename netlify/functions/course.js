// Netlify Function: turn one public YouTube video into a structured multi-lesson course.
const out = (code, obj) => ({
  statusCode: code,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(obj),
});
const clean = (value, max = 500) => String(value || "").trim().slice(0, max);
const parseJson = (value) => {
  const start = value.indexOf("{");
  const end = value.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Gemini returned an invalid course response.");
  return JSON.parse(value.slice(start, end + 1));
};
const seconds = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return out(405, { error: "Use POST." });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return out(500, { error: "GEMINI_API_KEY is not set in Netlify." });

  let body;
  try { body = JSON.parse(event.body || "{}"); }
  catch (error) { return out(400, { error: "Bad request. Please try again." }); }

  const chapter = clean(body.chapter, 120);
  const subject = clean(body.subject, 60);
  const className = clean(body.className, 40);
  const videos = Array.isArray(body.videos) ? body.videos : [];
  if (!chapter) return out(400, { error: "Add a chapter name before building a course." });
  if (videos.length !== 1) {
    return out(400, { error: "Choose exactly one YouTube video. ReviTube will split that video into multiple lessons." });
  }
  const video = { id: clean(videos[0] && videos[0].id, 11), title: clean(videos[0] && videos[0].title, 180) };
  if (!/^[\w-]{11}$/.test(video.id)) return out(400, { error: "The YouTube link is invalid. Add one valid video link." });

  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";
  const prompt = [
    "You are an expert teacher and instructional designer. Watch the supplied single public YouTube video and turn the teaching content in THIS VIDEO into a complete, structured mini-course.",
    'Return ONLY valid JSON in this exact shape: {"title":"course title","overview":"course overview","prerequisites":["prior knowledge"],"learningOutcomes":["measurable outcome"],"modules":[{"title":"module title","description":"what this module teaches","lessons":[{"title":"lesson title","objective":"what the learner will be able to do","keyTopics":["detailed explanation, definition, formula or example"],"startTimeSeconds":0,"endTimeSeconds":300}]}],"finalRevision":{"summary":"course recap","questions":["practice question"]}}.',
    "CRITICAL: There is exactly ONE source video. Split its contents into 4 to 10 distinct, logically ordered lessons based on changes in concept or teaching section. Group related lessons into 2 to 5 modules. Do not create one lesson per video and do not ask for or invent additional videos.",
    "Every lesson must cover a meaningful teachable section of the SAME video. Give each lesson a specific title, a useful learning objective, and 3 to 7 detailed keyTopics. Do not use vague topic-only labels.",
    "Use startTimeSeconds and endTimeSeconds for the approximate location of each lesson in the source video. Use timestamps only when they can be grounded in the video; otherwise use null. Keep lesson ranges in chronological order and avoid overlapping ranges where possible.",
    "Include definitions, formulas and symbol meanings, derivation steps, graph interpretations, worked examples and common misconceptions whenever they are actually taught in the video. Do not invent content.",
    "Include 3 to 6 prerequisites only if genuinely needed, 4 to 8 learning outcomes, and 5 to 8 exam-style revision questions. Keep the level appropriate for " + (className || "the student") + " and subject " + (subject || "the supplied chapter") + ".",
    "Chapter: " + chapter,
    "Video title supplied by the user (use as a clue, not as a substitute for watching): " + (video.title || "Not supplied")
  ].join("\n\n");

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 45000);
    let response;
    try {
      response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": key },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{
              role: "user",
              parts: [
                { fileData: { mimeType: "video/mp4", fileUri: "https://www.youtube.com/watch?v=" + video.id } },
                { text: prompt }
              ]
            }],
            generationConfig: { responseMimeType: "application/json", maxOutputTokens: 8192 }
          })
        }
      );
    } finally {
      clearTimeout(timer);
    }

    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.error && data.error.message || ("Gemini returned HTTP " + response.status + ".");
      return out(response.status === 429 ? 429 : response.status === 503 || response.status === 504 ? 503 : 502, {
        error: message + " (Gemini HTTP " + response.status + ")"
      });
    }

    const raw = ((data.candidates || [])[0]?.content?.parts || []).map((part) => part.text || "").join("");
    if (!raw) throw new Error("Gemini returned an empty course. Try again.");
    const result = parseJson(raw);
    const modules = (Array.isArray(result.modules) ? result.modules : []).slice(0, 6).map((module) => ({
      title: clean(module.title, 180),
      description: clean(module.description, 600),
      lessons: (Array.isArray(module.lessons) ? module.lessons : []).slice(0, 10).map((lesson) => ({
        videoId: video.id,
        title: clean(lesson.title, 180),
        objective: clean(lesson.objective, 500),
        keyTopics: (Array.isArray(lesson.keyTopics) ? lesson.keyTopics : []).slice(0, 8).map((item) => clean(item, 400)).filter(Boolean),
        startTimeSeconds: seconds(lesson.startTimeSeconds),
        endTimeSeconds: seconds(lesson.endTimeSeconds)
      })).filter((lesson) => lesson.title)
    })).filter((module) => module.title && module.lessons.length);

    const lessonCount = modules.reduce((sum, module) => sum + module.lessons.length, 0);
    if (lessonCount < 2) throw new Error("Gemini couldn't split this video into multiple lessons. Try a longer video with several distinct topics.");
    const course = {
      title: clean(result.title, 180) || chapter,
      overview: clean(result.overview, 1200),
      prerequisites: (Array.isArray(result.prerequisites) ? result.prerequisites : []).slice(0, 8).map((item) => clean(item, 300)).filter(Boolean),
      learningOutcomes: (Array.isArray(result.learningOutcomes) ? result.learningOutcomes : []).slice(0, 10).map((item) => clean(item, 300)).filter(Boolean),
      modules,
      finalRevision: {
        summary: clean(result.finalRevision && result.finalRevision.summary, 1200),
        questions: (Array.isArray(result.finalRevision && result.finalRevision.questions) ? result.finalRevision.questions : []).slice(0, 10).map((item) => clean(item, 400)).filter(Boolean)
      }
    };
    return out(200, { course, videos: [{ id: video.id, title: video.title }] });
  } catch (error) {
    const message = error.name === "AbortError"
      ? "Gemini took too long to analyse this video. Try again later."
      : (error.message || "Course generation failed.");
    return out(502, { error: message });
  }
};
