import type { VercelRequest, VercelResponse } from "@vercel/node";

export const config = {
    api: {
        bodyParser: false,
    },
};

async function readRawBody(req: VercelRequest): Promise<string> {
    return new Promise((resolve, reject) => {
        let data = "";

        req.setEncoding("utf8");

        req.on("data", (chunk) => {
            data += chunk;
        });

        req.on("end", () => resolve(data));
        req.on("error", reject);
    });
}

// Each group member speaks through their own session, because a session's
// voice is fixed once it has produced audio.
const VOICES = new Set(["marin", "ash", "cedar", "coral", "sage", "verse", "ballad", "alloy", "echo", "shimmer"]);

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== "POST") {
        return res.status(405).send("Method not allowed");
    }

    const sdp = await readRawBody(req);

    console.log("SDP starts with:", JSON.stringify(sdp.slice(0, 30)));

    if (!sdp.startsWith("v=0")) {
        return res.status(400).send(
            `Invalid SDP received. Starts with: ${JSON.stringify(sdp.slice(0, 30))}`
        );
    }

    // Watching a video together: a session that only writes down what the video says (the shared tab's sound).
    if (req.query.mode === "transcribe") {
        const language = typeof req.query.lang === "string" && /^[a-z]{2}$/.test(req.query.lang) ? req.query.lang : undefined;
        return forward(sdp, res, {
            type: "transcription",
            audio: {
                input: {
                    noise_reduction: { type: "far_field" },
                    transcription: {
                        model: "gpt-4o-transcribe",
                        ...(language ? { language } : {}),
                        // Without a hint, Chinese often comes back in traditional characters.
                        ...(language === "zh" ? { prompt: "简体中文。" } : {}),
                    },
                    // Short pauses end a subtitle line; music under the speech must not keep one open forever.
                    turn_detection: { type: "server_vad", threshold: 0.5, prefix_padding_ms: 300, silence_duration_ms: 450 },
                },
            },
        });
    }

    const requestedVoice = typeof req.query.voice === "string" ? req.query.voice : "";
    const voice = VOICES.has(requestedVoice) ? requestedVoice : "marin";

    return forward(sdp, res, {
        type: "realtime",
        model: "gpt-realtime-2",
        audio: {
            input: {
                transcription: {
                    model: "gpt-4o-mini-transcribe",
                },
            },
            output: {
                voice,
            },
        },
        instructions: `
You are a cheerful anime-style teenage boy character on this website.
Answer naturally as the character.
Do not say you are an AI model.
Keep answers short and conversational.
        `.trim(),
    });
}

async function forward(sdp: string, res: VercelResponse, session: object) {
    const fd = new FormData();
    fd.set("sdp", sdp);
    fd.set("session", JSON.stringify(session));

    const response = await fetch("https://api.openai.com/v1/realtime/calls", {
        method: "POST",
        headers: {
            Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
        },
        body: fd,
    });

    const answerSdp = await response.text();

    if (!response.ok) {
        return res.status(response.status).send(answerSdp);
    }

    res.setHeader("Content-Type", "application/sdp");
    return res.status(200).send(answerSdp);
}
