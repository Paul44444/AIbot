// Keeps this browser's conversations, calendar, TODOs, video library and prepared subtitles in step with the server, so every computer sees all
// of them. The browser loads only the index (titles, dates, lengths); a conversation from
// another computer is fetched when it is opened or searched. Changes made here are sent up
// a few seconds after they happen. Needs the owner's password (the usage panel's).

import { calendarChanges, mergeCalendar, onLocalCalendarChange, type CalendarEntry } from "../utils/calendar";
import { mergeTodos, onLocalTodosChange, todoChanges, type TodoEntry } from "../utils/todos";
import { libraryChanges, mergeLibrary, onLocalLibraryChange, videoHistory, type LibraryEntry } from "../utils/videoLibrary";
import {
    onPreparedChange, preparedShare, setSubtitleStore, sharedSubtitles, subtitleSignature, type SharedSubtitles,
} from "../utils/preparedSubtitles";
import { loadStoredConversations, saveFetchedConversations, type StoredConversation } from "./conversationStorage";

export const OWNER_PASSWORD_KEY = "usageReportPassword";
const INDEX_KEY = "remoteConversationIndex";
const SENT_KEY = "conversationSyncSent";
const STATUS_EVENT = "conversation-sync-status";
const BATCH_BYTES = 1_500_000;
// The server's store counts every read and write against a monthly limit (on Vercel's free plan
// it locks for 30 days past it), so this browser asks only every few minutes, and only "changed?"
// unless it did; changes made here are collected for a while and sent together.
const REFRESH_MS = 10 * 60_000;
const SEND_DELAY_MS = 3 * 60_000;
const CALENDAR_DELAY_MS = 4000;
/** Words are picked in bursts while watching: sent together a minute later (each send writes the index). */
const LIBRARY_DELAY_MS = 60_000;
const LOCKED_PAUSE_MS = 60 * 60_000;
/** Prepared subtitles arrive a stretch at a time: sent a minute after the first new one (each send is one write). */
const SUBTITLES_DELAY_MS = 60_000;
/** Which subtitles the server has (by signature), so nothing is sent twice. */
const SUBTITLES_SENT_KEY = "subtitlesSent";

export type RemoteMeta = {
    id: string;
    title: string;
    summary: string;
    icon: string;
    createdAt: number;
    updatedAt: number;
    count: number;
    textLength: number;
    sketches: number;
    preview: { role: "user" | "assistant"; speaker?: string; speakerName?: string; content: string }[];
};

export type SyncStatus =
    | { state: "idle" | "syncing" }
    | { state: "ok"; at: number; total: number }
    | { state: "needsPassword"; wrong?: boolean }
    | { state: "notConfigured"; missing: string[] }
    | { state: "error"; message: string }
    | { state: "paused"; message: string };

let status: SyncStatus = { state: "idle" };
export const syncStatus = () => status;
function setStatus(next: SyncStatus) {
    status = next;
    window.dispatchEvent(new Event(STATUS_EVENT));
}
export function onSyncStatus(listener: () => void) {
    window.addEventListener(STATUS_EVENT, listener);
    return () => window.removeEventListener(STATUS_EVENT, listener);
}

const password = () => localStorage.getItem(OWNER_PASSWORD_KEY) ?? "";
const readJson = <T>(key: string, fallback: T): T => {
    try {
        return JSON.parse(localStorage.getItem(key) ?? "null") ?? fallback;
    } catch {
        return fallback;
    }
};

/** What was last sent (or received) per conversation, so unchanged ones are not sent again. */
const signature = (conversation: StoredConversation) =>
    `${conversation.updatedAt ?? 0}|${conversation.title}|${conversation.summary}|${conversation.messages.length}`;
const sentSignatures = () => readJson<Record<string, string>>(SENT_KEY, {});
function markSent(conversations: StoredConversation[]) {
    const sent = sentSignatures();
    for (const conversation of conversations) sent[conversation.id] = signature(conversation);
    localStorage.setItem(SENT_KEY, JSON.stringify(sent));
}

class SyncError extends Error {
    locked: boolean;
    constructor(message: string, locked = false) {
        super(message);
        this.locked = locked;
    }
}

const failedStatus = (error: unknown): SyncStatus => error instanceof SyncError && error.locked
    ? { state: "paused", message: error.message }
    : { state: "error", message: error instanceof Error ? error.message : "Sync failed" };

/** Until when automatic syncing rests because the server's storage is locked. */
let pausedUntil = 0;

