import type { VercelRequest, VercelResponse } from "@vercel/node";
import { usageReport } from "./_usage.js";
import { conversationSync } from "./_sync.js";
import { CLAUDE_MODELS, streamClaude } from "./_claude.js";
import { compileLatexInSandbox } from "./_sandbox.js";
import { moodOf } from "./_mood.js";
import { gloss, watchMoment, watchSee } from "./_watch.js";

// Writes a character's reply with a stronger text model than the realtime one,
// for characters who need substance (reasoning, concrete ideas, web search).
// Streams newline-separated JSON events, so speech can start after the first sentence:
//   {"type":"delta","text":"…"}  {"type":"call","name":"…","callId":"…","arguments":"…"}  {"type":"done"}  {"type":"error"}
// and, while the model works before it answers, so the user sees what is going on:
//   {"type":"thought","text":"…"} (a summary of its reasoning)  {"type":"search","text":"…"} (a web search query)
// task "react": a small fast model decides at once whether to answer right away (then streams that
// reply as deltas) or to think (then names a sound to make meanwhile), first sending
//   {"type":"decision","mode":"reply"|"think","sound":"…"}
// task "remember": condenses the memory journal into notes.
// task "judge": compares a simulated patient's answers with the recorded patient's (the validation page, src/components/EvalPage.tsx).
// task "estimate": a small fast model forecasts how long the answer will take, as {"seconds":…,"plan":"…"};
// the deep request may then carry it as a time "budget", which caps searching and thinking.

const MODELS = new Set(["gpt-6.1-sol", ...CLAUDE_MODELS]);
/** Answers for a Claude character while Claude can't be reached. */
const FALLBACK_MODEL = "gpt-6.1-sol";
/** Answers for the GPT models when OpenAI can't be reached. */
const OPENAI_STAND_IN = "claude-sonnet-5-5";
// A character with a detailed life story (Jinx) plus memory, calendar and a video comment runs to some 40,000.
const MAX_INSTRUCTIONS = 80_000;
const MAX_INPUT_ITEMS = 200;

type Body = {
    model?: string;
    /** "professional" (a work session) gets more thinking than casual conversation. */
    mode?: string;
    /** The forecast the user was shown; the answer should arrive in about this time. */
    budget?: { seconds?: number; plan?: string };
    instructions?: string;
    input?: unknown[];
    /** Function tools the character may call (e.g. draw_diagram); web search is always available. */
    tools?: { type: string; name?: string }[];
};

const MEMORY_MODEL = "gpt-5.4-mini";
const MEMORY_PROMPT = `You keep the long-term memory of a group of three AI friends (Jenny the warm host, Jinx the smug trickster,
Smyth the calm scientist) who talk with one user. You get the current notes and a timestamped journal of what was said
since. Rewrite the notes so they include what matters from the journal. Write in English (quote titles and names as they
are), plain text, these sections, each a few short bullet points:

About the user: lasting facts, situation, likes and dislikes, plans, people in their life.
Open threads: things to follow up on, with the date and which friend it belongs to (whoever recommended, promised or
was told it), e.g. "Jinx recommended the film The Thing (Sat 18 Oct); Jinx should ask whether they watched it",
"user has a job interview on Tue 21 Oct; told Jenny they are nervous". Drop threads that were resolved.
Recent conversations: one line per conversation (lines without a long pause belong to the same one), newest first,
with date and time of day, who the user talked with, what it was about and the user's mood. Keep the last ten.
Views the friends formed: what each friend came to think about a video, a person, a creator or a topic they watched
or discussed with the user ("[Video]" lines say what was watched), one bullet each, with the date, e.g. "Jinx, Sat 25
Dec, watching an Andrew Tate clip with the user: thinks Tate sells insecure boys a fantasy and a course; the user mostly
agreed". Only views a friend actually expressed; when a friend's view on something changes, replace the old bullet.
Keep the last twenty.
Patterns: only when the journal and the recent conversations show it on at least three different days
(e.g. "low and bored on Saturday evenings: 4, 11 and 18 Oct"); otherwise leave this section out.

Keep everything that is still relevant from the old notes, merge duplicates, drop trivia and small talk, and stay under
900 words. Never invent anything.`;

