import type { CommentSize } from "./watchAlong";
import { watchElement } from "./voiceMeter";
import { sendRealtimeText, startRealtimeVoiceSession } from "./realtimeVoice";
import { describeFeed, loadFeed } from "./characterFeed";
import { calendarContext } from "./calendar";
import { todoContext } from "./todos";
import { memoryContext, remember } from "./memory";
import { recordUsage, type UsageEvent } from "./claudeUsage";
import { COMPUTER_OFFLINE_NOTE, COMPUTER_TOOLS, isComputerTool } from "./computerBridge";
import { HISTORY_TOOLS, isHistoryTool } from "./historySearch";
import { aiAttachmentOf, describeForAi, type AiAttachment } from "../data/attachments";
import type { Attachment } from "../types/chat";
import { DEFAULT_PATIENT_STYLE, PATIENT_CASES, datasetPatientInstructions, patientInstructions, patientStyleHeadline, patientStyleInstructions, type DatasetCase, type PatientStyle } from "../data/patients";
import {
    CHARACTERS,
    START_CHARACTER,
    CHARACTER_BY_ID,
    DRAW_DIAGRAM_TOOL,
    PROFESSIONAL_RULES,
    type ConversationMode,
    characterInstructions,
    interjectionInstructions,
    videoCommentInstructions,
    withoutStageDirections,
    type CharacterId,
} from "../data/characters";

type Session = Awaited<ReturnType<typeof startRealtimeVoiceSession>>;

/** Answers for everyone while OpenAI can't be reached. */
const OPENAI_STAND_IN = "claude-sonnet-5-5";
const OPENAI_DOWN = "OpenAI is unavailable";
/** OpenAI refused for lack of credit (or the key no longer works). */
export function isOpenAiOutOfCredit(error: unknown) {
    const text = error instanceof Error ? error.message : String(error);
    return /insufficient_quota|credit_balance_exhausted|exceeded your current quota|invalid_api_key/i.test(text) || text === OPENAI_DOWN;
}

export type RaisedHand = { id: CharacterId; teaser: string };

/** A character wants to use the user's computer; answer with finishComputerCall. */
export type ComputerCall = { id: CharacterId; callId: string; name: string; args: Record<string, unknown> };

export type DiagramRequest = {
    id: CharacterId;
    callId: string;
    request: string;
    depth: "simple" | "rich";
    /** Change the sketch on the whiteboard instead of drawing a new one. */
    revise: boolean;
    lines: { speaker: string; text: string }[];
};

export type GroupCallbacks = {
    onUserSpeechStart: () => void;
    onUserText: (text: string, attachments?: Attachment[]) => void;
    onReplyDelta: (id: CharacterId, text: string) => void;
    onReplyDone: (id: CharacterId, text: string) => void;
    /** The reply was cut off; whatever was shown so far stays as it is. */
    onReplyStopped: (id: CharacterId) => void;
    onSpeakingChange: (id: CharacterId | null) => void;
    /** A character is working out their answer (for a thinking look). */
    onThinkingChange?: (id: CharacterId | null) => void;
    onHands: (hands: RaisedHand[]) => void;
    onAddresseeChange: (id: CharacterId) => void;
    onConnectionError: (id: CharacterId, error: unknown) => void;
    /** OpenAI turned out to be unreachable (no credit left): speaking is off, Claude answers typed messages. */
    onOpenAiDown?: () => void;
    /** A character wants to sketch; answer with finishDiagram once it is drawn. */
    onDiagramRequest: (request: DiagramRequest) => void;
    /** A character uses the user's computer (only offered while the bridge is connected). */
    onComputerCall?: (call: ComputerCall) => void;
    /** A character searches or opens the user's past conversations and sketches; returns what they get back. */
    onHistoryCall?: (call: ComputerCall) => object | Promise<object>;
    /** A character starts using a tool (writing a file, searching …), so the user sees they are busy. */
    onToolStart?: (id: CharacterId, name: string) => void;
    /** What a character is doing before their answer starts (null once it does), so a long wait is not a blank one. */
    onActivity?: (id: CharacterId, activity: BrainActivity | null) => void;
};

export type BrainActivity = {
    id: CharacterId;
    /** When they started working on the answer. */
    since: number;
    /** The latest web search. */
    search?: string;
    /** The gist of what they are thinking about right now. */
    thought?: string;
    /** How long they expect to take, announced up front. */
    estimate?: Forecast;
};

export type Forecast = { seconds: number; plan: string };

/** How long the large model may wait for the forecast before answering without one. */
const FORECAST_TIMEOUT = 2500;

/** The latest heading of a reasoning summary ("**Comparing sources**"), or else its last sentence. */
function gistOfThoughts(text: string) {
    const headings = [...text.matchAll(/\*\*([^*\n]{3,120})\*\*/g)];
    if (headings.length) return headings.at(-1)![1].trim();
    const sentences = text.replace(/\s+/g, " ").trim().split(/(?<=[.!?])\s+/).filter((sentence) => sentence.length > 12);
    return sentences.at(-1)?.slice(0, 160);
}

const HISTORY_FOR_LATE_JOINERS = 12;
/** How a character talks while a watched-along video plays on. */
const WATCH_TALK_NOTE = "[You are watching the video together; it keeps playing while you talk. Answer like a friend on the sofa: one or two short, casual sentences, about what is on screen or was just said when that fits. No lectures, no summaries.]";
/** Lines of a watched-along video a character's own model reads (about the last ten minutes of talk). */
const VIDEO_HEARD_KEPT = 120;
/** Lines of the conversation a character's own model reads for each reply. */
const BRAIN_HISTORY = 60;
/** How long the fast model may take to decide; the big model usually starts writing about then. */
const DECISION_TIMEOUT = 1800;

type BrainEvent = {
    type: string;
    text?: string;
    name?: string;
    callId?: string;
    arguments?: string;
    mode?: "reply" | "think";
    sound?: string;
};

let lastWarmUp = 0;

/**
 * Wakes the server functions behind the characters with their own model while the
 * user is still talking or typing, so the answer does not wait for a cold start.
 */
export function warmUpBrain() {
    if (Date.now() - lastWarmUp < 60_000 || !CHARACTERS.some((character) => character.brainModel)) return;
    lastWarmUp = Date.now();
    void fetch("/api/brain", { method: "GET" }).catch(() => {});
    void fetch("/api/voice").catch(() => {});
}

/** The events of a /api/brain stream (newline-separated JSON). */
async function* brainEvents(response: Response): AsyncGenerator<BrainEvent> {
    const reader = response.body!.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
            if (!line.trim()) continue;
            const event = JSON.parse(line) as BrainEvent;
            // Claude's token counts go into the running cost tally (see UsagePanel).
            if (event.type === "usage") recordUsage(event as unknown as UsageEvent);
            else yield event;
        }
    }
}

/**
 * Characters with an expressive voice reply in text, which /api/voice then performs.
 * With the sound off, everyone replies in text and no voice is generated.
 */
function outputModalities(muted: boolean, expressive: boolean) {
    return muted || expressive ? ["text"] : ["audio"];
}


/** Web search answers may carry markdown links and URLs; none of that can be spoken. */
function speakable(text: string) {
    return text
        .replace(/\s*\(\s*\[[^\]]*\]\([^)]*\)\s*\)/g, "")
        .replace(/\[([^\]]+)\]\((?:https?:)?[^)\s]*\)/g, "$1")
        .replace(/https?:\/\/\S+/g, "")
        .replace(/\*\*|__|^#+\s*/gm, "");
}

/** Words before a dot that usually do not end a sentence. */
const NOT_SENTENCE_ENDS = /^(?:[A-Za-zÄÖÜäöü]|z|ca|bzw|usw|etc|evtl|ggf|inkl|vgl|Nr|Dr|Prof|St|Mio|Mrd|u\.a|z\.B|d\.h|vs|Mr|Mrs|Ms|e\.g|i\.e)$/i;

/**
 * The next piece of a reply worth sending to the voice: the first as soon as one
 * sentence is complete (to start talking early), later ones in bigger chunks so the
 * voice keeps its flow. Never cuts inside a stage direction.
 */
function takeSegment(text: string, minimumLength: number): [string, string] | null {
    const sentenceEnd = /[.!?…]+["“”'»)]*\s+/g;
    let match: RegExpExecArray | null;
    while ((match = sentenceEnd.exec(text)) !== null) {
        const end = match.index + match[0].length;
        if (end < minimumLength) continue;
        // "19. Oktober", "z. B.", "ca." end with a dot but not the sentence.
        const before = text.slice(0, match.index).match(/(\S+)$/)?.[1] ?? "";
        if (match[0].startsWith(".") && (/\d$/.test(before) || NOT_SENTENCE_ENDS.test(before))) continue;
        const piece = text.slice(0, end);
        if (piece.lastIndexOf("[") > piece.lastIndexOf("]")) continue;
        return [piece, text.slice(end)];
    }
    return null;
}

/**
 * Streams a voice into an audio element and resolves once it has fully arrived; `onReady` fires
 * as soon as it can start playing. Uses Media Source Extensions where the browser has them for MP3
 * (play while downloading), otherwise downloads it whole first.
 */
async function streamVoice(url: string, audio: HTMLAudioElement, signal: AbortSignal, onReady: () => void) {
    const response = await fetch(url, { signal });
    if (!response.ok || !response.body) throw new Error(`Voice ${response.status}`);
    if (!window.MediaSource?.isTypeSupported("audio/mpeg")) {
        audio.src = URL.createObjectURL(await response.blob());
        onReady();
        return;
    }
    const source = new MediaSource();
    audio.src = URL.createObjectURL(source);
    await new Promise<void>((resolve) => source.addEventListener("sourceopen", () => resolve(), { once: true }));
    const buffer = source.addSourceBuffer("audio/mpeg");
    const appended = () => new Promise<void>((resolve, reject) => {
        buffer.addEventListener("updateend", () => resolve(), { once: true });
        buffer.addEventListener("error", () => reject(new Error("Voice could not be decoded")), { once: true });
    });
    onReady();
    const reader = response.body.getReader();
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (signal.aborted || source.readyState !== "open") return;
        const finished = appended();
        buffer.appendBuffer(value);
        await finished;
    }
    if (source.readyState === "open") source.endOfStream();
}

