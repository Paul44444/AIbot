import { BlobNotFoundError, BlobPreconditionFailedError, BlobStoreSuspendedError, get, head, put } from "@vercel/blob";
import type { VercelResponse } from "@vercel/node";
import { samePassword } from "./_usage.js";

// The website's conversations, kept on the server so every computer sees them all.
// A private Vercel Blob store holds one file per conversation plus a small index
// (title, date, length) that browsers load first; a conversation itself is fetched
// only when it is opened or searched. The site is public, so everything here needs
// the owner's password (USAGE_PASSWORD, the same one the usage panel asks for).

type Message = { role?: string; content?: string; speaker?: string; speakerName?: string; diagram?: unknown };
type Conversation = { id: string; title?: string; summary?: string; icon?: string; createdAt?: number; updatedAt?: number; messages?: Message[] };

export type ConversationMeta = {
    id: string;
    title: string;
    summary: string;
    icon: string;
    createdAt: number;
    updatedAt: number;
    count: number;
    textLength: number;
    sketches: number;
    /** The first lines, for the map's preview. */
    preview: { role: string; speaker?: string; speakerName?: string; content: string }[];
};
/** A calendar event, or the trace of a deleted one (see src/utils/calendar.ts). */
type CalendarEntry = { id: string; updatedAt: number; deleted?: true; [field: string]: unknown };
/** The calendar lives in the index, which browsers read anyway: no extra store requests. */
type Index = {
    version: 1;
    conversations: Record<string, ConversationMeta>;
    calendar?: Record<string, CalendarEntry>;
    /** Videos watched and words picked from them (see src/utils/videoLibrary.ts), also in the index. */
    library?: Record<string, LibraryEntry>;
    /** The work panel's TODOs (see src/utils/todos.ts), also in the index. */
    todos?: Record<string, TodoEntry>;
};
type TodoEntry = { id: string; updatedAt: number; deleted?: true; [field: string]: unknown };
const TODO_STATUSES = ["open", "done", "declined"];
type LibraryEntry = { id: string; updatedAt: number; deleted?: true; kind?: "video" | "word"; video?: string; data?: Record<string, unknown> };
const VIDEO_ID = /^[\w-]{6,20}$/;
const text = (value: unknown, limit: number) => String(value ?? "").slice(0, limit);
const number = (value: unknown) => Number.isFinite(Number(value)) ? Number(value) : 0;

/** A video or word of the library with only the fields it should have, or null if it makes no sense. */
function libraryEntry(raw: unknown): LibraryEntry | null {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || typeof entry.id !== "string" || entry.id.length > 200) return null;
    const updatedAt = number(entry.updatedAt);
    const [kind, video, ...word] = entry.id.split(":");
    if (!["video", "word"].includes(kind) || !VIDEO_ID.test(video ?? "") || (kind === "word") !== (word.length > 0)) return null;
    if (entry.deleted) return { id: entry.id, deleted: true, updatedAt };
    const data = (entry.data ?? {}) as Record<string, unknown>;
    if (kind === "video") {
        return {
            id: entry.id, updatedAt, kind: "video",
            data: {
                id: video, title: text(data.title, 300), channelTitle: text(data.channelTitle, 200),
                thumbnail: /^https:\/\/i\.ytimg\.com\//.test(String(data.thumbnail)) ? text(data.thumbnail, 300) : "",
                duration: number(data.duration), watchedAt: number(data.watchedAt),
                ...(data.firstWatchedAt ? { firstWatchedAt: number(data.firstWatchedAt) } : {}),
                ...(data.prepared ? { prepared: Math.min(1, Math.max(0, number(data.prepared))) } : {}),
            },
        };
    }
    return {
        id: entry.id, updatedAt, kind: "word", video,
        data: {
            word: word.join(":").slice(0, 60), pronunciation: text(data.pronunciation, 200), translation: text(data.translation, 500),
            at: number(data.at), line: text(data.line, 400), addedAt: number(data.addedAt),
        },
    };
}

