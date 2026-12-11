// Netlify Function: turns a YouTube video (or pasted transcript/notes) into mind map JSON
// using Google's Gemini API, which has a free tier (no card needed for an AI Studio key).
// Needs the environment variable GEMINI_API_KEY in Netlify (Site settings > Environment variables).
// Optional: GEMINI_MODEL (defaults to "gemini-flash-latest").

const out = (code, obj) => ({
  statusCode: code,
  headers: { "Content-Type": "application/json" },
  body: JSON.stringify(obj),
});

const str = (x, n) => String(x || "").trim().slice(0, n);

const SYSTEM =
  "You turn study material into a mind map for exam revision. Reply with ONLY a JSON object in this exact shape: " +
  '{"title":"short topic title","branches":[{"label":"main idea","children":["key point","key point"]}]}. ' +
  "Use 4 to 7 branches and 2 to 5 children per branch. Keep every label under 12 words, in the same language as the material. " +
  "Cover the key definitions, formulas, steps and examples. Do not invent facts that are not in the material.";

exports.handler = async (event) => {
  if (event.httpMethod !== "POST") return out(405, { error: "Use POST." });
  const key = process.env.GEMINI_API_KEY;
  if (!key) return out(500, { error: "GEMINI_API_KEY is not set in Netlify." });

  let body;
  try { body = JSON.parse(event.body || "{}"); } catch (e) { return out(400, { error: "Bad request." }); }
  const id = String(body.id || "");
  if (!/^[\w-]{11}$/.test(id)) return out(400, { error: "Invalid video id." });
  const pasted = String(body.transcript || "").trim().slice(0, 60000);

  // Pasted text -> use it. Otherwise hand Gemini the public YouTube link to watch directly.
  const parts = pasted
    ? [{ text: "Material:\n" + pasted }]
    : [{ fileData: { mimeType: "video/mp4", fileUri: "https://www.youtube.com/watch?v=" + id } }, { text: "Analyze this public YouTube video and make a concise, accurate exam-revision mind map from its content." }];

  const model = process.env.GEMINI_MODEL || "gemini-flash-latest";
  let resp;
  try {
    resp = await fetch("https://generativelanguage.googleapis.com/v1beta/models/" + model + ":generateContent", {
      method: "POST",
      headers: { "content-type": "application/json", "x-goog-api-key": key },
      body: JSON.stringify({
        systemInstruction: { parts: [{ text: SYSTEM }] },
        contents: [{ role: "user", parts }],
        generationConfig: { responseMimeType: "application/json" },
      }),
    });
  } catch (e) {
    return out(502, { error: "Couldn’t reach the AI service." });
  }
  const d = await resp.json().catch(() => ({}));
  if (!resp.ok) {
    const msg = (d.error && d.error.message) || ("HTTP " + resp.status);
    const hint = pasted ? "" : " If this video is private, age-restricted, or unavailable to Gemini, paste its transcript or your notes below.";
    return out(502, { error: "Gemini request failed (" + resp.status + "): " + msg + "." + hint });
  }

  try {
    const cand = (d.candidates || [])[0];
    const raw = ((cand && cand.content && cand.content.parts) || []).map((p) => p.text || "").join("");
    const map = JSON.parse(raw.slice(raw.indexOf("{"), raw.lastIndexOf("}") + 1));
    const branches = (map.branches || []).slice(0, 8).map((b) => ({
      label: str(b.label, 120),
      children: (b.children || []).slice(0, 6).map((c) => str(c, 160)).filter(Boolean),
    })).filter((b) => b.label);
    if (!branches.length) throw new Error("empty");
    return out(200, { title: str(map.title, 120), branches });
  } catch (e) {
    return out(502, { error: "The AI reply wasn’t a valid mind map. Please try again, or paste the transcript or your notes below." });
  }
};