const ESTIMATE_MODEL = "gpt-5.4-mini";
const ESTIMATE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["seconds", "plan"],
    properties: { seconds: { type: "integer" }, plan: { type: "string" } },
};

function estimatePrompt(model: string, professional: boolean) {
    return `You forecast how long ${model} will need to answer the user's last message, so the user can plan their time.
It answers in ${professional ? "a focused work session: thorough answers, medium to high reasoning effort" : "a relaxed chat: short answers, low reasoning effort"}.
Typical times: a quick reply 2-4 s; a considered answer without research ${professional ? "8-20" : "4-8"} s; each web search
adds 6-10 s; research across several sources ${professional ? "30-60" : "15-25"} s; a long literature overview up to 90 s.
${model.startsWith("claude-opus") ? "This model is on the slower side." : ""}
Reply with "seconds" (a whole number from 2 to 120) and "plan": three to six words in the user's language describing
what the answer involves (e.g. "Recherche zu aktuellen Publikationen", "quick reply").`;
}

/** A forecast of the answer's duration from a small fast model (see the header comment). */
async function estimate(body: Body, res: VercelResponse) {
    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: ESTIMATE_MODEL,
            instructions: estimatePrompt(body.model ?? "the model", body.mode === "professional"),
            // The end of the conversation is enough to judge the request.
            input: (body.input ?? []).slice(-6),
            reasoning: { effort: "none" },
            text: { format: { type: "json_schema", name: "estimate", strict: true, schema: ESTIMATE_SCHEMA } },
            store: false,
        }),
    });
    const data = await response.json() as { output?: { content?: { type?: string; text?: string }[] }[] };
    const text = (data.output ?? []).flatMap((item) => item.content ?? []).find((part) => part.type === "output_text")?.text;
    if (!response.ok || !text) return res.status(502).json({ error: "Estimate failed" });
    const { seconds, plan } = JSON.parse(text) as { seconds: number; plan: string };
    return res.status(200).json({ seconds: Math.min(120, Math.max(2, Math.round(seconds))), plan: plan.slice(0, 80) });
}

/** Web searches that fit in the time the user was promised (each takes several seconds). */
function searchesWithin(seconds: number | undefined) {
    if (seconds === undefined) return 4;
    return seconds < 8 ? 0 : seconds < 20 ? 1 : seconds < 45 ? 3 : 5;
}

/** Instructions that hold the model to the forecast the user was shown. */
function withBudget(instructions: string, budget: Body["budget"]) {
    if (!budget?.seconds) return instructions;
    return `${instructions}

[Time] The user was told this answer takes about ${budget.seconds} seconds${budget.plan ? ` (${budget.plan})` : ""}, and sees a
timeline of how long each answer takes. Plan to finish in about that time: research and think only as much as fits. The time limits your research,
not your answer: still write the full answer the request deserves, with the links you found.`;
}

const REACT_MODEL = "gpt-5.4-mini";
const REACT_SCHEMA = {
    type: "object",
    additionalProperties: false,
    // Mode and sound first: they are acted on before the reply is complete.
    required: ["mode", "sound", "reply"],
    properties: { mode: { type: "string", enum: ["reply", "think"] }, sound: { type: "string" }, reply: { type: "string" } },
};

function reactPrompt(sounds: { id: string; vibe: string }[], recent: string[]) {
    return `

[Quick reaction]
You are the fast first instinct. Decide how to answer the user's last message, right now.
- "reply" only for light moments: a greeting, small talk, banter, thanks, a joke, a one-line reaction. Your reply is
  then at most two short spoken sentences, in character, and goes in "reply".
- "think" for everything with substance: the user tells you about their life, a problem, feelings, something that
  happened, a decision or plan, or asks for advice, ideas, recommendations, an explanation or facts. Also whenever
  unsure. Leave "reply" empty; the slower, wiser part of you writes the answer.
"sound": what you do out loud the moment the user stops talking. For "think", pick the one that fits the mood (amused,
annoyed, curious, surprised, thoughtful, sympathetic), or "none" when a plain pause is more natural; for "reply", "none".
Vary it: never one of the recently used, and "none" is often right.
Sounds: ${sounds.map((sound) => `${sound.id} (${sound.vibe})`).join(", ")}.
Recently used: ${recent.length ? recent.join(", ") : "nothing yet"}.
Sound ids are labels for this choice only; never write them into "reply".`;
}