async function call<T>(op: string, payload: object = {}): Promise<T | null> {
    const response = await fetch("/api/brain", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ task: "sync", op, password: password(), ...payload }),
    });
    const data = await response.json().catch(() => ({})) as { configured?: boolean; missing?: string[]; error?: string; locked?: boolean };
    if (response.status === 401) {
        setStatus({ state: "needsPassword", wrong: Boolean(password()) });
        return null;
    }
    if (response.ok && data.configured === false) {
        setStatus({ state: "notConfigured", missing: data.missing ?? [] });
        return null;
    }
    if (data.locked) pausedUntil = Date.now() + LOCKED_PAUSE_MS;
    if (!response.ok) throw new SyncError(data.error ?? `Sync failed (${response.status})`, Boolean(data.locked));
    pausedUntil = 0;
    return data as T;
}

/** The server's conversations as last seen (kept, so the map shows them even offline). */
export const remoteIndex = () => readJson<RemoteMeta[]>(INDEX_KEY, []);

/** Conversations that live on the server but not (yet) in this browser. */
export function remoteOnly(): RemoteMeta[] {
    const local = new Set(loadStoredConversations().map((conversation) => conversation.id));
    return remoteIndex().filter((meta) => !local.has(meta.id));
}

/** The index as the server answered the last send (saves reading it again). */
let indexAfterSend: RemoteMeta[] | null = null;

/** Sends what changed here; null if that failed, otherwise whether anything was sent. */
async function sendChanged(remote: Map<string, RemoteMeta> | null): Promise<boolean | null> {
    const sent = sentSignatures();
    const changed = loadStoredConversations().filter((conversation) => {
        if (sent[conversation.id] === signature(conversation)) return false;
        const there = remote?.get(conversation.id);
        // The server has a newer version (changed on another computer): that one is fetched instead.
        return !there || (conversation.updatedAt ?? 0) >= there.updatedAt;
    });
    let batch: StoredConversation[] = [];
    let bytes = 0;
    let sentAny = false;
    const flush = async () => {
        if (!batch.length) return true;
        sentAny = true;
        const result = await call<{ saved: string[]; conversations?: RemoteMeta[] }>("put", { conversations: batch });
        if (!result) return false;
        if (result.conversations) indexAfterSend = result.conversations;
        lastIndex = null; // The index changed: read it whole next time.
        markSent(batch.filter((conversation) => result.saved.includes(conversation.id)));
        batch = [];
        bytes = 0;
        return true;
    };
    for (const conversation of changed) {
        const size = JSON.stringify(conversation).length;
        if (size > BATCH_BYTES * 2) continue; // Too large for one request; stays on this computer.
        if (bytes + size > BATCH_BYTES || batch.length >= 30) {
            if (!(await flush())) return null;
        }
        batch.push(conversation);
        bytes += size;
    }
    return (await flush()) ? sentAny : null;
}

/** Keeps fetched conversations here; marked as in step first, so keeping them doesn't send them back. */
function keepFetched(conversations: StoredConversation[]) {
    markSent(conversations);
    saveFetchedConversations(conversations);
}

/** Fetches conversations by id (at most 40 per request). */
async function fetchConversations(ids: string[]) {
    const found: StoredConversation[] = [];
    for (let start = 0; start < ids.length; start += 40) {
        const result = await call<{ conversations: StoredConversation[] }>("get", { ids: ids.slice(start, start + 40) });
        if (!result) break;
        found.push(...result.conversations);
    }
    return found;
}

/** Sends what changed in the calendar here; the server answers with the calendar of all computers. */
async function sendCalendar(remote: CalendarEntry[]) {
    const changes = calendarChanges(remote);
    if (!changes.length) return;
    const result = await call<{ calendar: CalendarEntry[] }>("calendar", { entries: changes });
    if (!result) return;
    calendarOnServer = result.calendar;
    lastIndex = null; // The index changed: read it whole next time.
    mergeCalendar(result.calendar);
}

/** Sends what changed in the video library here; the server answers with the library of all computers. */
async function sendLibrary(remote: LibraryEntry[]) {
    const changes = libraryChanges(remote);
    if (!changes.length) return;
    const result = await call<{ library: LibraryEntry[] }>("library", { entries: changes });
    if (!result) return;
    libraryOnServer = result.library;
    lastIndex = null; // The index changed: read it whole next time.
    mergeLibrary(result.library);
}

/** Sends what changed in the work panel here; the server answers with the TODOs of all computers. */
async function sendTodos(remote: TodoEntry[]) {
    const changes = todoChanges(remote);
    if (!changes.length) return;
    const result = await call<{ todos: TodoEntry[] }>("todos", { entries: changes });
    if (!result) return;
    todosOnServer = result.todos;
    lastIndex = null; // The index changed: read it whole next time.
    mergeTodos(result.todos);
}

