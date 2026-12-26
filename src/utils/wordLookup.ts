export type WordInfo = {
    word: string;
    translation: string;
    pronunciation: string;
    source?: "dictionary" | "ai";
};

type DictionaryEntry = [pronunciation: string, definitions: string[]];
type DictionaryShard = Record<string, DictionaryEntry[]>;
type CachedWord = { info: WordInfo; expires: number };

export const DICTIONARY_BASE = "/dictionaries/cedict-c0247e44fb33";
const CACHE_KEY = "word-helper-en-v2";
const CACHE_LIMIT = 500;
const CACHE_TTL = 30 * 24 * 60 * 60 * 1000;
const cache = new Map<string, CachedWord>();
const pending = new Map<string, Promise<WordInfo>>();
const shards = new Map<string, DictionaryShard>();
const shardRequests = new Map<string, Promise<DictionaryShard>>();
let restored = false;
let persistTimer: ReturnType<typeof setTimeout> | undefined;

function normalize(word: string) {
    // Preserve case: e.g. German "Gift" and English "gift" differ.
    return word.trim().normalize("NFC");
}

function shardId(word: string): string | null {
    if (!/\p{Script=Han}/u.test(word)) return null;
    return ((word.codePointAt(0) ?? 0) % 256).toString(16).padStart(2, "0");
}

function useChineseDictionary(word: string, context: string) {
    return shardId(word) !== null
        && !/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(context);
}

function infoIsValid(value: unknown): value is WordInfo {
    if (!value || typeof value !== "object") return false;
    const info = value as WordInfo;
    return typeof info.word === "string" && typeof info.translation === "string"
        && typeof info.pronunciation === "string";
}

function restoreCache() {
    if (restored) return;
    restored = true;
    try {
        const entries = JSON.parse(localStorage.getItem(CACHE_KEY) ?? "[]");
        if (!Array.isArray(entries)) return;
        for (const entry of entries.slice(-CACHE_LIMIT)) {
            if (!Array.isArray(entry) || entry.length !== 2) continue;
            const [key, value] = entry;
            if (typeof key === "string" && value?.expires > Date.now() && infoIsValid(value.info)) {
                cache.set(key, value);
            }
        }
    } catch { /* Storage may be disabled or full. Memory caching still works. */ }
}

function remember(key: string, info: WordInfo) {
    cache.delete(key);
    cache.set(key, { info, expires: Date.now() + CACHE_TTL });
    while (cache.size > CACHE_LIMIT) cache.delete(cache.keys().next().value!);
    if (persistTimer !== undefined) clearTimeout(persistTimer);
    persistTimer = setTimeout(() => {
        try { localStorage.setItem(CACHE_KEY, JSON.stringify([...cache])); } catch { /* optional */ }
    }, 100);
}

function readCache(key: string): WordInfo | null {
    restoreCache();
    const entry = cache.get(key);
    if (!entry) return null;
    if (entry.expires <= Date.now()) { cache.delete(key); return null; }
    return entry.info;
}

function contextKey(word: string, context: string) {
    return JSON.stringify([word, context.trim().slice(0, 500)]);
}

function dictionaryInfo(word: string): WordInfo | null {
    const id = shardId(word);
    const entries = id ? shards.get(id)?.[word] : undefined;
    if (!entries?.length) return null;
    // Common words before proper names; retain alternate readings/meanings.
    const ordered = [...entries].sort((a, b) => Number(/^[A-Z]/.test(a[0])) - Number(/^[A-Z]/.test(b[0])));
    const definitions = [...new Set(ordered.flatMap((entry) => entry[1]))]
        .filter((definition) => !definition.startsWith("CL:"));
    return {
        word,
        pronunciation: [...new Set(ordered.map((entry) => entry[0]))].join(" / "),
        translation: definitions.slice(0, 6).join("; "),
        source: "dictionary",
    };
}

async function loadShard(id: string): Promise<DictionaryShard> {
    const loaded = shards.get(id);
    if (loaded) return loaded;
    const existing = shardRequests.get(id);
    if (existing) return existing;
    const request = (async () => {
        const response = await fetch(`${DICTIONARY_BASE}/${id}.json`);
        if (!response.ok) throw new Error(`Dictionary unavailable: ${response.status}`);
        const data = await response.json() as DictionaryShard;
        shards.set(id, data);
        return data;
    })();
    shardRequests.set(id, request);
    try { return await request; } finally { shardRequests.delete(id); }
}

