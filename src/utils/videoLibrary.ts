import type { VideoSummary } from "../types/youtube";
import { forgetPrepared } from "./preparedSubtitles";

/**
 * What stays of watching for practice: the videos watched lately (to watch again) and, for each video, the words
 * the user picked from its subtitles, with where they first come up. Kept in this browser and, with the owner's
 * password, on the server too (data/conversationSync), so every computer has them: each video and each word is an
 * entry with the time of its last change; a deleted one stays as a mark, so the deletion reaches the others.
 */

export type HistoryEntry = Pick<VideoSummary, "id" | "title" | "channelTitle" | "thumbnail" | "duration"> & {
    watchedAt: number;
    /** When it was first watched: the history keeps this order, watching again does not move a video. */
    firstWatchedAt?: number;
    /** How much of it had its subtitles prepared (0–1), as last seen on any computer. */
    prepared?: number;
};
export type VocabWord = { word: string; pronunciation: string; translation: string; at: number; line: string; addedAt: number };

/** One video of the history ("video:<id>") or one word of a video ("word:<id>:<word>"), or the mark of a deleted one. */
export type LibraryEntry =
    | { id: string; updatedAt: number; kind: "video"; data: HistoryEntry }
    | { id: string; updatedAt: number; kind: "word"; video: string; data: VocabWord }
    | { id: string; updatedAt: number; deleted: true };

const KEY = "ytLibrary";
const OLD_HISTORY_KEY = "ytHistory";
const OLD_VOCAB_PREFIX = "ytVocab:";
const HISTORY_LIMIT = 60;
const videoId = (id: string) => `video:${id}`;
const wordId = (video: string, word: string) => `word:${video}:${word}`;

