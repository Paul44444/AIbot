// Files the user drops into a conversation: kept in this browser (IndexedDB, as the
// browser's other storage is small), shown as chips that download them, uploaded to the
// conversation store (up to a few MB) so other computers can download them too, and
// handed to the characters: images as pictures, PDFs and text files as their text.

import type { Attachment } from "../types/chat";

export type { Attachment };

/** What a character gets of a file. */
export type AiAttachment = { name: string; kind: Attachment["kind"]; dataUrl?: string; text?: string; pages?: number };

/** A file dropped in and ready to send: shown as a chip, stored, and described for the characters. */
export type PreparedAttachment = { meta: Attachment; blob: Blob; ai: AiAttachment };

const DB_NAME = "aibotAttachments";
const STORE = "files";
/** The server takes files up to this size (larger ones than a request can carry go in parts). */
export const UPLOAD_LIMIT = 60_000_000;
const AI_IMAGE_BYTES = 180_000;
const TEXT_LIMIT = 60_000;

const TEXT_EXTENSIONS = /\.(txt|md|markdown|csv|tsv|json|jsonl|xml|html?|css|js|mjs|ts|tsx|jsx|py|ipynb|java|c|h|cpp|hpp|cs|go|rs|rb|php|sh|bash|zsh|yaml|yml|toml|ini|cfg|conf|log|tex|bib|sql|r|m|swift|kt|scala|lua|pl|srt|vtt)$/i;

let dbPromise: Promise<IDBDatabase> | null = null;
function db() {
    dbPromise ??= new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1);
        request.onupgradeneeded = () => request.result.createObjectStore(STORE);
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
    return dbPromise;
}
async function idb<T>(mode: IDBTransactionMode, run: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const database = await db();
    return new Promise((resolve, reject) => {
        const request = run(database.transaction(STORE, mode).objectStore(STORE));
        request.onsuccess = () => resolve(request.result);
        request.onerror = () => reject(request.error);
    });
}

type Stored = { blob: Blob; meta: Attachment; uploaded?: boolean };

export const storeAttachment = (prepared: PreparedAttachment) =>
    idb("readwrite", (store) => store.put({ blob: prepared.blob, meta: prepared.meta } satisfies Stored, prepared.meta.id));
const readStored = (id: string) => idb<Stored | undefined>("readonly", (store) => store.get(id));

const dataUrlOf = (blob: Blob) => new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(blob);
});

/** A JPEG no larger than `maxSide`, on white (for transparent pictures). */
async function shrinkImage(blob: Blob, maxSide: number, quality: number) {
    const bitmap = await createImageBitmap(blob);
    const scale = Math.min(1, maxSide / Math.max(bitmap.width, bitmap.height));
    const canvas = document.createElement("canvas");
    canvas.width = Math.max(1, Math.round(bitmap.width * scale));
    canvas.height = Math.max(1, Math.round(bitmap.height * scale));
    const context = canvas.getContext("2d")!;
    context.fillStyle = "#fff";
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
    const size = { width: bitmap.width, height: bitmap.height };
    bitmap.close();
    const out = await new Promise<Blob>((resolve, reject) => canvas.toBlob((result) => result ? resolve(result) : reject(new Error("Could not encode the picture")), "image/jpeg", quality));
    return { blob: out, ...size };
}

/** Small enough for the voice connection (its messages may be at most about 256 KB). */
async function imageForAi(blob: Blob) {
    for (const [side, quality] of [[1280, 0.8], [1024, 0.72], [800, 0.65], [640, 0.6]] as const) {
        const { blob: small, width, height } = await shrinkImage(blob, side, quality);
        if (small.size <= AI_IMAGE_BYTES || side === 640) return { dataUrl: await dataUrlOf(small), width, height };
    }
    throw new Error("unreachable");
}

async function pdfText(blob: Blob) {
    const pdfjs = await import("pdfjs-dist");
    const { default: workerUrl } = await import("pdfjs-dist/build/pdf.worker.min.mjs?url");
    pdfjs.GlobalWorkerOptions.workerSrc = workerUrl;
    const pdf = await pdfjs.getDocument({ data: new Uint8Array(await blob.arrayBuffer()) }).promise;
    let text = "";
    for (let page = 1; page <= pdf.numPages && text.length < TEXT_LIMIT; page++) {
        const content = await (await pdf.getPage(page)).getTextContent();
        const line = content.items.map((item) => ("str" in item ? item.str + (item.hasEOL ? "\n" : " ") : "")).join("");
        text += `\n[Page ${page}]\n${line.replace(/[ \t]+\n/g, "\n").trim()}\n`;
    }
    const pages = pdf.numPages;
    await pdf.destroy();
    return { text: text.trim(), pages };
}

const kindOf = (file: File): Attachment["kind"] =>
    file.type.startsWith("image/") ? "image"
        : file.type === "application/pdf" || /\.pdf$/i.test(file.name) || file.type.startsWith("text/") || TEXT_EXTENSIONS.test(file.name) ? "document"
            : "file";

/** Reads a dropped file: what to keep, what to show and what the characters get. */
export async function prepareAttachment(file: File): Promise<PreparedAttachment> {
    const meta: Attachment = { id: crypto.randomUUID(), name: file.name || "file", type: file.type || "application/octet-stream", size: file.size, kind: kindOf(file) };
    const ai: AiAttachment = { name: meta.name, kind: meta.kind };
    try {
        if (meta.kind === "image") {
            const { dataUrl, width, height } = await imageForAi(file);
            ai.dataUrl = dataUrl;
            meta.width = width;
            meta.height = height;
        } else if (meta.kind === "document" && (file.type === "application/pdf" || /\.pdf$/i.test(file.name))) {
            const { text, pages } = await pdfText(file);
            ai.text = text.slice(0, TEXT_LIMIT);
            ai.pages = pages;
            meta.pages = pages;
            meta.chars = text.length;
        } else if (meta.kind === "document") {
            const text = await file.text();
            ai.text = text.slice(0, TEXT_LIMIT);
            meta.chars = text.length;
        }
    } catch (error) {
        console.error(`Could not read ${file.name}:`, error);
        meta.kind = "file";
        ai.kind = "file";
    }
    return { meta, blob: file, ai };
}

