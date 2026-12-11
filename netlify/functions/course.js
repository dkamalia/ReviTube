// ReviTube: turn one YouTube video into a structured multi-lesson course.
// Required Netlify env vars: SUPADATA_API_KEY and GROQ_API_KEY.
const out = (code, obj) => ({
  statusCode: code,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(obj),
});
const clean = (value, max = 500) => String(value || "").trim().slice(0, max);
const seconds = (value) => {
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : null;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
function stamp(ms) {
  const total = Math.max(0, Math.floor(Number(ms || 0) / 1000));
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const sec = total % 60;
  return [h, m, sec].map((n) => String(n).padStart(2, "0")).join(":");
}
function transcriptText(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content.map((part) => {
    const text = String(part && part.text || "").trim();
    if (!text) return "";
    return "[" + stamp(part.offset) + "] " + text;
  }).filter(Boolean).join("\\n");
}
function fitTranscript(text, maxChars = 10000) {
  const value = String(text || "").trim();
  if (value.length <= maxChars) return value;
  // Sample the beginning, middle, and ending so long videos remain represented.
  const part = Math.floor(maxChars / 3);
  const middle = Math.max(0, Math.floor(value.length / 2) - Math.floor(part / 2));
  const end = Math.max(0, value.length - part);
  return value.slice(0, part) + "\n\n[... middle of transcript ...]\n\n" +
    value.slice(middle, middle + part) + "\n\n[... ending of transcript ...]\n\n" +
    value.slice(end);
}


async function fetchTranscript(videoId) {
  const apiKey = process.env.SUPADATA_API_KEY;
  if (!apiKey) throw new Error("SUPADATA_API_KEY is not configured in Netlify.");
  const videoUrl = "https://www.youtube.com/watch?v=" + videoId;
  const response = await fetch("https://api.supadata.ai/v1/transcript?url=" + encodeURIComponent(videoUrl) + "&mode=auto&text=false", {
    headers: { "x-api-key": apiKey }
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 202 && data.jobId) {
    for (let i = 0; i < 8; i++) {
      await sleep(1500);
      const job = await fetch("https://api.supadata.ai/v1/transcript/" + encodeURIComponent(data.jobId), {
        headers: { "x-api-key": apiKey }
      });
      const jobData = await job.json().catch(() => ({}));
      if (jobData.status === "completed") {
        const text = transcriptText(jobData.content);
        if (text.trim()) return text;
        throw new Error("No speech could be detected in this video.");
      }
      if (jobData.status === "failed") throw new Error(jobData.error || "Automatic audio transcription failed.");
    }
    throw new Error("This video needs extra time for automatic transcription. Please try again in a minute.");
  }
  if (!response.ok) throw new Error(data.message || data.error || ("Transcript service returned HTTP " + response.status + "."));
  const text = transcriptText(data.content);
  if (!text.trim()) throw new Error("No transcript or spoken audio could be extracted from this video.");
  return text;
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return out(405, { error: "Use POST." });
  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) return out(500, { error: "GROQ_API_KEY is not set in Netlify." });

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

  const prompt = [
    "You are an expert teacher and instructional designer. Turn the supplied transcript from THIS ONE VIDEO into a complete, structured mini-course.",
    'Return ONLY valid JSON in this exact shape: {"title":"course title","overview":"course overview","prerequisites":["prior knowledge"],"learningOutcomes":["measurable outcome"],"modules":[{"title":"module title","description":"what this module teaches","lessons":[{"title":"lesson title","objective":"what the learner will be able to do","keyTopics":["detailed explanation, definition, formula or example"],"startTimeSeconds":0,"endTimeSeconds":300}]}],"finalRevision":{"summary":"course recap","questions":["practice question"]}}.',
    "There is exactly ONE source video. Split it into 4 to 8 distinct, logically ordered lessons based on changes in concept or teaching section. Group related lessons into 2 to 4 modules. Each lesson must correspond to a playable time range in the original video.",
    "Every lesson must cover a meaningful teachable section of the SAME video. Give each lesson a specific title, a concise learning objective, and 2 to 4 useful keyTopics. Do not use vague topic-only labels. Keep the JSON concise and complete.",
    "The transcript includes source timestamps in [HH:MM:SS] format. Use these timestamps to divide the video into lesson sections. Set each startTimeSeconds to the nearest relevant timestamp at the beginning of that lesson and endTimeSeconds to the timestamp where the next lesson begins. Convert HH:MM:SS to seconds. Keep ranges chronological and non-overlapping. Never invent a timestamp that is not supported by the transcript. If timestamps are genuinely absent, use null.",
    "Include definitions, formulas and symbol meanings, derivation steps, graph interpretations, worked examples and common misconceptions whenever taught. Do not invent content.",
    "Include up to 4 prerequisites only if genuinely needed, 4 to 6 learning outcomes, and 4 to 5 exam-style revision questions. Keep the level appropriate for " + (className || "the student") + " and subject " + (subject || "the supplied chapter") + ".",
    "Chapter: " + chapter,
    "Video title: " + (video.title || "Not supplied")
  ].join("\n\n");

  try {
    const transcript = await fetchTranscript(video.id);
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "Authorization": "Bearer " + groqKey },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
        messages: [
          { role: "system", content: "You are a precise curriculum designer. Return only valid JSON matching the requested schema. Ground every lesson in the provided transcript." },
          { role: "user", content: prompt + "\n\nVIDEO TRANSCRIPT:\n" + fitTranscript(transcript, 5000) }
        ],
        response_format: { type: "json_object" },
        max_completion_tokens: 5000
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.error && data.error.message || ("Groq returned HTTP " + response.status + ".");
      const detail = data.error && data.error.failed_generation;
      return out(response.status === 429 ? 429 : 502, { error: detail ? message + " (" + detail + ")" : message });
    }
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!raw) throw new Error("Groq returned an empty course. Try again with a shorter video.");
    const result = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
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
    if (lessonCount < 2) throw new Error("The AI couldn't split this video into multiple lessons. Try a longer video with several distinct topics.");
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
    return out(502, { error: error.message || "Course generation failed." });
  }
};
