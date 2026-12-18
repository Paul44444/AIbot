import type { VercelRequest, VercelResponse } from "@vercel/node";

// Expressive speech for characters whose replies come as text with stage
// directions such as [laughs] or [whispers]: ElevenLabs v3 performs them.
// GET, so an <audio> element can play the stream while it is still arriving.
// Characters who keep their realtime voice (e.g. Smyth with a text model as his
// brain) are read by OpenAI's speech model in that same voice instead.

/** Voices the site may use; anything else would let others spend the quota on any voice. */
const VOICES = new Set([
    "SOYHLrjzK2X1ezoPC6cr", // Harry: young and fierce (Jinx); the highest of the young premade voices
    "EXAVITQu4vr4xnSDxMaL", // Sarah: young woman, soft and warm (Jenny as a patient)
    "JBFqnCBsd6RMkjVDRZzb", // George: warm, mature British man (Smyth as a patient)
]);
/** OpenAI voices, the same as the characters' realtime voices. */
const OPENAI_VOICES = new Set(["cedar", "marin", "ash"]);
/** When OpenAI can't speak (e.g. no credit left), these ElevenLabs voices stand in for its voices. */
const ELEVEN_FOR: Record<string, string> = {
    cedar: "JBFqnCBsd6RMkjVDRZzb",
    marin: "EXAVITQu4vr4xnSDxMaL",
    ash: "SOYHLrjzK2X1ezoPC6cr",
};
/** How OpenAI's speech model reads; example interviews read the doctor and the patient. */
const OPENAI_STYLES: Record<string, string> = {
    default: "Speak calmly and clearly, like a friendly scientist in a relaxed conversation.",
    doctor: "Speak like a calm, friendly doctor taking a patient's history in a clinic.",
    patient: "Speak like an ordinary patient talking to their doctor: natural, a little unsure, not performed.",
};
// Long, thoughtful replies must be spoken in full; ElevenLabs v3 takes up to 3,000 characters per request.
const MAX_TEXT = 2800;

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== "GET") return res.status(405).send("Method not allowed");
    const text = String(req.query.text ?? "").trim().slice(0, MAX_TEXT);
    const voice = String(req.query.voice ?? "");
    if (!text || !(VOICES.has(voice) || OPENAI_VOICES.has(voice))) return res.status(400).send("Missing text or unknown voice");
    // A listener who goes away should not keep the voice service busy (3 requests at a time for the
    // whole site). Where the platform reports it, the request stops; on Vercel it is not reported,
    // so the client also keeps to one request at a time (see loadPiece in groupConversation.ts).
    const abort = new AbortController();
    res.on("close", () => { if (!res.writableFinished) abort.abort(); });
    let standIn = false;
    const speak = () => OPENAI_VOICES.has(voice) && !standIn
        ? openAiSpeech(text, voice, Number(req.query.speed) || 1, OPENAI_STYLES[String(req.query.role ?? "")] ?? OPENAI_STYLES.default, abort.signal)
        : elevenLabs(text, ELEVEN_FOR[voice] ?? voice, Number(req.query.speed) || 1, abort.signal);
    let upstream: Response | null;
    try {
        upstream = await speak();
        if (OPENAI_VOICES.has(voice) && upstream && !upstream.ok) {
            // OpenAI can't speak right now (no credit left, an outage): ElevenLabs reads instead.
            console.error("OpenAI speech error", upstream.status, (await upstream.text().catch(() => "")).slice(0, 300));
            standIn = true;
            upstream = await speak();
        }
        // Busy: a moment later there is usually room again.
        for (let attempt = 1; upstream?.status === 429 && attempt <= 5; attempt++) {
            await upstream.text().catch(() => "");
            await new Promise((resolve) => setTimeout(resolve, 400 * attempt));
            if (abort.signal.aborted) return;
            upstream = await speak();
        }
    } catch (error) {
        if (abort.signal.aborted) return;
        throw error;
    }
    if (!upstream) return res.status(500).send("Voice service key is not set");
    if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => "");
        console.error("Voice service error", upstream.status, detail.slice(0, 500));
        return res.status(502).send(`Voice service error ${upstream.status}`);
    }

    res.setHeader("Content-Type", "audio/mpeg");
    // The same line at the same speed sounds the same; let the edge answer repeats.
    res.setHeader("Cache-Control", "public, max-age=86400, s-maxage=86400");
    try {
        for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) res.write(Buffer.from(chunk));
    } catch (error) {
        if (!abort.signal.aborted) console.error("Voice stream broke off", error);
    }
    res.end();
}

async function openAiSpeech(text: string, voice: string, speed: number, style: string, signal: AbortSignal) {
    if (!process.env.OPENAI_API_KEY) return null;
    return fetch("https://api.openai.com/v1/audio/speech", {
        method: "POST",
        signal,
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: "gpt-4o-mini-tts",
            voice,
            input: text,
            instructions: style,
            response_format: "mp3",
            speed: Math.min(4, Math.max(0.25, speed)),
        }),
    });
}

async function elevenLabs(text: string, voice: string, requestedSpeed: number, signal: AbortSignal) {
    if (!process.env.ELEVENLABS_API_KEY) return null;
    // ElevenLabs accepts 0.7–1.2; the site's slider goes down to 0.55.
    const speed = Math.min(1.2, Math.max(0.7, requestedSpeed));
    return fetch(`https://api.elevenlabs.io/v1/text-to-speech/${voice}/stream?output_format=mp3_44100_128`, {
        method: "POST",
        signal,
        headers: {
            "xi-api-key": process.env.ELEVENLABS_API_KEY,
            "Content-Type": "application/json",
            Accept: "audio/mpeg",
        },
        body: JSON.stringify({
            text,
            model_id: "eleven_v3",
            // v3 knows 0 (creative), 0.5 (natural) and 1 (robust); lower follows the directions more freely.
            voice_settings: { stability: 0.5, speed },
        }),
    });
}
