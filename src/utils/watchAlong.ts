// Watching a YouTube video together with the characters, live: they only know what has played so far.
// The user shares this tab once (like in a video call). Its sound goes to a transcription session
// (api/realtime-call.ts?mode=transcribe), which writes down what the video says a moment after it is said:
// those lines become subtitles (with pronunciation and a translation, for learning the language, see
// api/_watch.ts "gloss") and are told to the characters. From the shared picture a small still of the video is
// taken now and then; with the latest lines a small model decides whether a friend would say something now
// ("moment"), and only then does that character speak. Nothing reads the whole video ahead.

import { CHARACTERS, type CharacterId } from "../data/characters";

export type SubtitleLine = {
    id: string;
    /** Where in the video it was said (seconds). */
    at: number;
    text: string;
    final: boolean;
    original?: string;
    romanization?: string;
    translation?: string;
};

export type Commentary = "off" | "sometimes" | "often" | "very_often";

export type WatchAlongOptions = {
    /** The video's language as an ISO code, or "" to detect it. */
    language: string;
    /** The language the translation is in, e.g. "English". */
    target: string;
    /** Whether pronunciation or translation are wanted (otherwise lines are not glossed). */
    gloss: () => boolean;
    commentary: () => Commentary;
    /** What the friends said lately (so a comment is not a repeat). */
    recentTalk: () => string[];
    /** Where the video is now and whether it plays. */
    playback: () => { seconds: number; playing: boolean } | null;
    /** The player's place on the page, to cut the video out of the shared tab's picture. */
    playerRect: () => DOMRect | null;
    video: () => string;
    addressee: () => CharacterId;
    /** Whether the user watches to learn the video's language (the friends may point out words). */
    learning: () => boolean;
    onLines: (lines: SubtitleLine[]) => void;
    onHeard: (line: string) => void;
    onMoment: (who: CharacterId, about: string, frame: string | null) => void;
    onEnded: (reason: string | null) => void;
};

const MAX_LINES = 80;
/**
 * How chatty the friends are: the least time between two comments, between two questions to the deciding model,
 * and how many new lines of the video make a moment worth asking about (or a scene change; without either, a quiet
 * stretch is still looked at after `quiet` seconds, for what is on screen).
 */
const PACE: Record<Exclude<Commentary, "off">, { gap: number; ask: number; lines: number; quiet: number }> = {
    sometimes: { gap: 60, ask: 15, lines: 2, quiet: 60 },
    often: { gap: 20, ask: 9, lines: 1, quiet: 25 },
    very_often: { gap: 8, ask: 6, lines: 1, quiet: 12 },
};