/** A TODO with only the fields it should have, or null if it makes no sense. */
function todoEntry(raw: unknown): TodoEntry | null {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || typeof entry.id !== "string" || !ID.test(entry.id)) return null;
    const updatedAt = number(entry.updatedAt);
    if (entry.deleted) return { id: entry.id, deleted: true, updatedAt };
    if (!TODO_STATUSES.includes(String(entry.status))) return null;
    return {
        id: entry.id,
        title: text(entry.title, 500),
        status: entry.status,
        createdAt: number(entry.createdAt),
        updatedAt,
        ...(entry.notes ? { notes: text(entry.notes, 20_000) } : {}),
        ...(typeof entry.eventId === "string" && ID.test(entry.eventId) ? { eventId: entry.eventId } : {}),
        ...(entry.urgent ? { urgent: true } : {}),
        ...(entry.big ? { big: true } : {}),
        ...(entry.status === "done" && number(entry.doneAt) ? { doneAt: number(entry.doneAt) } : {}),
        ...(LOCAL_TIME.test(String(entry.due)) ? { due: entry.due, allDay: Boolean(entry.allDay) } : {}),
    };
}

/** A video's prepared subtitles (see src/utils/preparedSubtitles.ts), one file per video and language. */
type SharedSubtitles = { duration: number; language: string; offset: number; chunks: Record<string, unknown[]> };
const subtitlesPath = (id: string, target: string) => `subtitles/${id}-${target}.json`;
const SUBTITLE_TARGETS = ["English", "German"];
const SUBTITLES_LIMIT = 2_000_000;

/** Subtitles with only the fields they should have, or null if they make no sense. */
function sharedSubtitles(raw: unknown): SharedSubtitles | null {
    const value = raw as Record<string, unknown> | null;
    if (!value || typeof value.chunks !== "object" || !value.chunks) return null;
    const chunks: Record<string, unknown[]> = {};
    for (const [name, lines] of Object.entries(value.chunks as Record<string, unknown>).slice(0, 2000)) {
        if (!/^\d{1,6}(-\d{1,6})?$/.test(name) || !Array.isArray(lines)) continue;
        chunks[name] = lines.slice(0, 400).map((line) => {
            const item = (line ?? {}) as Record<string, unknown>;
            return {
                start: number(item.start), end: number(item.end), text: text(item.text, 600),
                romanization: text(item.romanization, 1200), translation: text(item.translation, 1200),
            };
        });
    }
    return {
        duration: number(value.duration),
        language: /^[a-z]{2}$/.test(String(value.language)) ? String(value.language) : "",
        offset: Math.max(-30, Math.min(30, number(value.offset))),
        chunks,
    };
}

const INDEX = "index.json";
const path = (id: string) => `conversations/${id}.json`;
const ID = /^[\w-]{1,100}$/;
const MAX_IDS = 40;
const filePath = (id: string) => `files/${id}`;
const FILE_LIMIT = 3_000_000;
/** Larger files come in parts of up to FILE_LIMIT, at most this many (about 60 MB). */
const MAX_PARTS = 24;
/** The entry of a file stored in parts: names how many there are. */
const PARTS_TYPE = "application/x-aibot-parts+json";

const LOCAL_TIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}$/;
const REPEATS = ["none", "daily", "weekly", "monthly", "yearly"];
const CALENDAR_IDS = ["personal", "work", "family", "important", "other"];
const MAX_ENTRIES = 10_000;

/** A calendar entry with only the fields it should have, or null if it makes no sense. */
function calendarEntry(raw: unknown): CalendarEntry | null {
    const entry = raw as Record<string, unknown> | null;
    if (!entry || typeof entry.id !== "string" || !ID.test(entry.id)) return null;
    const updatedAt = Number(entry.updatedAt) || 0;
    if (entry.deleted) return { id: entry.id, deleted: true, updatedAt };
    if (!LOCAL_TIME.test(String(entry.start)) || !LOCAL_TIME.test(String(entry.end))) return null;
    if (!REPEATS.includes(String(entry.repeat)) || !CALENDAR_IDS.includes(String(entry.calendar))) return null;
    return {
        id: entry.id,
        title: String(entry.title ?? "").slice(0, 500),
        start: entry.start,
        end: entry.end,
        allDay: Boolean(entry.allDay),
        calendar: entry.calendar,
        repeat: entry.repeat,
        ...(entry.location ? { location: String(entry.location).slice(0, 500) } : {}),
        ...(entry.notes ? { notes: String(entry.notes).slice(0, 20_000) } : {}),
        updatedAt,
    };
}

// Every head() and every uncached get() counts against the store's monthly operations
// (on Hobby: 10,000 reads, 2,000 writes; past that the store is locked for 30 days),
// so reads here are kept to what is needed.
const headOf = (pathname: string) => head(pathname).catch((error: unknown) => {
    if (error instanceof BlobNotFoundError) return null;
    throw error;
});