/** The server's TODOs as last seen this visit (null: not yet). */
let todosOnServer: TodoEntry[] | null = null;

/** The server's video library as last seen this visit (null: not yet). */
let libraryOnServer: LibraryEntry[] | null = null;

/** The server's calendar as last seen this visit (null: not yet). */
let calendarOnServer: CalendarEntry[] | null = null;

/** The index as last read this visit, with its version: asked again, the server only says whether it changed. */
type IndexReply = { conversations: RemoteMeta[]; calendar?: CalendarEntry[]; library?: LibraryEntry[]; todos?: TodoEntry[]; etag?: string | null; unchanged?: boolean };
let lastIndex: (IndexReply & { etag: string }) | null = null;

let running: Promise<void> | null = null;
let lastSyncAt = 0;

/** Sends what changed here, then reads the index and updates local copies that are out of date. */
export function syncNow(): Promise<void> {
    running ??= (async () => {
        setStatus({ state: "syncing" });
        lastSyncAt = Date.now();
        try {
            const reply = await call<IndexReply>("index", lastIndex ? { etag: lastIndex.etag } : {});
            if (!reply) return;
            const index = reply.unchanged && lastIndex ? lastIndex : reply;
            lastIndex = index.etag ? { ...index, etag: index.etag } : null;
            let calendarError: unknown;
            try {
                calendarOnServer = index.calendar ?? [];
                mergeCalendar(calendarOnServer);
                await sendCalendar(calendarOnServer);
            } catch (error) {
                // The conversations are still synchronized.
                calendarError = error;
            }
            try {
                // After the calendar: TODOs from calendar entries are then linked already.
                todosOnServer = index.todos ?? [];
                mergeTodos(todosOnServer);
                await sendTodos(todosOnServer);
            } catch (error) {
                calendarError ??= error;
            }
            try {
                libraryOnServer = index.library ?? [];
                mergeLibrary(libraryOnServer);
                await sendLibrary(libraryOnServer);
            } catch (error) {
                calendarError ??= error;
            }
            const remote = new Map(index.conversations.map((meta) => [meta.id, meta]));
            indexAfterSend = null;
            const sent = await sendChanged(remote);
            if (sent === null) return;
            // Local copies another computer has changed since.
            const stale = loadStoredConversations()
                .filter((conversation) => (remote.get(conversation.id)?.updatedAt ?? 0) > (conversation.updatedAt ?? 0))
                .map((conversation) => conversation.id);
            const fresh = await fetchConversations(stale);
            if (fresh.length) keepFetched(fresh);
            const metas = (sent && indexAfterSend) || index.conversations;
            localStorage.setItem(INDEX_KEY, JSON.stringify(metas));
            window.dispatchEvent(new Event("conversation-history-updated"));
            setStatus({ state: "ok", at: Date.now(), total: metas.length });
            void uploadAttachments().catch((error) => console.error("Attachment upload:", error));
            if (calendarError) throw calendarError;
        } catch (error) {
            console.error("Conversation sync:", error);
            setStatus(failedStatus(error));
        } finally {
            running = null;
        }
    })();
    return running;
}

/** Opens a conversation from another computer: fetched now and kept here. */
export async function fetchConversation(id: string): Promise<StoredConversation | null> {
    const [conversation] = await fetchConversations([id]);
    if (!conversation) return null;
    keepFetched([conversation]);
    return conversation;
}

// Fetched for a search only, kept in memory (the browser's storage is small).
const searchCache = new Map<string, StoredConversation>();

/** Every conversation, also those only on the server (fetched once per session, for searching). */
export async function allConversationsForSearch(): Promise<StoredConversation[]> {
    const local = loadStoredConversations();
    const missing = remoteOnly().map((meta) => meta.id).filter((id) => !searchCache.has(id));
    if (missing.length) {
        try {
            for (const conversation of await fetchConversations(missing)) searchCache.set(conversation.id, conversation);
        } catch (error) {
            console.error("Could not fetch conversations for the search:", error);
        }
    }
    const localIds = new Set(local.map((conversation) => conversation.id));
    return [...local, ...[...searchCache.values()].filter((conversation) => !localIds.has(conversation.id))];
}

/** Bytes per part of a large file (base64 makes a third more: under the 4.5 MB a request may carry). */
const FILE_PART = 2_500_000;

