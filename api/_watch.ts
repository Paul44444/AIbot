// Watching a YouTube video together (src/utils/watchAlong.ts): the video's sound is written down live in the
// browser (a transcription session, api/realtime-call.ts?mode=transcribe); these two small, fast tasks do the rest.
//   task "gloss": one subtitle line → the line cleaned up, its pronunciation (pinyin, romaji …) and a translation,
//                 for learning the video's language.
//   task "moment": whether one of the friends would say something now, looking at what was heard lately and a
//                  small picture of the video; only then does a character really speak (much cheaper than letting
//                  every character's model read along).

import type { VercelResponse } from "@vercel/node";

const MODEL = "gpt-5.4-mini";

const GLOSS_PROMPT = `You make subtitles for someone learning the language of a video. You get one line the video just said,
as an automatic transcription heard it, and the lines before it for context.
Return:
- language: the line's language as an ISO 639-1 code (zh, ja, ko, en, de …).
- original: the line in its own language, with obvious mishearings fixed only when the context makes them certain and
  with proper punctuation; Chinese in simplified characters.
- romanization: how to pronounce it, for a learner: Chinese → Hanyu Pinyin with tone marks, one word per group, words
  separated by spaces (e.g. "Jīntiān wǒmen qù Běijīng chī kǎoyā."); Japanese → Hepburn romaji; Korean → Revised
  Romanization; Cyrillic, Greek, Arabic, Hebrew, Thai, Hindi … → a common transliteration; languages written in Latin
  letters → empty string.
- translation: a natural translation into the target language (empty string if the line already is in it).
When the video's language is given, the line is in that language: e.g. for zh, a line that came back looking like
Cantonese (嚟, 嘅, 咗 …) or in traditional characters is a mishearing of Mandarin: give it as Mandarin in simplified characters.`;

const GLOSS_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["language", "original", "romanization", "translation"],
    properties: {
        language: { type: "string" },
        original: { type: "string" },
        romanization: { type: "string" },
        translation: { type: "string" },
    },
};

const MOMENT_PROMPT = `You watch a video together with a user and their AI friends, like friends on a sofa. You get the friends,
what the video said lately (with timestamps; the newest last), maybe a small picture of what is on screen now, and how
long ago a friend last said something about the video.
Decide whether one friend would naturally say something right now: a funny, surprising, impressive, sad or
questionable moment, a punchline, a new scene or topic, something a friend would know or have an opinion about, or a
word or phrase worth pointing out to a language learner. How often to speak depends on what the user chose (below).
Nobody sums up, and nobody repeats a point or joke that was already made: something new on screen or in what was said,
or silence. Pick the friend whose personality fits the moment best
(the one the user talks with, unless another fits clearly better; when comments come often, let the others have their turn
too, as a group of friends would), and say in one short line what they react to and how
(e.g. "laughs about the guy dropping the duck", "explains what 排队 means and why queuing is a sign of a good place").`;

const MOMENT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["comment", "who", "about"],
    properties: {
        comment: { type: "boolean" },
        who: { type: "string" },
        about: { type: "string" },
    },
};

async function ask(instructions: string, input: unknown, name: string, schema: object, maxTokens: number) {
    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: MODEL,
            instructions,
            input,
            reasoning: { effort: "none" },
            max_output_tokens: maxTokens,
            text: { format: { type: "json_schema", name, strict: true, schema } },
            store: false,
        }),
    });
    const data = await response.json() as { output?: { content?: { type?: string; text?: string }[] }[]; error?: unknown };
    if (!response.ok) throw new Error(`${response.status} ${JSON.stringify(data.error).slice(0, 300)}`);
    const out = (data.output ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text).join("");
    return JSON.parse(out) as Record<string, unknown>;
}

const clip = (value: unknown, max: number) => String(value ?? "").slice(0, max).trim();

