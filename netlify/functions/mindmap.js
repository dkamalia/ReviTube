// ReviTube mind maps: Supadata fetches captions or generates a transcript with AI;
// Groq turns that transcript into a detailed revision mind map.
// Required Netlify env vars: SUPADATA_API_KEY and GROQ_API_KEY.
const out = (code, obj) => ({
  statusCode: code,
  headers: { "Content-Type": "application/json", "Cache-Control": "no-store" },
  body: JSON.stringify(obj),
});
const str = (x, n = 500) => String(x || "").trim().slice(0, n);
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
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


async function fetchTranscript(videoId, pasted) {
  if (pasted) return { text: pasted, source: "pasted" };
  const apiKey = process.env.SUPADATA_API_KEY;
  if (!apiKey) throw new Error("SUPADATA_API_KEY is not configured in Netlify.");
  const videoUrl = "https://www.youtube.com/watch?v=" + videoId;
  const response = await fetch("https://api.supadata.ai/v1/transcript?url=" + encodeURIComponent(videoUrl) + "&mode=auto&text=true", {
    headers: { "x-api-key": apiKey }
  });
  const data = await response.json().catch(() => ({}));
  if (response.status === 202 && data.jobId) {
    // Supadata processes longer AI-generated transcripts asynchronously.
    for (let i = 0; i < 8; i++) {
      await sleep(1500);
      const job = await fetch("https://api.supadata.ai/v1/transcript/" + encodeURIComponent(data.jobId), {
        headers: { "x-api-key": apiKey }
      });
      const jobData = await job.json().catch(() => ({}));
      if (jobData.status === "completed") {
        const text = typeof jobData.content === "string" ? jobData.content : "";
        if (text.trim()) return { text, source: "supadata-ai" };
        throw new Error("No speech could be detected in this video.");
      }
      if (jobData.status === "failed") throw new Error(jobData.error || "Automatic audio transcription failed.");
    }
    throw new Error("This video needs extra time for automatic transcription. Please try again in a minute.");
  }
  if (!response.ok) throw new Error(data.message || data.error || ("Transcript service returned HTTP " + response.status + "."));
  const text = typeof data.content === "string"
    ? data.content
    : Array.isArray(data.content) ? data.content.map((part) => part.text || "").join(" ") : "";
  if (!text.trim()) throw new Error("No transcript or spoken audio could be extracted from this video.");
  return { text, source: "supadata" };
}

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return out(405, { error: "Use POST." });
  const groqKey = process.env.GROQ_API_KEY;
  if (!groqKey) return out(500, { error: "GROQ_API_KEY is not set in Netlify." });
  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return out(400, { error: "Bad request." }); }
  const id = String(body.id || "");
  if (!/^[\w-]{11}$/.test(id)) return out(400, { error: "Invalid YouTube video ID." });
  const pasted = String(body.transcript || "").trim().slice(0, 60000);

  const system = "You are an expert teacher creating detailed, exam-ready mind maps from study material. Reply with ONLY a JSON object in this exact shape: " +
    '{"title":"short topic title","branches":[{"label":"main concept","children":["detailed explanation with meaning, context and relevant facts"]}]}. ' +
    "Create 6 to 9 meaningful main branches, with 4 to 7 detailed child points under each branch when the source supports them. " +
    "Do NOT output bare topic names or keywords. Every child must be a useful mini-note: usually 1 to 3 complete sentences explaining the concept, definition, reasoning, steps, or example. " +
    "Include definitions, quantities and SI units, formulas, symbol meanings, sign conventions, derivations, graph interpretations, solved-example reasoning, and exam-relevant distinctions whenever present. " +
    "Keep each child point concise but detailed (about 20 to 45 words where the source allows). ALWAYS write the title, branch labels, and every child point in clear, natural ENGLISH, even if the transcript is in Hindi or another language. Translate the meaning accurately into English; do not answer in the transcript's original language. Do not invent facts or repeat points.";

  try {
    const transcript = await fetchTranscript(id, pasted);
    const response = await fetch("https://api.groq.com/openai/v1/chat/completions", {
      method: "POST",
      headers: { "content-type": "application/json", "Authorization": "Bearer " + groqKey },
      body: JSON.stringify({
        model: process.env.GROQ_MODEL || "openai/gpt-oss-120b",
        messages: [
          { role: "system", content: system },
          { role: "user", content: "Create a detailed study mind map from this video transcript. Preserve important details and do not invent content.\n\n" + fitTranscript(transcript.text, 10000) }
        ],
        response_format: { type: "json_object" },
        max_completion_tokens: 3000
      })
    });
    const data = await response.json().catch(() => ({}));
    if (!response.ok) {
      const message = data.error && data.error.message || ("Groq returned HTTP " + response.status + ".");
      return out(response.status === 429 ? 429 : 502, { error: message });
    }
    const raw = data.choices && data.choices[0] && data.choices[0].message && data.choices[0].message.content;
    if (!raw) throw new Error("Groq returned an empty mind map.");
    const map = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    const branches = (map.branches || []).slice(0, 9).map((b) => ({
      label: str(b.label, 120),
      children: (b.children || []).slice(0, 7).map((c) => str(c, 700)).filter(Boolean),
    })).filter((b) => b.label);
    if (!branches.length) throw new Error("The AI reply did not contain any mind map branches.");
    return out(200, { title: str(map.title, 120), branches });
  } catch (e) {
    return out(502, { error: e.message || "Mind map generation failed." });
  }
};
