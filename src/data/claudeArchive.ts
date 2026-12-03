// Conversations the user imports from Claude: the claude.ai data export (a .zip
// or its conversations.json) and Claude Code sessions (~/.claude/projects/*.jsonl).
// They are private, so they stay in this browser's IndexedDB and are never sent anywhere.

export type ArchiveSource = "claude" | "claude-code";

export type ArchiveMessage = { role: "user" | "assistant"; text: string; at: number | null };

/** What the sidebar lists; the messages are stored separately and loaded when opened. */
export type ArchiveMeta = {
    id: string;
    source: ArchiveSource;
    title: string;
    /** For Claude Code, the folder the session ran in. */
    project: string | null;
    createdAt: number;
    updatedAt: number;
    messageCount: number;
    preview: string;
    /** Characters of text in all messages (how long the discussion was). */
    textLength?: number;
};

export type ImportReport = { added: number; updated: number; unchanged: number; files: number; skipped: string[] };

const DB_NAME = "claudeArchive";
const META = "meta";
const MESSAGES = "messages";
export const ARCHIVE_UPDATED_EVENT = "claude-archive-updated";

let dbPromise: Promise<IDBDatabase> | null = null;

function openDb(): Promise<IDBDatabase> {
    dbPromise ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => {
            request.result.createObjectStore(META, { keyPath: "id" });
            request.result.createObjectStore(MESSAGES, { keyPath: "id" });
        };
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => {
            dbPromise = null;
            reject(request.error);
        };
    });
    return dbPromise;
}

function done(transaction: IDBTransaction) {
    return new Promise<void>((resolve, reject) => {
        transaction.oncomplete = () => resolve();
        transaction.onerror = () => reject(transaction.error);
        transaction.onabort = () => reject(transaction.error);
    });
}

