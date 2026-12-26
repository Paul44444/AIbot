import type { VideoSummary } from "../types/youtube";
import { forgetPrepared } from "./preparedSubtitles";

/**
 * What stays of watching for practice: the videos watched lately (to watch again) and, for each video, the words
 * the user picked from its subtitles, with where they first come up. Kept in this browser only.
 */

export type HistoryEntry = Pick<VideoSummary, "id" | "title" | "channelTitle" | "thumbnail" | "duration"> & { watchedAt: number };
export type VocabWord = { word: string; pronunciation: string; translation: string; at: number; line: string; addedAt: number };

const HISTORY_KEY = "ytHistory";
const HISTORY_LIMIT = 60;
const vocabKey = (id: string) => `ytVocab:${id}`;

const listeners = new Set<() => void>();
const emit = () => listeners.forEach((listener) => listener());
export function onLibraryChange(listener: () => void) {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

function readJson<T>(key: string, fallback: T): T {
    try {
        const value = JSON.parse(localStorage.getItem(key) ?? "null") as T | null;
        return value ?? fallback;
    } catch {
        return fallback;
    }
}
function writeJson(key: string, value: unknown) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* only for this visit */ }
    emit();
}

export function videoHistory(): HistoryEntry[] {
    const entries = readJson<HistoryEntry[]>(HISTORY_KEY, []);
    return Array.isArray(entries) ? entries : [];
}

export function rememberVideo(video: VideoSummary) {
    const entry: HistoryEntry = {
        id: video.id, title: video.title, channelTitle: video.channelTitle, thumbnail: video.thumbnail,
        duration: video.duration, watchedAt: Date.now(),
    };
    writeJson(HISTORY_KEY, [entry, ...videoHistory().filter((other) => other.id !== video.id)].slice(0, HISTORY_LIMIT));
}

/** Deletes a video from the history, with its word list and prepared subtitles. */
export function forgetVideo(id: string) {
    try { localStorage.removeItem(vocabKey(id)); } catch { /* none */ }
    forgetPrepared(id);
    writeJson(HISTORY_KEY, videoHistory().filter((entry) => entry.id !== id));
}

export function vocabulary(id: string): VocabWord[] {
    const words = readJson<VocabWord[]>(vocabKey(id), []);
    return Array.isArray(words) ? words : [];
}

/** Adds a word (once; picked again, it keeps the earlier place if that comes first). */
export function addVocab(id: string, word: VocabWord) {
    const words = vocabulary(id);
    const before = words.find((other) => other.word === word.word);
    if (before) {
        if (word.at >= before.at) return;
        Object.assign(before, { at: word.at, line: word.line });
    } else {
        words.push(word);
    }
    writeJson(vocabKey(id), words.sort((a, b) => a.at - b.at));
}

export function removeVocab(id: string, word: string) {
    writeJson(vocabKey(id), vocabulary(id).filter((other) => other.word !== word));
}