export async function gloss(body: { text?: unknown; before?: unknown; target?: unknown; language?: unknown }, res: VercelResponse) {
    const text = clip(body.text, 600);
    if (!text) return res.status(400).json({ error: "Nothing to gloss" });
    const before = Array.isArray(body.before) ? body.before.slice(-4).map((line) => clip(line, 300)).filter(Boolean) : [];
    const target = clip(body.target, 30) || "English";
    const language = clip(body.language, 10);
    try {
        const result = await ask(GLOSS_PROMPT, [
            `Target language for the translation: ${target}`,
            language && `The video is in: ${language}`,
            before.length && `Lines before:\n${before.join("\n")}`,
            `Line: ${text}`,
        ].filter(Boolean).join("\n"), "gloss", GLOSS_SCHEMA, 500);
        return res.status(200).json({
            language: clip(result.language, 10),
            original: clip(result.original, 800) || text,
            romanization: clip(result.romanization, 1200),
            translation: clip(result.translation, 1200),
        });
    } catch (error) {
        console.error("Gloss failed:", error);
        return res.status(502).json({ error: "Gloss failed" });
    }
}

type MomentBody = {
    friends?: unknown;
    addressee?: unknown;
    video?: unknown;
    heard?: unknown;
    frame?: unknown;
    sinceLast?: unknown;
    learning?: unknown;
    pace?: unknown;
    said?: unknown;
};

/** How often the user wants the friends to comment. */
const PACES: Record<string, string> = {
    sometimes: "The user wants comments only sometimes: only clearly notable moments.",
    often: "The user wants comments often: any moment that is a bit funny, interesting, surprising or new is enough (about every half minute).",
    very_often: "The user wants comments very often, like chatty friends who talk through the whole video: say yes to almost anything with something to say about it, new on screen or just said (every 10-20 seconds is fine); stay silent only when there is truly nothing new.",
};

export async function watchMoment(body: MomentBody, res: VercelResponse) {
    const friends = Array.isArray(body.friends)
        ? body.friends.slice(0, 6).map((friend) => friend as { id?: unknown; name?: unknown; summary?: unknown })
            .map((friend) => ({ id: clip(friend.id, 20), name: clip(friend.name, 30), summary: clip(friend.summary, 200) }))
        : [];
    const heard = Array.isArray(body.heard) ? body.heard.slice(-30).map((line) => clip(line, 400)).filter(Boolean) : [];
    const frame = typeof body.frame === "string" && body.frame.startsWith("data:image/") && body.frame.length < 400_000 ? body.frame : "";
    // Without words (music, pictures only), what is on screen is enough.
    if (!friends.length || (!heard.length && !frame)) return res.status(200).json({ comment: false });
    const said = Array.isArray(body.said) ? body.said.slice(-8).map((line) => clip(line, 300)).filter(Boolean) : [];
    const pace = PACES[clip(body.pace, 20)] ?? PACES.sometimes;
    const sinceLast = Number(body.sinceLast);
    const text = [
        `Friends:\n${friends.map((friend) => `- ${friend.id}: ${friend.name}, ${friend.summary}`).join("\n")}`,
        `The user talks with: ${clip(body.addressee, 20)}`,
        `Video: ${clip(body.video, 300)}`,
        body.learning ? `The user watches this to learn the video's language.` : "",
        `A friend last said something about the video ${Number.isFinite(sinceLast) ? `${Math.round(sinceLast)} seconds ago` : "not yet"}.`,
        pace,
        said.length ? `The friends said lately (never pick the same point or joke again; only something new, or silence):\n${said.join("\n")}` : "",
        heard.length ? `Heard lately:\n${heard.join("\n")}` : "Nothing was said lately (music or pictures only).",
    ].filter(Boolean).join("\n\n");
    try {
        const result = await ask(MOMENT_PROMPT, [{
            role: "user",
            content: [
                { type: "input_text", text },
                ...(frame ? [{ type: "input_image", image_url: frame, detail: "low" }] : []),
            ],
        }], "moment", MOMENT_SCHEMA, 120);
        const who = friends.find((friend) => friend.id === result.who || friend.name === result.who)?.id;
        return res.status(200).json({ comment: Boolean(result.comment && who), who, about: clip(result.about, 300) });
    } catch (error) {
        console.error("Watch moment failed:", error);
        return res.status(502).json({ error: "Moment failed" });
    }
}
