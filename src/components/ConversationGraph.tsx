import { fillIcons, ICONS_UPDATED_EVENT, loadIcons } from "../data/conversationIcons";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
import { Plus, RotateCcw, Sun, X } from "lucide-react";
import type { ChatMessage } from "../data/exampleConversations";
import { loadAllConversations } from "../data/conversationStorage";
import { fetchConversation, remoteOnly } from "../data/conversationSync";
import SyncBadge from "./SyncBadge";
import { ARCHIVE_UPDATED_EVENT, backfillTextLengths, listArchive, loadArchiveAsChat, type ArchiveMeta } from "../data/claudeArchive";
import type { TimelineEntry } from "./Timeline";

// Where the user has dragged the blocks, by conversation id ("new" is the New block).
// Only blocks the user moved are kept; the rest flow in date order around them.
// (Version 1 pinned every block on the first drag, which froze the order.)
const LAYOUT_KEY = "conversationMapLayout2";
const OLD_LAYOUT_KEY = "conversationMapLayout";
const NEW_ID = "new";
const PAD = 34;
const GAP = 24;
const DRAG_THRESHOLD = 5;
// Brightness the user set by hand (0–1), by conversation id; otherwise it follows the length.
const BRIGHTNESS_KEY = "conversationMapBrightness";

function loadBrightness(): Record<string, number> {
    try {
        return JSON.parse(localStorage.getItem(BRIGHTNESS_KEY) ?? "{}") as Record<string, number>;
    } catch {
        return {};
    }
}

function saveBrightness(values: Record<string, number>) {
    try {
        if (Object.keys(values).length) localStorage.setItem(BRIGHTNESS_KEY, JSON.stringify(values));
        else localStorage.removeItem(BRIGHTNESS_KEY);
    } catch {
        // Storage full or blocked: the setting just isn't kept.
    }
}

type Point = { x: number; y: number };
type Layout = Record<string, Point>;

function loadLayout(): Layout {
    try {
        localStorage.removeItem(OLD_LAYOUT_KEY);
        return JSON.parse(localStorage.getItem(LAYOUT_KEY) ?? "{}") as Layout;
    } catch {
        return {};
    }
}

function saveLayout(layout: Layout) {
    try {
        if (Object.keys(layout).length) localStorage.setItem(LAYOUT_KEY, JSON.stringify(layout));
        else localStorage.removeItem(LAYOUT_KEY);
    } catch {
        // Storage full or blocked: the arrangement just isn't kept.
    }
}

function formatConversationDate(timestamp?: number) {
    if (!timestamp) return "Example conversation";

    return new Intl.DateTimeFormat(undefined, {
        dateStyle: "medium",
        timeStyle: "short",
    }).format(new Date(timestamp));
}

function conversationLength(messages: ChatMessage[]) {
    return messages.reduce((sum, message) => sum + message.content.length, 0);
}

/** Blocks without a saved place go into the first free grid cells, left to right. */
function placeBlocks(ids: string[], saved: Layout, width: number, size: { w: number; h: number }): Layout {
    const columns = Math.max(1, Math.floor((width - 2 * PAD + GAP) / (size.w + GAP)));
    const taken: Point[] = ids.filter((id) => saved[id]).map((id) => saved[id]);
    const overlaps = (p: Point) => taken.some((t) =>
        Math.abs(t.x - p.x) < size.w + GAP / 2 && Math.abs(t.y - p.y) < size.h + GAP / 2);
    const result: Layout = {};
    let slot = 0;

    for (const id of ids) {
        if (saved[id]) {
            result[id] = saved[id];
            continue;
        }
        let p: Point;
        do {
            p = {
                x: PAD + (slot % columns) * (size.w + GAP),
                y: PAD + Math.floor(slot / columns) * (size.h + GAP),
            };
            slot++;
        } while (overlaps(p));
        taken.push(p);
        result[id] = p;
    }
    return result;
}

type ConversationGraphProps = {
    onClose: () => void;
    onNewConversation: () => void;
    onOpenConversation: (messages: ChatMessage[], timeline?: TimelineEntry[], id?: string) => void;
};

/** One block: a conversation held on this website, or one imported from Claude. */
type MapItem = {
    id: string;
    source: "here" | "claude" | "claude-code";
    title: string;
    summary: string;
    icon: string;
    /** The icon already came from the AI with the title. */
    aiIcon?: boolean;
    createdAt?: number;
    count: number;
    length: number;
    /** First messages for the hover preview (website conversations only). */
    preview?: ChatMessage[];
    /** Only on the server so far (from another computer); fetched when opened. */
    remote?: boolean;
    open: () => void;
};

