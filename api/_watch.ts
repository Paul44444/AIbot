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
Lines marked "(on screen)" describe what a video model saw in the last seconds (movement, effects, cuts); they count
as much as what was said.
Decide whether one friend would naturally say something right now: a funny, surprising, impressive, sad or
questionable moment, a punchline, a new scene or topic, something a friend would know or have an opinion about, or a
word or phrase worth pointing out to a language learner. How often to speak depends on what the user chose (below).
Nobody sums up, and nobody repeats a point or joke that was already made: something new on screen or in what was said,
or silence. Lines marked "(commented on already)" came before the last comment: react only to the lines after them (or
to something clearly new on screen), never to the same quote or moment again, and never to a moment listed under
"Commented on already" in other words. Pick the friend whose personality fits the moment best
(the one the user talks with, unless another fits clearly better; when comments come often, let the others have their turn
too, as a group of friends would), and say in one short line what they react to and how
(e.g. "laughs about the guy dropping the duck", "explains what 排队 means and why queuing is a sign of a good place").
Also pick how big the reaction is, the way people react while watching together. Vary it: roughly a third "sound",
a third "short", a third "full"; a moment that speaks for itself (a fall, a cringe line, a flex, a jump scare) gets
"sound", a real take or something worth explaining gets "full":
- "sound": only a sound or one or two words ("Pff.", "Oh.", "Ha!", "Nope.", "Ugh."), for a moment that speaks for itself
  (something cringe, sudden, funny, stupid, impressive);
- "short": a few words or one short sentence (a quick jab, a verdict, "that's fake");
- "full": one or two sentences with a clear opinion or a point (something worth saying, a take, a fact, a link to the friend's own life).`;

const MOMENT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["comment", "who", "about", "size"],
    properties: {
        comment: { type: "boolean" },
        who: { type: "string" },
        about: { type: "string" },
        size: { type: "string", enum: ["sound", "short", "full"] },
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
    commented?: unknown;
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
    const commented = Array.isArray(body.commented) ? body.commented.slice(-6).map((line) => clip(line, 300)).filter(Boolean) : [];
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
        commented.length ? `Commented on already (the moments friends reacted to; none of these again):\n${commented.map((line) => `- ${line}`).join("\n")}` : "",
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
        const size = ["sound", "short", "full"].includes(result.size) ? result.size : "short";
        return res.status(200).json({ comment: Boolean(result.comment && who), who, about: clip(result.about, 300), size });
    } catch (error) {
        console.error("Watch moment failed:", error);
        return res.status(502).json({ error: "Moment failed" });
    }
}

// task "see": a few seconds of the video itself, picture and sound, as a short clip recorded in the browser from
// the shared tab. A video model (Gemini) watches it as a whole, frames in order, so it sees movement and sudden
// things (an effect, a cut, a fall), not single stills. A clip with something sudden comes with more frames per
// second. What it saw becomes a line the friends know, like what the video said.

const SEE_MODEL = "gemini-3.5-flash-lite";
const MAX_CLIP_BASE64 = 3_000_000;

const SEE_PROMPT = `You watch a YouTube video together with a user and their AI friends, a few seconds at a time, and tell
the friends what happens on screen, as a friend sitting next to them would notice it. You get the newest clip (picture
and sound) and what you said about the clips before.
- what: what happens in this clip, concretely and briefly (one or two short sentences): actions, movement, who or what
  is shown, a cut to a new scene, text or numbers on screen, special effects, anything sudden (say when in the clip,
  e.g. "at 3s"). Don't repeat what you already said about earlier clips; when nothing changed, say so in a few words.
- sound: music, noises or effects worth knowing (a crash, a laugh track, a sudden silence), in a few words; empty if
  nothing besides speech. Speech itself is written down elsewhere: don't transcribe it. Voices of the friends
  commenting over the video may be heard: ignore them.
- notable: true only when something in this clip is worth a reaction: surprising, funny, impressive, shocking,
  beautiful, a special effect, a twist, a big moment.`;