export function getCachedWordInfo(word: string, context: string): WordInfo | null {
    const normalized = normalize(word);
    const dictionary = useChineseDictionary(normalized, context)
        ? dictionaryInfo(normalized) ?? readCache(`dictionary:${normalized}`)
        : null;
    return dictionary ?? readCache(contextKey(normalized, context));
}

export async function lookupWordInfo(word: string, context: string): Promise<WordInfo> {
    const normalized = normalize(word);
    const cached = getCachedWordInfo(normalized, context);
    if (cached) return cached;
    const key = contextKey(normalized, context);
    const existing = pending.get(key);
    if (existing) return existing;
    const request = (async () => {
        const id = useChineseDictionary(normalized, context) ? shardId(normalized) : null;
        if (id) {
            try {
                await loadShard(id);
                const info = dictionaryInfo(normalized);
                if (info) {
                    remember(`dictionary:${normalized}`, info);
                    return info;
                }
            } catch { /* Keep the existing lookup available if the dictionary fails. */ }
        }
        try {
            const response = await fetch("/api/word-info", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ word: normalized, context }),
            });
            if (!response.ok) throw new Error(`Word lookup failed: ${response.status}`);
            const data: unknown = await response.json();
            if (!infoIsValid(data)) throw new Error("Invalid word lookup response");
            const info: WordInfo = { ...data, source: "ai" };
            remember(key, info);
            return info;
        } catch (error) {
            // Never nothing for Chinese: the meanings of its parts from the dictionary (豆梨树 → 豆 · 梨树).
            const parts = id ? fromParts(normalized) : null;
            if (parts) return parts;
            throw error;
        }
    })();
    pending.set(key, request);
    try { return await request; } finally { pending.delete(key); }
}

// Only load the small dictionary sections needed by visible transcript words.
// No AI calls are made by prefetching; cancellation stops scheduling new work.
export async function prefetchWordDictionary(words: string[], signal: AbortSignal) {
    const ids = [...new Set(words.map(normalize).map(shardId).filter((id): id is string => id !== null))];
    let next = 0;
    const worker = async () => {
        while (!signal.aborted && next < ids.length) {
            const id = ids[next++];
            try { await loadShard(id); } catch { /* Retry on hover. */ }
        }
    };
    await Promise.all([worker(), worker(), worker()]);
}

type Segment = { segment: string; isWordLike?: boolean };
const isHan = (text: string) => /^\p{Script=Han}+$/u.test(text);
const inDictionary = (word: string) => Boolean(shardId(word) && shards.get(shardId(word)!)?.[word]?.length);

/** Loads the dictionary sections for the Chinese characters of a line (for splitting it into words). */
export async function loadDictionaryFor(text: string) {
    if (/[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)) return false;
    const ids = [...new Set(Array.from(text).map(shardId).filter((id): id is string => id !== null))];
    if (!ids.length) return false;
    await Promise.all(ids.map((id) => loadShard(id).catch(() => null)));
    return true;
}

/** A word missing from the dictionary, told by its parts that are in it. */
function fromParts(word: string): WordInfo | null {
    const infos = longestWords(word).map(dictionaryInfo);
    if (infos.length < 2 || infos.some((info) => !info)) return null;
    return {
        word,
        pronunciation: infos.map((info) => info!.pronunciation.split(" / ")[0]).join(" "),
        translation: infos.map((info) => `${info!.word}: ${info!.translation.split("; ").slice(0, 2).join("; ")}`).join(" · "),
        source: "dictionary",
    };
}

/** Longest dictionary words first, from the left (a single character when nothing longer is known). */
function longestWords(text: string) {
    const chars = Array.from(text);
    const words: string[] = [];
    for (let at = 0; at < chars.length;) {
        let size = Math.min(6, chars.length - at);
        while (size > 1 && !inDictionary(chars.slice(at, at + size).join(""))) size--;
        words.push(chars.slice(at, at + size).join(""));
        at += size;
    }
    return words;
}

/**
 * The browser splits Chinese into words by its own list, which sometimes cuts a word apart (营造出 → 营 | 造出,
 * where 造出 is in no dictionary). Where a piece is not in the dictionary, it and its Chinese neighbours are split
 * again by the dictionary (营造 | 出), so each piece has a translation. Needs loadDictionaryFor() first.
 */