const listeners = new Set<() => void>();
const localListeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
/** Any change, also one that came from another computer. */
export function onLibraryChange(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
/** A change made here (to be sent to the server). */
export function onLocalLibraryChange(listener: () => void) {
    localListeners.add(listener);
    return () => { localListeners.delete(listener); };
}

let entries: Map<string, LibraryEntry> | null = null;

function load(): Map<string, LibraryEntry> {
    if (entries) return entries;
    entries = new Map();
    try {
        const saved = JSON.parse(localStorage.getItem(KEY) ?? "null") as LibraryEntry[] | null;
        if (Array.isArray(saved)) {
            for (const entry of saved) if (entry && typeof entry.id === "string") entries.set(entry.id, entry);
        } else {
            // From before syncing: the history and the word lists under their own keys.
            const history = JSON.parse(localStorage.getItem(OLD_HISTORY_KEY) ?? "[]") as HistoryEntry[];
            for (const video of Array.isArray(history) ? history : []) {
                entries.set(videoId(video.id), { id: videoId(video.id), updatedAt: video.watchedAt, kind: "video", data: video });
            }
            for (const name of Object.keys(localStorage)) {
                if (!name.startsWith(OLD_VOCAB_PREFIX)) continue;
                const video = name.slice(OLD_VOCAB_PREFIX.length);
                const words = JSON.parse(localStorage.getItem(name) ?? "[]") as VocabWord[];
                for (const word of Array.isArray(words) ? words : []) {
                    entries.set(wordId(video, word.word), { id: wordId(video, word.word), updatedAt: word.addedAt || 1, kind: "word", video, data: word });
                }
            }
            save();
            localStorage.removeItem(OLD_HISTORY_KEY);
            for (const name of Object.keys(localStorage)) if (name.startsWith(OLD_VOCAB_PREFIX)) localStorage.removeItem(name);
        }
    } catch { /* starts empty */ }
    return entries;
}

function save() {
    try { localStorage.setItem(KEY, JSON.stringify([...load().values()])); } catch { /* only for this visit */ }
}

/** Later than any version known here, even if this computer's clock runs behind. */
const nextChange = (id: string) => Math.max(Date.now(), (load().get(id)?.updatedAt ?? 0) + 1);

function change(updates: LibraryEntry[]) {
    if (!updates.length) return;
    const all = load();
    for (const entry of updates) all.set(entry.id, entry);
    save();
    emit();
    localListeners.forEach((listener) => listener());
}

export function videoHistory(): HistoryEntry[] {
    return [...load().values()]
        .flatMap((entry) => "kind" in entry && entry.kind === "video" ? [entry.data] : [])
        .sort((a, b) => (b.firstWatchedAt ?? b.watchedAt) - (a.firstWatchedAt ?? a.watchedAt));
}

export function rememberVideo(video: VideoSummary) {
    const id = videoId(video.id);
    const before = load().get(id);
    const known = before && "kind" in before && before.kind === "video" ? before.data : undefined;
    const data: HistoryEntry = {
        id: video.id, title: video.title, channelTitle: video.channelTitle, thumbnail: video.thumbnail,
        duration: video.duration, watchedAt: Date.now(), firstWatchedAt: known?.firstWatchedAt ?? known?.watchedAt ?? Date.now(),
        ...(known?.prepared ? { prepared: known.prepared } : {}),
    };
    // Those not watched for longest leave the history beyond the limit (their words stay).
    const dropped = videoHistory().filter((entry) => entry.id !== video.id).sort((a, b) => b.watchedAt - a.watchedAt).slice(HISTORY_LIMIT - 1)
        .map((entry): LibraryEntry => ({ id: videoId(entry.id), updatedAt: nextChange(videoId(entry.id)), deleted: true }));
    change([{ id, updatedAt: nextChange(id), kind: "video", data }, ...dropped]);
}

/** Notes how much of a video has its subtitles ready, for the history on every computer (only real progress). */
export function notePrepared(id: string, share: number) {
    const entry = load().get(videoId(id));
    if (!entry || !("kind" in entry) || entry.kind !== "video") return;
    const before = entry.data.prepared ?? 0;
    if (share < before + 0.05 && !(share >= 0.99 && before < 0.99)) return;
    change([{ ...entry, updatedAt: nextChange(entry.id), data: { ...entry.data, prepared: Math.round(share * 100) / 100 } }]);
}

/** Deletes a video from the history, with its word list and prepared subtitles. */
export function forgetVideo(id: string) {
    forgetPrepared(id);
    const gone = [videoId(id), ...vocabulary(id).map((word) => wordId(id, word.word))];
    change(gone.map((entry) => ({ id: entry, updatedAt: nextChange(entry), deleted: true as const })));
}

export function vocabulary(id: string): VocabWord[] {
    return [...load().values()]
        .flatMap((entry) => "kind" in entry && entry.kind === "word" && entry.video === id ? [entry.data] : [])
        .sort((a, b) => a.at - b.at);
}

/** Adds a word (once; picked again, it keeps the earlier place if that comes first). */
export function addVocab(id: string, word: VocabWord) {
    const key = wordId(id, word.word);
    const before = load().get(key);
    if (before && "kind" in before && before.kind === "word" && word.at >= before.data.at) return;
    const data = before && "kind" in before && before.kind === "word" ? { ...before.data, at: word.at, line: word.line } : word;
    change([{ id: key, updatedAt: nextChange(key), kind: "word", video: id, data }]);
}

export function removeVocab(id: string, word: string) {
    const key = wordId(id, word);
    change([{ id: key, updatedAt: nextChange(key), deleted: true }]);
}

/** Everything here that the server doesn't have yet, or has an older version of. */
export function libraryChanges(remote: LibraryEntry[]): LibraryEntry[] {
    const there = new Map(remote.map((entry) => [entry.id, entry.updatedAt]));
    return [...load().values()].filter((entry) => !there.has(entry.id) || entry.updatedAt > there.get(entry.id)!);
}

/** Takes over what is newer on the server; per video and per word, the last change wins. */
export function mergeLibrary(remote: LibraryEntry[]) {
    const all = load();
    let changed = false;
    for (const entry of remote) {
        if ((all.get(entry.id)?.updatedAt ?? -1) >= entry.updatedAt) continue;
        all.set(entry.id, entry);
        changed = true;
        if ("deleted" in entry && entry.id.startsWith("video:")) forgetPrepared(entry.id.slice("video:".length));
    }
    if (!changed) return;
    save();
    emit();
}