const SEE_SCHEMA = {
    type: "OBJECT",
    required: ["what", "sound", "notable"],
    properties: {
        what: { type: "STRING" },
        sound: { type: "STRING" },
        notable: { type: "BOOLEAN" },
    },
};

type SeeBody = { clip?: unknown; mime?: unknown; fps?: unknown; video?: unknown; from?: unknown; to?: unknown; seen?: unknown; heard?: unknown; sudden?: unknown };

async function gemini(parts: object[], generationConfig: object, system = SEE_PROMPT, model = SEE_MODEL) {
    const response = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": process.env.GEMINI_API_KEY ?? "", "Content-Type": "application/json" },
        body: JSON.stringify({
            systemInstruction: { parts: [{ text: system }] },
            contents: [{ role: "user", parts }],
            generationConfig,
        }),
    });
    const data = await response.json().catch(() => ({})) as {
        candidates?: { content?: { parts?: { text?: string; thought?: boolean }[] } }[];
        usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
        error?: { message?: string };
    };
    if (!response.ok) throw new Error(`${response.status} ${data.error?.message ?? ""}`.slice(0, 500));
    const text = (data.candidates?.[0]?.content?.parts ?? []).filter((part) => !part.thought).map((part) => part.text ?? "").join("");
    return { result: JSON.parse(text) as Record<string, unknown>, usage: data.usageMetadata };
}

export async function watchSee(body: SeeBody, res: VercelResponse) {
    if (!process.env.GEMINI_API_KEY) return res.status(200).json({ unavailable: true });
    const clipData = typeof body.clip === "string" && body.clip.length < MAX_CLIP_BASE64 && /^[A-Za-z0-9+/=]+$/.test(body.clip) ? body.clip : "";
    if (!clipData) return res.status(400).json({ error: "No clip" });
    const mime = clip(body.mime, 60).split(";")[0] === "video/mp4" ? "video/mp4" : "video/webm";
    const fps = Math.min(12, Math.max(0.5, Number(body.fps) || 2));
    const from = Number(body.from) || 0;
    const to = Number(body.to) || from;
    const seen = Array.isArray(body.seen) ? body.seen.slice(-4).map((line) => clip(line, 400)).filter(Boolean) : [];
    const heard = Array.isArray(body.heard) ? body.heard.slice(-6).map((line) => clip(line, 300)).filter(Boolean) : [];
    const sudden = Array.isArray(body.sudden) ? body.sudden.slice(0, 8).map(Number).filter(Number.isFinite) : [];
    const text = [
        `Video: ${clip(body.video, 300)}`,
        `This clip: ${formatTime(from)} to ${formatTime(to)} of the video.`,
        sudden.length ? `A simple detector noticed a sudden change at ${sudden.map((at) => `${at.toFixed(1)}s`).join(", ")} into the clip, in the picture or only in the sound (it can't tell which): look and listen closely there, and describe only what is really there.` : "",
        seen.length ? `What you said about the clips before (the newest last):\n${seen.join("\n")}` : "",
        heard.length ? `What the video said lately:\n${heard.join("\n")}` : "",
    ].filter(Boolean).join("\n\n");
    const parts = [
        { inline_data: { mime_type: mime, data: clipData }, video_metadata: { fps } },
        { text },
    ];
    const config = {
        responseMimeType: "application/json",
        responseSchema: SEE_SCHEMA,
        maxOutputTokens: 400,
        mediaResolution: "MEDIA_RESOLUTION_LOW",
        thinkingConfig: { thinkingLevel: "minimal" },
    };
    try {
        let answer;
        try {
            answer = await gemini(parts, config);
        } catch (error) {
            // A setting this model doesn't take: once more with only the essentials.
            if (!/^400 /.test(String((error as Error).message))) throw error;
            console.warn("Gemini refused a setting, retrying plainly:", (error as Error).message);
            answer = await gemini(parts, { responseMimeType: "application/json", responseSchema: SEE_SCHEMA, maxOutputTokens: 400 });
        }
        const { result, usage } = answer;
        return res.status(200).json({
            what: clip(result.what, 600),
            sound: clip(result.sound, 200),
            notable: Boolean(result.notable),
            tokens: (usage?.promptTokenCount ?? 0) + (usage?.candidatesTokenCount ?? 0),
        });
    } catch (error) {
        console.error("Watch see failed:", error);
        return res.status(502).json({ error: String((error as Error).message ?? error).slice(0, 300) });
    }
}