/** The decoded start of a JSON string value beginning at `from`, and whether its closing quote has arrived. */
function jsonStringPrefix(json: string, from: number) {
    let text = "";
    for (let index = from; index < json.length; index++) {
        const char = json[index];
        if (char === "\"") return { text, complete: true };
        if (char !== "\\") {
            text += char;
            continue;
        }
        const next = json[index + 1];
        if (next === undefined) break;
        if (next === "u") {
            const hex = json.slice(index + 2, index + 6);
            if (hex.length < 4) break;
            text += String.fromCharCode(parseInt(hex, 16));
            index += 5;
            continue;
        }
        text += ({ n: "\n", t: "\t", r: "", b: "", f: "" } as Record<string, string>)[next] ?? next;
        index += 1;
    }
    return { text, complete: false };
}

/** Streams a Responses API call, handing each text delta to `onText`; returns false if the call failed. */
async function streamModel(request: object, res: VercelResponse, onText: (delta: string) => void, onEvent?: (event: StreamEvent) => void, prelude?: object, quiet = false) {
    const upstream = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({ ...request, store: false, stream: true }),
    });
    if (!upstream.ok || !upstream.body) {
        const detail = await upstream.text().catch(() => "");
        console.error("Model error", upstream.status, detail.slice(0, 500));
        // Quiet: the caller tries another model and answers itself.
        if (!quiet) res.status(502).send(`Model error ${upstream.status}`);
        return false;
    }
    res.setHeader("Content-Type", "application/x-ndjson; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    if (prelude) send(res, prelude);
    const decoder = new TextDecoder();
    let buffer = "";
    for await (const chunk of upstream.body as unknown as AsyncIterable<Uint8Array>) {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
            if (!line.startsWith("data: ")) continue;
            let event: StreamEvent;
            try {
                event = JSON.parse(line.slice(6));
            } catch {
                continue;
            }
            if (event.type === "response.output_text.delta" && event.delta) onText(event.delta);
            if (event.type === "response.failed" || event.type === "error") {
                console.error("Model stream error", line.slice(0, 500));
                send(res, { type: "error" });
            }
            onEvent?.(event);
        }
    }
    send(res, { type: "done" });
    res.end();
    return true;
}

type StreamEvent = {
    type?: string;
    delta?: string;
    item?: { type?: string; name?: string; call_id?: string; arguments?: string; action?: { query?: string } };
};

function send(res: VercelResponse, event: object) {
    res.write(`${JSON.stringify(event)}\n`);
}

/** Answers at once or decides to think, see the header comment. */
async function react(body: Body & { sounds?: { id: string; vibe: string }[]; recent?: string[] }, res: VercelResponse) {
    const sounds = (body.sounds ?? []).filter((sound) => typeof sound?.id === "string" && typeof sound.vibe === "string").slice(0, 40);
    const recent = (body.recent ?? []).filter((id) => typeof id === "string").slice(-6);
    let json = "";
    let decided = false;
    let replied = 0;
    await streamModel({
        model: REACT_MODEL,
        instructions: `${body.instructions}${reactPrompt(sounds, recent)}`,
        input: body.input,
        reasoning: { effort: "none" },
        text: { format: { type: "json_schema", name: "reaction", strict: true, schema: REACT_SCHEMA } },
    }, res, (delta) => {
        json += delta;
        if (!decided) {
            const mode = json.match(/"mode"\s*:\s*"(reply|think)"/)?.[1];
            const sound = json.match(/"sound"\s*:\s*"([^"]*)"/)?.[1];
            if (!mode || sound === undefined) return;
            decided = true;
            send(res, { type: "decision", mode, sound });
        }
        const start = json.search(/"reply"\s*:\s*"/);
        if (start < 0) return;
        const { text } = jsonStringPrefix(json, json.indexOf("\"", json.indexOf(":", start)) + 1);
        if (text.length > replied) {
            send(res, { type: "delta", text: text.slice(replied) });
            replied = text.length;
        }
    });
}

