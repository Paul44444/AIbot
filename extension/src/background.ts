/**
 * The extension's background: it fetches for the Netflix page what that page may not fetch itself (the subtitle files,
 * the AIbot's dictionary and word lookup), and keeps the vocabulary in step with the AIbot's library on the server
 * (with the owner's password, entered in the extension's settings).
 */
import { AIBOT, libraryChanges, mergeLibrary, type Library, type LibraryEntry } from "./shared";

type Request =
    | { type: "fetchText"; url: string }
    | { type: "dictionary"; shard: string }
    | { type: "wordInfo"; word: string; context: string }
    | { type: "translateLine"; line: string; target: string }
    | { type: "sync" }
    | { type: "openOptions" };

const DICTIONARY = `${AIBOT}/dictionaries/cedict-c0247e44fb33`;
const ALLOWED_TEXT = /^https:\/\/([\w-]+\.)*(nflxvideo\.net|nflxso\.net|nflxext\.com)\//;

async function readLibrary(): Promise<Library> {
    return ((await chrome.storage.local.get("library")).library as Library | undefined) ?? {};
}

let syncing: Promise<unknown> | null = null;
let again = false;

/** Sends what the server lacks, takes over what is newer there. */
async function sync(): Promise<{ ok: boolean; error?: string }> {
    const { password } = await chrome.storage.local.get("password") as { password?: string };
    if (!password) return { ok: false, error: "no password" };
    const { lastRemote = [] } = await chrome.storage.local.get("lastRemote") as { lastRemote?: [string, number][] };
    const changes = libraryChanges(await readLibrary(), new Map(lastRemote));
    const response = await fetch(`${AIBOT}/api/brain`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: "sync", op: "library", password, entries: changes }),
    });
    if (response.status === 401) {
        await chrome.storage.local.set({ syncState: "wrong password" });
        return { ok: false, error: "wrong password" };
    }
    if (!response.ok) {
        await chrome.storage.local.set({ syncState: `error ${response.status}` });
        return { ok: false, error: `HTTP ${response.status}` };
    }
    const data = await response.json() as { configured?: boolean; library?: LibraryEntry[] };
    if (!data.configured || !Array.isArray(data.library)) return { ok: false, error: "not configured" };
    // Read again: words may have been picked while the request was under way.
    const library = await readLibrary();
    mergeLibrary(library, data.library);
    await chrome.storage.local.set({
        library,
        lastRemote: data.library.map((entry) => [entry.id, entry.updatedAt]),
        syncState: `ok ${Date.now()}`,
    });
    return { ok: true };
}

function syncSoon(): Promise<unknown> {
    if (syncing) { again = true; return syncing; }
    syncing = sync().catch((error) => ({ ok: false, error: String(error) })).finally(() => {
        syncing = null;
        if (again) { again = false; void syncSoon(); }
    });
    return syncing;
}

chrome.runtime.onMessage.addListener((request: Request, _sender, reply) => {
    (async () => {
        if (request.type === "fetchText") {
            if (!ALLOWED_TEXT.test(request.url)) throw new Error("Not a Netflix subtitle address");
            const response = await fetch(request.url);
            if (!response.ok) throw new Error(`Subtitles: HTTP ${response.status}`);
            return { text: await response.text() };
        }
        if (request.type === "dictionary") {
            if (!/^[0-9a-f]{2}$/.test(request.shard)) throw new Error("Bad shard");
            const response = await fetch(`${DICTIONARY}/${request.shard}.json`);
            if (!response.ok) throw new Error(`Dictionary: HTTP ${response.status}`);
            return { shard: await response.json() };
        }
        if (request.type === "wordInfo") {
            const response = await fetch(`${AIBOT}/api/word-info`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ word: request.word.slice(0, 80), context: request.context.slice(0, 500) }),
            });
            if (!response.ok) throw new Error(`Word lookup: HTTP ${response.status}`);
            return { info: await response.json() };
        }
        if (request.type === "translateLine") {
            const response = await fetch(`${AIBOT}/api/word-info`, {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ translate: request.line.slice(0, 300), target: request.target }),
            });
            if (!response.ok) throw new Error(`Translation: HTTP ${response.status}`);
            return await response.json();
        }
        if (request.type === "sync") return await syncSoon();
        if (request.type === "openOptions") { await chrome.runtime.openOptionsPage(); return { ok: true }; }
        throw new Error("Unknown request");
    })().then(reply, (error) => reply({ error: String(error instanceof Error ? error.message : error) }));
    return true;
});

// Words picked on the page are sent a few seconds later (several in one go).
let timer: ReturnType<typeof setTimeout> | undefined;
chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.password) { void syncSoon(); return; }
    if (!changes.library || changes.lastRemote) return;
    clearTimeout(timer);
    timer = setTimeout(() => void syncSoon(), 4000);
});
