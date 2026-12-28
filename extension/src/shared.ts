/** What the extension's parts share: the AIbot's address, the library's form (as in src/utils/videoLibrary.ts). */

export const AIBOT = "https://aibot1-red.vercel.app";

export type VocabWord = { word: string; pronunciation: string; translation: string; at: number; line: string; addedAt: number };
export type HistoryEntry = {
    id: string; title: string; channelTitle: string; thumbnail: string; duration: number;
    watchedAt: number; firstWatchedAt?: number; prepared?: number;
};
export type LibraryEntry =
    | { id: string; updatedAt: number; kind: "video"; data: HistoryEntry }
    | { id: string; updatedAt: number; kind: "word"; video: string; data: VocabWord }
    | { id: string; updatedAt: number; deleted: true };
export type Library = Record<string, LibraryEntry>;

export type Settings = { translation: "English" | "German"; pinyin: boolean; autoPause: boolean; enabled: boolean };
export const DEFAULT_SETTINGS: Settings = { translation: "German", pinyin: true, autoPause: false, enabled: true };

/** A Netflix title in the AIbot's library ("nf-81234567"; YouTube ids have 11 characters and no such prefix). */
export const netflixVideo = (movieId: string) => `nf-${movieId}`;
export const videoKey = (video: string) => `video:${video}`;
export const wordKey = (video: string, word: string) => `word:${video}:${word}`;

/** Entries the server doesn't have yet, or has an older version of. */
export function libraryChanges(library: Library, remote: Map<string, number>): LibraryEntry[] {
    return Object.values(library).filter((entry) => !remote.has(entry.id) || entry.updatedAt > remote.get(entry.id)!);
}

/** Takes over what is newer on the server; per video and per word, the last change wins. */
export function mergeLibrary(library: Library, remote: LibraryEntry[]) {
    let changed = false;
    for (const entry of remote) {
        if ((library[entry.id]?.updatedAt ?? -1) >= entry.updatedAt) continue;
        library[entry.id] = entry;
        changed = true;
    }
    return changed;
}

const TONES: Record<string, string[]> = {
    a: ["ā", "á", "ǎ", "à"], e: ["ē", "é", "ě", "è"], i: ["ī", "í", "ǐ", "ì"],
    o: ["ō", "ó", "ǒ", "ò"], u: ["ū", "ú", "ǔ", "ù"], ü: ["ǖ", "ǘ", "ǚ", "ǜ"],
};

/** "ni3 hao3" → "nǐ hǎo" (CC-CEDICT writes ü as "u:"). */
export function toneMarks(pinyin: string) {
    return pinyin.replace(/([a-zü:]+)([1-5])/gi, (_all, syllable: string, tone: string) => {
        const plain = syllable.replace(/u:/g, "ü").replace(/U:/g, "Ü");
        const number = Number(tone);
        if (number === 5) return plain;
        const lower = plain.toLowerCase();
        // The tone mark goes on a or e; on the o of "ou"; else on the last vowel.
        let at = lower.search(/[ae]/);
        if (at < 0) at = lower.indexOf("ou");
        if (at < 0) for (let index = lower.length - 1; index >= 0; index--) if ("iouü".includes(lower[index])) { at = index; break; }
        if (at < 0) return plain;
        const vowel = lower[at];
        const marked = TONES[vowel]?.[number - 1];
        if (!marked) return plain;
        const upper = plain[at] !== lower[at];
        return plain.slice(0, at) + (upper ? marked.toUpperCase() : marked) + plain.slice(at + 1);
    });
}