/** Whether what the microphone heard is mostly words the character is saying right now (their voice from the speakers). */
export function isEcho(heard: string, saying: string) {
    const words = (text: string) => text.toLowerCase().normalize("NFKC").match(/\p{Script=Han}|[\p{L}\p{N}']+/gu) ?? [];
    const heardWords = words(heard);
    if (!heardWords.length || !saying) return false;
    const said = new Set(words(saying));
    return heardWords.filter((word) => said.has(word)).length / heardWords.length >= 0.6;
}

function waitForOpen(dc: RTCDataChannel) {
    if (dc.readyState === "open") return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
        const timeout = window.setTimeout(() => reject(new Error("Realtime data channel did not open")), 10_000);
        dc.addEventListener("open", () => { window.clearTimeout(timeout); resolve(); }, { once: true });
    });
}

/** "Jinx, what do you think?" or "…right, Smyth?" addresses that character. */
export function addressedCharacter(text: string): CharacterId | null {
    const words = text.toLowerCase().match(/[\p{L}']+/gu) ?? [];
    const edges = [...words.slice(0, 3), ...words.slice(-3)];
    return CHARACTERS.find((character) => edges.includes(character.name.toLowerCase()))?.id ?? null;
}

/**
 * Runs the group: one Realtime session per character (a session's voice is
 * fixed once it spoke). The microphone is attached only to the character the
 * user is addressing, who answers directly via server VAD. Everyone else hears
 * the conversation as system lines, so they can react when given the floor.
 */
/** The realtime voice with auto speed: a little brisker than its slow default. */
const AUTO_REALTIME_SPEED = 1.15;

/**
 * Auto speed for a piece of a spoken answer: banter and quick remarks brisk, like friends talking, a serious, soft
 * or sad moment near normal (the stage directions say which), long explanations a bit calmer than banter.
 */
export function autoRate(text: string) {
    if (/\[(?:[^\]]*\b)?(serious|sincere|sad|softly|soft|gently|gentle|quiet|quietly|whisper|whispers|tender|somber|sombre|hesitant|emotional|thoughtful)\b[^\]]*\]/i.test(text)) return 1.05;
    const words = text.replace(/\[[^\]]*\]/g, "").split(/\s+/).filter(Boolean).length;
    if (words <= 12) return 1.3;
    if (words <= 35) return 1.25;
    return 1.2;
}

export class GroupConversation {
    private sessions = new Map<CharacterId, Promise<Session>>();
    private ready = new Map<CharacterId, Session>();
    private microphone: MediaStream | null = null;
    private addressee: CharacterId = START_CHARACTER;
    private settings = "";
    /** Playback speed of every voice (0.55–2; 1 is normal). Above 1 the browser speeds up playback. */
    private speed = 1;
    /** Auto speed: each piece gets a pace that fits it (brisk for banter, near normal for serious moments). */
    private autoSpeed = false;
    /** Sound off: replies only as text, nothing is spoken or generated as audio. */
    private muted = false;
    /** Replies (by their run) whose voice the user skipped: their text is still written, without a voice. */
    private silenced = new WeakSet<AbortController>();
    /** Casual hangout or professional work session (see ConversationMode). */
    private mode: ConversationMode = "casual";
    /** Patient mode: every character plays a patient for a medical student to interview (see patients.ts). */
    private patients = false;
    /** Patients who play a recorded case instead of their own (see patients.ts). */
    private datasetCases = new Map<CharacterId, DatasetCase>();
    /** Expressive replies being voiced while they are written: the text not yet sent to the voice. */
    private streamed = new Map<CharacterId, { unspoken: string; pieces: number }>();
    /** How the patients behave (answer length, temperament), set by the student. */
    private patientStyle: PatientStyle = DEFAULT_PATIENT_STYLE;
    /** Set while the user's computer is connected: what the characters are told about it. */
    private computerNote: string | null = null;
    /** Computer calls of one reply still running, per character; the reply continues when all are back. */
    private pendingComputerCalls = new Map<CharacterId, number>();
    /** Waiting for a character's current voice response to end (a new one can't start before). */
    private afterResponse = new Map<CharacterId, (() => void)[]>();
    /** Where the user moved in the conversation tree, at which line, for the text models. */
    private focusNotes: { at: number; text: string }[] = [];
    /** Text models the user chose for characters (null: the realtime model answers itself). */
    private brainModels = new Map<CharacterId, string | null>();
    /** ISO 639-1 code the user's speech is transcribed in; null lets the transcriber guess. */
    private language: string | null = null;
    private lines: { speaker: string; text: string; attachments?: AiAttachment[] }[] = [];
    private replies = new Map<CharacterId, string>();
    private speaking: CharacterId | null = null;
    /**
     * An expressive voice performing a reply, piece by piece as it is written; one
     * at a time, like everyone else. `finished` once no more pieces will follow.
     */
    private performance: {
        id: CharacterId;
        pieces: { text: string; audio?: HTMLAudioElement; ready?: Promise<void>; loaded?: Promise<void>; retried?: number; sound?: boolean }[];
        index: number;
        finished: boolean;
        /** Cancels the downloads of a performance that was stopped. */
        abort: AbortController;
    } | null = null;
    /** Whose expressive reply is being fetched or played. */
    private voicing: CharacterId | null = null;
    /** Replies being written by a character's own model. */
    private thinking = new Map<CharacterId, AbortController>();
    /** Who looks like they are thinking (until the words of their answer start). */
    private thinkingId: CharacterId | null = null;
    /** Bridging sounds used lately, so they do not repeat. */
    private recentSounds: string[] = [];
    private preloaded = new Map<string, HTMLAudioElement>();
    private preloadingSounds = false;
    /** Function calls and their results for characters with their own model, kept at their place in the lines. */
    private toolItems = new Map<CharacterId, { at: number; item: Record<string, string> }[]>();
    private directorRun = 0;
    // Hands go up once the current speaker has finished, not while they talk.
    private pendingHands: RaisedHand[] | null = null;
    // Nobody raises a hand while someone is busy sketching.
    private sketching = false;
    /** What the user is watching on YouTube, told to everyone (also late joiners). */
    private videoContext: string | null = null;
    /** Where the user is in that video right now, told before each of their turns. */
    private videoPosition: (() => string | null) | null = null;
    /** Watching along: what the video said so far (timestamped lines, the newest last). */
    private videoHeard: string[] = [];
    /** Watching along: a still of the video, shown with the next comment of a character with their own model. */
    private videoFrame: string | null = null;
    /** Watching along: the last item of a video comment's input (what to react to now). */
    private videoCue: string | null = null;
    /** Who just commented on the video by themselves: the others don't raise their hands after that (the video plays on). */
    private videoCommenter: CharacterId | null = null;
    /**
     * Speech was heard while the addressed character's voice played: they stop only once the words turn out to be
     * the user's, not their own voice coming back from the speakers into the microphone (echo).
     */
    private bargeInPending = false;
    /**
     * Talking while a watched-along video plays (its sound comes from the shared tab, the microphone is free for the
     * user): nobody answers or stops by themselves on hearing speech; a line is answered only when it is not the
     * video coming through the microphone, and briefly, while the video plays on.
     */
    private watchTalk: { still: () => string | null } | null = null;

    private callbacks: GroupCallbacks;
    private signal: AbortSignal;

    constructor(callbacks: GroupCallbacks, signal: AbortSignal) {
        this.callbacks = callbacks;
        this.signal = signal;
    }

    get currentAddressee() {
        return this.addressee;
    }

    speakingAudio() {
        if (this.speaking && this.speaking === this.voicing) return this.performance?.pieces[this.performance.index]?.audio ?? null;
        return this.speaking ? this.ready.get(this.speaking)?.audioEl ?? null : null;
    }

    /** Which model writes a character's replies; null when their realtime session answers itself. */
    private brainModel(id: CharacterId) {
        const model = this.brainModels.has(id) ? this.brainModels.get(id)! : CHARACTER_BY_ID[id].brainModel ?? null;
        // Without OpenAI everyone thinks with Claude (and is read by ElevenLabs, see api/voice.ts).
        if (this.openAiDown && !this.patients) return model?.startsWith("claude") ? model : OPENAI_STAND_IN;
        return model;
    }

    /** OpenAI can't be reached (e.g. no credit left): no realtime sessions, typed messages go to Claude. */
    private openAiDown = false;
    get withoutOpenAi() { return this.openAiDown; }
    private markOpenAiDown() {
        if (this.openAiDown) return;
        this.openAiDown = true;
        this.callbacks.onOpenAiDown?.();
    }

