// Watching a YouTube video together with the characters, live: they only know what has played so far.
// The user shares this tab once (like in a video call). Its sound goes to a transcription session
// (api/realtime-call.ts?mode=transcribe), which writes down what the video says a moment after it is said:
// those lines become subtitles (with pronunciation and a translation, for learning the language, see
// api/_watch.ts "gloss") and are told to the characters. From the shared picture a small still of the video is
// taken now and then; with the latest lines a small model decides whether a friend would say something now
// ("moment"), and only then does that character speak. Nothing reads the whole video ahead.
// Seeing: the player's part of the shared picture is recorded with the sound in clips of a few seconds, which a
// video model watches as a whole (api/_watch.ts "see"): movement, cuts, effects, not single stills. A watcher here
// looks at every frame and the loudness; something sudden there sends that clip with more frames per second.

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

/** A few seconds of the video that the video model watched, and what it saw. */
export type SeenClip = { from: number; to: number; video: string; what: string; sound: string; notable: boolean; sudden: boolean };

/** What the friends get of the video right now, for the panel under the player. */
export type SeeingStatus = {
    /** The picture: watched by the video model, not shared (sound only), or the model isn't set up on the server. */
    picture: "on" | "none" | "unavailable";
    sound: "tab" | "microphone";
    /** Where the clip being recorded now started (video seconds), or null (paused, or not recording). */
    recordingFrom: number | null;
    /** Clips with the video model right now. */
    watching: number;
    /** The latest clips seen, the newest last. */
    clips: SeenClip[];
    /** The last clip that could not be watched, and why (cleared by the next one that could). */
    error: string | null;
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
    onMoment: (who: CharacterId, about: string, frame: string | null, size: CommentSize) => void;
    /** What the video model saw in the last clip (a timestamped line), and whether it is worth a reaction. */
    onSeen?: (line: string, notable: boolean) => void;
    onSeeing?: (status: SeeingStatus) => void;
    onEnded: (reason: string | null) => void;
};

const MAX_LINES = 80;
/**
 * How chatty the friends are: the least time between two comments, between two questions to the deciding model,
 * and how many new lines of the video make a moment worth asking about (or a scene change; without either, a quiet
 * stretch is still looked at after `quiet` seconds, for what is on screen).
 */
/** How big a reaction to the video is: a sound, a few words, or a sentence or two with a point. */
export type CommentSize = "sound" | "short" | "full";

const PACE: Record<Exclude<Commentary, "off">, { gap: number; ask: number; lines: number; quiet: number }> = {
    sometimes: { gap: 60, ask: 15, lines: 2, quiet: 60 },
    often: { gap: 20, ask: 9, lines: 1, quiet: 25 },
    very_often: { gap: 8, ask: 6, lines: 1, quiet: 12 },
};

/** Two short descriptions with mostly the same words (a moment that was commented on already). */
function similar(a: string, b: string) {
    const words = (text: string) => new Set(text.toLowerCase().match(/[\p{L}\p{N}]{3,}/gu) ?? []);
    const x = words(a);
    const y = words(b);
    if (!x.size || !y.size) return false;
    let shared = 0;
    for (const word of x) if (y.has(word)) shared += 1;
    return shared / Math.min(x.size, y.size) >= 0.7;
}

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

/**
 * The shared tab (picture and sound), kept from one watching-along to the next (a new search, another video, the
 * panel closed and opened again): the browser asks to share only once per page. It ends with "Stop watching along",
 * the browser's own "Stop sharing", or a reload.
 */
let sharedTab: MediaStream | null = null;
export const tabShared = () => Boolean(sharedTab?.getTracks().length && sharedTab.getTracks().every((track) => track.readyState === "live"));