function result<T>(request: IDBRequest<T>) {
    return new Promise<T>((resolve, reject) => {
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

export async function listArchive(): Promise<ArchiveMeta[]> {
    try {
        const db = await openDb();
        return await result(db.transaction(META).objectStore(META).getAll() as IDBRequest<ArchiveMeta[]>);
    } catch {
        return [];
    }
}

export async function loadArchiveMessages(id: string): Promise<ArchiveMessage[]> {
    const db = await openDb();
    const entry = await result(db.transaction(MESSAGES).objectStore(MESSAGES).get(id) as IDBRequest<{ messages: ArchiveMessage[] } | undefined>);
    return entry?.messages ?? [];
}

/** Fills in textLength for conversations imported before it was recorded (once). */
export async function backfillTextLengths(metas: ArchiveMeta[]): Promise<ArchiveMeta[]> {
    const missing = new Set(metas.filter((meta) => meta.textLength === undefined).map((meta) => meta.id));
    if (missing.size === 0) return metas;
    const db = await openDb();
    const lengths = new Map<string, number>();
    const cursorRequest = db.transaction(MESSAGES).objectStore(MESSAGES).openCursor();
    await new Promise<void>((resolve, reject) => {
        cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return resolve();
            const entry = cursor.value as { id: string; messages: ArchiveMessage[] };
            if (missing.has(entry.id)) lengths.set(entry.id, textLength(entry.messages));
            cursor.continue();
        };
        cursorRequest.onerror = () => reject(cursorRequest.error);
    });
    const updated = metas.map((meta) => lengths.has(meta.id) ? { ...meta, textLength: lengths.get(meta.id) } : meta);
    const transaction = db.transaction(META, "readwrite");
    for (const meta of updated) if (lengths.has(meta.id)) transaction.objectStore(META).put(meta);
    await done(transaction);
    return updated;
}

function textLength(messages: ArchiveMessage[]) {
    return messages.reduce((sum, message) => sum + message.text.length, 0);
}

/** An imported conversation as transcript messages, with Claude named as the speaker. */
export async function loadArchiveAsChat(id: string) {
    const messages = await loadArchiveMessages(id);
    return messages.map((message, index) => ({
        id: `${id}:${index}`,
        role: message.role,
        content: message.text,
        speakerName: "Claude",
    }));
}

/** Ids of imported conversations whose messages contain the query (case-insensitive). */
export async function searchArchive(query: string): Promise<Set<string>> {
    const needle = query.toLowerCase();
    const hits = new Set<string>();
    const db = await openDb();
    const transaction = db.transaction(MESSAGES);
    const cursorRequest = transaction.objectStore(MESSAGES).openCursor();
    await new Promise<void>((resolve, reject) => {
        cursorRequest.onsuccess = () => {
            const cursor = cursorRequest.result;
            if (!cursor) return resolve();
            const entry = cursor.value as { id: string; messages: ArchiveMessage[] };
            if (entry.messages.some((message) => message.text.toLowerCase().includes(needle))) hits.add(entry.id);
            cursor.continue();
        };
        cursorRequest.onerror = () => reject(cursorRequest.error);
    });
    return hits;
}

export async function clearArchive() {
    const db = await openDb();
    const transaction = db.transaction([META, MESSAGES], "readwrite");
    transaction.objectStore(META).clear();
    transaction.objectStore(MESSAGES).clear();
    await done(transaction);
    window.dispatchEvent(new Event(ARCHIVE_UPDATED_EVENT));
}

type Parsed = { meta: ArchiveMeta; messages: ArchiveMessage[] };

/** Adds new conversations and replaces changed ones; unchanged ones are left alone. */
async function save(conversations: Parsed[], report: ImportReport) {
    if (conversations.length === 0) return;
    const db = await openDb();
    const existing = new Map((await listArchive()).map((meta) => [meta.id, meta]));
    const transaction = db.transaction([META, MESSAGES], "readwrite");
    for (const { meta, messages } of conversations) {
        const old = existing.get(meta.id);
        if (old && old.updatedAt >= meta.updatedAt && old.messageCount === meta.messageCount) {
            report.unchanged++;
            continue;
        }
        if (old) report.updated++;
        else report.added++;
        transaction.objectStore(META).put(meta);
        transaction.objectStore(MESSAGES).put({ id: meta.id, messages });
    }
    await done(transaction);
}

function time(value: unknown): number | null {
    if (typeof value !== "string" && typeof value !== "number") return null;
    const parsed = new Date(value).getTime();
    return Number.isNaN(parsed) ? null : parsed;
}

function titleFrom(messages: ArchiveMessage[]) {
    const first = messages.find((message) => message.role === "user")?.text.replace(/\s+/g, " ").trim() ?? "";
    if (!first) return "Untitled conversation";
    return first.length > 60 ? `${first.slice(0, 57).trim()}…` : first;
}

function finish(id: string, source: ArchiveSource, title: string | null, project: string | null, messages: ArchiveMessage[], createdAt: number | null, updatedAt: number | null): Parsed | null {
    if (messages.length === 0) return null;
    const times = messages.map((message) => message.at).filter((at): at is number => at !== null);
    const created = createdAt ?? (times.length ? Math.min(...times) : Date.now());
    const updated = updatedAt ?? (times.length ? Math.max(...times) : created);
    const preview = messages.find((message) => message.role === "user")?.text.replace(/\s+/g, " ").slice(0, 160) ?? "";
    return {
        meta: { id, source, title: title?.trim() || titleFrom(messages), project, createdAt: created, updatedAt: updated, messageCount: messages.length, preview, textLength: textLength(messages) },
        messages,
    };
}

// ---- claude.ai export -------------------------------------------------------

type ExportBlock = { type?: string; text?: string };
type ExportMessage = {
    sender?: string;
    text?: string;
    content?: ExportBlock[];
    created_at?: string;
    attachments?: { file_name?: string }[];
    files?: { file_name?: string }[];
};
type ExportConversation = { uuid?: string; name?: string; created_at?: string; updated_at?: string; chat_messages?: ExportMessage[] };

function parseClaudeExport(data: unknown): Parsed[] {
    if (!Array.isArray(data)) throw new Error("This file does not look like conversations.json from the Claude export.");
    const parsed: Parsed[] = [];
    for (const conversation of data as ExportConversation[]) {
        if (!conversation?.uuid || !Array.isArray(conversation.chat_messages)) continue;
        const messages: ArchiveMessage[] = [];
        for (const message of conversation.chat_messages) {
            const blocks = Array.isArray(message.content) ? message.content : [];
            let text = blocks.filter((block) => block.type === "text" && block.text).map((block) => block.text).join("\n\n");
            if (!text) text = message.text ?? "";
            const attached = [...(message.attachments ?? []), ...(message.files ?? [])].map((file) => file.file_name).filter(Boolean);
            if (attached.length) text = `${text}${text ? "\n\n" : ""}📎 ${attached.join(", ")}`;
            text = text.trim();
            if (!text) continue;
            messages.push({ role: message.sender === "human" ? "user" : "assistant", text, at: time(message.created_at) });
        }
        const entry = finish(`claude:${conversation.uuid}`, "claude", conversation.name ?? null, null, messages, time(conversation.created_at), time(conversation.updated_at));
        if (entry) parsed.push(entry);
    }
    return parsed;
}

async function readZip(file: File): Promise<unknown> {
    const { unzip, strFromU8 } = await import("fflate");
    const bytes = new Uint8Array(await file.arrayBuffer());
    const files = await new Promise<Record<string, Uint8Array>>((resolve, reject) => {
        unzip(bytes, { filter: (entry) => /(^|\/)conversations\.json$/.test(entry.name) }, (error, unzipped) => error ? reject(error) : resolve(unzipped));
    });
    const json = Object.values(files)[0];
    if (!json) throw new Error("No conversations.json in this zip. Is it the Claude data export?");
    return JSON.parse(strFromU8(json));
}

// ---- Claude Code sessions ---------------------------------------------------

// Notes the editor and the harness add to a prompt; the person did not type them.
const HIDDEN_TAGS = /<(system-reminder|ide_opened_file|ide_selection|ide_diagnostics|local-command-caveat|local-command-stdout|local-command-stderr|command-message|command-args|user-prompt-submit-hook|bash-stdout|bash-stderr)>[\s\S]*?<\/\1>/g;

function cleanPrompt(text: string) {
    return text
        .replace(HIDDEN_TAGS, "")
        .replace(/<command-name>([\s\S]*?)<\/command-name>/g, "$1")
        .replace(/<\/?pasted_content[^>]*>/g, "")
        .replace(/<bash-input>([\s\S]*?)<\/bash-input>/g, "$ $1")
        .trim();
}

type CodeLine = {
    type?: string;
    uuid?: string;
    timestamp?: string;
    cwd?: string;
    aiTitle?: string;
    summary?: string;
    customTitle?: string;
    isSidechain?: boolean;
    isMeta?: boolean;
    isCompactSummary?: boolean;
    message?: { content?: string | { type?: string; text?: string }[] };
};

// Bookkeeping lines (often huge) that never hold the conversation.
const SKIP_LINE = /^\{"type":"(?!user"|assistant"|ai-title"|summary"|custom-title")/;

async function* lines(file: File) {
    const reader = file.stream().pipeThrough(new TextDecoderStream()).getReader();
    let rest = "";
    for (;;) {
        const { value, done: finished } = await reader.read();
        if (finished) break;
        rest += value;
        let cut;
        while ((cut = rest.indexOf("\n")) >= 0) {
            yield rest.slice(0, cut);
            rest = rest.slice(cut + 1);
        }
    }
    if (rest) yield rest;
}

async function parseClaudeCode(file: File): Promise<Parsed | null> {
    const messages: ArchiveMessage[] = [];
    const seen = new Set<string>();
    let title: string | null = null;
    let cwd: string | null = null;
    for await (const line of lines(file)) {
        if (!line || SKIP_LINE.test(line)) continue;
        let entry: CodeLine;
        try {
            entry = JSON.parse(line);
        } catch {
            continue;
        }
        if (entry.type === "custom-title" && entry.customTitle) title = entry.customTitle;
        else if (entry.type === "ai-title" && entry.aiTitle && !title) title = entry.aiTitle;
        else if (entry.type === "summary" && entry.summary && !title) title = entry.summary;
        if ((entry.type !== "user" && entry.type !== "assistant") || entry.isSidechain || entry.isMeta || entry.isCompactSummary) continue;
        if (entry.uuid) {
            if (seen.has(entry.uuid)) continue;
            seen.add(entry.uuid);
        }
        cwd ??= entry.cwd ?? null;
        const content = entry.message?.content;
        let text = typeof content === "string"
            ? content
            : (content ?? []).filter((block) => block.type === "text" && block.text).map((block) => block.text).join("\n\n");
        if (entry.type === "user") text = cleanPrompt(text);
        text = text.trim();
        if (!text) continue;
        const role = entry.type;
        const at = time(entry.timestamp);
        const last = messages.at(-1);
        // The assistant writes between tool calls; one turn reads as one message.
        if (last && last.role === role) last.text += `\n\n${text}`;
        else messages.push({ role, text, at });
    }
    const id = file.name.replace(/\.jsonl$/, "");
    const project = cwd ? cwd.split("/").filter(Boolean).at(-1) ?? cwd : null;
    return finish(`claude-code:${id}`, "claude-code", title, project, messages, null, null);
}

// ---- Import entry point -----------------------------------------------------

/** Imports any mix of the export .zip, conversations.json and Claude Code .jsonl files. */
export async function importFiles(files: File[], onProgress?: (text: string) => void): Promise<ImportReport> {
    const report: ImportReport = { added: 0, updated: 0, unchanged: 0, files: 0, skipped: [] };
    // Subagent transcripts belong to their parent session.
    const usable = files.filter((file) => !(file.webkitRelativePath || "").includes("/subagents/"));
    const sessions = usable.filter((file) => file.name.endsWith(".jsonl"));
    for (const file of usable) {
        if (file.name.endsWith(".jsonl")) continue;
        if (!/\.(zip|json)$/i.test(file.name)) {
            if (!file.webkitRelativePath) report.skipped.push(file.name);
            continue;
        }
        onProgress?.(`Reading ${file.name}…`);
        try {
            const data = file.name.toLowerCase().endsWith(".zip") ? await readZip(file) : JSON.parse(await file.text());
            await save(parseClaudeExport(data), report);
            report.files++;
        } catch (error) {
            report.skipped.push(`${file.name}: ${error instanceof Error ? error.message : "could not be read"}`);
        }
    }
    const batch: Parsed[] = [];
    for (const [index, file] of sessions.entries()) {
        onProgress?.(`Claude Code session ${index + 1} of ${sessions.length}…`);
        try {
            const parsed = await parseClaudeCode(file);
            if (parsed) batch.push(parsed);
            report.files++;
        } catch {
            report.skipped.push(file.name);
        }
        if (batch.length >= 20) await save(batch.splice(0), report);
    }
    await save(batch, report);
    window.dispatchEvent(new Event(ARCHIVE_UPDATED_EVENT));
    return report;
}
