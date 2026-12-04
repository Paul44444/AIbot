import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { FolderInput, MessageSquarePlus, PanelLeftClose, PanelLeftOpen, Search, Trash2, Upload } from "lucide-react";
import type { TimelineEntry } from "./Timeline";
import { loadStoredConversations, type StoredConversation } from "../data/conversationStorage";
import { fetchConversation, remoteOnly, type RemoteMeta } from "../data/conversationSync";
import type { ChatMessage } from "../data/exampleConversations";
import {
    ARCHIVE_UPDATED_EVENT,
    clearArchive,
    importFiles,
    listArchive,
    loadArchiveAsChat,
    searchArchive,
    type ArchiveMeta,
    type ArchiveSource,
} from "../data/claudeArchive";
import "./ConversationSidebar.css";

type Source = "here" | ArchiveSource;
type Filter = "all" | Source;

type Entry = {
    id: string;
    source: Source;
    title: string;
    subtitle: string;
    updatedAt: number;
    searchText: string;
};

const SOURCE_LABEL: Record<Source, string> = { here: "Here", claude: "claude.ai", "claude-code": "Claude Code" };
const OPEN_KEY = "conversationSidebarOpen";

function readOpen() {
    try {
        return localStorage.getItem(OPEN_KEY) === "true";
    } catch {
        return false;
    }
}

function dayGroup(time: number, now: Date) {
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    const day = 86_400_000;
    if (time >= startOfToday) return "Today";
    if (time >= startOfToday - day) return "Yesterday";
    if (time >= startOfToday - 7 * day) return "Previous 7 days";
    if (time >= startOfToday - 30 * day) return "Previous 30 days";
    const date = new Date(time);
    return date.getFullYear() === now.getFullYear()
        ? date.toLocaleDateString(undefined, { month: "long" })
        : date.toLocaleDateString(undefined, { month: "long", year: "numeric" });
}

function fromWebsite(conversation: StoredConversation): Entry {
    return {
        id: `here:${conversation.id}`,
        source: "here",
        title: conversation.title,
        subtitle: conversation.summary,
        updatedAt: conversation.updatedAt,
        searchText: `${conversation.title} ${conversation.messages.map((message) => message.content).join(" ")}`.toLowerCase(),
    };
}

/** A conversation from another computer, so far only on the server. */
function fromRemote(meta: RemoteMeta): Entry {
    return {
        id: `remote:${meta.id}`,
        source: "here",
        title: meta.title,
        subtitle: meta.summary,
        updatedAt: meta.updatedAt,
        searchText: `${meta.title} ${meta.summary} ${meta.preview.map((message) => message.content).join(" ")}`.toLowerCase(),
    };
}

function fromArchive(meta: ArchiveMeta): Entry {
    return {
        id: meta.id,
        source: meta.source,
        title: meta.title,
        subtitle: meta.project ? `${meta.project} · ${meta.preview}` : meta.preview,
        updatedAt: meta.updatedAt,
        searchText: `${meta.title} ${meta.project ?? ""} ${meta.preview}`.toLowerCase(),
    };
}