export async function startWatchAlong(options: WatchAlongOptions) {
    // Only Chrome and Edge can share a tab's sound. Safari and Firefox share no sound at all: there the video is
    // heard through the microphone straight away (and no picture is asked for).
    const tabSound = "userAgentData" in navigator;
    const stream = tabSound && tabShared() ? sharedTab! : tabSound ? await navigator.mediaDevices.getDisplayMedia({
        video: { frameRate: 15 },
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
    if (tabSound && audioTrack) {
        sharedTab = stream;
        audioTrack.enabled = true;
    }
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
    // In which order lines (said or seen) arrived, so a comment is asked about what came after the last one.
    const arrival = new WeakMap<object, number>();
    let arrived = 0;
    let commentedUpTo = 0;
    const commented: string[] = [];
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

    // Seeing: clips of the player (picture and sound), watched by a video model.
    const CLIP_SECONDS = 5;
    const CLIP_FPS = 12;
    const seen: { at: number; text: string }[] = [];
    const clipCanvas = document.createElement("canvas");
    const clipContext = clipCanvas.getContext("2d");
    const watcher = document.createElement("canvas");
    watcher.width = 32;
    watcher.height = 18;
    const watcherContext = watcher.getContext("2d", { willReadFrequently: true });
    const clipMime = typeof MediaRecorder === "undefined" ? undefined
        : ["video/webm;codecs=vp8,opus", "video/webm", "video/mp4"].find((type) => MediaRecorder.isTypeSupported(type));
    const clipTrack = stream.getVideoTracks()[0] && clipMime && clipContext ? clipCanvas.captureStream(CLIP_FPS).getVideoTracks()[0] : null;
    let seeingOff = !clipTrack;
    let watching = 0;
    let unavailable = false;
    let seeError: string | null = null;
    const seenClips: SeenClip[] = [];
    const report = () => options.onSeeing?.({
        picture: unavailable ? "unavailable" : clipTrack ? "on" : "none",
        sound: viaMicrophone ? "microphone" : "tab",
        recordingFrom: segment?.from ?? null,
        watching,
        clips: seenClips.slice(),
        error: seeError,
    });
    // The loudness, for sudden sounds (a bang, a scream).
    let analyser: AnalyserNode | null = null;
    let audioContext: AudioContext | null = null;
    if (clipTrack) {
        try {
            audioContext = new AudioContext();
            analyser = audioContext.createAnalyser();
            analyser.fftSize = 1024;
            audioContext.createMediaStreamSource(new MediaStream([audioTrack])).connect(analyser);
        } catch {
            analyser = null;
        }
    }
    const samples = new Float32Array(1024);
    let previousPicture: Uint8ClampedArray | null = null;
    let motionAverage = 0;
    let loudAverage = 0;

    type Segment = { recorder: MediaRecorder; chunks: Blob[]; from: number; startedAt: number; endedAt: number; sudden: number[] };
    let segment: Segment | null = null;

    const toBase64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:.*?;base64,/, ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });

    const watchClip = async (clip: Segment) => {
        const seconds = (clip.endedAt - clip.startedAt) / 1000;
        if (signal.aborted || seeingOff || seconds < 1.5 || !clip.chunks.length) return;
        // Behind (slow answers): ordinary clips are skipped, sudden ones still go.
        if (watching >= 2 && !clip.sudden.length) return;
        watching += 1;
        report();
        const video = options.video();
        try {
            const data = await toBase64(new Blob(clip.chunks, { type: clipMime?.split(";")[0] }));
            const to = clip.from + seconds;
            const result = await brain<{ what?: string; sound?: string; notable?: boolean; unavailable?: boolean }>({
                task: "see",
                clip: data,
                mime: clipMime,
                fps: clip.sudden.length ? 8 : 2,
                video,
                from: clip.from,
                to,
                sudden: clip.sudden,
                seen: seen.slice(-4).map((line) => `[${formatClock(line.at)}] ${line.text}`),
                heard: lines.filter((line) => line.final && line.at >= clip.from - 10).slice(-6).map((line) => `[${formatClock(line.at)}] ${line.text}`),
            }, signal);
            if (result.unavailable) {
                seeingOff = true;
                unavailable = true;
                return;
            }
            const what = (result.what ?? "").trim();
            if (!what || signal.aborted) return;
            const text = result.sound?.trim() ? `${what} (Sound: ${result.sound.trim()})` : what;
            const seenLine = { at: clip.from, text };
            arrival.set(seenLine, ++arrived);
            seen.push(seenLine);
            if (seen.length > 40) seen.splice(0, seen.length - 40);
            seenClips.push({ from: clip.from, to, video, what, sound: result.sound?.trim() ?? "", notable: Boolean(result.notable), sudden: clip.sudden.length > 0 });
            if (seenClips.length > 30) seenClips.splice(0, seenClips.length - 30);
            seeError = null;
            options.onSeen?.(`[${formatClock(clip.from)}–${formatClock(to)}] (on screen) ${text}`, Boolean(result.notable));
            if (result.notable) {
                sceneChanged = true;
                void maybeComment();
            }
        } catch (error) {
            // A clip not seen is no loss; the next one comes in a few seconds.
            if (!signal.aborted) seeError = `${formatClock(clip.from)}–${formatClock(clip.from + seconds)} could not be watched (${error instanceof Error ? error.message : "error"})`;
        } finally {
            watching -= 1;
            if (!signal.aborted) report();
        }
    };

    const endSegment = () => {
        const current = segment;
        segment = null;
        if (!current || current.recorder.state === "inactive") return;
        current.endedAt = performance.now();
        current.recorder.stop();
        if (!signal.aborted) report();
    };

    const startSegment = (from: number, source: { w: number; h: number }) => {
        if (!clipTrack || !clipMime) return;
        clipCanvas.width = 480;
        clipCanvas.height = Math.max(2, Math.round(480 * source.h / source.w / 2) * 2);
        const recorder = new MediaRecorder(new MediaStream([clipTrack, audioTrack]), {
            mimeType: clipMime,
            videoBitsPerSecond: 450_000,
            audioBitsPerSecond: 48_000,
        });
        const current: Segment = { recorder, chunks: [], from, startedAt: performance.now(), endedAt: 0, sudden: [] };
        recorder.ondataavailable = (event) => { if (event.data.size) current.chunks.push(event.data); };
        recorder.onstop = () => void watchClip(current);
        recorder.start();
        segment = current;
        report();
    };

    const markSudden = (current: Segment) => {
        const at = Math.round((performance.now() - current.startedAt) / 100) / 10;
        const last = current.sudden[current.sudden.length - 1];
        if (last === undefined || at - last > 0.7) current.sudden.push(at);
    };

    const clipTimer = window.setInterval(() => {
        const source = sourceRect();
        const playback = options.playback();
        if (seeingOff || !source || !clipContext || !playback?.playing) {
            endSegment();
            previousPicture = null;
            return;
        }
        // A jump in the video (seeking) starts a new clip.
        if (segment && Math.abs(playback.seconds - (segment.from + (performance.now() - segment.startedAt) / 1000)) > 2) endSegment();
        if (segment && performance.now() - segment.startedAt >= CLIP_SECONDS * 1000) endSegment();
        if (!segment) startSegment(playback.seconds, source);
        const current = segment;
        if (!current) return;
        clipContext.drawImage(screen, source.x, source.y, source.w, source.h, 0, 0, clipCanvas.width, clipCanvas.height);
        // The watcher: how much the picture changed since the last frame, against how much it usually changes.
        if (watcherContext) {
            watcherContext.drawImage(clipCanvas, 0, 0, 32, 18);
            const picture = watcherContext.getImageData(0, 0, 32, 18).data;
            if (previousPicture) {
                let difference = 0;
                for (let index = 0; index < picture.length; index += 4) {
                    difference += Math.abs(picture[index] - previousPicture[index]) + Math.abs(picture[index + 1] - previousPicture[index + 1]) + Math.abs(picture[index + 2] - previousPicture[index + 2]);
                }
                difference /= 32 * 18 * 3;
                if (difference > 25 && difference > motionAverage * 3 + 8) markSudden(current);
                motionAverage = motionAverage * 0.92 + difference * 0.08;
            }
            previousPicture = picture;
        }
        if (analyser && audioTrack.enabled) {
            analyser.getFloatTimeDomainData(samples);
            let sum = 0;
            for (const sample of samples) sum += sample * sample;
            const loudness = Math.sqrt(sum / samples.length);
            if (loudness > 0.08 && loudness > loudAverage * 3) markSudden(current);
            loudAverage = loudAverage * 0.97 + loudness * 0.03;
        }
    }, Math.round(1000 / CLIP_FPS));

    const maybeComment = async () => {
        const commentary = options.commentary();
        const now = performance.now() / 1000;
        const playback = options.playback();
        if (asking || commentary === "off" || !playback?.playing) return;
        const pace = PACE[commentary];
        if (now - lastComment < pace.gap || now - lastAsk < pace.ask) return;
        if (heardSinceAsk < pace.lines && !sceneChanged && now - lastAsk < pace.quiet) return;
        // Nothing new since the last comment (no line said or seen, no new scene): another one would only repeat it.
        if (arrived <= commentedUpTo && !sceneChanged) return;
        asking = true;
        const upTo = arrived;
        lastAsk = now;
        heardSinceAsk = 0;
        sceneChanged = false;
        try {
            const still = frame();
            const heard = [
                ...lines.filter((line) => line.final).slice(-20),
                ...seen.slice(-6).map((line) => ({ ...line, text: `(on screen) ${line.text}`, order: arrival.get(line) })),
            ].map((line) => ({ at: line.at, text: `[${formatClock(line.at)}] ${line.text}`, fresh: (("order" in line ? line.order : arrival.get(line)) ?? 0) > commentedUpTo }))
                .sort((a, b) => a.at - b.at);
            const moment = await brain<{ comment?: boolean; who?: CharacterId; about?: string; size?: CommentSize }>({
                task: "moment",
                friends: CHARACTERS.map(({ id, name, summary }) => ({ id, name, summary })),
                addressee: options.addressee(),
                video: options.video(),
                heard: heard.map((line) => line.fresh || !Number.isFinite(lastComment) ? line.text : `${line.text} (commented on already)`),
                commented: commented.slice(-6),
                frame: still,
                sinceLast: Number.isFinite(lastComment) ? now - lastComment : undefined,
                pace: commentary,
                said: options.recentTalk(),
                learning: options.learning(),
            }, signal);
            if (moment.comment && moment.who && moment.about && !signal.aborted && options.playback()?.playing) {
                lastComment = performance.now() / 1000;
                commentedUpTo = upTo;
                // The same moment again is fine, as long as it is not the same comment: the friend picks up their thought.
                const again = commented.slice(-6).some((before) => similar(before, moment.about!));
                commented.push(moment.about);
                options.onMoment(moment.who, again
                    ? `${moment.about} (a moment you commented on just before: don't say that again, take the thought further)`
                    : moment.about, still, moment.size ?? "short");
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
            arrival.set(line, ++arrived);
            publish();
            options.onHeard(`[${formatClock(line.at)}] ${text}`);
            heardSinceAsk += 1;
            void glossLine(line);
            void maybeComment();
        } else if (message.type === "error") {
            console.error("Watch-along transcription error:", message.error);
        }
    };

    const stop = (reason: string | null = null, keepShare = false) => {
        if (ended) return;
        ended = true;
        abort.abort();
        window.clearInterval(sceneTimer);
        window.clearInterval(commentTimer);
        window.clearInterval(clipTimer);
        endSegment();
        void audioContext?.close().catch(() => {});
        // Kept for the next watching-along, unless it is stopped on purpose.
        if (!keepShare || stream !== sharedTab) {
            stream.getTracks().forEach((track) => track.stop());
            if (stream === sharedTab) sharedTab = null;
        }
        pc.close();
        screen.srcObject = null;
        options.onEnded(reason);
    };
    // The browser's own "Stop sharing" button.
    audioTrack.addEventListener("ended", () => stop(null));
    stream.getVideoTracks()[0]?.addEventListener("ended", () => stop(null));
    // Scenes without words, and quiet stretches, can be worth a comment too (maybeComment decides).
    commentTimer = window.setInterval(() => void maybeComment(), 3000);
    report();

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
        stop(error instanceof Error ? error.message : "The transcription could not start.", true);
        throw error;
    }

    return {
        /** Heard through the microphone (the video must play from the speakers, not headphones). */
        viaMicrophone,
        /** A small picture of the video right now (null without a shared picture). */
        still: frame,
        /** Ends watching along and the sharing of the tab. */
        stop: () => stop(null),
        /** Ends this watching-along but keeps the tab shared for the next one (no new question from the browser). */
        release: () => stop(null, true),
        /** While a character speaks, their voice (also in this tab) must not become a subtitle. */
        setListening: (on: boolean) => { if (sender.track) sender.track.enabled = on; },
    };
}

export type WatchAlong = Awaited<ReturnType<typeof startWatchAlong>>;