export function refineChineseSegments<T extends Segment>(parts: T[]): Segment[] {
    const result: Segment[] = [...parts];
    const han = (part?: Segment) => Boolean(part?.isWordLike && isHan(part.segment));
    for (let index = 0; index + 1 < result.length; index++) {
        // Two single characters the browser cut apart that together are one word (幸 | 存 → 幸存, 景 | 观 → 景观).
        const [a, b] = [result[index], result[index + 1]];
        if (han(a) && han(b) && Array.from(a.segment).length === 1 && Array.from(b.segment).length === 1 && inDictionary(a.segment + b.segment)) {
            result.splice(index, 2, { segment: a.segment + b.segment, isWordLike: true });
        }
    }
    for (let index = 0; index < result.length; index++) {
        const part = result[index];
        if (!part.isWordLike || !isHan(part.segment) || inDictionary(part.segment)) continue;
        const before = index > 0 && result[index - 1].isWordLike && isHan(result[index - 1].segment) ? 1 : 0;
        const after = index + 1 < result.length && result[index + 1].isWordLike && isHan(result[index + 1].segment) ? 1 : 0;
        const window = result.slice(index - before, index + 1 + after).map((other) => other.segment).join("");
        const words = longestWords(window);
        // Only when the dictionary finds a longer word there (else the piece stays, and is looked up as it is).
        if (!words.some((word) => Array.from(word).length > 1)) continue;
        result.splice(index - before, before + 1 + after, ...words.map((word) => ({ segment: word, isWordLike: true })));
        index = index - before + words.length - 1;
    }
    return result;
}

/** Lines without spaces between their words (Chinese, Japanese), where the browser's split is often wrong. */
export const needsLineSplit = (text: string) => /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/u.test(text);

export type LineWord = Segment & { info?: WordInfo };
const LINE_KEY = "line-words-v1";
const LINE_LIMIT = 400;
let lineCache: Map<string, WordInfo[]> | null = null;
const linePending = new Map<string, Promise<WordInfo[]>>();

function lineCacheMap() {
    if (lineCache) return lineCache;
    lineCache = new Map();
    try {
        const saved = JSON.parse(localStorage.getItem(LINE_KEY) ?? "[]");
        if (Array.isArray(saved)) for (const [key, words] of saved) if (typeof key === "string" && Array.isArray(words)) lineCache.set(key, words);
    } catch { /* optional */ }
    return lineCache;
}

/** The words of a line with their meaning in it, by the AI; remembered, so each line is asked about once. */
export function lookupLineWords(line: string, target: string): Promise<WordInfo[]> {
    const key = `${target}\n${line}`;
    const cached = lineCacheMap().get(key);
    if (cached) return Promise.resolve(cached);
    const existing = linePending.get(key);
    if (existing) return existing;
    const request = (async () => {
        const response = await fetch("/api/word-info", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ line, target }),
        });
        if (!response.ok) throw new Error(`Line split failed: ${response.status}`);
        const data = await response.json() as { words?: unknown };
        const words = (Array.isArray(data.words) ? data.words : []).filter(infoIsValid).map((info) => ({ ...info, source: "ai" as const }));
        const map = lineCacheMap();
        map.set(key, words);
        while (map.size > LINE_LIMIT) map.delete(map.keys().next().value!);
        try { localStorage.setItem(LINE_KEY, JSON.stringify([...map])); } catch { /* optional */ }
        return words;
    })();
    linePending.set(key, request);
    request.finally(() => linePending.delete(key)).catch(() => {});
    return request;
}

/**
 * The line cut into the AI's words, each carrying its meaning; what lies between them (spaces, punctuation, a word
 * the AI wrote differently) stays as it is. Null when the words do not fit the line well (then the dictionary's split).
 */
export function alignLineWords(text: string, words: WordInfo[]): LineWord[] | null {
    const result: LineWord[] = [];
    let at = 0;
    let matched = 0;
    for (const info of words) {
        const word = info.word.trim();
        if (!word || !/[\p{L}\p{N}]/u.test(word)) continue;
        const found = text.indexOf(word, at);
        // Only a little may be skipped (punctuation, a space): else the word is from elsewhere in the line.
        if (found < 0 || found - at > 3) continue;
        if (found > at) result.push({ segment: text.slice(at, found), isWordLike: /[\p{L}\p{N}]/u.test(text.slice(at, found)) });
        result.push({ segment: word, isWordLike: true, info: { ...info, word } });
        matched += Array.from(word).length;
        at = found + word.length;
    }
    if (at < text.length) result.push({ segment: text.slice(at), isWordLike: /[\p{L}\p{N}]/u.test(text.slice(at)) });
    const letters = Array.from(text.replace(/[^\p{L}\p{N}]/gu, "")).length;
    return letters && matched / letters >= 0.8 ? result : null;
}