    /** Characters whose replies come from their own text model; their realtime session only listens. */
    private hasBrain(id: CharacterId) {
        // Patients answer briefly and fast, straight from their realtime session.
        return !this.patients && Boolean(this.brainModel(id));
    }

    /** The ElevenLabs voice that performs a character's replies, if any. */
    private expressiveVoice(id: CharacterId) {
        return this.patients ? PATIENT_CASES[id].voice : CHARACTER_BY_ID[id].expressiveVoice ?? null;
    }

    private outputs(id: CharacterId) {
        return outputModalities(this.muted, Boolean(this.expressiveVoice(id)));
    }

    /** Patients are interviewed in English unless the student switches; the user's setting applies otherwise. */
    private get transcriptionLanguage() {
        return this.patients ? "en" : this.language;
    }

    /**
     * Turns patient mode on or off. Meant for a fresh group before anyone connects:
     * each patient is a new consultation, with no friends' chat in their history.
     */
    setPatientMode(on: boolean) {
        this.patients = on;
        for (const [id, session] of this.ready) this.sendInstructions(id, session);
    }

    /** Gives a patient a recorded case, or (null) their own case back. Meant before they connect. */
    setPatientCase(id: CharacterId, patientCase: DatasetCase | null) {
        if (patientCase) this.datasetCases.set(id, patientCase);
        else this.datasetCases.delete(id);
        const session = this.ready.get(id);
        if (session) this.sendInstructions(id, session);
    }

    /** Changes how the patients behave; it applies from their next answer on. */
    /** Connects or disconnects the user's computer: the characters get its tools and a note about it. */
    setComputer(note: string | null) {
        if (note === this.computerNote) return;
        this.computerNote = note;
        if (this.patients) return;
        for (const [id, session] of this.ready) this.sendInstructions(id, session);
    }

    private functionTools() {
        if (this.patients) return [];
        const tools = this.callbacks.onHistoryCall ? [DRAW_DIAGRAM_TOOL, ...HISTORY_TOOLS] : [DRAW_DIAGRAM_TOOL];
        return this.computerNote ? [...tools, ...COMPUTER_TOOLS] : tools;
    }

    /** A saved conversation continues: what was said before, so everyone knows it (not added to the memory again). */
    seedHistory(lines: { speaker: string; text: string; files?: Attachment[] }[]) {
        if (this.lines.length) return;
        this.lines = lines.map((line) => ({
            speaker: line.speaker,
            text: line.text.slice(0, 4000) + (line.files?.length ? ` [attached: ${line.files.map((file) => file.name).join(", ")}]` : ""),
        }));
        // The files themselves (text of documents, pictures) are read again from where they are kept.
        lines.forEach((line, index) => {
            if (!line.files?.length) return;
            void Promise.all(line.files.map((file) => aiAttachmentOf(file))).then((read) => {
                const files = read.filter((file): file is AiAttachment => Boolean(file));
                if (files.length && this.lines[index]) this.lines[index].attachments = files;
            });
        });
    }

    /**
     * The user deleted a node: it leaves what the text models are given (their history is built from
     * these lines on every request), and the voice characters, whose history the server keeps, are told
     * to treat it as never said.
     */
    forget(text: string) {
        const squeeze = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
        const wanted = squeeze(text).slice(0, 160);
        if (!wanted) return;
        let index = -1;
        for (let at = this.lines.length - 1; at >= 0; at--) {
            const line = squeeze(this.lines[at].text);
            if (line.startsWith(wanted) || (line.length >= 20 && wanted.startsWith(line.slice(0, 160)))) {
                index = at;
                break;
            }
        }
        if (index >= 0) {
            this.lines.splice(index, 1);
            // What was placed after the removed line moves up with it.
            for (const items of this.toolItems.values()) for (const entry of items) if (entry.at > index) entry.at--;
            for (const note of this.focusNotes) if (note.at > index) note.at--;
        }
        if (this.patients) return;
        const shown = text.replace(/\s+/g, " ").trim().slice(0, 300);
        for (const id of this.ready.keys()) {
            this.inject(id, `[The user deleted this part of the conversation: "${shown}${text.length > 300 ? "…" : ""}". `
                + "Treat it as never said: don't use it, refer to it or bring it up again.]");
        }
    }

    /** The user moved to another point of the conversation (a branch); everyone is told. */
    noteFocus(text: string) {
        if (this.patients) return;
        this.focusNotes = [...this.focusNotes, { at: this.lines.length, text }].slice(-6);
        for (const id of this.ready.keys()) this.inject(id, text);
    }

    /** Runs once the character's current turn is over: their text model's reply, or their voice response. */
    private whenTurnEnds(id: CharacterId, run: () => void) {
        let done = false;
        const once = () => { if (!done) { done = true; run(); } };
        if (this.hasBrain(id)) {
            const started = Date.now();
            const check = () => {
                if (this.signal.aborted) return;
                if (!this.thinking.has(id) || Date.now() - started > 60_000) once();
                else setTimeout(check, 100);
            };
            setTimeout(check, 0);
            return;
        }
        this.afterResponse.set(id, [...(this.afterResponse.get(id) ?? []), once]);
        // Should the end of the response go unnoticed, the result still arrives.
        setTimeout(once, 10_000);
    }

    /** Hands a computer call's result back; once the reply's calls are all back, the character continues. */
    finishComputerCall(id: CharacterId, callId: string, result: object) {
        const output = JSON.stringify(result);
        const left = Math.max(0, (this.pendingComputerCalls.get(id) ?? 1) - 1);
        this.pendingComputerCalls.set(id, left);
        if (this.hasBrain(id)) {
            this.toolItems.get(id)?.push({ at: this.lines.length, item: { type: "function_call_output", call_id: callId, output } });
            if (left === 0) void this.think(id);
            return;
        }
        const session = this.ready.get(id);
        if (!session || session.dc.readyState !== "open") return;
        session.dc.send(JSON.stringify({ type: "conversation.item.create", item: { type: "function_call_output", call_id: callId, output } }));
        if (left === 0) session.dc.send(JSON.stringify({ type: "response.create", response: { output_modalities: this.outputs(id) } }));
    }

    setPatientStyle(style: PatientStyle) {
        this.patientStyle = style;
        if (!this.patients) return;
        for (const [id, session] of this.ready) this.sendInstructions(id, session);
    }

    private patientInstructions(id: CharacterId) {
        const patientCase = this.datasetCases.get(id);
        // A personality set by the trainer replaces the case's own manner.
        const ownManner = this.patientStyle.temperament === "case";
        const base = patientCase
            ? datasetPatientInstructions(CHARACTER_BY_ID[id], patientCase, ownManner)
            : patientInstructions(CHARACTER_BY_ID[id], ownManner);
        return patientStyleHeadline(this.patientStyle) + base + patientStyleInstructions(this.patientStyle);
    }

    /** Lets a text model write a character's replies, or (null) hands them back to the realtime model. */
    setBrainModel(id: CharacterId, model: string | null) {
        const hadBrain = this.hasBrain(id);
        // A reply still running belongs to the old way of answering.
        if (hadBrain !== Boolean(model)) this.stop(id);
        this.brainModels.set(id, model);
        if (hadBrain === this.hasBrain(id)) return;
        const session = this.ready.get(id);
        if (!session) return;
        this.sendInstructions(id, session);
        // Back on their realtime model, they missed what was said meanwhile.
        if (hadBrain) {
            for (const line of this.lines.slice(-HISTORY_FOR_LATE_JOINERS)) {
                if (line.speaker !== CHARACTER_BY_ID[id].name) this.inject(id, `[${line.speaker}]: ${line.text}`);
            }
        }
    }

    setMode(mode: ConversationMode) {
        if (this.mode === mode) return;
        this.mode = mode;
        for (const [id, session] of this.ready) this.sendInstructions(id, session);
    }

    setMuted(muted: boolean) {
        if (this.muted === muted) return;
        this.muted = muted;
        for (const [id, session] of this.ready) {
            session.audioEl.muted = muted;
            this.sendInstructions(id, session);
        }
        if (muted) {
            this.stopVoice();
            if (this.speaking) this.setSpeaking(null);
        } else {
            this.preloadSounds();
        }
    }

    updateSettings(settings: string, speed: number, language: string | null, autoSpeed = false) {
        this.settings = settings;
        this.speed = speed;
        this.autoSpeed = autoSpeed;
        this.language = language;
        for (const [id, session] of this.ready) this.sendInstructions(id, session);
        this.preloadSounds();
    }

    async enableMicrophone() {
        if (!this.microphone) {
            const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
            if (this.signal.aborted) {
                stream.getTracks().forEach((track) => track.stop());
                this.signal.throwIfAborted();
            }
            this.microphone = stream;
        }
        this.setMicrophoneMuted(false);
        await this.attachMicrophone();
    }

    setMicrophoneMuted(muted: boolean) {
        this.microphone?.getAudioTracks().forEach((track) => { track.enabled = !muted; });
    }

    async setAddressee(id: CharacterId) {
        if (this.addressee !== id) {
            this.addressee = id;
            this.callbacks.onAddresseeChange(id);
        }
        await this.attachMicrophone();
    }