export function formatClock(seconds: number) {
    const total = Math.max(0, Math.floor(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

async function brain<T>(body: object, signal: AbortSignal): Promise<T> {
    const response = await fetch("/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
        signal,
    });
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json() as Promise<T>;
}

/** The transcription model and hints for a language (the same as api/realtime-call.ts sets at the start). */
function transcriptionSettings(language: string) {
    return { model: "gpt-4o-transcribe", language, ...(language === "zh" ? { prompt: "简体中文。" } : {}) };
}

export async function startWatchAlong(options: WatchAlongOptions) {
    // Only Chrome and Edge can share a tab's sound. Safari and Firefox share no sound at all: there the video is
    // heard through the microphone straight away (and no picture is asked for).
    const tabSound = "userAgentData" in navigator;
    const stream = tabSound ? await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 4 },
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false, suppressLocalAudioPlayback: false },
        // Chrome: offer this very tab first; the video plays inside it.
        preferCurrentTab: true,
        selfBrowserSurface: "include",
        surfaceSwitching: "exclude",
        // A whole screen or a window has no tab sound; where the system allows, its sound can be shared instead.
        systemAudio: "include",
        windowAudio: "window",
    } as DisplayMediaStreamOptions) : new MediaStream();
    // No sound shared (a window or screen on a Mac, or the switch was off): listen through the microphone,
    // to the video playing from the speakers. Without echo cancellation, which would remove exactly that sound.
    let audioTrack = stream.getAudioTracks()[0];
    const viaMicrophone = !audioTrack;
    if (!audioTrack) {
        try {
            const microphone = await navigator.mediaDevices.getUserMedia({
                audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: true },
            });
            audioTrack = microphone.getAudioTracks()[0];
            stream.addTrack(audioTrack);
        } catch {
            stream.getTracks().forEach((track) => track.stop());
            throw new Error("No sound to listen to: share this tab with “Also share tab audio” switched on (Chrome or Edge), or allow the microphone.");
        }
    }

    const abort = new AbortController();
    const signal = abort.signal;
    const lines: SubtitleLine[] = [];
    const publish = () => options.onLines(lines.slice());
    const startedAt = new Map<string, number>();
    let lastComment = -Infinity;
    let lastAsk = -Infinity;
    let heardSinceAsk = 0;
    let sceneChanged = false;
    let asking = false;
    let ended = false;
    let commentTimer = 0;

    // The picture: a hidden video element plays the shared tab, a canvas cuts the player out of it.
    const screen = document.createElement("video");
    screen.muted = true;
    screen.playsInline = true;
    screen.srcObject = new MediaStream(stream.getVideoTracks());
    void screen.play().catch(() => {});
    const canvas = document.createElement("canvas");
    const small = document.createElement("canvas");
    small.width = 16;
    small.height = 9;
    let lastThumb: Uint8ClampedArray | null = null;

    /** The video area of the shared picture (the whole picture if another tab or window was shared). */
    const sourceRect = () => {
        const width = screen.videoWidth;
        const height = screen.videoHeight;
        if (!width || !height) return null;
        const rect = options.playerRect();
        const sameTab = Math.abs(width / height - window.innerWidth / window.innerHeight) < 0.03;
        if (!rect || !sameTab || !rect.width) return { x: 0, y: 0, w: width, h: height };
        const scale = width / window.innerWidth;
        return { x: rect.left * scale, y: rect.top * scale, w: rect.width * scale, h: rect.height * scale };
    };

    const frame = (): string | null => {
        const source = sourceRect();
        if (!source) return null;
        canvas.width = 512;
        canvas.height = Math.round(512 * source.h / source.w);
        canvas.getContext("2d")?.drawImage(screen, source.x, source.y, source.w, source.h, 0, 0, canvas.width, canvas.height);
        return canvas.toDataURL("image/jpeg", 0.6);
    };

    // A new scene (the picture changes a lot) is a moment worth a look.
    const sceneTimer = window.setInterval(() => {
        const source = sourceRect();
        const context = small.getContext("2d", { willReadFrequently: true });
        if (!source || !context || !options.playback()?.playing) return;
        context.drawImage(screen, source.x, source.y, source.w, source.h, 0, 0, 16, 9);
        const thumb = context.getImageData(0, 0, 16, 9).data;
        if (lastThumb) {
            let difference = 0;
            for (let index = 0; index < thumb.length; index += 4) difference += Math.abs(thumb[index] - lastThumb[index]) + Math.abs(thumb[index + 1] - lastThumb[index + 1]);
            if (difference / (16 * 9 * 2) > 40) sceneChanged = true;
        }
        lastThumb = thumb;
    }, 1500);

    const maybeComment = async () => {
        const commentary = options.commentary();
        const now = performance.now() / 1000;
        const playback = options.playback();
        if (asking || commentary === "off" || !playback?.playing) return;
        const pace = PACE[commentary];
        if (now - lastComment < pace.gap || now - lastAsk < pace.ask) return;
        if (heardSinceAsk < pace.lines && !sceneChanged && now - lastAsk < pace.quiet) return;
        asking = true;
        lastAsk = now;
        heardSinceAsk = 0;
        sceneChanged = false;
        try {
            const still = frame();
            const moment = await brain<{ comment?: boolean; who?: CharacterId; about?: string }>({
                task: "moment",
                friends: CHARACTERS.map(({ id, name, summary }) => ({ id, name, summary })),
                addressee: options.addressee(),
                video: options.video(),
                heard: lines.filter((line) => line.final).slice(-20).map((line) => `[${formatClock(line.at)}] ${line.text}`),
                frame: still,
                sinceLast: Number.isFinite(lastComment) ? now - lastComment : undefined,
                pace: commentary,
                said: options.recentTalk(),
                learning: options.learning(),
            }, signal);
            if (moment.comment && moment.who && moment.about && !signal.aborted && options.playback()?.playing) {
                lastComment = performance.now() / 1000;
                options.onMoment(moment.who, moment.about, still);
            }
        } catch {
            // A missed moment is no loss; the next line asks again.
        } finally {
            asking = false;
        }
    };

    // "Detect": once two lines in a row are in the same language, the transcription is told it (heard without a
    // language, Mandarin sometimes comes back as Cantonese or in traditional characters).
    let language = options.language;
    let lastDetected = "";
    const settle = (detected: string) => {
        if (language || !/^[a-z]{2}$/.test(detected)) return;
        if (detected !== lastDetected) {
            lastDetected = detected;
            return;
        }
        language = detected;
        if (dc.readyState !== "open") return;
        dc.send(JSON.stringify({
            type: "session.update",
            session: { type: "transcription", audio: { input: { transcription: transcriptionSettings(language) } } },
        }));
    };

    const glossLine = async (line: SubtitleLine) => {
        if (!options.gloss()) return;
        try {
            const before = lines.slice(0, lines.indexOf(line)).filter((other) => other.final).slice(-3).map((other) => other.text);
            const result = await brain<{ language: string; original: string; romanization: string; translation: string }>({
                task: "gloss", text: line.text, before, target: options.target, language,
            }, signal);
            const { language: detected, ...glossed } = result;
            Object.assign(line, glossed);
            publish();
            settle(detected);
        } catch {
            // The line stays as heard.
        }
    };

    // The sound: a transcription session over WebRTC.
    const pc = new RTCPeerConnection();
    const sender = pc.addTrack(audioTrack, new MediaStream([audioTrack]));
    const dc = pc.createDataChannel("oai-events");
    const lineFor = (itemId: string) => {
        let line = lines.find((candidate) => candidate.id === itemId);
        if (!line) {
            line = { id: itemId, at: startedAt.get(itemId) ?? options.playback()?.seconds ?? 0, text: "", final: false };
            lines.push(line);
            if (lines.length > MAX_LINES) lines.splice(0, lines.length - MAX_LINES);
        }
        return line;
    };
    dc.onmessage = (event) => {
        if (signal.aborted) return;
        const message = JSON.parse(event.data) as { type: string; item_id?: string; delta?: string; transcript?: string; error?: { message?: string } };
        if (message.type === "input_audio_buffer.speech_started" && message.item_id) {
            // A little before: speech is detected a moment after it starts.
            startedAt.set(message.item_id, Math.max(0, (options.playback()?.seconds ?? 0) - 0.3));
        } else if (message.type === "conversation.item.input_audio_transcription.delta" && message.item_id && message.delta) {
            lineFor(message.item_id).text += message.delta;
            publish();
        } else if (message.type === "conversation.item.input_audio_transcription.completed" && message.item_id) {
            const text = (message.transcript ?? "").trim();
            const line = lineFor(message.item_id);
            // Noise heard as speech gives only punctuation.
            if (!/[\p{L}\p{N}]/u.test(text)) {
                lines.splice(lines.indexOf(line), 1);
                publish();
                return;
            }
            line.text = text;
            line.final = true;
            publish();
            options.onHeard(`[${formatClock(line.at)}] ${text}`);
            heardSinceAsk += 1;
            void glossLine(line);
            void maybeComment();
        } else if (message.type === "error") {
            console.error("Watch-along transcription error:", message.error);
        }
    };

    const stop = (reason: string | null = null) => {
        if (ended) return;
        ended = true;
        abort.abort();
        window.clearInterval(sceneTimer);
        window.clearInterval(commentTimer);
        stream.getTracks().forEach((track) => track.stop());
        pc.close();
        screen.srcObject = null;
        options.onEnded(reason);
    };
    // The browser's own "Stop sharing" button.
    audioTrack.addEventListener("ended", () => stop(null));
    stream.getVideoTracks()[0]?.addEventListener("ended", () => stop(null));
    // Scenes without words, and quiet stretches, can be worth a comment too (maybeComment decides).
    commentTimer = window.setInterval(() => void maybeComment(), 3000);

    try {
        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);
        const language = /^[a-z]{2}$/.test(options.language) ? `&lang=${options.language}` : "";
        const response = await fetch(`/api/realtime-call?mode=transcribe${language}`, {
            method: "POST",
            headers: { "Content-Type": "application/sdp" },
            body: offer.sdp ?? "",
            signal,
        });
        if (!response.ok) throw new Error(`The transcription could not start (${response.status}).`);
        await pc.setRemoteDescription({ type: "answer", sdp: await response.text() });
    } catch (error) {
        stop(error instanceof Error ? error.message : "The transcription could not start.");
        throw error;
    }

    return {
        /** Heard through the microphone (the video must play from the speakers, not headphones). */
        viaMicrophone,
        /** A small picture of the video right now (null without a shared picture). */
        still: frame,
        stop: () => stop(null),
        /** While a character speaks, their voice (also in this tab) must not become a subtitle. */
        setListening: (on: boolean) => { if (sender.track) sender.track.enabled = on; },
    };
}

export type WatchAlong = Awaited<ReturnType<typeof startWatchAlong>>;