const forAi = new Map<string, Promise<AiAttachment | null>>();
/**
 * What a character gets of a file attached earlier (its text, or the picture), read again from the
 * stored file: after a reload, or when a character asks for it with read_attachment.
 */
export function aiAttachmentOf(meta: Attachment): Promise<AiAttachment | null> {
    if (!forAi.has(meta.id)) {
        const read = attachmentBlob(meta)
            .then((blob) => blob ? prepareAttachment(new File([blob], meta.name, { type: meta.type })).then((prepared) => prepared.ai) : null)
            .catch(() => null);
        forAi.set(meta.id, read);
        void read.then((value) => { if (!value) forAi.delete(meta.id); });
    }
    return forAi.get(meta.id)!;
}

/** The file, from this browser or else from the server (then kept here too). */
export async function attachmentBlob(meta: Attachment): Promise<Blob | null> {
    const stored = await readStored(meta.id).catch(() => undefined);
    if (stored) return stored.blob;
    const { fetchFile } = await import("./conversationSync");
    const blob = await fetchFile(meta);
    if (blob) await idb("readwrite", (store) => store.put({ blob, meta, uploaded: true } satisfies Stored, meta.id)).catch(() => {});
    return blob;
}

const NOT_ON_SERVER = "This file isn't on the server (yet). Open the website on the computer where it was attached: it uploads it from there.";

export async function downloadAttachment(meta: Attachment) {
    const blob = await attachmentBlob(meta);
    if (!blob) throw new Error(NOT_ON_SERVER);
    const url = URL.createObjectURL(blob);
    const link = document.createElement("a");
    link.href = url;
    link.download = meta.name;
    document.body.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30_000);
}

/** What the browser can show by itself: PDFs, pictures, plain text, audio and video (SVG only downloads: it could run scripts here). */
export const canView = (meta: Attachment) => meta.type !== "image/svg+xml" && !/\.svgz?$/i.test(meta.name) && (
    /^(image|text|audio|video)\//.test(meta.type) || meta.type === "application/pdf" || /\.(pdf|txt|md|csv|json|log)$/i.test(meta.name));

/** Opens the file in a new tab (the tab is opened at once, so the browser doesn't block it). */
export async function openAttachment(meta: Attachment) {
    const tab = window.open("", "_blank");
    try {
        const blob = await attachmentBlob(meta);
        if (!blob) throw new Error(NOT_ON_SERVER);
        // Without a type the tab would download the file instead of showing it.
        const isText = /^text\//.test(meta.type) || /\.(txt|md|csv|json|log)$/i.test(meta.name);
        const type = isText ? "text/plain;charset=utf-8" : blob.type || meta.type;
        const url = URL.createObjectURL(new Blob([blob], { type }));
        if (tab) tab.location.href = url;
        else window.location.assign(url);
        setTimeout(() => URL.revokeObjectURL(url), 120_000);
    } catch (error) {
        tab?.close();
        throw error;
    }
}

const previews = new Map<string, Promise<string | null>>();
/** A small picture for an image chip (from this browser or the server). */
export function previewUrl(meta: Attachment) {
    if (!previews.has(meta.id)) {
        const url = attachmentBlob(meta).then((blob) => blob ? URL.createObjectURL(blob) : null).catch(() => null);
        previews.set(meta.id, url);
        // Not found (yet): asked again next time.
        void url.then((value) => { if (!value) previews.delete(meta.id); });
    }
    return previews.get(meta.id)!;
}

/** Files kept here that the server doesn't have yet (each uploaded once). */
export async function pendingUploads(): Promise<{ meta: Attachment; blob: Blob }[]> {
    const all = await idb<Stored[]>("readonly", (store) => store.getAll()).catch(() => [] as Stored[]);
    return all.filter((entry) => !entry.uploaded && entry.blob.size <= UPLOAD_LIMIT);
}
/** Whether this browser holds the file, and if so whether the server has it too. */
export async function uploadStateOf(id: string): Promise<"elsewhere" | "pending" | "uploaded"> {
    const stored = await readStored(id).catch(() => undefined);
    return !stored ? "elsewhere" : stored.uploaded || stored.blob.size > UPLOAD_LIMIT ? "uploaded" : "pending";
}
export async function markUploaded(id: string) {
    const stored = await readStored(id);
    if (stored) await idb("readwrite", (store) => store.put({ ...stored, uploaded: true }, id));
}

/** How the characters read a file, as text (pictures are added separately). */
export function describeForAi(attachment: AiAttachment, limit: number) {
    if (attachment.kind === "image") return `[Attached picture: ${attachment.name}]`;
    if (attachment.text) {
        const text = attachment.text.length > limit ? `${attachment.text.slice(0, limit)}\n[… the rest is left out …]` : attachment.text;
        return `[Attached document: ${attachment.name}${attachment.pages ? `, ${attachment.pages} pages` : ""}]\n${text}\n[End of ${attachment.name}]`;
    }
    return `[Attached file: ${attachment.name} — its content can't be read here; ask the user about it if needed]`;
}

export const formatSize = (bytes: number) =>
    bytes < 1024 ? `${bytes} B` : bytes < 1_048_576 ? `${Math.round(bytes / 1024)} KB` : `${(bytes / 1_048_576).toFixed(1)} MB`;