/** Condenses the journal into the group's long-term notes (see src/utils/memory.ts). */
async function remember(body: { notes?: unknown; journal?: unknown; now?: unknown }, res: VercelResponse) {
    const notes = typeof body.notes === "string" ? body.notes.slice(0, 8_000) : "";
    const journal = typeof body.journal === "string" ? body.journal.slice(-40_000) : "";
    if (!journal.trim()) return res.status(400).json({ error: "Nothing to remember" });
    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: MEMORY_MODEL,
            instructions: MEMORY_PROMPT,
            input: `Now: ${typeof body.now === "string" ? body.now : "unknown"}\n\nCurrent notes:\n${notes || "(none yet)"}\n\nJournal:\n${journal}`,
            store: false,
        }),
    });
    const data = await response.json() as { output?: { content?: { type?: string; text?: string }[] }[]; error?: unknown };
    if (!response.ok) {
        console.error("Memory error", response.status, JSON.stringify(data.error).slice(0, 500));
        return res.status(502).json({ error: "Memory model failed" });
    }
    const text = (data.output ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text).join("");
    return res.status(200).json({ notes: text.trim() });
}

const JUDGE_MODEL = "gpt-5.4-mini";
const JUDGE_PROMPT = `You validate an AI that plays a patient in history-taking practice. The AI was given the transcript of a
recorded practice interview (D = doctor, P = the real patient) as the patient's memory, then the same doctor questions were
put to it. For each turn you get the doctor's question, the real patient's answer and the AI's answer. Judge each turn:
- facts: "match" if the AI states the same facts as the real answer (wording may differ; leaving out a minor detail is fine),
  "partial" if it misses an important fact or is vaguer, "contradiction" if any fact differs from the real answer or the
  transcript (a different time, place, yes instead of no, an invented symptom or diagnosis), "none" if the turn holds no
  facts to compare (greetings, "OK", thanks).
- volunteered: true if the AI tells clearly more than the question asked and the real patient said (unasked details).
- note: at most 12 words on what differs; empty when it matches.
Then "summary": two sentences in English on how faithful and how natural the AI patient is overall.`;
const JUDGE_SCHEMA = {
    type: "object",
    additionalProperties: false,
    required: ["turns", "summary"],
    properties: {
        turns: {
            type: "array",
            items: {
                type: "object",
                additionalProperties: false,
                required: ["facts", "volunteered", "note"],
                properties: {
                    facts: { type: "string", enum: ["match", "partial", "contradiction", "none"] },
                    volunteered: { type: "boolean" },
                    note: { type: "string" },
                },
            },
        },
        summary: { type: "string" },
    },
};

