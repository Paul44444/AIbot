// The feeling behind a sentence a character says (or how the listener reacts to what the user says),
// for the 3D characters' faces and gestures (src/utils/avatarMood.ts, src/components/avatarAnimator.ts).
// A small fast model; the answer arrives about when the sentence is heard.

import type { VercelResponse } from "@vercel/node";

const MOOD_MODEL = "gpt-5.4-mini";
const EMOTIONS = ["neutral", "warm", "happy", "amused", "playful", "empathetic", "sad", "concerned", "surprised", "curious", "thoughtful", "annoyed", "proud", "shy"];
const GESTURES = ["none", "nod", "shake", "tilt", "shrug", "laugh", "explain", "heart", "wave", "lean_in", "think", "facepalm"];

const PROMPT = `You direct the face and body of an animated 3D character in a conversation, like an actor's director.
You get the character's name and manner, what the user just said, and either the sentence the character is saying now
or (listening) nothing: then show how the character reacts while hearing the user.
Pick the emotion the character shows, its intensity (0.2 subtle … 1 strong; most everyday talk is 0.3–0.6) and at most
one fitting gesture, or "none" (most sentences need none; a gesture every few sentences looks natural, constant gestures
look silly). Guide: greeting → wave; agreeing → nod; disagreeing → shake; not knowing / "who knows" → shrug; laughing
or a joke → laugh; explaining a point → explain; sympathy, gratitude, something heartfelt → heart; listening to
something personal or a problem → lean_in or tilt; working something out → think; exasperation at something silly → facepalm.
Sympathy for someone's trouble is "empathetic" (soft and warm), not "sad".`;

const SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["emotion", "intensity", "gesture"],
    properties: {
        emotion: { type: "string", enum: EMOTIONS },
        intensity: { type: "number" },
        gesture: { type: "string", enum: GESTURES },
    },
};

export async function moodOf(body: { name?: unknown; manner?: unknown; user?: unknown; text?: unknown }, res: VercelResponse) {
    const clip = (value: unknown, max: number) => String(value ?? "").slice(0, max);
    const text = clip(body.text, 600).trim();
    const user = clip(body.user, 600).trim();
    if (!text && !user) return res.status(400).json({ error: "Nothing to read" });
    const input = `Character: ${clip(body.name, 40)} (${clip(body.manner, 160)})\nUser said: ${user || "(nothing yet)"}\n`
        + (text ? `Character says now: ${text}` : "The character is listening to the user.");
    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: MOOD_MODEL,
            instructions: PROMPT,
            input,
            reasoning: { effort: "none" },
            max_output_tokens: 60,
            text: { format: { type: "json_schema", name: "mood", strict: true, schema: SCHEMA } },
            store: false,
        }),
    });
    const data = await response.json() as { output?: { content?: { type?: string; text?: string }[] }[]; error?: unknown };
    if (!response.ok) {
        console.error("Mood error", response.status, JSON.stringify(data.error).slice(0, 300));
        return res.status(502).json({ error: "Mood model failed" });
    }
    const out = (data.output ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text).join("");
    const mood = JSON.parse(out) as { emotion: string; intensity: number; gesture: string };
    return res.status(200).json({
        emotion: EMOTIONS.includes(mood.emotion) ? mood.emotion : "neutral",
        intensity: Math.min(1, Math.max(0, Number(mood.intensity) || 0.4)),
        gesture: GESTURES.includes(mood.gesture) ? mood.gesture : "none",
    });
}