/** How the upload of each file kept here is going (shown on its chip). */
export type UploadProgress = { state: "uploading"; part: number; parts: number } | { state: "failed"; error: string };
const uploadProgressById = new Map<string, UploadProgress>();
export const UPLOAD_EVENT = "attachment-upload-updated";
export const uploadProgress = (id: string) => uploadProgressById.get(id);
function setUploadProgress(id: string, value: UploadProgress | null) {
    if (value) uploadProgressById.set(id, value);
    else uploadProgressById.delete(id);
    window.dispatchEvent(new Event(UPLOAD_EVENT));
}

let uploading: Promise<void> | null = null;
let uploadAgain = false;
/** Sends files dropped into conversations to the server, so other computers can download them (one run at a time). */
export function uploadAttachments(): Promise<void> {
    if (uploading) {
        uploadAgain = true;
        return uploading;
    }
    uploading = (async () => {
        do {
            uploadAgain = false;
            await uploadPending();
        } while (uploadAgain);
    })().finally(() => { uploading = null; });
    return uploading;
}

async function uploadPending() {
    if (!password()) return;
    const { pendingUploads, markUploaded } = await import("./attachments");
    const base64 = (blob: Blob) => new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onload = () => resolve(String(reader.result).replace(/^data:[^,]*,/, ""));
        reader.onerror = () => reject(reader.error);
        reader.readAsDataURL(blob);
    });
    for (const { meta, blob } of await pendingUploads()) {
        // One request carries about 4.5 MB: larger files go in parts, one after the other.
        const parts = Math.max(1, Math.ceil(blob.size / FILE_PART));
        try {
            let saved = true;
            for (let part = 0; part < parts && saved; part += 1) {
                if (parts > 1) setUploadProgress(meta.id, { state: "uploading", part: part + 1, parts });
                const data = await base64(blob.slice(part * FILE_PART, (part + 1) * FILE_PART));
                const result = await call<{ saved: string }>("putFile", parts > 1
                    ? { id: meta.id, type: meta.type, data, part, parts }
                    : { id: meta.id, type: meta.type, data });
                saved = Boolean(result);
            }
            if (!saved) {
                setUploadProgress(meta.id, null);
                return;
            }
            await markUploaded(meta.id);
            setUploadProgress(meta.id, null);
        } catch (error) {
            console.error(`Could not upload ${meta.name}:`, error);
            setUploadProgress(meta.id, { state: "failed", error: error instanceof Error ? error.message : "Upload failed" });
        }
    }
}

/** A file attached on another computer, from the server. */
export async function fetchFile(meta: { id: string; type: string }): Promise<Blob | null> {
    const decode = (data: string) => Uint8Array.from(atob(data), (char) => char.charCodeAt(0));
    const result = await call<{ type?: string; data?: string; parts?: number }>("getFile", { id: meta.id }).catch(() => null);
    if (!result) return null;
    if (result.parts) {
        // A large file: its parts, one after the other.
        const pieces: Uint8Array[] = [];
        for (let part = 0; part < result.parts; part += 1) {
            const piece = await call<{ data?: string }>("getFile", { id: meta.id, part }).catch(() => null);
            if (!piece?.data) return null;
            pieces.push(decode(piece.data));
        }
        return new Blob(pieces as BlobPart[], { type: result.type || meta.type });
    }
    if (!result.data) return null;
    return new Blob([decode(result.data)], { type: result.type || meta.type });
}

export function setOwnerPassword(value: string) {
    localStorage.setItem(OWNER_PASSWORD_KEY, value);
    void syncNow();
}

/** Whether asking the server makes sense now (set up, password known, not paused). */
const reachable = () => Boolean(password()) && status.state !== "notConfigured" && status.state !== "needsPassword" && Date.now() >= pausedUntil;

const subtitlesSent = () => readJson<Record<string, string>>(SUBTITLES_SENT_KEY, {});
function noteSubtitlesSent(name: string, signature: string) {
    const sent = subtitlesSent();
    delete sent[name];
    sent[name] = signature;
    const names = Object.keys(sent);
    for (const old of names.slice(0, Math.max(0, names.length - 300))) delete sent[old];
    localStorage.setItem(SUBTITLES_SENT_KEY, JSON.stringify(sent));
}