function formatTime(seconds: number) {
    const total = Math.max(0, Math.floor(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

// Subtitles made ahead: Gemini listens to a stretch of a public YouTube video straight from its link (no need to play
// it) and writes down what is said, with times, pronunciation and a translation, for someone learning the language.
// flash-lite is several times faster but its times drift by many seconds; flash gets them right (made ahead, it can take its time).
const SUBTITLE_MODEL = process.env.SUBTITLE_MODEL || "gemini-3.5-flash";
/** Asked when the subtitle model is overloaded: similar timing. (flash-lite is left out: it repeats lines.) */
const SUBTITLE_FALLBACKS = ["gemini-3.8-flash"];
const SUBTITLE_PROMPT = `You make subtitles for someone learning the language of a video. Write down everything that is
said in the given stretch of the video, word for word in the language it is spoken in (Chinese in simplified
characters, with proper punctuation), split into short subtitle lines the way subtitles are (one sentence or clause,
at most about 20 Chinese characters or 12 words). For each line give:
- start and end: when it is said, in seconds from the beginning of the whole video (not of the stretch), as exactly
  as you can hear it;
- text: the line as said;
- romanization: how to pronounce it, for a learner: Chinese in Hanyu Pinyin with tone marks, one word per group
  (e.g. "wǒmen qù chīfàn ba"); Japanese in Hepburn romaji; Korean in Revised Romanization; other languages empty;
- translation: a natural translation into the target language (empty if the line already is in it).
Only speech (and sung lyrics); no descriptions of sounds or music. No speech at all: no lines.`;
const SUBTITLE_SCHEMA = {
    type: "OBJECT",
    properties: {
        lines: {
            type: "ARRAY",
            items: {
                type: "OBJECT",
                properties: {
                    start: { type: "NUMBER" },
                    end: { type: "NUMBER" },
                    text: { type: "STRING" },
                    romanization: { type: "STRING" },
                    translation: { type: "STRING" },
                },
                required: ["start", "end", "text", "romanization", "translation"],
            },
        },
    },
    required: ["lines"],
};

export type PreparedLine = { start: number; end: number; text: string; romanization: string; translation: string };

/** The subtitles of one stretch (at most ten minutes) of a public YouTube video. */
export async function prepareSubtitles(id: string, from: number, to: number, language: string, target: string, model = SUBTITLE_MODEL) {
    if (!process.env.GEMINI_API_KEY) return { unavailable: true as const };
    const parts = [
        { file_data: { file_uri: `https://www.youtube.com/watch?v=${id}` }, video_metadata: { start_offset: `${Math.floor(from)}s`, end_offset: `${Math.ceil(to)}s`, fps: 0.2 } },
        {
            text: [
                `The stretch: from ${formatTime(from)} (${Math.floor(from)} s) to ${formatTime(to)} (${Math.ceil(to)} s) of the video.`,
                language ? `The video is in: ${language}` : "",
                `Target language for the translation: ${target}`,
            ].filter(Boolean).join("\n"),
        },
    ];
    const config = {
        responseMimeType: "application/json",
        responseSchema: SUBTITLE_SCHEMA,
        maxOutputTokens: 30000,
        mediaResolution: "MEDIA_RESOLUTION_LOW",
        thinkingConfig: { thinkingLevel: "minimal" },
    };
    const once = async (use: string) => {
        try {
            return await gemini(parts, config, SUBTITLE_PROMPT, use);
        } catch (error) {
            if (!/^400 /.test(String((error as Error).message))) throw error;
            console.warn("Gemini refused a subtitle setting, retrying plainly:", (error as Error).message);
            const plain = [{ file_data: parts[0].file_data, video_metadata: { start_offset: `${Math.floor(from)}s`, end_offset: `${Math.ceil(to)}s` } }, parts[1]];
            return await gemini(plain, { responseMimeType: "application/json", responseSchema: SUBTITLE_SCHEMA, maxOutputTokens: 30000 }, SUBTITLE_PROMPT, use);
        }
    };
    // When a model is overloaded (503, 429, 500), the next one is asked; also when its answer mostly repeats itself.
    const models = [model, ...SUBTITLE_FALLBACKS.filter((other) => other !== model)];
    let best: ReturnType<typeof subtitleLines> | null = null;
    let tokens = 0;
    for (let index = 0; index < models.length; index++) {
        let answer;
        try {
            answer = await once(models[index]);
        } catch (error) {
            // Overloaded, or this model's daily limit used up: the next model has its own.
            const busy = /^(429|500|503) /.test(String((error as Error).message));
            if (!busy || index === models.length - 1) {
                if (best) break;
                throw error;
            }
            console.warn(`Subtitles: ${models[index]} busy, asking ${models[index + 1]}:`, (error as Error).message.slice(0, 120));
            continue;
        }
        tokens += (answer.usage?.promptTokenCount ?? 0) + (answer.usage?.candidatesTokenCount ?? 0);
        const result = subtitleLines(answer.result.lines, from, to);
        if (!best || result.lines.length > best.lines.length) best = result;
        if (!result.repeated) break;
        console.warn(`Subtitles ${id} ${from}-${to}: ${models[index]} repeated itself (${result.raw} lines, ${result.lines.length} different)`);
    }
    // Mostly the same sentence on every model (a song, a chant, or a model stuck): the different lines, without repeats.
    return { lines: best!.lines, tokens };
}

/** The lines of an answer: in the stretch, in order, without a sentence repeated right after, each ending where the next begins. */
function subtitleLines(answerLines: unknown, from: number, to: number) {
    const raw = Array.isArray(answerLines) ? answerLines as Record<string, unknown>[] : [];
    // Sometimes the times count from the start of the stretch instead of the video: then they are shifted.
    const starts = raw.map((line) => Number(line.start)).filter(Number.isFinite);
    const absolute = starts.filter((start) => start >= from - 2 && start <= to + 2).length;
    const relative = starts.filter((start) => start >= -2 && start <= to - from + 2).length;
    const shift = relative > absolute ? from : 0;
    const lines: PreparedLine[] = raw.map((line) => ({
        start: Number(line.start) + shift,
        end: Number(line.end) + shift,
        text: clip(line.text, 400),
        romanization: clip(line.romanization, 800),
        translation: clip(line.translation, 800),
    }))
        // Times inside the stretch only (a little slack), in order.
        .filter((line) => line.text && Number.isFinite(line.start) && line.start >= from - 2 && line.start <= to + 2)
        .map((line) => ({ ...line, end: Number.isFinite(line.end) && line.end > line.start ? Math.min(line.end, line.start + 15) : line.start + 3 }))
        .sort((a, b) => a.start - b.start)
        // The same sentence again right after (a model stuck in a loop) is left out.
        .filter((line, index, all) => !all.slice(Math.max(0, index - 3), index).some((before) => before.text === line.text));
    // A line ends at the latest where the next begins.
    lines.forEach((line, index) => {
        const next = lines[index + 1];
        if (next && line.end > next.start) line.end = Math.max(line.start + 0.5, next.start);
    });
    return { lines, raw: raw.length, repeated: raw.length >= 6 && lines.length < raw.length * 0.5 };
}

/** A YouTube search typed in one language, as people search in another (e.g. "world trade center" → "世界贸易中心"). */
export async function translateSearch(text: string, language: string) {
    const result = await ask(
        `You turn a YouTube search into the search a native speaker of the target language would type to find videos
on that topic in their own language (Chinese: simplified characters). Keep names that are usually left as they are.
Return only the search words.`,
        `Target language (ISO 639-1): ${language}\nSearch: ${text}`,
        "search",
        { type: "object", additionalProperties: false, required: ["search"], properties: { search: { type: "string" } } },
        100,
    );
    return clip(result.search, 200) || text;
}