export default function ConversationSidebar({ onOpenConversation, onNewConversation }: {
    onOpenConversation: (messages: ChatMessage[], timeline?: TimelineEntry[], id?: string) => void;
    onNewConversation: () => void;
}) {
    const [open, setOpen] = useState(readOpen);
    const [website, setWebsite] = useState<StoredConversation[]>([]);
    const [remote, setRemote] = useState<RemoteMeta[]>([]);
    const [archive, setArchive] = useState<ArchiveMeta[]>([]);
    const [filter, setFilter] = useState<Filter>("all");
    const [query, setQuery] = useState("");
    const [contentHits, setContentHits] = useState<Set<string> | null>(null);
    // The conversation last opened into the transcript, to highlight it in the list.
    const [activeId, setActiveId] = useState<string | null>(null);
    const [status, setStatus] = useState<ReactNode>(null);
    const [busy, setBusy] = useState(false);
    const fileInput = useRef<HTMLInputElement>(null);
    const folderInput = useRef<HTMLInputElement>(null);

    const toggle = (next: boolean) => {
        setOpen(next);
        try {
            localStorage.setItem(OPEN_KEY, String(next));
        } catch {
            // Only for this visit then.
        }
    };

    useEffect(() => {
        const refreshWebsite = () => {
            setWebsite(loadStoredConversations());
            setRemote(remoteOnly());
        };
        const refreshArchive = () => { void listArchive().then(setArchive); };
        refreshWebsite();
        refreshArchive();
        window.addEventListener("conversation-history-updated", refreshWebsite);
        window.addEventListener(ARCHIVE_UPDATED_EVENT, refreshArchive);
        return () => {
            window.removeEventListener("conversation-history-updated", refreshWebsite);
            window.removeEventListener(ARCHIVE_UPDATED_EVENT, refreshArchive);
        };
    }, []);

    // Titles match at once; the messages of imported conversations are searched after a pause.
    useEffect(() => {
        setContentHits(null);
        const needle = query.trim();
        if (needle.length < 3) return;
        let alive = true;
        const timer = window.setTimeout(() => {
            void searchArchive(needle).then((hits) => { if (alive) setContentHits(hits); }, () => {});
        }, 350);
        return () => {
            alive = false;
            window.clearTimeout(timer);
        };
    }, [query, archive]);

    useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            toggle(false);
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    const entries = useMemo(() => [...website.map(fromWebsite), ...remote.map(fromRemote), ...archive.map(fromArchive)]
        .sort((a, b) => b.updatedAt - a.updatedAt), [website, remote, archive]);
    const counts = useMemo(() => {
        const result: Record<Filter, number> = { all: entries.length, here: 0, claude: 0, "claude-code": 0 };
        for (const entry of entries) result[entry.source]++;
        return result;
    }, [entries]);
    const visible = useMemo(() => {
        const needle = query.trim().toLowerCase();
        return entries.filter((entry) => (filter === "all" || entry.source === filter)
            && (!needle || entry.searchText.includes(needle) || contentHits?.has(entry.id)));
    }, [entries, filter, query, contentHits]);
    const groups = useMemo(() => {
        const now = new Date();
        const result: { label: string; entries: Entry[] }[] = [];
        for (const entry of visible) {
            const label = dayGroup(entry.updatedAt, now);
            if (result.at(-1)?.label !== label) result.push({ label, entries: [] });
            result.at(-1)!.entries.push(entry);
        }
        return result;
    }, [visible]);

    const openEntry = (entry: Entry) => {
        if (entry.id.startsWith("remote:")) {
            setActiveId(entry.id);
            void fetchConversation(entry.id.slice("remote:".length)).then((conversation) => {
                if (!conversation) {
                    setStatus("Could not fetch this conversation.");
                    return;
                }
                onOpenConversation(conversation.messages, conversation.timeline, conversation.id);
                toggle(false);
            }, () => setStatus("Could not fetch this conversation."));
            return;
        }
        if (entry.source === "here") {
            const conversation = website.find((candidate) => `here:${candidate.id}` === entry.id);
            if (!conversation) return;
            setActiveId(entry.id);
            onOpenConversation(conversation.messages, conversation.timeline, conversation.id);
            toggle(false);
            return;
        }
        // Imported Claude conversations open in the transcript panel like the website's own.
        setActiveId(entry.id);
        void loadArchiveAsChat(entry.id).then((messages) => {
            onOpenConversation(messages);
            toggle(false);
        }, () => setStatus("Could not open this conversation."));
    };

    const runImport = async (files: FileList | null) => {
        if (!files?.length) return;
        setBusy(true);
        setStatus("Importing…");
        try {
            const report = await importFiles([...files], (text) => setStatus(text));
            const parts = [`${report.added} new`, `${report.updated} updated`, `${report.unchanged} unchanged`];
            setStatus(
                <>
                    Imported: {parts.join(", ")}.
                    {report.skipped.length > 0 && <><br />Skipped: {report.skipped.slice(0, 3).join("; ")}{report.skipped.length > 3 ? " …" : ""}</>}
                </>,
            );
        } catch (error) {
            setStatus(`Import failed: ${error instanceof Error ? error.message : "unknown error"}`);
        } finally {
            setBusy(false);
            if (fileInput.current) fileInput.current.value = "";
            if (folderInput.current) folderInput.current.value = "";
        }
    };

    const removeImported = async () => {
        if (!window.confirm("Remove all imported Claude conversations from this browser? The website's own conversations stay.")) return;
        setActiveId(null);
        await clearArchive();
        setStatus("Imported conversations removed.");
    };

    if (!open) {
        return (
            <button type="button" className="sidebarToggle" onClick={() => toggle(true)} aria-label="Open conversations" data-tooltip="Conversations">
                <PanelLeftOpen size={20} aria-hidden="true" />
            </button>
        );
    }

    return (
        <>
            <aside className="conversationSidebar" aria-label="Conversations">
                <header className="sidebarHead">
                    <strong>Conversations</strong>
                    <button type="button" className="sidebarIcon" onClick={() => toggle(false)} aria-label="Close conversations" data-tooltip="Close">
                        <PanelLeftClose size={18} aria-hidden="true" />
                    </button>
                </header>
                <button type="button" className="sidebarNew" onClick={() => { setActiveId(null); onNewConversation(); toggle(false); }}>
                    <MessageSquarePlus size={17} aria-hidden="true" /> New conversation
                </button>
                <label className="sidebarSearch">
                    <Search size={15} aria-hidden="true" />
                    <input type="search" value={query} onChange={(event) => setQuery(event.target.value)} placeholder="Search conversations" />
                </label>
                <div className="sidebarFilters" role="group" aria-label="Show conversations from">
                    {(["all", "here", "claude", "claude-code"] as Filter[]).map((id) => (
                        <button key={id} type="button" className={filter === id ? "active" : ""} aria-pressed={filter === id} onClick={() => setFilter(id)}>
                            {id === "all" ? "All" : SOURCE_LABEL[id]} <span>{counts[id]}</span>
                        </button>
                    ))}
                </div>
                <nav className="sidebarList">
                    {groups.length === 0 && (
                        <p className="sidebarHint">
                            {entries.length === 0
                                ? "No conversations yet. Talk to the group, or import your Claude conversations below."
                                : "Nothing matches."}
                        </p>
                    )}
                    {groups.map((group) => (
                        <section key={group.label}>
                            <h3>{group.label}</h3>
                            {group.entries.map((entry) => (
                                <button
                                    key={entry.id}
                                    type="button"
                                    className={`sidebarItem ${activeId === entry.id ? "active" : ""}`}
                                    onClick={() => openEntry(entry)}
                                    title={entry.title}
                                >
                                    <span className={`sourceDot ${entry.source}`} aria-label={SOURCE_LABEL[entry.source]} />
                                    <span className="sidebarItemText">
                                        <span className="sidebarItemTitle">{entry.title}</span>
                                        {entry.subtitle && <span className="sidebarItemSub">{entry.subtitle}</span>}
                                    </span>
                                </button>
                            ))}
                        </section>
                    ))}
                </nav>
                <footer className="sidebarFoot">
                    <div className="sidebarImport">
                        <button type="button" disabled={busy} onClick={() => fileInput.current?.click()} data-tooltip="The .zip from claude.ai (Settings → Privacy → Export data), or Claude Code .jsonl files">
                            <Upload size={15} aria-hidden="true" /> Import file
                        </button>
                        <button type="button" disabled={busy} onClick={() => folderInput.current?.click()} data-tooltip="Choose ~/.claude/projects for all Claude Code sessions (Ctrl+H shows hidden folders)">
                            <FolderInput size={15} aria-hidden="true" /> Claude Code folder
                        </button>
                        {counts.claude + counts["claude-code"] > 0 && (
                            <button type="button" className="sidebarIcon" disabled={busy} onClick={() => void removeImported()} aria-label="Remove imported conversations" data-tooltip="Remove imported conversations">
                                <Trash2 size={15} aria-hidden="true" />
                            </button>
                        )}
                    </div>
                    {status && <p className="sidebarStatus" role="status">{status}</p>}
                    <p className="sidebarPrivacy">Imported conversations stay in this browser only.</p>
                    <input ref={fileInput} type="file" accept=".zip,.json,.jsonl" multiple hidden onChange={(event) => void runImport(event.target.files)} />
                    <input
                        ref={(element) => {
                            folderInput.current = element;
                            element?.setAttribute("webkitdirectory", "");
                        }}
                        type="file"
                        multiple
                        hidden
                        onChange={(event) => void runImport(event.target.files)}
                    />
                </footer>
            </aside>
        </>
    );
}