    /** Sends a typed message; `shown` is what the transcript shows when that differs from what the character reads. */
    /** What the user typed, with any attached files: pictures are shown to the character, documents read. */
    /**
     * The user's last question is answered again (after they deleted the answer or changed what came
     * before): it is not added to the conversation a second time.
     */
    async askAgain(text: string, files: Attachment[] = []) {
        const target = addressedCharacter(text) ?? this.addressee;
        this.interruptAll();
        this.callbacks.onHands([]);
        await this.setAddressee(target);
        const attachments = (await Promise.all(files.map((file) => aiAttachmentOf(file)))).filter((file): file is AiAttachment => Boolean(file));
        const squeeze = (value: string) => value.replace(/\s+/g, " ").trim().toLowerCase();
        const last = this.lines.at(-1);
        if (last && last.speaker.startsWith("User") && squeeze(last.text).startsWith(squeeze(text).slice(0, 160))) {
            if (attachments.length) last.attachments = attachments;
        } else {
            this.addLine(`User to ${CHARACTER_BY_ID[target].name}`, text);
            if (attachments.length) this.lines[this.lines.length - 1].attachments = attachments;
        }
        if (this.hasBrain(target)) {
            void this.think(target, { quick: true });
            return;
        }
        const session = await this.connect(target);
        this.signal.throwIfAborted();
        const documents = attachments.filter((file) => file.kind !== "image").map((file) => describeForAi(file, 12_000)).join("\n\n");
        const pictures = attachments.filter((file) => file.dataUrl).map((file) => file.dataUrl!);
        sendRealtimeText(session.dc, [`[The user asks this again and wants a fresh answer, from what the conversation is now:]\n${text}`, documents].filter(Boolean).join("\n\n"), pictures);
    }

    /** context: told along with the text (e.g. the shared whiteboard), but not used to tell who is addressed. */
    async sendText(typed: string, shown = typed, files: { meta: Attachment; ai: AiAttachment }[] = [], context = "") {
        const target = addressedCharacter(typed) ?? this.addressee;
        const text = context ? `${typed}\n\n${context}` : typed;
        const attachments = files.map((file) => file.ai);
        const metas = files.map((file) => file.meta);
        this.interruptAll();
        this.callbacks.onHands([]);
        await this.setAddressee(target);
        if (this.hasBrain(target)) {
            this.recordUserLine(text, target, target, attachments);
            this.callbacks.onUserText(shown, metas);
            void this.think(target, { quick: true });
            return;
        }
        let session: Session;
        try {
            session = await this.connect(target);
        } catch (error) {
            // OpenAI just turned out to be out: Claude answers this message.
            if (!this.openAiDown) throw error;
            this.recordUserLine(text, target, target, attachments);
            this.callbacks.onUserText(shown, metas);
            void this.think(target, { quick: true });
            return;
        }
        this.signal.throwIfAborted();
        this.tellVideoPosition(target);
        this.recordUserLine(text, target, target, attachments);
        this.callbacks.onUserText(shown, metas);
        // The voice model's memory is short: documents are cut shorter for it.
        const documents = attachments.filter((file) => file.kind !== "image").map((file) => describeForAi(file, 12_000)).join("\n\n");
        const pictures = attachments.filter((file) => file.dataUrl).map((file) => file.dataUrl!);
        const note = attachments.filter((file) => file.kind === "image").map((file) => describeForAi(file, 0)).join(" ");
        sendRealtimeText(session.dc, [text, note, documents].filter(Boolean).join("\n\n"), pictures);
    }

    /** The user gives the floor to someone who raised their hand. */
    async letSpeak(id: CharacterId, teaser: string) {
        this.callbacks.onHands([]);
        this.interruptAll();
        if (this.hasBrain(id)) {
            void this.setAddressee(id);
            void this.think(id, { instructions: interjectionInstructions(CHARACTER_BY_ID[id], this.settingsWithMemory(), teaser, true) });
            return;
        }
        const session = await this.connect(id);
        this.signal.throwIfAborted();
        // The user will most likely answer whoever just spoke.
        void this.setAddressee(id);
        session.dc.send(JSON.stringify({
            type: "response.create",
            response: {
                output_modalities: this.outputs(id),
                instructions: interjectionInstructions(CHARACTER_BY_ID[id], this.settingsWithMemory(), teaser),
            },
        }));
    }