type SourceFilter = "all" | "here" | "claude";
const FILTER_KEY = "conversationMapFilter";
const SOURCE_BADGE = { claude: "claude.ai", "claude-code": "Claude Code" } as const;

type Drag = { id: string; pointer: Point; start: Point; moved: boolean };

export default function ConversationGraph({ onClose, onOpenConversation, onNewConversation }: ConversationGraphProps) {
    const [hoveredId, setHoveredId] = useState<string | null>(null);
    const [conversations, setConversations] = useState(loadAllConversations);
    const [remote, setRemote] = useState(remoteOnly);
    const [opening, setOpening] = useState<string | null>(null);
    const [archive, setArchive] = useState<ArchiveMeta[]>([]);
    const [filter, setFilter] = useState<SourceFilter>(() => {
        try {
            return (localStorage.getItem(FILTER_KEY) as SourceFilter | null) ?? "all";
        } catch {
            return "all";
        }
    });
    const [saved, setSaved] = useState<Layout>(loadLayout);
    const [width, setWidth] = useState(0);
    const [narrow, setNarrow] = useState(() => window.matchMedia("(max-width: 700px)").matches);
    const [draggingId, setDraggingId] = useState<string | null>(null);
    const [brightness, setBrightness] = useState(loadBrightness);
    const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
    const menuRef = useRef<HTMLDivElement>(null);
    const canvasRef = useRef<HTMLDivElement>(null);
    const dragRef = useRef<Drag | null>(null);
    const suppressClickRef = useRef(false);
    const [aiIcons, setAiIcons] = useState(loadIcons);
    useEffect(() => {
        const refresh = () => setAiIcons(loadIcons());
        window.addEventListener(ICONS_UPDATED_EVENT, refresh);
        return () => window.removeEventListener(ICONS_UPDATED_EVENT, refresh);
    }, []);

    useEffect(() => {
        const refreshConversations = () => {
            setConversations(loadAllConversations());
            setRemote(remoteOnly());
        };
        window.addEventListener("conversation-history-updated", refreshConversations);
        window.addEventListener("storage", refreshConversations);

        return () => {
            window.removeEventListener("conversation-history-updated", refreshConversations);
            window.removeEventListener("storage", refreshConversations);
        };
    }, []);

    // Imported Claude conversations live in IndexedDB; their lengths are filled in once if missing.
    useEffect(() => {
        let alive = true;
        const refresh = () => {
            void listArchive().then((metas) => {
                if (!alive) return;
                setArchive(metas);
                if (metas.some((meta) => meta.textLength === undefined)) {
                    void backfillTextLengths(metas).then((filled) => { if (alive) setArchive(filled); }, () => {});
                }
            });
        };
        refresh();
        window.addEventListener(ARCHIVE_UPDATED_EVENT, refresh);
        return () => {
            alive = false;
            window.removeEventListener(ARCHIVE_UPDATED_EVENT, refresh);
        };
    }, []);

    // Oldest first, so the newest conversations end up at the bottom, next to New.
    const allItems = useMemo<MapItem[]>(() => [
        ...conversations.map((c): MapItem => ({
            id: c.id,
            source: "here",
            title: c.title,
            summary: c.summary,
            icon: "aiIcon" in c && c.aiIcon ? c.icon : aiIcons[c.id] ?? c.icon,
            aiIcon: "aiIcon" in c && Boolean(c.aiIcon),
            createdAt: c.createdAt,
            count: c.messages.length,
            length: conversationLength(c.messages),
            preview: c.messages.slice(0, 3),
            open: () => onOpenConversation(c.messages, "timeline" in c ? c.timeline as TimelineEntry[] | undefined : undefined, c.id),
        })),
        ...remote.map((meta): MapItem => ({
            id: meta.id,
            source: "here",
            title: meta.title,
            summary: meta.summary,
            icon: aiIcons[meta.id] ?? meta.icon,
            createdAt: meta.createdAt,
            count: meta.count,
            length: meta.textLength,
            preview: meta.preview,
            remote: true,
            open: () => {
                setOpening(meta.id);
                void fetchConversation(meta.id)
                    .then((conversation) => { if (conversation) onOpenConversation(conversation.messages, conversation.timeline, conversation.id); })
                    .catch((error) => console.error("Could not fetch the conversation:", error))
                    .finally(() => setOpening(null));
            },
        })),
        ...archive.map((meta): MapItem => ({
            id: meta.id,
            source: meta.source,
            title: meta.title,
            summary: meta.project ? `${meta.project} · ${meta.preview}` : meta.preview,
            icon: aiIcons[meta.id] ?? (meta.source === "claude" ? "✻" : "⌨️"),
            createdAt: meta.createdAt,
            count: meta.messageCount,
            length: meta.textLength ?? meta.messageCount * 400,
            open: () => { void loadArchiveAsChat(meta.id).then((messages) => onOpenConversation(messages)); },
        })),
    ].sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0)), [conversations, remote, archive, onOpenConversation, aiIcons]);
    // Icons that were only guessed from keywords are picked anew by the AI, once (see conversationIcons).
    useEffect(() => {
        const timer = window.setTimeout(() => {
            void fillIcons(allItems.filter((item) => !item.aiIcon && !aiIcons[item.id]));
        }, 800);
        return () => window.clearTimeout(timer);
    }, [allItems, aiIcons]);
    const items = useMemo(
        () => allItems.filter((item) => filter === "all" || (filter === "here") === (item.source === "here")),
        [allItems, filter],
    );
    const chooseFilter = (next: SourceFilter) => {
        setFilter(next);
        try {
            localStorage.setItem(FILTER_KEY, next);
        } catch {
            // Only for this visit then.
        }
    };

    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        if (!canvas) return;
        const media = window.matchMedia("(max-width: 700px)");
        const update = () => {
            setWidth(canvas.clientWidth);
            setNarrow(media.matches);
        };
        update();
        const observer = new ResizeObserver(update);
        observer.observe(canvas);
        return () => observer.disconnect();
    }, []);

    const size = narrow ? { w: 132, h: 120 } : { w: 160, h: 140 };
    const ids = useMemo(() => [...items.map((item) => item.id), NEW_ID], [items]);
    const placed = useMemo(
        () => (width ? placeBlocks(ids, saved, width, size) : {}),
        [ids, saved, width, size.w, size.h], // eslint-disable-line react-hooks/exhaustive-deps -- size is rebuilt each render
    );
    // While a block is dragged the others hold still; they make room once it is dropped.
    const [dragged, setDragged] = useState<{ id: string; at: Point; frozen: Layout } | null>(null);
    const positions = dragged ? { ...dragged.frozen, [dragged.id]: dragged.at } : placed;

    // Longer discussions stand out, short ones fade back (log scale, relative to the others).
    const strength = useMemo(() => {
        const lengths = allItems.map((item) => Math.log(1 + item.length));
        const min = Math.min(...lengths);
        const max = Math.max(...lengths);
        const result: Record<string, number> = {};
        allItems.forEach((item, i) => {
            result[item.id] = max > min ? (lengths[i] - min) / (max - min) : 0.5;
        });
        return result;
    }, [allItems]);

    const extent = Object.values(positions).reduce(
        (acc, p) => ({ w: Math.max(acc.w, p.x + size.w + PAD), h: Math.max(acc.h, p.y + size.h + PAD) }),
        { w: 0, h: 0 },
    );

    // The map opens at the bottom, where the newest conversations are, and follows
    // new rows (the Claude imports load a moment later) until the user scrolls up.
    const userScrolledRef = useRef(false);
    useLayoutEffect(() => {
        const canvas = canvasRef.current;
        if (canvas && !userScrolledRef.current && extent.h) canvas.scrollTop = canvas.scrollHeight;
    }, [extent.h]);
    const onCanvasScroll = () => {
        const canvas = canvasRef.current;
        if (canvas) userScrolledRef.current = canvas.scrollTop + canvas.clientHeight < canvas.scrollHeight - 4;
    };

    const clampPoint = (p: Point): Point => ({ x: Math.max(0, Math.round(p.x)), y: Math.max(0, Math.round(p.y)) });

    const onPointerDown = (id: string) => (event: PointerEvent<HTMLButtonElement>) => {
        if (event.button !== 0 || !positions[id] || id === NEW_ID) return;
        dragRef.current = { id, pointer: { x: event.clientX, y: event.clientY }, start: positions[id], moved: false };
        suppressClickRef.current = false;
    };

    const onPointerMove = (event: PointerEvent<HTMLButtonElement>) => {
        const drag = dragRef.current;
        if (!drag) return;
        const dx = event.clientX - drag.pointer.x;
        const dy = event.clientY - drag.pointer.y;
        if (!drag.moved) {
            if (Math.hypot(dx, dy) < DRAG_THRESHOLD) return;
            drag.moved = true;
            event.currentTarget.setPointerCapture(event.pointerId);
            setDraggingId(drag.id);
            setHoveredId(null);
        }
        const at = clampPoint({ x: drag.start.x + dx, y: drag.start.y + dy });
        setDragged((prev) => ({ id: drag.id, at, frozen: prev?.frozen ?? placed }));
    };

    const onPointerUp = () => {
        const drag = dragRef.current;
        dragRef.current = null;
        if (!drag?.moved) return;
        suppressClickRef.current = true;
        setDraggingId(null);
        const at = dragged?.id === drag.id ? dragged.at : null;
        setDragged(null);
        if (!at) return;
        const next = { ...saved, [drag.id]: at };
        setSaved(next);
        saveLayout(next);
    };

    const onClickBlock = (action: () => void) => () => {
        if (suppressClickRef.current) {
            suppressClickRef.current = false;
            return;
        }
        action();
    };

    // Alt + arrow keys move the focused block (Shift for bigger steps).
    const onKeyDown = (id: string) => (event: KeyboardEvent<HTMLButtonElement>) => {
        const step = event.shiftKey ? 64 : 16;
        const delta = { ArrowLeft: [-step, 0], ArrowRight: [step, 0], ArrowUp: [0, -step], ArrowDown: [0, step] }[event.key];
        if (!event.altKey || !delta || !positions[id] || id === NEW_ID) return;
        event.preventDefault();
        const next = { ...saved, [id]: clampPoint({ x: positions[id].x + delta[0], y: positions[id].y + delta[1] }) };
        setSaved(next);
        saveLayout(next);
    };

    const changeBrightness = (id: string, value: number | null) => {
        setBrightness((prev) => {
            const next = { ...prev };
            if (value === null) delete next[id];
            else next[id] = value;
            saveBrightness(next);
            return next;
        });
    };

    // The right-click menu closes on a click elsewhere, Escape, or scrolling the map.
    useEffect(() => {
        if (!menu) return;
        const close = (event: Event) => {
            if (event instanceof globalThis.KeyboardEvent && event.key !== "Escape") return;
            if (event.type === "pointerdown" && menuRef.current?.contains(event.target as Node)) return;
            if (event instanceof globalThis.KeyboardEvent) event.stopPropagation();
            setMenu(null);
        };
        const canvas = canvasRef.current;
        window.addEventListener("pointerdown", close, true);
        window.addEventListener("keydown", close, true);
        canvas?.addEventListener("scroll", close);
        return () => {
            window.removeEventListener("pointerdown", close, true);
            window.removeEventListener("keydown", close, true);
            canvas?.removeEventListener("scroll", close);
        };
    }, [menu]);

    const resetLayout = () => {
        setSaved({});
        saveLayout({});
    };

    const blockProps = (id: string) => ({
        onPointerDown: onPointerDown(id),
        onPointerMove,
        onPointerUp,
        onPointerCancel: onPointerUp,
        onKeyDown: onKeyDown(id),
        style: {
            left: positions[id]?.x ?? 0,
            top: positions[id]?.y ?? 0,
            width: size.w,
            height: size.h,
            visibility: positions[id] ? "visible" as const : "hidden" as const,
        },
    });

    const hoveredConversation = items.find((item) => item.id === hoveredId);
    const claudeCount = allItems.length - conversations.length;

    return (
        <div id="conversation-graph" className="topicGraphOverlay" role="dialog" aria-modal="true" aria-labelledby="conversation-graph-title">
            <header className="topicGraphHeader">
                <div>
                    <p className="topicGraphEyebrow">Conversation history</p>
                    <h2 id="conversation-graph-title">Your conversation map</h2>
                    <p>Open a saved discussion, or drag the blocks into your own arrangement. Longer discussions glow brighter; right-click a block to set its brightness yourself.</p>
                </div>
                <div className="topicGraphActions">
                    <SyncBadge />
                    {claudeCount > 0 && (
                        <div className="conversationGraphFilter" role="group" aria-label="Show conversations from">
                            {([["all", "All"], ["here", "This website"], ["claude", `Claude (${claudeCount})`]] as const).map(([value, label]) => (
                                <button key={value} type="button" aria-pressed={filter === value}
                                    className={filter === value ? "isActive" : ""} onClick={() => chooseFilter(value)}>
                                    {label}
                                </button>
                            ))}
                        </div>
                    )}
                    {Object.keys(saved).length > 0 && (
                        <button type="button" className="topicGraphReset" onClick={resetLayout} title="Put all blocks back into the grid">
                            <RotateCcw size={16} /> Tidy up
                        </button>
                    )}
                    <button type="button" className="topicGraphClose" onClick={onClose} aria-label="Close conversation map">
                        <X size={22} />
                    </button>
                </div>
            </header>

            <div className="conversationGraphCanvas" ref={canvasRef} onScroll={onCanvasScroll}>
                <div className="conversationGraphSpace" style={{ width: extent.w, height: extent.h }}>
                    <button
                        type="button"
                        className={`conversationGraphNode conversationGraphNew${draggingId === NEW_ID ? " isDragging" : ""}`}
                        onClick={onClickBlock(onNewConversation)}
                        onMouseEnter={() => setHoveredId(null)}
                        onFocus={() => setHoveredId(null)}
                        aria-label="Start new conversation"
                        {...blockProps(NEW_ID)}
                    >
                        <span className="conversationGraphIcon"><Plus size={28} aria-hidden="true" /></span>
                        <span className="conversationGraphTitle">New</span>
                    </button>
                    {items.map((conversation) => {
                        const props = blockProps(conversation.id);
                        const t = brightness[conversation.id] ?? strength[conversation.id] ?? 0.5;
                        return (
                            <button
                                key={conversation.id}
                                type="button"
                                className={`conversationGraphNode${conversation.source !== "here" ? " isClaude" : ""}${draggingId === conversation.id ? " isDragging" : ""}${opening === conversation.id ? " isOpening" : ""}`}
                                onMouseEnter={() => !draggingId && setHoveredId(conversation.id)}
                                onMouseLeave={() => setHoveredId(null)}
                                onFocus={() => setHoveredId(conversation.id)}
                                onBlur={() => setHoveredId(null)}
                                onContextMenu={(event) => {
                                    event.preventDefault();
                                    setHoveredId(null);
                                    setMenu({
                                        id: conversation.id,
                                        x: Math.min(event.clientX, window.innerWidth - 250),
                                        y: Math.min(event.clientY, window.innerHeight - 140),
                                    });
                                }}
                                onClick={onClickBlock(conversation.open)}
                                title={conversation.summary}
                                {...props}
                                style={{ ...props.style, ["--strength" as string]: t.toFixed(3) }}
                            >
                                <span className="conversationGraphIcon">{conversation.icon}</span>
                                <span className="conversationGraphTitle">{conversation.title}</span>
                                <span className="conversationGraphCount">{conversation.count} messages</span>
                                {conversation.source !== "here" && (
                                    <span className="conversationGraphBadge">{SOURCE_BADGE[conversation.source]}</span>
                                )}
                            </button>
                        );
                    })}
                </div>
            </div>

            {menu && (() => {
                const manual = brightness[menu.id];
                const value = manual ?? strength[menu.id] ?? 0.5;
                const title = allItems.find((item) => item.id === menu.id)?.title;
                return (
                    <div ref={menuRef} className="conversationGraphMenu" role="dialog" aria-label={`Brightness of ${title}`}
                        style={{ left: menu.x, top: menu.y }}>
                        <div className="conversationGraphMenuTitle">{title}</div>
                        <label className="conversationGraphMenuRow">
                            <Sun size={15} aria-hidden="true" />
                            <span>Brightness</span>
                            <output>{Math.round(value * 100)} %</output>
                        </label>
                        <input
                            type="range" min={0} max={100} step={1} autoFocus
                            aria-label="Brightness"
                            value={Math.round(value * 100)}
                            onChange={(event) => changeBrightness(menu.id, Number(event.target.value) / 100)}
                        />
                        <button type="button" className="conversationGraphMenuAuto"
                            disabled={manual === undefined}
                            onClick={() => changeBrightness(menu.id, null)}>
                            {manual === undefined ? "Automatic (by length)" : "Back to automatic"}
                        </button>
                    </div>
                );
            })()}

            {hoveredConversation && !draggingId && !menu && (
                <aside className="conversationGraphPreview">
                    <div className="conversationGraphPreviewHeading">
                        <h3>{hoveredConversation.title}</h3>
                        <time dateTime={hoveredConversation.createdAt
                            ? new Date(hoveredConversation.createdAt).toISOString()
                            : undefined}
                        >
                            {formatConversationDate(hoveredConversation.createdAt)}
                            {hoveredConversation.source !== "here" && ` · from ${SOURCE_BADGE[hoveredConversation.source]}`}
                        </time>
                    </div>
                    <p className="conversationGraphSummary">{hoveredConversation.summary}</p>
                    {(hoveredConversation.preview ?? []).map((message, index) => (
                        <p key={index}><strong>{message.role === "user" ? "You" : "Assistant"}:</strong> {message.content}</p>
                    ))}
                </aside>
            )}
        </div>
    );
}
