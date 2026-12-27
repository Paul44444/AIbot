// Subtitles made ahead for a YouTube video: Gemini listens to the video from its link, a stretch at a time
// (api/youtube.ts?action=subtitles), and writes the lines with times, pronunciation and translation. They are kept in
// this browser, so a video prepared once shows its subtitles right on time, without the delay of live transcription.
// The stretches start short where the user is (the first lines come within seconds) and grow, four at a time, so
// preparing gets ahead of watching. Preparing runs here at module level: it goes on when the panel shows another video.

export type PreparedLine = { start: number; end: number; text: string; romanization: string; translation: string };

type Stored = {
    id: string;
    target: string;
    language: string;
    duration: number;
    /** The lines of each prepared stretch, by "from-to" (seconds); older ones by "from", three minutes long. */
    chunks: Record<string, PreparedLine[]>;
    /** Shift of all times (seconds), set by the user when the subtitles come a little early or late. */
    offset: number;
    at: number;
};

/** A video's prepared subtitles as kept on the server for the user's other computers (see conversationSync). */
export type SharedSubtitles = { duration: number; language: string; offset: number; chunks: Record<string, PreparedLine[]> };

/** Where other computers' subtitles come from (set by conversationSync when synchronizing is set up). */
type SubtitleStore = { wanted: (id: string, target: string) => boolean; pull: (id: string, target: string) => Promise<SharedSubtitles | null> };
let store: SubtitleStore | null = null;
export function setSubtitleStore(next: SubtitleStore) {
    store = next;
}
/** Asked the server this visit (once per video and language). */
const pulled = new Set<string>();
/** Waiting for the server's copy; the latest request to prepare runs once it is in. */
const pulling = new Map<string, () => void>();

/** How far preparing has got, in seconds of the video. */
export type PrepareState = { done: number; total: number; running: boolean; failed: number; quota: boolean };

/** Until when Gemini's daily limit is used up (then nothing is asked; the live subtitles go on). */
let quotaUntil = 0;
const QUOTA_PAUSE = 15 * 60 * 1000;

type Range = [number, number];

/** Where the user is: short stretches first, so the first lines are there quickly, then longer ones. */
const NEAR = [20, 40, 60, 120];
/** Further away (the beginning, after jumping in later): long stretches. */
const FAR = [120];
const OLD_CHUNK = 180;
/** Stretches asked for at once (on Gemini's paid tier, a 2-minute stretch takes about 15 s). */
const PARALLEL = 6;
/** v2: made again (the first version could keep a sentence repeated by a stuck model). */
const PREFIX = "preparedSubtitles2:";
const KEPT = 60;

// The first version's subtitles make room (they are made again when needed).
try {
    for (const name of Object.keys(localStorage)) if (name.startsWith("preparedSubtitles:")) localStorage.removeItem(name);
} catch { /* no storage */ }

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

/** The stretches prepared already, in seconds of the video (without the user's time shift). */
function coveredRanges(stored: Stored | null): Range[] {
    if (!stored) return [];
    return Object.keys(stored.chunks).map((name): Range => {
        const [from, to] = name.split("-").map(Number);
        return [from, Number.isFinite(to) ? to : Math.min(from + OLD_CHUNK, Math.max(from + 1, stored.duration))];
    }).sort((a, b) => a[0] - b[0]);
}

const inside = (ranges: Range[], seconds: number) => ranges.find(([from, to]) => from <= seconds + 0.5 && seconds < to - 0.5);
/** The first second from `seconds` on that no prepared stretch covers. */
function firstGap(ranges: Range[], seconds: number) {
    let at = seconds;
    for (let covered = inside(ranges, at), guard = 0; covered && guard < 10_000; covered = inside(ranges, at), guard++) at = covered[1];
    return at;
}
const coveredSeconds = (ranges: Range[]) => {
    let total = 0;
    let reached = 0;
    for (const [from, to] of ranges) {
        total += Math.max(0, to - Math.max(from, reached));
        reached = Math.max(reached, to);
    }
    return Math.round(total);
};