/** A blob's content, without its ETag (one operation). */
async function readValue<T>(pathname: string): Promise<T | null> {
    const result = await get(pathname, { access: "private", useCache: false });
    if (!result?.stream) return null;
    return JSON.parse(await new Response(result.stream).text()) as T;
}

async function read<T>(pathname: string, known?: { etag: string } | null): Promise<{ value: T; etag: string } | null> {
    // The ETag for conditional writes comes from head(), the one the SDK documents for ifMatch.
    const info = known ?? await headOf(pathname);
    if (!info) return null;
    const value = await readValue<T>(pathname);
    return value === null ? null : { value, etag: info.etag };
}

/** The store is locked (usage limit reached) or refuses access. */
const storeLocked = (error: unknown) => error instanceof BlobStoreSuspendedError || /suspended|403 Forbidden/i.test(String(error));

function metaOf(conversation: Conversation): ConversationMeta {
    const messages = conversation.messages ?? [];
    return {
        id: conversation.id,
        title: String(conversation.title ?? "Conversation").slice(0, 200),
        summary: String(conversation.summary ?? "").slice(0, 300),
        icon: String(conversation.icon ?? "💬").slice(0, 8),
        createdAt: Number(conversation.createdAt) || Date.now(),
        updatedAt: Number(conversation.updatedAt) || Date.now(),
        count: messages.length,
        textLength: messages.reduce((sum, message) => sum + (message.content?.length ?? 0), 0),
        sketches: messages.filter((message) => message.diagram).length,
        preview: messages.slice(0, 3).map((message) => ({
            role: String(message.role ?? "user"),
            ...(message.speaker ? { speaker: message.speaker } : {}),
            ...(message.speakerName ? { speakerName: message.speakerName } : {}),
            content: String(message.content ?? "").slice(0, 240),
        })),
    };
}

/** Changes the index; two computers saving at once retry instead of overwriting each other. */
async function updateIndex(change: (index: Index) => void, first?: { value: Index; etag: string } | null) {
    for (let attempt = 0; attempt < 5; attempt++) {
        // The last attempt writes regardless: one person's computers rarely save at the same moment.
        const guarded = attempt < 4;
        // The index just read by the caller saves reading it again on the first attempt.
        const current = attempt === 0 && first !== undefined ? first : await read<Index>(INDEX);
        const index: Index = current?.value ?? { version: 1, conversations: {} };
        change(index);
        try {
            await put(INDEX, JSON.stringify(index), {
                access: "private",
                contentType: "application/json",
                addRandomSuffix: false,
                cacheControlMaxAge: 60,
                ...(guarded && current ? { ifMatch: current.etag } : { allowOverwrite: !guarded || Boolean(current) }),
            });
            return index;
        } catch (error) {
            const conflict = error instanceof BlobPreconditionFailedError || /already exists/i.test(String(error));
            console.warn(`Index write attempt ${attempt + 1} failed:`, error instanceof Error ? error.message : error);
            if (!conflict || !guarded) throw error;
            await new Promise((resolve) => setTimeout(resolve, 80 + Math.random() * 200));
        }
    }
    throw new Error("The index was busy; try again.");
}

