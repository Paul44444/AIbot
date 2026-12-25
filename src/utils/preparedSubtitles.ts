// Subtitles made ahead for a YouTube video: Gemini listens to the video from its link, three minutes at a time
// (api/youtube.ts?action=subtitles), and writes the lines with times, pronunciation and translation. They are kept in
// this browser, so a video prepared once shows its subtitles right on time, without the delay of live transcription.
// Preparing runs here at module level: it goes on when the panel shows another video.

export type PreparedLine = { start: number; end: number; text: string; romanization: string; translation: string };

type Stored = {
    id: string;
    target: string;
    language: string;
    duration: number;
    /** The lines of each three-minute stretch, by its start (seconds). */
    chunks: Record<string, PreparedLine[]>;
    /** Shift of all times (seconds), set by the user when the subtitles come a little early or late. */
    offset: number;
    at: number;
};

export type PrepareState = { done: number; total: number; running: boolean; failed: number };

const CHUNK = 180;
const PARALLEL = 4;
const PREFIX = "preparedSubtitles:";
const KEPT = 60;

const key = (id: string, target: string) => `${PREFIX}${id}:${target}`;

function read(id: string, target: string): Stored | null {
    try {
        const raw = localStorage.getItem(key(id, target));
        return raw ? JSON.parse(raw) as Stored : null;
    } catch {
        return null;
    }
}

function write(stored: Stored) {
    const save = () => localStorage.setItem(key(stored.id, stored.target), JSON.stringify(stored));
    try {
        save();
    } catch {
        // Full: the oldest prepared videos make room.
        evict(10);
        try { save(); } catch { /* only for this visit then */ }
    }
    evict(0);
}

function evict(extra: number) {
    try {
        const all: { name: string; at: number }[] = [];
        for (let index = 0; index < localStorage.length; index++) {
            const name = localStorage.key(index);
            if (!name?.startsWith(PREFIX)) continue;
            all.push({ name, at: (JSON.parse(localStorage.getItem(name) ?? "{}") as Partial<Stored>).at ?? 0 });
        }
        all.sort((a, b) => b.at - a.at);
        for (const old of all.slice(Math.max(0, KEPT - extra))) localStorage.removeItem(old.name);
    } catch {
        // Nothing to clean up then.
    }
}

const stretches = (duration: number) => {
    const list: number[] = [];
    for (let from = 0; from < Math.max(1, duration); from += CHUNK) list.push(from);
    return list;
};

/** All lines prepared so far for a video, in order, with the user's time shift applied. */
export function preparedLines(id: string, target: string): PreparedLine[] {
    const stored = read(id, target);
    if (!stored) return [];
    const offset = stored.offset ?? 0;
    return Object.values(stored.chunks).flat()
        .map((line) => ({ ...line, start: line.start + offset, end: line.end + offset }))
        .sort((a, b) => a.start - b.start);
}

export function preparedOffset(id: string, target: string) {
    return read(id, target)?.offset ?? 0;
}

export function setPreparedOffset(id: string, target: string, offset: number) {
    const stored = read(id, target);
    if (!stored) return;
    write({ ...stored, offset: Math.round(offset * 10) / 10 });
    emit(id, target);
}

export function prepareState(id: string, target: string): PrepareState | null {
    const job = jobs.get(key(id, target));
    if (job) return { ...job.state };
    const stored = read(id, target);
    if (!stored) return null;
    const total = stretches(stored.duration).length;
    return { done: Object.keys(stored.chunks).length, total, running: false, failed: 0 };
}

type Job = { state: PrepareState; abort: AbortController };
const jobs = new Map<string, Job>();
const listeners = new Set<(id: string, target: string) => void>();
const emit = (id: string, target: string) => listeners.forEach((listener) => listener(id, target));

/** Told whenever lines arrive or the state of a video changes. */
export function onPreparedChange(listener: (id: string, target: string) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/**
 * Prepares the stretches not done yet, starting where the user is (`from`), then onwards, then the beginning.
 * Already prepared stretches cost nothing (they are kept here, and the server's cache answers repeats).
 */
export function prepareSubtitles(id: string, duration: number, language: string, target: string, from = 0) {
    const name = key(id, target);
    if (jobs.has(name)) return;
    const stored: Stored = read(id, target) ?? { id, target, language, duration, chunks: {}, offset: 0, at: Date.now() };
    stored.duration = Math.max(stored.duration, duration);
    const all = stretches(stored.duration);
    const first = Math.max(0, Math.floor(from / CHUNK) * CHUNK);
    const todo = [...all.filter((start) => start >= first), ...all.filter((start) => start < first)]
        .filter((start) => !stored.chunks[String(start)]);
    const job: Job = { state: { done: all.length - todo.length, total: all.length, running: true, failed: 0 }, abort: new AbortController() };
    jobs.set(name, job);
    write({ ...stored, at: Date.now() });
    emit(id, target);

    const one = async (start: number) => {
        const params = new URLSearchParams({
            action: "subtitles",
            id,
            from: String(start),
            to: String(Math.min(start + CHUNK, Math.ceil(stored.duration))),
            target,
            ...(language ? { lang: language } : {}),
        });
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = await fetch(`/api/youtube?${params}`, { signal: job.abort.signal });
                if (!response.ok) throw new Error(String(response.status));
                const { lines } = await response.json() as { lines: PreparedLine[] };
                const latest = read(id, target) ?? stored;
                write({ ...latest, chunks: { ...latest.chunks, [String(start)]: lines }, at: Date.now() });
                job.state.done += 1;
                emit(id, target);
                return;
            } catch (error) {
                if (job.abort.signal.aborted) return;
                if (attempt === 1) {
                    console.error("A stretch of subtitles could not be prepared:", error);
                    job.state.failed += 1;
                    emit(id, target);
                }
            }
        }
    };

    void (async () => {
        const queue = todo.slice();
        await Promise.all(Array.from({ length: PARALLEL }, async () => {
            for (let start = queue.shift(); start !== undefined; start = queue.shift()) await one(start);
        }));
        job.state.running = false;
        jobs.delete(name);
        emit(id, target);
    })();
}

export function cancelPreparing(id: string, target: string) {
    const job = jobs.get(key(id, target));
    job?.abort.abort();
    jobs.delete(key(id, target));
    emit(id, target);
}

/** The line being said at this moment of the video (with a short hold after it ends), and the one before it. */
export function linesAt(lines: PreparedLine[], seconds: number) {
    let index = -1;
    for (let at = 0; at < lines.length && lines[at].start <= seconds; at++) index = at;
    if (index < 0) return { current: null, index: -1 };
    const line = lines[index];
    const next = lines[index + 1];
    // Shown until the next one starts, if that is soon; otherwise a little after it ends.
    const until = next && next.start - line.end < 2 ? next.start : line.end + 1;
    return { current: seconds < until ? line : null, index };
}