/** The stretches still to prepare between `from` and `to`, skipping what is done or under way, growing by `sizes`. */
function plan(from: number, to: number, taken: Range[], sizes: number[]): Range[] {
    const pieces: Range[] = [];
    let at = from;
    while (at < to - 1) {
        const done = inside(taken, at);
        if (done) { at = done[1]; continue; }
        const nextTaken = taken.filter(([start]) => start > at).reduce((first, [start]) => Math.min(first, start), Infinity);
        const end = Math.min(at + sizes[Math.min(pieces.length, sizes.length - 1)], to, nextTaken);
        if (end - at >= 2) pieces.push([at, end]);
        at = end;
    }
    return pieces;
}

/** All lines prepared so far for a video, in order, with the user's time shift applied. */
export function preparedLines(id: string, target: string): PreparedLine[] {
    const stored = read(id, target);
    if (!stored) return [];
    const offset = stored.offset ?? 0;
    // Each stretch gives the lines that begin in it (the server allows a little slack, so where two stretches meet a
    // sentence could come twice); the same sentence twice in a row is kept once.
    const sorted = Object.entries(stored.chunks).flatMap(([name, lines]) => {
        const [from, to] = name.split("-").map(Number);
        const end = Number.isFinite(to) ? to : from + OLD_CHUNK;
        return lines.filter((line) => from === 0 ? line.start < end : line.start >= from - 0.3 && line.start < end);
    }).sort((a, b) => a.start - b.start);
    const lines: PreparedLine[] = [];
    for (const line of sorted) {
        const last = lines[lines.length - 1];
        if (last && (last.text === line.text || Math.abs(line.start - last.start) < 0.3)) continue;
        lines.push({ ...line });
    }
    lines.forEach((line, index) => {
        const next = lines[index + 1];
        if (next && line.end > next.start) line.end = Math.max(line.start + 0.5, next.start);
    });
    return lines.map((line) => ({ ...line, start: line.start + offset, end: line.end + offset }));
}

/** The stretches prepared so far, with the user's time shift: there the prepared lines are the subtitles. */
export function preparedRanges(id: string, target: string): Range[] {
    const stored = read(id, target);
    const offset = stored?.offset ?? 0;
    return coveredRanges(stored).map(([from, to]): Range => [from + offset, to + offset]);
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
    const stored = read(id, target);
    if (pulling.has(key(id, target))) {
        const total = Math.round(Math.max(1, stored?.duration ?? 1));
        return { done: Math.min(total, coveredSeconds(coveredRanges(stored))), total, running: true, failed: 0, quota: false };
    }
    if (!stored && !job) return Date.now() < quotaUntil ? { done: 0, total: 1, running: false, failed: 0, quota: true } : null;
    const total = Math.round(Math.max(1, stored?.duration ?? job?.duration ?? 1));
    return {
        done: Math.min(total, coveredSeconds(coveredRanges(stored))),
        total,
        running: Boolean(job),
        failed: job?.failed ?? 0,
        quota: Date.now() < quotaUntil,
    };
}

type Job = { started: Map<Range, number>; duration: number; ahead: number; sizes: number[]; queue: Range[]; working: Range[]; failed: number; abort: AbortController; replan: (seconds: number) => void };
const jobs = new Map<string, Job>();
const listeners = new Set<(id: string, target: string) => void>();
const emit = (id: string, target: string) => listeners.forEach((listener) => listener(id, target));