export async function conversationSync(body: Record<string, unknown> | undefined, res: VercelResponse) {
    res.setHeader("Cache-Control", "no-store");
    const missing = [
        ...(process.env.USAGE_PASSWORD ? [] : ["USAGE_PASSWORD"]),
        ...(process.env.BLOB_READ_WRITE_TOKEN || process.env.BLOB_STORE_ID ? [] : ["a Blob store (BLOB_READ_WRITE_TOKEN)"]),
    ];
    if (missing.length) return res.status(200).json({ configured: false, missing });
    if (!samePassword(body?.password, process.env.USAGE_PASSWORD!)) return res.status(401).json({ error: "Wrong password" });

    try {
        const op = body?.op;
        if (op === "index") {
            // A browser that already has this version of the index gets only "unchanged" (one operation).
            const info = await headOf(INDEX);
            if (info && body?.etag === info.etag) return res.status(200).json({ configured: true, unchanged: true, etag: info.etag });
            const index = info ? await read<Index>(INDEX, info) : null;
            return res.status(200).json({
                configured: true,
                etag: info?.etag ?? null,
                conversations: Object.values(index?.value.conversations ?? {}),
                calendar: Object.values(index?.value.calendar ?? {}),
                library: Object.values(index?.value.library ?? {}),
                todos: Object.values(index?.value.todos ?? {}),
            });
        }
        // Calendar changes from one computer; answers with the calendar of all of them.
        if (op === "calendar") {
            const incoming = (Array.isArray(body?.entries) ? body.entries : []).slice(0, MAX_ENTRIES)
                .map(calendarEntry).filter((entry): entry is CalendarEntry => Boolean(entry));
            const merge = (index: Index) => {
                const calendar = index.calendar ??= {};
                for (const entry of incoming) {
                    // Per event, the last change wins.
                    if (!Object.hasOwn(calendar, entry.id) || entry.updatedAt > calendar[entry.id].updatedAt) calendar[entry.id] = entry;
                }
            };
            const index = incoming.length ? await updateIndex(merge) : (await read<Index>(INDEX))?.value;
            return res.status(200).json({ configured: true, calendar: Object.values(index?.calendar ?? {}) });
        }
        // Library changes (videos watched, words picked) from one computer; answers with the library of all of them.
        if (op === "library") {
            const incoming = (Array.isArray(body?.entries) ? body.entries : []).slice(0, MAX_ENTRIES)
                .map(libraryEntry).filter((entry): entry is LibraryEntry => Boolean(entry));
            const merge = (index: Index) => {
                const library = index.library ??= {};
                for (const entry of incoming) {
                    if (!Object.hasOwn(library, entry.id) || entry.updatedAt > library[entry.id].updatedAt) library[entry.id] = entry;
                }
            };
            const index = incoming.length ? await updateIndex(merge) : (await read<Index>(INDEX))?.value;
            return res.status(200).json({ configured: true, library: Object.values(index?.library ?? {}) });
        }
        // TODO changes from one computer; answers with the TODOs of all of them.
        if (op === "todos") {
            const incoming = (Array.isArray(body?.entries) ? body.entries : []).slice(0, MAX_ENTRIES)
                .map(todoEntry).filter((entry): entry is TodoEntry => Boolean(entry));
            const merge = (index: Index) => {
                const todos = index.todos ??= {};
                for (const entry of incoming) {
                    if (!Object.hasOwn(todos, entry.id) || entry.updatedAt > todos[entry.id].updatedAt) todos[entry.id] = entry;
                }
            };
            const index = incoming.length ? await updateIndex(merge) : (await read<Index>(INDEX))?.value;
            return res.status(200).json({ configured: true, todos: Object.values(index?.todos ?? {}) });
        }
        // Prepared subtitles of one video, made on another computer (null: none yet).
        if (op === "subtitlesGet" || op === "subtitlesPut") {
            const id = String(body?.id ?? "");
            const target = String(body?.target ?? "");
            if (!VIDEO_ID.test(id) || !SUBTITLE_TARGETS.includes(target)) return res.status(400).json({ error: "Bad video" });
            const known = await readValue<SharedSubtitles>(subtitlesPath(id, target)).catch((error: unknown) => {
                if (error instanceof BlobNotFoundError) return null;
                throw error;
            });
            if (op === "subtitlesGet") return res.status(200).json({ configured: true, subtitles: known });
            const incoming = sharedSubtitles(body?.subtitles);
            if (!incoming) return res.status(400).json({ error: "Bad subtitles" });
            // Stretches from both; where both have one, the server's stays (they were made the same way).
            const merged: SharedSubtitles = {
                duration: Math.max(incoming.duration, known?.duration ?? 0),
                language: known?.language || incoming.language,
                offset: incoming.offset,
                chunks: { ...incoming.chunks, ...known?.chunks },
            };
            const data = JSON.stringify(merged);
            if (data.length > SUBTITLES_LIMIT) return res.status(413).json({ error: "Too large" });
            await put(subtitlesPath(id, target), data, {
                access: "private", contentType: "application/json", addRandomSuffix: false, allowOverwrite: true, cacheControlMaxAge: 60,
            });
            return res.status(200).json({ configured: true, chunks: Object.keys(merged.chunks).length });
        }
        if (op === "get") {
            const ids = (Array.isArray(body?.ids) ? body.ids : []).filter((id): id is string => typeof id === "string" && ID.test(id)).slice(0, MAX_IDS);
            const found = await Promise.all(ids.map((id) => readValue<Conversation>(path(id)).catch(() => null)));
            return res.status(200).json({ configured: true, conversations: found.filter(Boolean) });
        }
        if (op === "put") {
            const incoming = (Array.isArray(body?.conversations) ? body.conversations : [])
                .filter((conversation): conversation is Conversation =>
                    Boolean(conversation) && typeof (conversation as Conversation).id === "string" && ID.test((conversation as Conversation).id)
                    && Array.isArray((conversation as Conversation).messages))
                .slice(0, MAX_IDS);
            const current = await read<Index>(INDEX);
            const known = current?.value.conversations ?? {};
            // Last change wins: an older copy (from a computer that was offline) doesn't replace a newer one.
            const fresh = incoming.filter((conversation) => (Number(conversation.updatedAt) || 0) >= (known[conversation.id]?.updatedAt ?? 0));
            await Promise.all(fresh.map((conversation) => put(path(conversation.id), JSON.stringify(conversation), {
                access: "private",
                contentType: "application/json",
                addRandomSuffix: false,
                allowOverwrite: true,
                cacheControlMaxAge: 60,
            })));
            const updated = fresh.length ? await updateIndex((index) => {
                for (const conversation of fresh) {
                    const meta = metaOf(conversation);
                    if (meta.updatedAt >= (index.conversations[meta.id]?.updatedAt ?? 0)) index.conversations[meta.id] = meta;
                }
            }, structuredClone(current)) : current?.value;
            return res.status(200).json({
                configured: true,
                // The index after this change, so the browser needn't read it again.
                conversations: Object.values(updated?.conversations ?? {}),
                saved: fresh.map((conversation) => conversation.id),
                newerOnServer: incoming.filter((conversation) => !fresh.includes(conversation)).map((conversation) => conversation.id),
            });
        }
        // Attached files, one per request (a request may carry about 4.5 MB).
        if (op === "putFile") {
            const id = typeof body?.id === "string" && ID.test(body.id) ? body.id : null;
            const data = typeof body?.data === "string" ? Buffer.from(body.data, "base64") : null;
            if (!id || !data) return res.status(400).json({ error: "A file needs an id and its data" });
            if (data.length > FILE_LIMIT) return res.status(413).json({ error: "File too large" });
            const type = typeof body?.type === "string" ? body.type.slice(0, 100) : "application/octet-stream";
            // A large file, part by part (in order); after the last one, an entry naming the parts.
            const parts = Number(body?.parts);
            const part = Number(body?.part);
            if (Number.isInteger(parts) && parts > 1) {
                if (parts > MAX_PARTS || !Number.isInteger(part) || part < 0 || part >= parts) return res.status(400).json({ error: "Bad part" });
                await put(`${filePath(id)}.part${part}`, data, { access: "private", contentType: "application/octet-stream", addRandomSuffix: false, allowOverwrite: true });
                if (part === parts - 1) {
                    await put(filePath(id), JSON.stringify({ parts, type }), { access: "private", contentType: PARTS_TYPE, addRandomSuffix: false, allowOverwrite: true });
                }
                return res.status(200).json({ configured: true, saved: id, part });
            }
            await put(filePath(id), data, {
                access: "private",
                contentType: typeof body?.type === "string" ? body.type.slice(0, 100) : "application/octet-stream",
                addRandomSuffix: false,
                allowOverwrite: true,
                cacheControlMaxAge: 3600,
            });
            return res.status(200).json({ configured: true, saved: id });
        }
        if (op === "getFile") {
            const id = typeof body?.id === "string" && ID.test(body.id) ? body.id : null;
            if (!id) return res.status(400).json({ error: "Which file?" });
            const part = Number(body?.part);
            const file = await get(Number.isInteger(part) && part >= 0 && part < MAX_PARTS ? `${filePath(id)}.part${part}` : filePath(id), { access: "private" }).catch(() => null);
            if (!file?.stream) return res.status(404).json({ error: "Not on the server" });
            const bytes = Buffer.from(await new Response(file.stream).arrayBuffer());
            // A file in parts: says how many, and the browser fetches them one by one.
            if (file.blob.contentType === PARTS_TYPE) {
                const entry = JSON.parse(bytes.toString("utf8")) as { parts: number; type: string };
                return res.status(200).json({ configured: true, type: entry.type, parts: entry.parts });
            }
            return res.status(200).json({ configured: true, type: file.blob.contentType, data: bytes.toString("base64") });
        }
        return res.status(400).json({ error: "Unknown sync operation" });
    } catch (error) {
        console.error("Conversation sync failed:", error);
        if (storeLocked(error)) {
            return res.status(503).json({
                locked: true,
                error: "The server storage is paused (its free monthly limit was used up). Everything stays on this computer and is synced once the storage is back.",
            });
        }
        return res.status(500).json({ error: "The conversation store did not answer. Try again in a moment." });
    }
}