/** Judges a replayed interview turn by turn (see JUDGE_PROMPT). */
async function judge(body: { turns?: unknown }, res: VercelResponse) {
    const turns = Array.isArray(body.turns) ? body.turns.slice(0, 80) as { question?: unknown; reference?: unknown; answer?: unknown }[] : [];
    if (!turns.length) return res.status(400).json({ error: "Nothing to judge" });
    const clip = (value: unknown) => String(value ?? "").slice(0, 1500);
    const input = turns.map((turn, i) => `Turn ${i + 1}\nDoctor: ${clip(turn.question)}\nReal patient: ${clip(turn.reference)}\nAI patient: ${clip(turn.answer)}`).join("\n\n");
    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.OPENAI_API_KEY}`, "Content-Type": "application/json" },
        body: JSON.stringify({
            model: JUDGE_MODEL,
            instructions: `${JUDGE_PROMPT}\nReturn exactly ${turns.length} turns, in order.`,
            input,
            reasoning: { effort: "low" },
            text: { format: { type: "json_schema", name: "judgement", strict: true, schema: JUDGE_SCHEMA } },
            store: false,
        }),
    });
    const data = await response.json() as { output?: { content?: { type?: string; text?: string }[] }[]; error?: unknown };
    if (!response.ok) {
        console.error("Judge error", response.status, JSON.stringify(data.error).slice(0, 500));
        return res.status(502).json({ error: "Judge model failed" });
    }
    const text = (data.output ?? []).flatMap((item) => item.content ?? []).filter((part) => part.type === "output_text").map((part) => part.text).join("");
    return res.status(200).json(JSON.parse(text));
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== "POST") return res.status(405).send("Method not allowed");
    // Remembering shares this route: the Hobby plan allows only 12 functions.
    const task = (req.body as { task?: string } | undefined)?.task;
    if (task === "remember") return remember(req.body, res);
    if (task === "judge") return judge(req.body, res);
    if (task === "usage") return usageReport(req.body, res);
    if (task === "sync") return conversationSync(req.body, res);
    if (task === "compile") return compileLatexInSandbox(req.body, res);
    if (task === "mood") return moodOf(req.body, res);
    if (task === "gloss") return gloss(req.body, res);
    if (task === "moment") return watchMoment(req.body, res);
    if (task === "see") return watchSee(req.body, res);
    const body = (req.body ?? {}) as Body;
    if (typeof body.instructions !== "string" || !Array.isArray(body.input)) {
        return res.status(400).send("Missing instructions/input");
    }
    if (body.instructions.length > MAX_INSTRUCTIONS || body.input.length > MAX_INPUT_ITEMS) {
        return res.status(413).send("Conversation too long");
    }
    if (task === "react") return react(body, res);
    if (task === "estimate") return estimate(body, res);
    const model = body.model ?? "";
    if (!MODELS.has(model)) return res.status(400).send("Unknown model");
    const functions = (body.tools ?? []).filter((tool) => tool?.type === "function");
    const professional = body.mode === "professional";
    const seconds = typeof body.budget?.seconds === "number" ? body.budget.seconds : undefined;
    // More thought only for work, and only where the forecast leaves time for it.
    const deep = professional && (seconds === undefined || seconds >= 15);
    const instructions = withBudget(body.instructions, body.budget);
    const searches = searchesWithin(seconds);
    let answeringModel = model;
    if (CLAUDE_MODELS.has(model)) {
        if (await streamClaude(model, instructions, body.input, functions, res, deep ? "high" : "low", searches) === "done") return;
        // Claude can't be reached (e.g. no Anthropic credit left): GPT answers, and says so in the thoughts shown.
        answeringModel = FALLBACK_MODEL;
    }
    const prelude = answeringModel !== model
        ? { type: "thought", text: "Claude cannot be reached right now (probably no Anthropic credit left), so GPT answers instead. " }
        : undefined;
    // A GPT model that can't be reached (e.g. no OpenAI credit left) hands over to Claude.
    const quiet = answeringModel === model;

    const answered = await streamModel({
        model: answeringModel,
        instructions,
        input: body.input,
        tools: [...(searches ? [{ type: "web_search" }] : []), ...functions],
        // Holds the research to the forecast (the sketch tool counts too, hence one more).
        ...(seconds !== undefined ? { max_tool_calls: searches + 1 } : {}),
        // The lowest effort this model takes; conversation needs speed more than deep deliberation. Work can wait a little.
        reasoning: { effort: deep ? "medium" : "low", summary: "auto" },
    }, res, (delta) => send(res, { type: "delta", text: delta }), (event) => {
        if (event.type === "response.reasoning_summary_text.delta" && event.delta) send(res, { type: "thought", text: event.delta });
        if (event.type === "response.output_item.done" && event.item?.type === "web_search_call" && event.item.action?.query) {
            send(res, { type: "search", text: event.item.action.query });
        }
        if (event.type === "response.output_item.added" && event.item?.type === "function_call" && event.item.name) {
            send(res, { type: "tool_start", name: event.item.name });
        }
        if (event.type === "response.output_item.done" && event.item?.type === "function_call") {
            send(res, { type: "call", name: event.item.name, callId: event.item.call_id, arguments: event.item.arguments ?? "{}" });
        }
    }, prelude, quiet);
    if (answered || !quiet) return;
    if (await streamClaude(OPENAI_STAND_IN, instructions, body.input, functions, res, deep ? "high" : "low", searches) === "done") return;
    res.status(502).send("No model can be reached");
}