/** Told whenever lines arrive or the state of a video changes. */
export function onPreparedChange(listener: (id: string, target: string) => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

/**
 * Prepares what is not done yet, starting where the user is (`from`, in short stretches), then onwards, then the
 * beginning; with `ahead`, only that many seconds from `from` on. Called again while preparing (after a jump), it goes
 * on from the new place first. `soon`: watched right away (short stretches first); otherwise long ones.
 * Already prepared stretches cost nothing (they are kept here, and the server's cache answers repeats).
 */
export function prepareSubtitles(id: string, duration: number, language: string, target: string, from = 0, ahead = Infinity, soon = true) {
    const name = key(id, target);
    // Prepared on another computer already: those subtitles are fetched first, and only what they lack is made here.
    // Once the server's copy is in, preparing goes on from the first stretch it doesn't cover.
    const afterPull = () => prepareSubtitles(id, duration, language, target, firstGap(coveredRanges(read(id, target)), from), ahead, soon);
    if (pulling.has(name)) {
        pulling.set(name, afterPull);
        return;
    }
    // Asked again on later calls until the server is asked (the synced history may only arrive after the page loads).
    if (store && !pulled.has(name)) {
        if (store.wanted(id, target)) {
            pulled.add(name);
            pulling.set(name, afterPull);
            emit(id, target);
            const timeout = new Promise<null>((resolve) => setTimeout(() => resolve(null), 8000));
            void Promise.race([store.pull(id, target), timeout])
                .then((remote) => { if (remote) mergeSharedSubtitles(id, target, remote); })
                .catch((error) => console.error("Subtitles from the other computers:", error))
                .finally(() => {
                    const next = pulling.get(name);
                    pulling.delete(name);
                    emit(id, target);
                    next?.();
                });
            return;
        }
    }
    if (Date.now() < quotaUntil) return;
    const running = jobs.get(name);
    if (running) {
        running.ahead = Math.max(running.ahead, ahead);
        running.sizes = soon ? NEAR : FAR;
        running.replan(from);
        return;
    }
    const stored: Stored = read(id, target) ?? { id, target, language, duration, chunks: {}, offset: 0, at: Date.now() };
    stored.duration = Math.max(stored.duration, duration);
    const length = Math.max(1, Math.ceil(stored.duration));
    const job: Job = {
        duration: length,
        ahead,
        started: new Map(),
        sizes: soon ? NEAR : FAR,
        queue: [],
        working: [],
        failed: 0,
        abort: new AbortController(),
        replan: (seconds) => {
            const taken = [...coveredRanges(read(id, target)), ...job.working];
            // There already, or next anyway (near the start of the next stretch): nothing to change.
            if (inside(taken, seconds) || (job.queue[0] && job.queue[0][0] <= seconds + 1 && seconds < job.queue[0][0] + 20)) return;
            const start = Math.max(0, Math.floor(Math.min(seconds, length - 1) / 5) * 5);
            job.queue = Number.isFinite(job.ahead)
                ? plan(start, Math.min(length, start + job.ahead), taken, job.sizes)
                : [...plan(start, length, taken, job.sizes), ...plan(0, start, taken, FAR)];
        },
    };
    jobs.set(name, job);
    write({ ...stored, at: Date.now() });
    job.replan(from);
    if (!job.queue.length) {
        jobs.delete(name);
        emit(id, target);
        return;
    }
    emit(id, target);

    const one = async (range: Range) => {
        const [start, end] = range;
        const params = new URLSearchParams({
            action: "subtitles",
            v: "2",
            id,
            from: String(start),
            to: String(end),
            target,
            ...(language ? { lang: language } : {}),
        });
        for (let attempt = 0; attempt < 2; attempt++) {
            try {
                const response = await fetch(`/api/youtube?${params}`, { signal: job.abort.signal });
                if (response.status === 429) {
                    // The daily limit: nothing more is asked for a while (asking again would only fail).
                    quotaUntil = Date.now() + QUOTA_PAUSE;
                    job.abort.abort();
                    job.queue = [];
                    emit(id, target);
                    return;
                }
                if (!response.ok) throw new Error(String(response.status));
                const { lines } = await response.json() as { lines: PreparedLine[] };
                const latest = read(id, target) ?? stored;
                write({ ...latest, chunks: { ...latest.chunks, [`${start}-${end}`]: lines }, at: Date.now() });
                emit(id, target);
                return;
            } catch (error) {
                if (job.abort.signal.aborted) return;
                if (attempt === 1) {
                    console.error("A stretch of subtitles could not be prepared:", error);
                    job.failed += 1;
                    emit(id, target);
                } else {
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
            }
        }
    };

    void (async () => {
        await Promise.all(Array.from({ length: PARALLEL }, async () => {
            for (let range = job.queue.shift(); range && !job.abort.signal.aborted; range = job.queue.shift()) {
                job.working.push(range);
                job.started.set(range, Date.now());
                emit(id, target);
                await one(range);
                const took = (Date.now() - (job.started.get(range) ?? Date.now())) / 1000;
                if (!job.abort.signal.aborted) secondsPerSecond = secondsPerSecond * 0.6 + Math.max(0.01, took - BASE_SECONDS) / Math.max(1, range[1] - range[0]) * 0.4;
                job.started.delete(range);
                job.working = job.working.filter((other) => other !== range);
            }
        }));
        if (jobs.get(name) === job) jobs.delete(name);
        emit(id, target);
    })();
}

/** How long a stretch takes: a few seconds, plus (lately) this much per second of video. */
const BASE_SECONDS = 2;
let secondsPerSecond = 0.13;
const expected = ([from, to]: Range) => BASE_SECONDS + secondsPerSecond * (to - from);

/** What is being prepared right now (with a guess of the seconds left) and what comes after, with the time shift. */
export function preparingProgress(id: string, target: string) {
    const job = jobs.get(key(id, target));
    if (!job) return null;
    const offset = read(id, target)?.offset ?? 0;
    return {
        working: job.working.map((range) => ({
            from: range[0] + offset,
            to: range[1] + offset,
            left: Math.max(0, Math.round(expected(range) - (Date.now() - (job.started.get(range) ?? Date.now())) / 1000)),
        })),
        queued: job.queue.map(([from, to]): Range => [from + offset, to + offset]),
    };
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

/** How much of a video has its subtitles prepared (0–1), in whichever target language most. */
export function preparedShare(id: string) {
    let best = 0;
    try {
        for (const name of Object.keys(localStorage)) {
            if (!name.startsWith(`${PREFIX}${id}:`)) continue;
            const stored = JSON.parse(localStorage.getItem(name) ?? "null") as Stored | null;
            if (stored?.duration) best = Math.max(best, Math.min(1, coveredSeconds(coveredRanges(stored)) / stored.duration));
        }
    } catch { /* none then */ }
    return best;
}

/** A video's prepared subtitles, to send to the server (null: none here). */
export function sharedSubtitles(id: string, target: string): SharedSubtitles | null {
    const stored = read(id, target);
    if (!stored || !Object.keys(stored.chunks).length) return null;
    return { duration: stored.duration, language: stored.language, offset: stored.offset ?? 0, chunks: stored.chunks };
}

/** Which stretches (and time shift) a copy has: equal for equal content. */
export const subtitleSignature = (shared: SharedSubtitles | null) =>
    shared ? `${Object.keys(shared.chunks).sort().join(",")}|${shared.offset}` : "";

/** Takes over the stretches another computer prepared; what is here already stays as it is. */
export function mergeSharedSubtitles(id: string, target: string, remote: SharedSubtitles) {
    const local = read(id, target);
    const merged: Stored = {
        id,
        target,
        language: local?.language || remote.language,
        duration: Math.max(local?.duration ?? 0, remote.duration),
        chunks: { ...remote.chunks, ...local?.chunks },
        offset: local ? local.offset ?? 0 : remote.offset,
        at: Date.now(),
    };
    write(merged);
    emit(id, target);
}

/** The videos and languages with prepared subtitles here. */
export function preparedVideos(): { id: string; target: string }[] {
    const found: { id: string; target: string }[] = [];
    try {
        for (const name of Object.keys(localStorage)) {
            if (!name.startsWith(PREFIX)) continue;
            const [id, target] = name.slice(PREFIX.length).split(":");
            if (id && target) found.push({ id, target });
        }
    } catch { /* none then */ }
    return found;
}

/** Removes a video's prepared subtitles (when it is deleted from the history). */
export function forgetPrepared(id: string) {
    try {
        for (const name of Object.keys(localStorage)) if (name.startsWith(`${PREFIX}${id}:`)) localStorage.removeItem(name);
    } catch { /* nothing kept */ }
}