    /** Tells the character how the sketch went, so they explain it (or apologise). */
    finishDiagram(id: CharacterId, callId: string, result: object) {
        this.sketching = false;
        if (this.hasBrain(id)) {
            this.toolItems.get(id)?.push({ at: this.lines.length, item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) } });
            void this.think(id);
            return;
        }
        const session = this.ready.get(id);
        if (!session || session.dc.readyState !== "open") return;
        session.dc.send(JSON.stringify({
            type: "conversation.item.create",
            item: { type: "function_call_output", call_id: callId, output: JSON.stringify(result) },
        }));
        session.dc.send(JSON.stringify({ type: "response.create", response: { output_modalities: this.outputs(id) } }));
    }

    setVideoContext(context: string | null, position: (() => string | null) | null) {
        if (context === this.videoContext) return;
        this.videoContext = context;
        this.videoPosition = position;
        this.videoHeard = [];
        this.videoFrame = null;
        this.videoCue = null;
        const line = context ?? "[Video] The user closed the video.";
        if (!this.patients) for (const id of this.ready.keys()) this.inject(id, line);
        // The memory notes what was watched together, so the views the friends formed about it have something to hang on.
        if (context && !this.patients) remember("[Video]", context.split("\n")[0].replace(/^\[Video\]\s*/, "").slice(0, 300));
    }

    setWatchTalk(talk: { still: () => string | null } | null) {
        if (Boolean(talk) === Boolean(this.watchTalk)) {
            this.watchTalk = talk;
            return;
        }
        this.watchTalk = talk;
        for (const [id, session] of this.ready) this.sendInstructions(id, session);
    }

    /** A line the user said while watching along: answered unless it was the video (or a character) heard again. */
    private async handleWatchTalk(heardBy: CharacterId, text: string) {
        // The video's own transcript of the same moment arrives about as late as the microphone's.
        await new Promise((resolve) => window.setTimeout(resolve, 1200));
        if (this.signal.aborted || !this.watchTalk) return;
        const video = this.videoHeard.filter((line) => !line.includes("(on screen)")).slice(-6).map((line) => line.replace(/^\[[\d:]+\]\s*/, "")).join(" ");
        const saying = this.performance ? this.performance.pieces.map((piece) => piece.text).join(" ") : "";
        if (isEcho(text, `${video} ${saying}`)) return;
        const target = addressedCharacter(text) ?? heardBy;
        // Talking over a character: they stop, as a friend would.
        this.interruptAll();
        this.callbacks.onHands([]);
        if (target !== this.addressee) await this.setAddressee(target);
        const frame = this.watchTalk.still();
        if (this.hasBrain(target)) {
            this.recordUserLine(text, target, heardBy);
            this.callbacks.onUserText(text);
            this.videoFrame = frame;
            void this.think(target, { quick: true });
            return;
        }
        const session = await this.connect(target);
        if (this.signal.aborted) return;
        this.tellVideoPosition(target);
        this.recordUserLine(text, target, heardBy);
        this.callbacks.onUserText(text);
        if (frame) {
            session.dc.send(JSON.stringify({
                type: "conversation.item.create",
                item: { type: "message", role: "user", content: [
                    { type: "input_text", text: "[The video on screen right now]" },
                    { type: "input_image", image_url: frame },
                ] },
            }));
        }
        this.inject(target, WATCH_TALK_NOTE);
        session.dc.send(JSON.stringify({ type: "response.create", response: { output_modalities: this.outputs(target) } }));
    }

    /** What the friends said lately (the last few of their lines), e.g. so a comment on the video is no repeat. */
    recentCharacterLines(count = 8) {
        return this.lines.filter((line) => !line.speaker.startsWith("User")).slice(-count).map((line) => `${line.speaker}: ${line.text.slice(0, 300)}`);
    }

    /** Watching along: a line the video just said; everyone hears it, as they would on the sofa. */
    noteVideoHeard(line: string) {
        if (!this.videoContext || this.patients) return;
        this.videoHeard.push(line);
        if (this.videoHeard.length > VIDEO_HEARD_KEPT) this.videoHeard.splice(0, this.videoHeard.length - VIDEO_HEARD_KEPT);
        for (const id of this.ready.keys()) this.inject(id, `[The video says] ${line}`);
    }

    /** Watching along: what the video model saw in the last few seconds; everyone knows it, a striking moment is also told now. */
    noteVideoSeen(line: string, notable: boolean) {
        if (!this.videoContext || this.patients) return;
        this.videoHeard.push(line);
        if (this.videoHeard.length > VIDEO_HEARD_KEPT) this.videoHeard.splice(0, this.videoHeard.length - VIDEO_HEARD_KEPT);
        // Every few seconds into every voice session would fill them up: only what stands out goes there.
        if (notable) for (const id of this.ready.keys()) this.inject(id, `[The video shows] ${line}`);
    }

    /** Watching along: a character says something about the moment the video is at. */
    async commentOnVideo(id: CharacterId, about: string, frame: string | null, size: CommentSize = "short") {
        // Not over someone else (or while the user is being answered).
        if (this.speaking || this.voicing || this.thinking.size || this.sketching || this.patients) return;
        this.videoCommenter = id;
        const instructions = videoCommentInstructions(CHARACTER_BY_ID[id], this.settingsWithMemory(), about, this.recentCharacterLines(6), this.hasBrain(id), size);
        if (this.hasBrain(id)) {
            this.videoFrame = frame;
            // The talk would otherwise end with this character's own last comment, and a model tends to say it again.
            this.videoCue = `[The video plays on${this.videoPosition?.() ? `, now at ${this.videoPosition?.()}` : ""}] Your next comment, about: ${about}. You remember what you said about the video so far: build on it, never say it again.`;
            void this.think(id, { instructions, quick: true });
            return;
        }
        const session = await this.connect(id);
        if (this.signal.aborted || this.speaking || this.voicing) return;
        if (frame) {
            session.dc.send(JSON.stringify({
                type: "conversation.item.create",
                item: { type: "message", role: "user", content: [
                    { type: "input_text", text: "[The video on screen right now]" },
                    { type: "input_image", image_url: frame },
                ] },
            }));
        }
        session.dc.send(JSON.stringify({ type: "response.create", response: { output_modalities: this.outputs(id), instructions } }));
    }

    /** Tells the addressed character where the user is in the video, right before their turn. */
    private tellVideoPosition(id: CharacterId) {
        const position = this.videoContext && !this.patients ? this.videoPosition?.() : null;
        if (position) this.inject(id, `[Video position] ${position}`);
    }

    dismissHands() {
        this.directorRun += 1;
        this.pendingHands = null;
        this.callbacks.onHands([]);
    }

    dispose() {
        this.directorRun += 1;
        this.microphone?.getTracks().forEach((track) => track.stop());
        this.microphone = null;
        for (const session of this.ready.values()) session.dispose();
        for (const controller of this.thinking.values()) controller.abort();
        this.stopVoice();
    }

    connect(id: CharacterId) {
        let pending = this.sessions.get(id);
        if (pending) return pending;
        if (this.openAiDown) return Promise.reject(new Error(OPENAI_DOWN));

        const character = CHARACTER_BY_ID[id];
        pending = (async () => {
            const session = await startRealtimeVoiceSession({
                microphone: false,
                sendAudio: true,
                voice: character.voice,
                signal: this.signal,
                onUserSpeechStart: () => this.handleUserSpeechStart(),
                onUserTextDone: (text) => this.handleUserTranscript(id, text),
                onAssistantTextDelta: (delta) => {
                    const text = (this.replies.get(id) ?? "") + delta;
                    this.replies.set(id, text);
                    this.callbacks.onReplyDelta(id, withoutStageDirections(text));
                    this.voiceAlong(id, delta);
                },
                onAssistantTextDone: () => this.handleReplyDone(id),
                onAudioStart: () => this.setSpeaking(id),
                onAudioDone: () => { if (this.speaking === id) this.setSpeaking(null); },
                onFunctionCall: (call) => this.handleFunctionCall(id, call),
                onFunctionCallStart: (name) => this.callbacks.onToolStart?.(id, name),
                onResponseDone: () => {
                    const waiting = this.afterResponse.get(id) ?? [];
                    this.afterResponse.delete(id);
                    for (const run of waiting) run();
                },
            });
            await waitForOpen(session.dc);
            this.signal.throwIfAborted();
            this.ready.set(id, session);
            session.audioEl.muted = this.muted;
            this.sendInstructions(id, session);
            // A patient starts their own consultation with nothing else in mind.
            if (!this.patients) {
                // Late joiners catch up on what was said before they connected.
                for (const line of this.lines.slice(-HISTORY_FOR_LATE_JOINERS)) {
                    if (line.speaker !== character.name) this.inject(id, `[${line.speaker}]: ${line.text}`);
                }
                if (this.videoContext) this.inject(id, this.videoContext);
                // Something real and recent to talk about; it arrives a moment later, without delaying the call.
                void loadFeed(id).then((feed) => {
                    if (!this.signal.aborted && feed.videos.length) this.inject(id, describeFeed(feed));
                }).catch(() => {});
            }
            // Not attachMicrophone(): it waits for this very connection and would never resolve.
            if (id === this.addressee) await this.routeMicrophone();
            return session;
        })();
        pending.catch((error) => {
            this.sessions.delete(id);
            if (isOpenAiOutOfCredit(error)) {
                this.markOpenAiDown();
                return;
            }
            if (!this.signal.aborted) this.callbacks.onConnectionError(id, error);
        });
        this.sessions.set(id, pending);
        return pending;
    }

    private async attachMicrophone() {
        if (!this.microphone || this.openAiDown) return;
        try {
            await this.connect(this.addressee);
        } catch (error) {
            // Without OpenAI there is no listening; typed messages still work.
            if (this.openAiDown) return;
            throw error;
        }
        await this.routeMicrophone();
    }

    /** Sends the mic to the addressee's session only, among those already connected. */
    private async routeMicrophone() {
        const track = this.microphone?.getAudioTracks()[0] ?? null;
        if (!track) return;
        await Promise.all([...this.ready].map(([id, session]) =>
            session.setMicrophoneTrack(id === this.addressee ? track : null)));
    }

    private sendInstructions(id: CharacterId, session: Session) {
        if (session.dc.readyState !== "open") return;
        if (this.hasBrain(id)) {
            // Only listens: transcribes the user and never answers by itself.
            session.dc.send(JSON.stringify({
                type: "session.update",
                session: {
                    type: "realtime",
                    output_modalities: ["text"],
                    instructions: "You only listen. Never reply.",
                    audio: {
                        input: {
                            transcription: { model: "gpt-4o-mini-transcribe", ...(this.transcriptionLanguage ? { language: this.transcriptionLanguage } : {}) },
                            turn_detection: { type: "server_vad", create_response: false, interrupt_response: false },
                        },
                    },
                    tools: [],
                },
            }));
            return;
        }
        session.dc.send(JSON.stringify({
            type: "session.update",
            session: {
                type: "realtime",
                output_modalities: this.outputs(id),
                instructions: this.patients ? this.patientInstructions(id) : characterInstructions(CHARACTER_BY_ID[id], this.settingsWithMemory()),
                // Real time-stretching; asking for a slower pace in the instructions barely works.
                audio: {
                    // Guessing the language per utterance mistakes short or quiet German for Japanese or Swedish.
                    input: {
                        transcription: { model: "gpt-4o-mini-transcribe", ...(this.transcriptionLanguage ? { language: this.transcriptionLanguage } : {}) },
                        // Answers by itself again, in case a text model wrote this character's replies before;
                        // not while watching along (what it hears may be the video: see handleWatchTalk).
                        turn_detection: { type: "server_vad", create_response: !this.watchTalk, interrupt_response: !this.watchTalk },
                    },
                    // The realtime voice takes 0.25–1.5.
                    output: { speed: this.autoSpeed ? AUTO_REALTIME_SPEED : Math.min(1.5, this.speed) },
                },
                tools: this.functionTools(),
                tool_choice: "auto",
            },
        }));
    }

    private inject(id: CharacterId, text: string) {
        // A character with their own model reads the whole conversation on every reply instead.
        if (this.hasBrain(id)) return;
        const session = this.ready.get(id);
        if (!session || session.dc.readyState !== "open") return;
        session.dc.send(JSON.stringify({
            type: "conversation.item.create",
            item: { type: "message", role: "system", content: [{ type: "input_text", text }] },
        }));
    }

    private injectIntoOthers(exceptId: CharacterId, text: string) {
        // Patients are in separate consultations and don't hear each other.
        if (this.patients) return;
        for (const id of this.ready.keys()) if (id !== exceptId) this.inject(id, text);
    }

    /** Adds to the conversation and to the long-term memory. */
    private addLine(speaker: string, text: string) {
        this.lines.push({ speaker, text });
        // A role-play consultation says nothing about the user's own life.
        if (!this.patients) remember(speaker, text);
    }

    /** The user's settings plus what the group remembers from earlier conversations and the user's calendar. */
    private settingsWithMemory() {
        const mode = this.mode === "professional" ? `\n\n${PROFESSIONAL_RULES}` : "";
        const computer = this.patients ? "" : `\n\n${this.computerNote ?? COMPUTER_OFFLINE_NOTE}`;
        const work = todoContext();
        return `${this.settings}\n\n${memoryContext()}\n\n${calendarContext()}${work ? `\n\n${work}` : ""}${mode}${computer}`;
    }

    private recordUserLine(text: string, to: CharacterId, heardBy: CharacterId, attachments: AiAttachment[] = []) {
        this.videoCommenter = null;
        const speaker = `User to ${CHARACTER_BY_ID[to].name}`;
        this.addLine(speaker, text);
        if (attachments.length) this.lines[this.lines.length - 1].attachments = attachments;
        const names = attachments.length ? ` [attached: ${attachments.map((file) => file.name).join(", ")}]` : "";
        this.injectIntoOthers(heardBy, `[${speaker}]: ${text}${names}`);
    }

    private stop(id: CharacterId) {
        const session = this.ready.get(id);
        const open = session?.dc.readyState === "open";
        if (this.hasBrain(id)) {
            this.thinking.get(id)?.abort();
        } else {
            if (!open) return;
            // The text of a reply finishes before its audio; cancel only what is still running.
            if (this.replies.has(id)) session!.dc.send(JSON.stringify({ type: "response.cancel" }));
            if (this.speaking === id && !this.expressiveVoice(id)) {
                session!.dc.send(JSON.stringify({ type: "output_audio_buffer.clear" }));
            }
        }
        if (this.voicing === id) this.stopVoice();
        this.streamed.delete(id);
        const partial = withoutStageDirections(this.replies.get(id) ?? "");
        this.replies.delete(id);
        if (partial) {
            const name = CHARACTER_BY_ID[id].name;
            this.addLine(name, `${partial} (interrupted)`);
            this.injectIntoOthers(id, `[${name}]: ${partial} (interrupted)`);
        }
        this.callbacks.onReplyStopped(id);
    }

    /**
     * The user skips the voice of the reply being spoken (or about to be): it is silent at once. A reply written by
     * the character's own model is still written to the end, only without its voice; a live voice reply ends there.
     * The next reply speaks again.
     */
    skipVoice() {
        const id = this.voicing ?? this.speaking ?? this.thinkingId;
        if (!id) return;
        const run = this.thinking.get(id);
        if (run) this.silenced.add(run);
        if (this.voicing) this.stopVoice();
        // A live voice (the realtime session speaking itself) can't go on silently: it ends here.
        if (!this.hasBrain(id) && !this.expressiveVoice(id) && (this.replies.has(id) || this.speaking === id)) this.stop(id);
        if (this.speaking) this.setSpeaking(null);
    }

    /** Only one voice at a time: whoever starts talking cuts off the others. */
    private interruptAll(except?: CharacterId) {
        this.directorRun += 1;
        this.pendingHands = null;
        // Only sessions that are producing something; cancelling an idle one is an API error.
        const active = new Set([...this.replies.keys(), ...(this.speaking ? [this.speaking] : []), ...(this.voicing ? [this.voicing] : [])]);
        for (const id of active) if (id !== except) this.stop(id);
        if (this.speaking && this.speaking !== except) {
            this.speaking = null;
            this.callbacks.onSpeakingChange(null);
        }
    }

    private handleUserSpeechStart() {
        // Could be the video through the microphone: decided once the words are known (handleWatchTalk).
        if (this.watchTalk) return;
        if (this.hasBrain(this.addressee)) warmUpBrain();
        // The addressed session handles its own barge-in; silence everyone else.
        this.interruptAll(this.addressee);
        // An expressive voice and a model writing elsewhere are outside the session, so they are cut off here;
        // a voice that is playing only once the transcript shows it was really the user (see handleUserTranscript).
        if (this.voicing === this.addressee) {
            this.bargeInPending = true;
        } else if (this.thinking.has(this.addressee)) {
            this.stop(this.addressee);
            if (this.speaking === this.addressee) this.setSpeaking(null);
        }
        // Arrives before speech ends, i.e. before the automatic reply is created.
        this.tellVideoPosition(this.addressee);
        this.callbacks.onHands([]);
        this.callbacks.onUserSpeechStart();
    }

    private handleUserTranscript(heardBy: CharacterId, text: string) {
        if (this.watchTalk) {
            void this.handleWatchTalk(heardBy, text);
            return;
        }
        if (this.bargeInPending) {
            this.bargeInPending = false;
            if (this.voicing === heardBy) {
                const saying = this.performance?.id === heardBy ? this.performance.pieces.map((piece) => piece.text).join(" ") : "";
                // The character's own words, heard back: not the user, nothing to answer.
                if (isEcho(text, saying)) return;
                this.stop(heardBy);
                if (this.speaking === heardBy) this.setSpeaking(null);
            }
        }
        // A patient's name in a consultation does not call another patient.
        const target = (this.patients ? null : addressedCharacter(text)) ?? heardBy;
        this.recordUserLine(text, target, heardBy);
        this.callbacks.onUserText(text);
        if (target === heardBy) {
            if (this.hasBrain(heardBy)) void this.think(heardBy, { quick: true });
            return;
        }

        // "Jinx, what do you think?" said to Jenny: Jenny stops, Jinx answers.
        this.stop(heardBy);
        void this.setAddressee(target);
        if (this.hasBrain(target)) {
            void this.think(target, { quick: true });
            return;
        }
        void this.connect(target).then((session) => {
            if (this.signal.aborted) return;
            session.dc.send(JSON.stringify({ type: "response.create", response: { output_modalities: this.outputs(target) } }));
        });
    }

    private handleFunctionCall(id: CharacterId, call: { name: string; callId: string; arguments: string }) {
        if (isComputerTool(call.name) && !(this.computerNote && this.callbacks.onComputerCall)) {
            this.pendingComputerCalls.set(id, (this.pendingComputerCalls.get(id) ?? 0) + 1);
            this.finishComputerCall(id, call.callId, { ok: false, error: "The user's computer is not connected any more." });
            return;
        }
        if (isComputerTool(call.name)) {
            let args: Record<string, unknown> = {};
            try {
                args = JSON.parse(call.arguments);
            } catch {
                // The call then fails with a clear message from the bridge.
            }
            this.pendingComputerCalls.set(id, (this.pendingComputerCalls.get(id) ?? 0) + 1);
            this.dismissHands();
            this.callbacks.onComputerCall!({ id, callId: call.callId, name: call.name, args });
            return;
        }
        if (isHistoryTool(call.name)) {
            let args: Record<string, unknown> = {};
            try {
                args = JSON.parse(call.arguments);
            } catch {
                // The search then finds nothing and says so.
            }
            this.pendingComputerCalls.set(id, (this.pendingComputerCalls.get(id) ?? 0) + 1);
            this.dismissHands();
            const lookup = Promise.resolve()
                .then(() => this.callbacks.onHistoryCall?.({ id, callId: call.callId, name: call.name, args }) ?? { ok: false, error: "Not available." })
                .catch((error: unknown) => ({ ok: false, error: String(error) }));
            // Handed back once the turn that made the call is over, so its words aren't cut off.
            this.whenTurnEnds(id, () => void lookup.then((result) => this.finishComputerCall(id, call.callId, result)));
            return;
        }
        if (call.name !== DRAW_DIAGRAM_TOOL.name) return;
        let args: { request?: string; depth?: string; revise?: boolean } = {};
        try {
            args = JSON.parse(call.arguments);
        } catch {
            // Fall back to the last thing the user said.
        }
        const request = args.request?.trim() || [...this.lines].reverse().find((line) => line.speaker.startsWith("User"))?.text || "";
        this.sketching = true;
        this.dismissHands();
        const name = CHARACTER_BY_ID[id].name;
        this.addLine(name, `(sketches on the whiteboard: ${request})`);
        this.injectIntoOthers(id, `[${name}]: (sketches on the shared whiteboard: ${request})`);
        this.callbacks.onDiagramRequest({
            id,
            callId: call.callId,
            request,
            depth: args.depth === "rich" ? "rich" : "simple",
            revise: args.revise === true,
            lines: this.lines.slice(-14),
        });
    }

    /**
     * Speaks an expressive reply while it is still being written: each finished sentence goes
     * to the voice service at once, so the first is heard while the rest is written and voiced.
     */
    private voiceAlong(id: CharacterId, delta: string) {
        if (!this.expressiveVoice(id) || this.hasBrain(id) || this.muted) return;
        let stream = this.streamed.get(id);
        if (!stream) {
            stream = { unspoken: "", pieces: 0 };
            this.streamed.set(id, stream);
            this.startPerformance(id);
        } else if (this.performance?.id !== id) {
            // Stopped meanwhile (interrupted); the rest of this reply stays unspoken.
            return;
        }
        stream.unspoken += delta;
        // At most three pieces, as few requests as possible to the voice service (it takes 3 at a time
        // for the whole site): the first sentence at once so the voice starts early, then a long middle
        // part, and the rest when the reply is done.
        if (stream.pieces >= 2) return;
        const piece = takeSegment(stream.unspoken, stream.pieces ? 400 : 40);
        if (!piece) return;
        this.addPiece(speakable(piece[0]));
        stream.pieces += 1;
        stream.unspoken = piece[1];
    }

    private handleReplyDone(id: CharacterId) {
        const performance = (this.replies.get(id) ?? "").trim();
        const text = withoutStageDirections(performance);
        this.replies.delete(id);
        const stream = this.streamed.get(id);
        this.streamed.delete(id);
        if (!text) {
            if (stream && this.performance?.id === id) this.finishPerformance();
            return;
        }
        // The rest of a reply voiced while it was written; a character with their own model is performed by think().
        if (stream && this.performance?.id === id) {
            if (speakable(stream.unspoken).trim()) this.addPiece(speakable(stream.unspoken));
            this.finishPerformance();
        } else if (!stream && this.expressiveVoice(id) && !this.hasBrain(id) && !this.muted) this.perform(id, performance);
        const name = CHARACTER_BY_ID[id].name;
        this.addLine(name, text);
        this.injectIntoOthers(id, `[${name}]: ${speakable(text)}`);
        this.callbacks.onReplyDone(id, text);
        void this.askDirector(id);
    }

    private setSpeaking(id: CharacterId | null) {
        if (id) {
            this.interruptAll(id);
            // A paused voice (Pause button, Space, or the browser itself) would stay
            // silent for every later reply while the transcript still shows up.
            const audio = this.ready.get(id)?.audioEl;
            if (audio?.paused) {
                void audio.play().catch((error) => console.error(`${CHARACTER_BY_ID[id].name}'s voice could not resume:`, error));
            }
        }
        this.speaking = id;
        this.callbacks.onSpeakingChange(id);
        if (!id && this.pendingHands) this.showHands(this.pendingHands);
    }

    private showHands(hands: RaisedHand[]) {
        this.pendingHands = null;
        this.callbacks.onHands(hands);
        // Connect early so the floor can be given without a handshake delay.
        for (const hand of hands) void this.connect(hand.id).catch(() => {});
    }

    /** Plays a whole reply with stage directions in the character's expressive voice. */
    private perform(id: CharacterId, performance: string) {
        this.startPerformance(id);
        this.addPiece(performance);
        this.finishPerformance();
    }

    private startPerformance(id: CharacterId) {
        this.stopVoice();
        this.voicing = id;
        this.performance = { id, pieces: [], index: 0, finished: false, abort: new AbortController() };
    }

    /** Queues the next piece of the reply; a `sound` bridges the pause before the words. */
    private addPiece(text: string, sound = false) {
        const performance = this.performance;
        if (!performance || !withoutStageDirections(text)) return;
        performance.pieces.push({ text: text.trim(), sound });
        const index = performance.pieces.length - 1;
        if (index === performance.index) this.playPiece();
        // Queued behind the pieces before it (see loadPiece), so it never adds a parallel request.
        else this.loadPiece(index);
    }

    /**
     * Fetches a piece's audio, one piece after the other: the next download starts once the
     * one before is complete (usually long before it has been heard). So each listener holds at
     * most one place with the voice service, which takes only 3 requests at a time for the whole
     * site, and a place it can't give back early (the server never learns that a listener left).
     */
    private loadPiece(index: number) {
        const performance = this.performance;
        const piece = performance?.pieces[index];
        if (!performance || !piece || piece.audio) return piece;
        const audio = new Audio();
        audio.preload = "auto";
        audio.setAttribute("playsinline", "true");
        // The mouth follows this voice (see voiceMeter).
        watchElement(audio);
        piece.audio = audio;
        const url = this.voiceUrl(performance.id, piece.text);
        const before = index > 0 ? performance.pieces[index - 1].loaded : undefined;
        let ready!: () => void;
        piece.ready = new Promise<void>((resolve) => { ready = resolve; });
        piece.loaded = (before ?? Promise.resolve()).catch(() => {})
            .then(() => streamVoice(url, audio, performance.abort.signal, ready));
        // Playing waits for the stream to begin; a failed download is handled where it plays.
        piece.ready = Promise.race([piece.ready, piece.loaded]);
        // Starts the next download as soon as this one is done.
        void piece.loaded.then(() => { if (this.performance === performance) this.loadPiece(index + 1); }, () => {});
        return piece;
    }

    private voiceUrl(id: CharacterId, text: string) {
        const character = CHARACTER_BY_ID[id];
        // Faster than normal is done by the browser while playing (the voice service stops at 1.2, and a normal-speed
        // file is cached for every speed).
        const speed = this.autoSpeed ? 1 : Math.min(1, this.speed);
        return `/api/voice?${new URLSearchParams({ voice: this.expressiveVoice(id) ?? character.textVoice ?? character.voice, text, speed: String(speed) })}`;
    }

    /**
     * Loads the bridging sounds ahead, so one plays the instant it is picked (the same URL
     * is then cached). One at a time: the voice service limits simultaneous requests,
     * and a real answer must not lose its turn to a preload.
     */
    private preloadSounds() {
        // Patients answer without bridging sounds.
        if (this.preloadingSounds || this.muted || this.patients) return;
        const urls = CHARACTERS
            .filter((character) => character.brainModel)
            .flatMap((character) => this.soundsFor(character.id).map((sound) => this.voiceUrl(character.id, sound.text)))
            .filter((url) => !this.preloaded.has(url));
        const next = () => {
            const url = urls.shift();
            this.preloadingSounds = Boolean(url) && !this.signal.aborted && !this.muted;
            if (!url || !this.preloadingSounds) return;
            if (this.performance || this.thinking.size) {
                // Someone is answering; their voice comes first. Try again in a moment.
                urls.unshift(url);
                window.setTimeout(next, 1500);
                return;
            }
            const audio = new Audio();
            audio.preload = "auto";
            audio.oncanplaythrough = audio.onerror = () => {
                audio.oncanplaythrough = audio.onerror = null;
                next();
            };
            audio.src = url;
            this.preloaded.set(url, audio);
        };
        next();
    }

    private finishPerformance() {
        if (!this.performance) return;
        this.performance.finished = true;
        if (this.performance.index >= this.performance.pieces.length) this.endPerformance();
    }

    private playPiece() {
        const performance = this.performance;
        const piece = performance ? this.loadPiece(performance.index) : undefined;
        const audio = piece?.audio;
        if (!performance || !piece || !audio) return;
        const { id } = performance;
        const next = () => {
            if (this.performance !== performance) return;
            performance.index += 1;
            if (performance.index < performance.pieces.length) this.playPiece();
            else if (performance.finished) this.endPerformance();
            // The rest is still being written: the mouth rests until it is heard.
            else if (this.speaking === id) this.callbacks.onSpeakingChange(null);
        };
        // While the voice waits for audio, the mouth rests (the character still holds the floor).
        audio.onwaiting = () => {
            if (this.performance === performance && this.speaking === id) this.callbacks.onSpeakingChange(null);
        };
        // Fires again after a pause; only the first start makes them the speaker.
        audio.onplaying = () => {
            if (this.performance !== performance) return;
            if (this.speaking !== id) this.setSpeaking(id);
            else this.callbacks.onSpeakingChange(id);
            // The thinking look lasts through a bridging sound until the actual answer starts.
            if (!performance.pieces[performance.index]?.sound && this.thinkingId === id) this.setThinking(null);
        };
        audio.onended = () => {
            URL.revokeObjectURL(audio.src);
            next();
        };
        const failed = (error: unknown) => {
            if (this.performance !== performance) return;
            // Two more tries a moment apart (the voice service refuses requests when busy), then skip the piece.
            if ((piece.retried ?? 0) < 2) {
                piece.retried = (piece.retried ?? 0) + 1;
                piece.audio = piece.loaded = undefined;
                window.setTimeout(() => { if (this.performance === performance) this.playPiece(); }, 800 * piece.retried);
                return;
            }
            console.error(`${CHARACTER_BY_ID[id].name}'s voice failed:`, error);
            next();
        };
        audio.onerror = () => failed(audio.error);
        // Not downloaded yet: the mouth rests until the voice is heard.
        if (!audio.src && this.speaking === id) this.callbacks.onSpeakingChange(null);
        void piece.ready!.then(() => {
            if (this.performance !== performance) return;
            const rate = piece.sound ? 1 : this.autoSpeed ? autoRate(piece.text) : Math.max(1, this.speed);
            audio.defaultPlaybackRate = rate;
            audio.playbackRate = rate;
            audio.preservesPitch = true;
            return audio.play().catch((error) => {
                if (this.performance !== performance) return;
                console.error(`${CHARACTER_BY_ID[id].name}'s voice could not play:`, error);
                next();
            });
        }, failed);
    }

    private endPerformance() {
        const id = this.performance?.id;
        this.performance = null;
        this.voicing = null;
        if (id && this.thinkingId === id && !this.thinking.has(id)) this.setThinking(null);
        if (id && this.speaking === id) this.setSpeaking(null);
        else if (this.pendingHands && !this.speaking) this.showHands(this.pendingHands);
    }

    private stopVoice() {
        this.voicing = null;
        this.performance?.abort.abort();
        if (this.thinkingId && !this.thinking.has(this.thinkingId)) this.setThinking(null);
        for (const { audio } of this.performance?.pieces ?? []) {
            if (!audio) continue;
            audio.onplaying = audio.onended = audio.onerror = audio.onwaiting = null;
            audio.pause();
            if (audio.src.startsWith("blob:")) URL.revokeObjectURL(audio.src);
            audio.removeAttribute("src");
            audio.load();
        }
        this.performance = null;
    }

    /**
     * Has a character's own model write the reply to the conversation so far,
     * speaking each finished piece while the rest is still being written.
     *
     * For the user's turns (`quick`), a small fast model runs alongside: it either
     * answers at once when that is enough (small talk, banter), or names a sound
     * to make right away (a breath, "hmm", a laugh, or nothing) while the big
     * model, already running, writes the real answer. No time is lost either way.
     */
    private async think(id: CharacterId, { instructions, quick = false }: { instructions?: string; quick?: boolean } = {}) {
        const character = CHARACTER_BY_ID[id];
        this.interruptAll(id);
        this.thinking.get(id)?.abort();
        const controller = new AbortController();
        this.thinking.set(id, controller);
        const signal = AbortSignal.any([this.signal, controller.signal]);
        const deepController = new AbortController();
        const reactController = new AbortController();
        this.setThinking(id);
        const activity: BrainActivity = { id, since: Date.now() };
        let thoughts = "";
        const showActivity = () => { if (this.thinking.get(id) === controller) this.callbacks.onActivity?.(id, { ...activity }); };
        showActivity();
        let written = "";
        let unspoken = "";
        let spokeWords = false;
        const speak = (piece: string, sound = false) => {
            if (this.muted || this.silenced.has(controller)) return;
            if (!this.performance || this.performance.id !== id) this.startPerformance(id);
            this.addPiece(piece, sound);
            if (!sound) spokeWords = true;
        };
        // Speaks and shows a reply stream until it ends; false if it carried no text.
        const perform = async (events: AsyncGenerator<BrainEvent>) => {
            for await (const event of events) {
                if (event.type === "error") throw new Error("Brain stream failed");
                if (event.type === "search" && event.text) {
                    activity.search = event.text;
                    showActivity();
                }
                if (event.type === "thought" && event.text && !written) {
                    thoughts += event.text;
                    const gist = gistOfThoughts(thoughts);
                    if (gist && gist !== activity.thought) {
                        activity.thought = gist;
                        showActivity();
                    }
                }
                if (event.type === "tool_start" && event.name) this.callbacks.onToolStart?.(id, event.name);
                if (event.type === "call" && event.name && event.callId) {
                    this.toolItems.set(id, [...(this.toolItems.get(id) ?? []), {
                        at: this.lines.length,
                        item: { type: "function_call", call_id: event.callId, name: event.name, arguments: event.arguments ?? "{}" },
                    }]);
                    this.handleFunctionCall(id, { name: event.name, callId: event.callId, arguments: event.arguments ?? "{}" });
                }
                if (event.type !== "delta" || !event.text) continue;
                // The answer itself now shows what is going on.
                if (!written) this.callbacks.onActivity?.(id, null);
                written += event.text;
                unspoken += event.text;
                // Links stay in the text panel (clickable there); only the voice skips them.
                const shown = written;
                this.replies.set(id, shown);
                this.callbacks.onReplyDelta(id, withoutStageDirections(shown));
                // The first piece is short so the voice starts early; later ones longer for a natural flow.
                let piece: [string, string] | null;
                while ((piece = takeSegment(unspoken, spokeWords ? 220 : 40))) {
                    speak(speakable(piece[0]));
                    unspoken = piece[1];
                }
            }
            if (speakable(unspoken).trim()) speak(speakable(unspoken));
            return Boolean(written.trim());
        };
        this.replies.set(id, "");
        try {
            const input = await this.brainInput(id);
            const request = (body: object, abort: AbortController) => fetch("/api/brain", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ instructions: instructions ?? characterInstructions(character, this.settingsWithMemory(), true), input, ...body }),
                signal: AbortSignal.any([signal, abort.signal]),
            });
            const model = this.brainModel(id);
            // The user's requests get a forecast of how long the answer takes, shown on the timeline.
            const forecast: Promise<Forecast | null> = quick
                ? fetch("/api/brain", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ task: "estimate", model, mode: this.mode, instructions: "", input }),
                    signal,
                }).then((response) => response.ok ? response.json() as Promise<Forecast> : null).catch(() => null)
                : Promise.resolve(null);
            void forecast.then((estimate) => {
                if (!estimate) return;
                activity.estimate = estimate;
                showActivity();
            });
            // At work the large model gets the forecast as its time budget, so it is worth the short wait;
            // in casual talk it starts at once and the forecast is only shown.
            const budget = this.mode === "professional"
                ? await Promise.race([forecast, new Promise<null>((resolve) => setTimeout(() => resolve(null), FORECAST_TIMEOUT))])
                : null;
            signal.throwIfAborted();
            const deep = request({ model, mode: this.mode, budget, tools: this.functionTools() }, deepController);
            deep.catch(() => {});
            const sounds = this.soundsFor(id);
            // At work every answer gets the considered model, no quick reply.
            const decision = quick && sounds.length && this.mode === "casual" ? await this.decide(request({ task: "react", sounds, recent: this.recentSounds }, reactController)) : null;
            if (decision?.mode === "reply") {
                deepController.abort();
                if (!(await perform(decision.rest))) throw new Error("Empty quick reply");
            } else {
                reactController.abort();
                const sound = sounds.find((item) => item.id === decision?.sound);
                if (sound) {
                    speak(sound.text, true);
                    this.recentSounds = [...this.recentSounds, sound.id].slice(-4);
                }
                const response = await deep;
                if (!response.ok || !response.body) throw new Error(`Brain ${response.status}: ${await response.text()}`);
                await perform(brainEvents(response));
            }
            if (this.performance?.id === id) this.finishPerformance();
            else this.setThinking(null);
            this.handleReplyDone(id);
        } catch (error) {
            deepController.abort();
            reactController.abort();
            if (controller.signal.aborted || this.signal.aborted) {
                // Cut off; unless a new answer already took over, stop looking thoughtful.
                if (this.thinking.get(id) === controller) this.setThinking(null);
                return;
            }
            console.error(`${character.name} could not think:`, error);
            this.replies.delete(id);
            this.setThinking(null);
            if (this.performance?.id === id) this.finishPerformance();
            this.callbacks.onConnectionError(id, error);
        } finally {
            if (this.thinking.get(id) === controller) {
                this.thinking.delete(id);
                this.callbacks.onActivity?.(id, null);
            }
        }
    }

    /**
     * Waits for the fast model's decision, at most as long as the big model usually
     * needs to start; without one in time, the big model just answers.
     */
    private async decide(response: Promise<Response>) {
        try {
            const result = await Promise.race([
                (async () => {
                    const reply = await response;
                    if (!reply.ok || !reply.body) return null;
                    const events = brainEvents(reply);
                    // Read by hand: leaving a for-await loop would close the stream the reply still comes through.
                    for (;;) {
                        const { done, value: event } = await events.next();
                        if (done || event.type === "error") return null;
                        if (event.type === "decision") return { mode: event.mode, sound: event.sound, rest: events };
                    }
                })().catch(() => null),
                new Promise<null>((resolve) => window.setTimeout(() => resolve(null), DECISION_TIMEOUT)),
            ]);
            return result;
        } catch {
            return null;
        }
    }

    /** The character's sounds that fit the conversation language. */
    private soundsFor(id: CharacterId) {
        return (CHARACTER_BY_ID[id].sounds ?? [])
            .filter((sound) => !sound.lang || sound.lang === this.language)
            .map(({ id: soundId, text, vibe }) => ({ id: soundId, text, vibe }));
    }

    private setThinking(id: CharacterId | null) {
        if (this.thinkingId === id) return;
        this.thinkingId = id;
        this.callbacks.onThinkingChange?.(id);
    }

    /** The conversation as the character's model reads it: their own lines as theirs, everyone else's as heard. */
    private async brainInput(id: CharacterId) {
        const name = CHARACTER_BY_ID[id].name;
        const input: Record<string, unknown>[] = [];
        const feed = await loadFeed(id).catch(() => null);
        if (feed?.videos.length) input.push({ role: "developer", content: describeFeed(feed) });
        if (this.videoContext) input.push({ role: "developer", content: this.videoContext });
        const position = this.videoContext && !this.patients ? this.videoPosition?.() : null;
        if (position) input.push({ role: "developer", content: `[Video position] ${position}` });
        if (this.watchTalk) input.push({ role: "developer", content: WATCH_TALK_NOTE });
        if (this.videoHeard.length) input.push({ role: "developer", content: `[What the video said so far while you watched together, the newest last; lines marked (on screen) are what was seen]\n${this.videoHeard.join("\n")}` });
        if (this.videoFrame) {
            input.push({ role: "user", content: [{ type: "input_text", text: "[The video on screen right now]" }, { type: "input_image", image_url: this.videoFrame, detail: "low" }] });
            this.videoFrame = null;
        }

        // A call without its result (the user moved on before the sketch was done) would be rejected.
        const tools = this.toolItems.get(id) ?? [];
        const answered = new Set(tools.filter(({ item }) => item.type === "function_call_output").map(({ item }) => item.call_id));
        const start = Math.max(0, this.lines.length - BRAIN_HISTORY);
        for (let index = start; index <= this.lines.length; index++) {
            for (const { at, item } of tools) if (at === index && answered.has(item.call_id)) input.push(item);
            for (const note of this.focusNotes) if (note.at === index) input.push({ role: "developer", content: note.text });
            const line = this.lines[index];
            if (!line) continue;
            if (line.attachments?.length && line.speaker !== name) {
                // Documents as text; pictures only from the last part of the conversation (each request carries them).
                const documents = line.attachments.filter((file) => file.kind !== "image").map((file) => describeForAi(file, 60_000));
                const recent = index >= this.lines.length - 20;
                input.push({
                    role: "user",
                    content: [
                        { type: "input_text", text: [`[${line.speaker}]: ${line.text}`, ...documents].join("\n\n") },
                        ...line.attachments.filter((file) => file.kind === "image").map((file) => recent && file.dataUrl
                            ? { type: "input_image", image_url: file.dataUrl, detail: "auto" }
                            : { type: "input_text", text: describeForAi(file, 0) }),
                    ],
                });
                continue;
            }
            input.push(line.speaker === name
                ? { role: "assistant", content: line.text }
                : { role: "user", content: `[${line.speaker}]: ${line.text}` });
        }
        if (this.videoCue) {
            input.push({ role: "user", content: this.videoCue });
            this.videoCue = null;
        }
        return input;
    }

    private async askDirector(lastSpeakerId: CharacterId) {
        const run = ++this.directorRun;
        if (this.videoCommenter === lastSpeakerId) {
            this.videoCommenter = null;
            return;
        }
        // Other patients don't chime in on a consultation.
        if (this.patients) return;
        try {
            const response = await fetch("/api/director", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    lines: this.lines.slice(-12),
                    members: CHARACTERS.map(({ id, name, summary }) => ({ id, name, summary })),
                    lastSpeakerId,
                }),
                signal: this.signal,
            });
            const { hands } = await response.json() as { hands: RaisedHand[] };
            // Someone started talking meanwhile; the moment has passed.
            if (run !== this.directorRun || this.signal.aborted || this.sketching || [...this.pendingComputerCalls.values()].some(Boolean) || !hands.length) return;
            if (this.speaking || this.voicing) this.pendingHands = hands;
            else this.showHands(hands);
        } catch (error) {
            if (!this.signal.aborted) console.error("Director failed:", error);
        }
    }
}
