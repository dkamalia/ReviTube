// Netlify Function: analyse public YouTube videos and build an ordered course curriculum.
const out = (code, obj) => ({
  statusCode: code,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(obj),
});
const clean = (value, max = 500) => String(value || "").trim().slice(0, max);
const parseJson = (text) => {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) throw new Error("Gemini returned an invalid course response.");
  return JSON.parse(text.slice(start, end + 1));
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function generate(model, parts, maxOutputTokens, timeoutMs = 26000) {
  let lastError = "Gemini did not return a response.";
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    const started = Date.now();
    try {
      const response = await fetch(
        "https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent",
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-goog-api-key": process.env.GEMINI_API_KEY },
          signal: controller.signal,
          body: JSON.stringify({
            contents: [{ role: "user", parts }],
            generationConfig: { responseMimeType: "application/json", maxOutputTokens },
          }),
        }
      );
      const data = await response.json().catch(() => ({}));
      if (response.ok) {
        const raw = ((data.candidates || [])[0]?.content?.parts || []).map((part) => part.text || "").join("");
        if (!raw) throw new Error("Gemini returned an empty response. Try again.");
        return parseJson(raw);
      }
      lastError = (data.error && data.error.message) || ("Gemini returned HTTP " + response.status + ".");
      if (![429, 500, 502, 503, 504].includes(response.status)) {
        const error = new Error(lastError);
        error.status = response.status;
        throw error;
      }
      if (attempt === 0 && Date.now() - started < 4000) {
        await sleep(900);
        continue;
      }
      const error = new Error(lastError);
      error.status = response.status;
      throw error;
    } catch (error) {
      if (error.name === "AbortError") {
        lastError = "Gemini took too long to analyse a video. Try fewer or shorter videos.";
      } else if (error.status) {
        throw error;
      } else {
        lastError = error.message || lastError;
      }
      if (attempt === 0 && error.name !== "AbortError") {
        await sleep(700);
        continue;
      }
      throw new Error(lastError);
    } finally {
      clearTimeout(timer);
    }
  }
  throw new Error(lastError);
}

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
  const inputVideos = Array.isArray(body.videos) ? body.videos : [];
  const videos = inputVideos.slice(0, 5).map((video) => ({
    id: clean(video && video.id, 11),
    title: clean(video && video.title, 180),
  }));

  if (!chapter) return out(400, { error: "Add a chapter name before building a course." });
  if (!videos.length) return out(400, { error: "Add at least one YouTube video first." });
  if (inputVideos.length > 5) return out(400, { error: "For a reliable detailed course, add up to 5 videos per chapter. Split a larger playlist into multiple chapters." });
  if (videos.some((video) => !/^[\w-]{11}$/.test(video.id))) {
    return out(400, { error: "One of the YouTube links is invalid. Remove it and add a valid video link." });
  }

  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";
  try {
    // Google supports one YouTube URL per GenerateContent request. Analyse each
    // video separately, then build the curriculum from those grounded analyses.
    const analyses = await Promise.all(videos.map(async (video, index) => {
      const prompt = [
        "You are analysing one lesson for a school course. Watch the supplied public YouTube video and extract only information actually taught in it.",
        'Return JSON only: {"title":"accurate lesson title","summary":"detailed 2-4 sentence summary","topics":["specific concept with a short explanation"],"prerequisites":["knowledge needed before this lesson"]}.',
        "Include 5-10 specific topics when supported. Do not guess from the URL or title. If the video cannot be understood, say so clearly in the summary.",
        "Chapter: " + chapter + ". Subject: " + subject + ". Class: " + className + ". Video number: " + (index + 1) + ". Existing title: " + video.title
      ].join("\n");
      const result = await generate(model, [
        { fileData: { mimeType: "video/mp4", fileUri: "https://www.youtube.com/watch?v=" + video.id } },
        { text: prompt }
      ], 1800, 26000);
      return {
        id: video.id,
        title: clean(result.title, 180) || video.title || ("Lesson " + (index + 1)),
        summary: clean(result.summary, 1400),
        topics: (Array.isArray(result.topics) ? result.topics : []).slice(0, 12).map((item) => clean(item, 320)).filter(Boolean),
        prerequisites: (Array.isArray(result.prerequisites) ? result.prerequisites : []).slice(0, 6).map((item) => clean(item, 240)).filter(Boolean)
      };
    }));

    if (analyses.some((item) => !item.summary || !item.topics.length)) {
      throw new Error("Gemini could not extract enough teaching content from one of the videos. Check that the videos are public and try again.");
    }

    const coursePrompt = [
      "You are an expert instructional designer. Build a coherent, student-friendly course curriculum from the analysed video lessons below.",
      'Return ONLY JSON: {"title":"course title","overview":"course overview","prerequisites":["prior knowledge"],"learningOutcomes":["measurable outcome"],"modules":[{"title":"module title","description":"what this module teaches","lessons":[{"videoIndex":0,"title":"lesson title","objective":"what the learner will be able to do","keyTopics":["explained topic"]}]}],"finalRevision":{"summary":"course recap","questions":["practice question"]}}.',
      "Organise lessons in the best learning order, grouping related videos into 2-6 modules when appropriate. Each supplied video must appear exactly once, using its zero-based videoIndex. Do not invent videos or video indexes.",
      "Each lesson needs a clear objective and 3-7 useful keyTopics based on its analysis. Include 3-6 prerequisites only if genuinely needed, 4-8 learning outcomes, and 5-8 exam-style revision questions.",
      "Do not add unsupported subject facts. Keep the course appropriate for " + (className || "the student's") + " level and subject " + (subject || "provided") + ".",
      "Chapter: " + chapter,
      "Analysed videos (videoIndex is their position in the supplied list):",
      JSON.stringify(analyses)
    ].join("\n\n");

    const courseData = await generate(model, [{ text: coursePrompt }], 6000, 18000);
    const seen = new Set();
    const modules = (Array.isArray(courseData.modules) ? courseData.modules : []).slice(0, 8).map((module) => {
      const lessons = (Array.isArray(module.lessons) ? module.lessons : []).map((lesson) => {
        const index = Number(lesson.videoIndex);
        if (!Number.isInteger(index) || index < 0 || index >= videos.length || seen.has(index)) return null;
        seen.add(index);
        return {
          videoId: videos[index].id,
          title: clean(lesson.title, 180) || analyses[index].title,
          objective: clean(lesson.objective, 500),
          keyTopics: (Array.isArray(lesson.keyTopics) ? lesson.keyTopics : []).slice(0, 8).map((item) => clean(item, 320)).filter(Boolean)
        };
      }).filter(Boolean);
      return { title: clean(module.title, 180), description: clean(module.description, 600), lessons };
    }).filter((module) => module.title && module.lessons.length);

    videos.forEach((video, index) => {
      if (!seen.has(index)) {
        if (!modules.length) modules.push({ title: "Course lessons", description: "Lessons from the videos you supplied.", lessons: [] });
        modules[modules.length - 1].lessons.push({
          videoId: video.id, title: analyses[index].title,
          objective: analyses[index].summary, keyTopics: analyses[index].topics.slice(0, 7)
        });
      }
    });
    if (!modules.length) throw new Error("Gemini couldn't organise these videos into a course. Please try again.");

    const course = {
      title: clean(courseData.title, 180) || chapter,
      overview: clean(courseData.overview, 1200),
      prerequisites: (Array.isArray(courseData.prerequisites) ? courseData.prerequisites : []).slice(0, 8).map((item) => clean(item, 300)).filter(Boolean),
      learningOutcomes: (Array.isArray(courseData.learningOutcomes) ? courseData.learningOutcomes : []).slice(0, 10).map((item) => clean(item, 300)).filter(Boolean),
      modules,
      finalRevision: {
        summary: clean(courseData.finalRevision && courseData.finalRevision.summary, 1200),
        questions: (Array.isArray(courseData.finalRevision && courseData.finalRevision.questions) ? courseData.finalRevision.questions : []).slice(0, 10).map((item) => clean(item, 400)).filter(Boolean)
      }
    };
    return out(200, { course, videos: analyses.map(({ id, title }) => ({ id, title })) });
  } catch (error) {
    const status = error.status || 0;
    const suffix = status ? " (Gemini HTTP " + status + ")" : "";
    const message = error.message || "Course generation failed.";
    return out(status === 429 ? 429 : status === 503 || status === 504 ? 503 : 502, {
      error: message + suffix
    });
  }
};