/** Prepared subtitles go to the server, so another computer shows them at once instead of making them again. */
function startSubtitleSync() {
    setSubtitleStore({
        // Only when another computer has prepared more of this video than this one (the synced history says so).
        wanted: (id) => reachable() && (videoHistory().find((entry) => entry.id === id)?.prepared ?? 0) > preparedShare(id) + 0.02,
        pull: async (id, target) => {
            const result = await call<{ subtitles: SharedSubtitles | null }>("subtitlesGet", { id, target });
            if (result?.subtitles) noteSubtitlesSent(`${id}:${target}`, subtitleSignature(result.subtitles));
            return result?.subtitles ?? null;
        },
    });
    const waiting = new Set<string>();
    let timer: number | undefined;
    const flush = async () => {
        timer = undefined;
        if (!reachable()) return;
        const names = [...waiting];
        waiting.clear();
        for (const name of names) {
            const [id, target] = name.split(":");
            const shared = sharedSubtitles(id, target);
            const signature = subtitleSignature(shared);
            if (!shared || subtitlesSent()[name] === signature) continue;
            try {
                await call("subtitlesPut", { id, target, subtitles: shared });
                noteSubtitlesSent(name, signature);
            } catch (error) {
                console.error("Subtitle sync:", error);
            }
        }
    };
    onPreparedChange((id, target) => {
        const name = `${id}:${target}`;
        if (!reachable() || subtitlesSent()[name] === subtitleSignature(sharedSubtitles(id, target))) return;
        waiting.add(name);
        timer ??= window.setTimeout(() => void flush(), SUBTITLES_DELAY_MS);
    });
    document.addEventListener("visibilitychange", () => {
        if (document.visibilityState !== "hidden" || timer === undefined) return;
        window.clearTimeout(timer);
        void flush();
    });
}

let started = false;
/** Starts keeping in step: now, a few seconds after each local change, and every few minutes. */
export function startConversationSync() {
    if (started) return;
    started = true;
    startSubtitleSync();
    let timer: number | undefined;
    const soon = () => {
        if (status.state === "notConfigured" || status.state === "needsPassword" || Date.now() < pausedUntil) return;
        const sent = sentSignatures();
        if (!loadStoredConversations().some((conversation) => sent[conversation.id] !== signature(conversation))) return;
        if (timer !== undefined) return; // Already waiting: sent together with what comes until then.
        timer = window.setTimeout(() => {
            timer = undefined;
            void syncNow();
        }, SEND_DELAY_MS);
    };
    window.addEventListener("conversation-history-updated", soon);
    let calendarTimer: number | undefined;
    onLocalCalendarChange(() => {
        if (status.state === "notConfigured" || status.state === "needsPassword" || Date.now() < pausedUntil) return;
        window.clearTimeout(calendarTimer);
        calendarTimer = window.setTimeout(() => {
            if (!calendarOnServer) return void syncNow();
            sendCalendar(calendarOnServer).catch((error) => {
                console.error("Calendar sync:", error);
                setStatus(failedStatus(error));
            });
        }, CALENDAR_DELAY_MS);
    });
    let todosTimer: number | undefined;
    onLocalTodosChange(() => {
        if (status.state === "notConfigured" || status.state === "needsPassword" || Date.now() < pausedUntil) return;
        window.clearTimeout(todosTimer);
        todosTimer = window.setTimeout(() => {
            if (!todosOnServer) return void syncNow();
            sendTodos(todosOnServer).catch((error) => {
                console.error("TODO sync:", error);
                setStatus(failedStatus(error));
            });
        }, CALENDAR_DELAY_MS);
    });
    let libraryTimer: number | undefined;
    const sendLibraryNow = () => {
        libraryTimer = undefined;
        if (!libraryOnServer) return void syncNow();
        sendLibrary(libraryOnServer).catch((error) => {
            console.error("Video library sync:", error);
            setStatus(failedStatus(error));
        });
    };
    onLocalLibraryChange(() => {
        if (status.state === "notConfigured" || status.state === "needsPassword" || Date.now() < pausedUntil) return;
        if (libraryTimer !== undefined) return; // Already waiting: sent together with what comes until then.
        libraryTimer = window.setTimeout(sendLibraryNow, LIBRARY_DELAY_MS);
    });
    const automatic = () => Date.now() >= pausedUntil;
    window.setInterval(() => { if (document.visibilityState === "visible" && automatic()) void syncNow(); }, REFRESH_MS);
    document.addEventListener("visibilitychange", () => {
        if (!automatic()) return;
        if (document.visibilityState === "hidden") {
            if (libraryTimer !== undefined) {
                window.clearTimeout(libraryTimer);
                sendLibraryNow();
            }
            // Leaving the page: what is still waiting goes now.
            if (timer !== undefined) {
                window.clearTimeout(timer);
                timer = undefined;
                void syncNow();
            }
        } else if (Date.now() - lastSyncAt > 3 * 60_000) void syncNow();
    });
    void syncNow();
}
