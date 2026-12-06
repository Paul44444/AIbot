// Listens to the voice that is playing (ElevenLabs pieces, the realtime voices, read-aloud text) so
// the speaking character's mouth follows the actual sound: how loud (how far the jaw opens) and how
// bright (spread vowels like i/e versus rounded ones like o/u).
// It only listens: the sound keeps playing through its <audio> element as before (a captured or
// remote stream feeds an analyser that is not connected to the speakers).

type Source = { node: MediaStreamAudioSourceNode; analyser: AnalyserNode; time: Float32Array<ArrayBuffer>; freq: Float32Array<ArrayBuffer> };

let context: AudioContext | null = null;
const sources = new Map<object, Source>();
/** Slowly adapting loudness peak, so quiet and loud voices both move the mouth fully. */
let peak = 0.05;

function audioContext() {
    if (!context) {
        const Context = window.AudioContext ?? (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
        if (!Context) return null;
        context = new Context();
        // Resumes on the next click if the browser started it suspended.
        const resume = () => { void context?.resume().catch(() => {}); };
        window.addEventListener("pointerdown", resume, { passive: true });
        window.addEventListener("keydown", resume);
    }
    if (context.state === "suspended") void context.resume().catch(() => {});
    return context;
}

/** Listens to a stream (a realtime voice's remote audio). */
export function watchStream(key: object, stream: MediaStream) {
    unwatch(key);
    // A captured stream may get its audio track a moment after playback starts.
    if (!stream.getAudioTracks().length) {
        stream.addEventListener("addtrack", () => watchStream(key, stream), { once: true });
        return;
    }
    const ctx = audioContext();
    if (!ctx) return;
    try {
        const node = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 1024;
        analyser.smoothingTimeConstant = 0.2;
        node.connect(analyser);
        sources.set(key, { node, analyser, time: new Float32Array(analyser.fftSize), freq: new Float32Array(analyser.frequencyBinCount) });
    } catch (error) {
        console.warn("Voice meter could not listen:", error);
    }
}

/** Listens to an <audio> element while it plays (where the browser can capture its sound). */
export function watchElement(audio: HTMLAudioElement) {
    const capture = (audio as HTMLAudioElement & { captureStream?: () => MediaStream }).captureStream;
    if (!capture) return; // Safari (and Firefox's variant would mute the element): the mouth falls back to a rhythm
    const start = () => {
        try {
            watchStream(audio, capture.call(audio));
        } catch {
            // Not capturable (e.g. not started yet): the mouth falls back to a rhythm.
        }
    };
    audio.addEventListener("playing", start);
    audio.addEventListener("ended", () => unwatch(audio), { once: true });
}

export function unwatch(key: object) {
    const source = sources.get(key);
    if (!source) return;
    source.node.disconnect();
    sources.delete(key);
}

export type VoiceReading = {
    /** 0–1: how loud, relative to the recent peak. */
    level: number;
    /** 0–1: spectral brightness (high: i/e, low: o/u). */
    bright: number;
    /** Whether a playing source was heard at all (otherwise the mouth uses its fallback rhythm). */
    live: boolean;
};

/** The loudest voice playing right now. */
export function readVoice(): VoiceReading {
    let best: { rms: number; bright: number } | null = null;
    for (const source of sources.values()) {
        source.analyser.getFloatTimeDomainData(source.time);
        let sum = 0;
        for (const value of source.time) sum += value * value;
        const rms = Math.sqrt(sum / source.time.length);
        if (best && rms <= best.rms) continue;
        source.analyser.getFloatFrequencyData(source.freq);
        // Brightness: the high band (where i/e have their second formant) against the low band (o/u),
        // in amplitude, so the loud fundamental doesn't drown everything.
        const binHz = (context?.sampleRate ?? 48000) / source.analyser.fftSize;
        const band = (from: number, to: number) => {
            let sum = 0;
            for (let bin = Math.floor(from / binHz); bin < Math.min(source.freq.length, Math.ceil(to / binHz)); bin += 1) sum += 10 ** (source.freq[bin] / 20);
            return sum;
        };
        const low = band(250, 1000);
        const high = band(1500, 3500);
        const ratio = low + high > 0 ? high / (low + high) : 0.2;
        // Calibrated on recorded speech: the ratio spans about 0.07 (o/u) to 0.8 (s, sh), median 0.3.
        best = { rms, bright: Math.min(1, Math.max(0, (ratio - 0.05) / 0.55)) };
    }
    if (!best) return { level: 0, bright: 0.5, live: false };
    peak = Math.max(best.rms, peak * 0.995, 0.02);
    const level = best.rms < 0.006 ? 0 : Math.min(1, best.rms / (peak * 0.8));
    return { level, bright: best.bright, live: sources.size > 0 };
}
