import { useEffect, useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { CornerDownRight, GitBranch, LayoutGrid, RotateCcw, SendHorizontal, Trash2, X } from "lucide-react";
import type { Message } from "../types/chat";
import { buildTree, firstWords, layoutTree, messageKey } from "../utils/conversationTree";
import AttachmentChips from "./AttachmentChips";
import "./ConversationTree.css";

// The conversation as a tree of blocks: ask at any block and the answer branches off there
// instead of landing at the bottom. Your own blocks are folded to their first words.

const NODE_WIDTH = 300;
/** A sketch is the shared whiteboard: it needs room to work on. */
const BOARD_WIDTH = 680;
const LAYOUT = { width: NODE_WIDTH, gapX: 44, gapY: 14, drop: 26 };
const GHOST = "__branchPreview";
/** While a character works (thinks, writes a file …): a node below the newest one says so. */
const WORK = "__working";

export type TreeWork = { name: string; color?: string; text: string; since: number };
const MIN_WIDTH = 220;
const MAX_WIDTH = 1400;
/** Empty room beyond the last nodes, so the view can be moved past them (and a preview below the last node is seen). */
const ROOM = { right: 260, bottom: 360 };

export default function ConversationTree({
    messages,
    renderContent,
    speakerOf,
    canBranch,
    branchFrom,
    onBranch,
    onCancelBranch,
    onAsk,
    onMoveNode,
    onDeleteNode,
    onResetLayout,
    onResizeNode,
    onAskAgain,
    working = null,
    openLatest = true,
    footer,
}: {
    messages: Message[];
    renderContent: (message: Message) => ReactNode;
    speakerOf: (message: Message) => { name: string; color?: string };
    /** Live conversations only; a loaded one is read here, not continued. */
    canBranch: boolean;
    /** The block the next question attaches to, when it is not the latest one. */
    branchFrom: string | null;
    onBranch: (key: string) => void;
    onCancelBranch: () => void;
    /** A question typed into the block that grows off `branchFrom`. */
    onAsk: (text: string) => void;
    /** A node dragged by its head to a place of its own. */
    onMoveNode?: (key: string, pos: { x: number; y: number; relative?: boolean }) => void;
    /** Its replies (`children`) then hang from `parent`. */
    onDeleteNode?: (key: string, children: string[], parent: string | null) => void;
    /** Back to the automatic layout. */
    onResetLayout?: () => void;
    /** A node dragged wider or narrower by its right edge; null: back to the usual width. */
    onResizeNode?: (key: string, width: number | null) => void;
    /** Answers the user's newest question again (shown when nothing answers it yet). */
    onAskAgain?: (key: string) => void;
    /** Who is working on what right now, shown in a node below the newest one. */
    working?: TreeWork | null;
    /** In a live conversation the newest answer stays unfolded (it is still being written or read). */
    openLatest?: boolean;
    footer?: ReactNode;
}) {
    // While "Ask here" is hovered, a placeholder shows where the branch would grow.
    // After "Ask here", the same place holds a box to type the question into.
    const [preview, setPreview] = useState<string | null>(null);
    // While a question is being typed, hovering elsewhere doesn't move (and empty) the box.
    const branching = Boolean(branchFrom && messages.some((message, index) => messageKey(message, index) === branchFrom));
    // "Ask here" at the newest node: the box opens right below it and the conversation simply goes on.
    const [composeLatest, setComposeLatest] = useState(false);
    const lastKey = messages.length ? messageKey(messages[messages.length - 1], messages.length - 1) : null;
    const composing = branching || (composeLatest && Boolean(lastKey));
    const ghostParent = branching ? branchFrom : composing ? lastKey : preview;
    const showWork = Boolean(working && lastKey);
    const shown = useMemo(() => [
        ...messages,
        ...(showWork ? [{ id: WORK, role: "assistant", content: "", parentId: lastKey } as Message] : []),
        ...(ghostParent ? [{ id: GHOST, role: "user", content: "", parentId: ghostParent } as Message] : []),
    ], [messages, ghostParent, showWork, lastKey]);
    const tree = useMemo(() => buildTree(shown), [shown]);
    const [heights, setHeights] = useState(() => new Map<string, number>());
    // A sketch is as wide as its boxes need: measured like the heights.
    const [boardWidths, setBoardWidths] = useState(() => new Map<string, number>());
    const [unfolded, setUnfolded] = useState(() => new Set<string>());
    // Long answers show their first lines; the newest one is open until the user folds it.
    const [answerOpen, setAnswerOpen] = useState(() => new Map<string, boolean>());
    const nodeRefs = useRef(new Map<string, HTMLDivElement>());
    // Nodes can be dragged wider by their right edge.
    const [resizing, setResizing] = useState<{ key: string; width: number } | null>(null);
    const widthOf = (key: string) => {
        const message = tree.items.get(key)?.message;
        if (message?.diagram) return boardWidths.get(key) ?? BOARD_WIDTH;
        return resizing?.key === key ? resizing.width : message?.width ?? NODE_WIDTH;
    };
    const layout = useMemo(() => layoutTree(tree, heights, { ...LAYOUT, placeLast: GHOST, widthOf }),
        // eslint-disable-next-line react-hooks/exhaustive-deps
        [tree, heights, resizing, boardWidths]);
    // Nodes the user moved keep their place; the box for a question follows a moved node.
    const [dragging, setDragging] = useState<{ key: string; x: number; y: number } | null>(null);
    const [confirmDelete, setConfirmDelete] = useState<string | null>(null);
    const manual = (key: string) => dragging?.key === key || Boolean(tree.items.get(key)?.message.pos);
    const view = useMemo(() => {
        const placed = new Map(layout.placed);
        for (const [key, item] of tree.items) {
            const auto = layout.placed.get(key);
            const pos = dragging?.key === key ? dragging : item.message.pos;
            if (!pos) continue;
            // Older saves hold a fixed place; newer ones the shift from the automatic place.
            const x = "relative" in pos && pos.relative ? (auto?.x ?? 0) + pos.x : pos.x;
            const y = "relative" in pos && pos.relative ? (auto?.y ?? 0) + pos.y : pos.y;
            placed.set(key, { x: Math.max(0, x), y: Math.max(0, y), column: auto?.column ?? 0 });
        }
        const ghost = tree.items.get(GHOST);
        const anchorSpot = ghost?.parent ? placed.get(ghost.parent) : undefined;
        if (ghost?.parent && anchorSpot && (dragging?.key === ghost.parent || tree.items.get(ghost.parent)?.message.pos)) {
            placed.set(GHOST, { x: anchorSpot.x + widthOf(ghost.parent) + LAYOUT.gapX, y: anchorSpot.y + LAYOUT.drop, column: -1 });
        }
        let width = layout.width;
        let height = layout.height;
        for (const [key, spot] of placed) {
            width = Math.max(width, spot.x + widthOf(key));
            height = Math.max(height, spot.y + (heights.get(key) ?? 72));
        }
        return { placed, width, height };
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [layout, tree, dragging, heights, resizing, boardWidths]);
    const hasManual = messages.some((message) => message.pos);
    const latest = tree.order.filter((key) => key !== GHOST && key !== WORK).at(-1) ?? null;
    const current = branchFrom && tree.items.has(branchFrom) ? branchFrom : latest;

    // Blocks are measured after they render (text decides their height), then placed again.
    const measure = () => {
        setBoardWidths((current) => {
            let changed = false;
            const next = new Map(current);
            for (const [key, element] of nodeRefs.current) {
                if (!element.classList.contains("isBoard")) continue;
                const width = element.offsetWidth;
                if (next.get(key) !== width) {
                    next.set(key, width);
                    changed = true;
                }
            }
            return changed ? next : current;
        });
        setHeights((current) => {
        let changed = false;
        const next = new Map(current);
        for (const [key, element] of nodeRefs.current) {
            const height = element.offsetHeight;
            if (next.get(key) !== height) {
                next.set(key, height);
                changed = true;
            }
        }
        return changed ? next : current;
        });
    };
    useLayoutEffect(measure);
    // A node also grows on its own (a long answer unfolding, a file chip, a picture or font
    // arriving): watched, so the nodes below move down instead of being covered.
    const resizeObserver = useRef<ResizeObserver | null>(null);
    useEffect(() => () => resizeObserver.current?.disconnect(), []);
    useLayoutEffect(() => {
        resizeObserver.current ??= new ResizeObserver(() => measure());
        for (const element of nodeRefs.current.values()) resizeObserver.current.observe(element);
    });

    // Keeps the place where the conversation goes on in view, once the blocks are measured.
    const lastShown = useRef<string | null>(null);
    // When a character starts working, its node comes into view (once per piece of work).
    const shownWork = useRef<number | null>(null);
    useLayoutEffect(() => {
        if (!working || shownWork.current === working.since || !heights.has(WORK)) return;
        shownWork.current = working.since;
        nodeRefs.current.get(WORK)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [working, heights]);
    // While a question is being typed into a branch, that box is the place.
    const focusKey = composing ? GHOST : current;
    useLayoutEffect(() => {
        if (!focusKey || lastShown.current === `${focusKey}:${branchFrom}:${messages.length}`) return;
        if (!tree.order.every((key) => heights.has(key))) return;
        lastShown.current = `${focusKey}:${branchFrom}:${messages.length}`;
        nodeRefs.current.get(focusKey)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [focusKey, branchFrom, messages.length, tree, heights]);

    const toggle = (key: string) => setUnfolded((set) => {
        const next = new Set(set);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
    });


    // Dragging the empty space (or anything, with the middle button) moves the view, like a map.
    const [panning, setPanning] = useState(false);
    const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
        // The free space of a sketch is canvas too (a double click there makes a box).
        const target = event.target as Element;
        const onBackground = event.button === 0 && !target.closest(".convTreeNode:not(.isBoard), .convTreeHead, .treeBoardBox, .treeBoardTools, .treeBoardEdgeHit, .treeBoardEdgeLabel, .treeBoardTitle, .treeBoardTakeaway, .convTreeBranchBar, button, a, input, textarea");
        if (!(onBackground || event.button === 1)) return;
        const scroller = event.currentTarget.closest(".uiAnswer");
        if (!scroller) return;
        event.preventDefault();
        const start = { x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
        const element = event.currentTarget;
        // Taken over only once the pointer moves, so a (double) click still reaches what is under it.
        let started = false;
        const move = (moveEvent: PointerEvent) => {
            if (!started) {
                if (Math.hypot(moveEvent.clientX - start.x, moveEvent.clientY - start.y) < 4) return;
                started = true;
                element.setPointerCapture(event.pointerId);
                setPanning(true);
            }
            scroller.scrollLeft = start.left - (moveEvent.clientX - start.x);
            scroller.scrollTop = start.top - (moveEvent.clientY - start.y);
        };
        const end = () => {
            element.removeEventListener("pointermove", move);
            element.removeEventListener("pointerup", end);
            element.removeEventListener("pointercancel", end);
            setPanning(false);
        };
        element.addEventListener("pointermove", move);
        element.addEventListener("pointerup", end);
        element.addEventListener("pointercancel", end);
    };

    // Dragging a node by its head moves it, like a box on a sketch.
    const startDrag = (event: ReactPointerEvent<HTMLDivElement>, key: string) => {
        if (!onMoveNode || event.button !== 0 || (event.target as Element).closest("button, a, input, textarea")) return;
        const spot = view.placed.get(key);
        if (!spot) return;
        event.preventDefault();
        event.stopPropagation();
        const start = { x: event.clientX, y: event.clientY, left: spot.x, top: spot.y };
        const element = event.currentTarget;
        element.setPointerCapture(event.pointerId);
        let last = { key, x: spot.x, y: spot.y };
        let moved = false;
        const move = (moveEvent: PointerEvent) => {
            const dx = moveEvent.clientX - start.x;
            const dy = moveEvent.clientY - start.y;
            // A click on the head (or a slightly shaky one) doesn't move the node.
            if (!moved && Math.hypot(dx, dy) < 10) return;
            moved = true;
            last = { key, x: Math.max(0, Math.round(start.left + dx)), y: Math.max(0, Math.round(start.top + dy)) };
            setDragging(last);
        };
        const end = () => {
            element.removeEventListener("pointermove", move);
            element.removeEventListener("pointerup", end);
            element.removeEventListener("pointercancel", end);
            const auto = layout.placed.get(key);
            if (moved) onMoveNode(key, auto ? { x: last.x - auto.x, y: last.y - auto.y, relative: true } : { x: last.x, y: last.y });
            setDragging(null);
        };
        element.addEventListener("pointermove", move);
        element.addEventListener("pointerup", end);
        element.addEventListener("pointercancel", end);
    };

    // Dragging a node's right edge makes it wider or narrower; a double click gives it the usual width.
    const startResize = (event: ReactPointerEvent<HTMLDivElement>, key: string) => {
        if (!onResizeNode || event.button !== 0) return;
        event.preventDefault();
        event.stopPropagation();
        const startX = event.clientX;
        const startWidth = widthOf(key);
        const element = event.currentTarget;
        element.setPointerCapture(event.pointerId);
        let width = startWidth;
        const move = (moveEvent: PointerEvent) => {
            width = Math.round(Math.min(MAX_WIDTH, Math.max(MIN_WIDTH, startWidth + moveEvent.clientX - startX)));
            setResizing({ key, width });
        };
        const end = () => {
            element.removeEventListener("pointermove", move);
            element.removeEventListener("pointerup", end);
            element.removeEventListener("pointercancel", end);
            if (width !== startWidth) onResizeNode(key, width === (tree.items.get(key)?.message.diagram ? BOARD_WIDTH : NODE_WIDTH) ? null : width);
            setResizing(null);
        };
        element.addEventListener("pointermove", move);
        element.addEventListener("pointerup", end);
        element.addEventListener("pointercancel", end);
    };

    return (
        <div className={`convTree${panning ? " isPanning" : ""}`} onPointerDown={startPan}
            onAuxClick={(event) => { if (event.button === 1) event.preventDefault(); }}>
            {hasManual && onResetLayout && (
                <button type="button" className="convTreeReset" onClick={onResetLayout} title="Place all nodes automatically again">
                    <LayoutGrid size={14} aria-hidden="true" /> Auto layout
                </button>
            )}
            <div className="convTreeCanvas" style={{ width: view.width + ROOM.right, height: view.height + ROOM.bottom }}>
                <svg className="convTreeEdges" width={view.width + ROOM.right} height={view.height + ROOM.bottom} aria-hidden="true">
                    {layout.edges.map(({ from, to, branch }) => {
                        if (to === WORK && !branch) {
                            const a = view.placed.get(from);
                            const b = view.placed.get(to);
                            if (!a || !b) return null;
                            return <path key={to} d={`M${a.x + 22},${a.y + (heights.get(from) ?? 72)} V${b.y}`} className="convTreeEdge isGhost" />;
                        }
                        const a = view.placed.get(from);
                        const b = view.placed.get(to);
                        if (!a || !b) return null;
                        const ha = heights.get(from) ?? 72;
                        const moved = manual(from) || manual(to) || (to === GHOST && manual(from));
                        if (moved && b.x < a.x + widthOf(from) * 0.6) {
                            // A moved node below (or above) the one it answers: a soft curve from bottom to top.
                            const x1 = a.x + 22;
                            const y1 = a.y + ha;
                            const x2 = b.x + 22;
                            const y2 = b.y;
                            const bend = Math.max(24, Math.abs(y2 - y1) / 2);
                            return <path key={to} d={`M${x1},${y1} C${x1},${y1 + bend} ${x2},${y2 - bend} ${x2},${y2}`}
                                className={`convTreeEdge${branch ? " isBranch" : ""}${to === GHOST || to === WORK ? " isGhost" : ""}`} />;
                        }
                        if (!branch && !moved) {
                            const x = a.x + 22;
                            return <path key={to} d={`M${x},${a.y + ha} V${b.y}`} className="convTreeEdge" />;
                        }
                        // From the side of the block asked about to the top of the branch.
                        const sx = a.x + widthOf(from);
                        const sy = a.y + Math.min(ha / 2, 26);
                        const ex = b.x;
                        const ey = b.y + Math.min((heights.get(to) ?? 72) / 2, 26);
                        const mid = (sx + ex) / 2;
                        return <path key={to} d={`M${sx},${sy} C${mid},${sy} ${mid},${ey} ${ex},${ey}`} className={`convTreeEdge isBranch${to === GHOST ? " isGhost" : ""}`} />;
                    })}
                </svg>
                {tree.order.map((key) => {
                    const item = tree.items.get(key)!;
                    const spot = view.placed.get(key);
                    const asked = key === GHOST && item.parent ? tree.items.get(item.parent) : undefined;
                    if (key === GHOST && composing) {
                        return (
                            <div key={key} ref={(element) => { if (element) nodeRefs.current.set(key, element); else { const gone = nodeRefs.current.get(key); if (gone) resizeObserver.current?.unobserve(gone); nodeRefs.current.delete(key); } }}
                                className="convTreeNode convTreeComposer" style={{ left: spot?.x ?? 0, top: spot?.y ?? 0, width: NODE_WIDTH }}>
                                <TreeComposer
                                    onAsk={(text) => { setComposeLatest(false); onAsk(text); }}
                                    onCancel={() => { if (branching) onCancelBranch(); else setComposeLatest(false); }}
                                    about={asked ? `${speakerOf(asked.message).name}: “${firstWords(asked.message.content, 8, 60).short}…”` : ""} />
                            </div>
                        );
                    }
                    if (key === WORK && working) {
                        return (
                            <div key={key} ref={(element) => { if (element) nodeRefs.current.set(key, element); else { const gone = nodeRefs.current.get(key); if (gone) resizeObserver.current?.unobserve(gone); nodeRefs.current.delete(key); } }}
                                className="convTreeNode convTreeWork" style={{ left: spot?.x ?? 0, top: spot?.y ?? 0, width: NODE_WIDTH }} role="status">
                                <WorkNode work={working} />
                            </div>
                        );
                    }
                    if (key === GHOST) {
                        return (
                            <div key={key} ref={(element) => { if (element) nodeRefs.current.set(key, element); else { const gone = nodeRefs.current.get(key); if (gone) resizeObserver.current?.unobserve(gone); nodeRefs.current.delete(key); } }}
                                className="convTreeNode convTreeGhost" style={{ left: spot?.x ?? 0, top: spot?.y ?? 0, width: NODE_WIDTH }} aria-hidden="true">
                                <CornerDownRight size={15} /> {item.parent === latest ? "Your question goes here" : "Your question branches off here"}
                            </div>
                        );
                    }
                    const message = item.message;
                    const speaker = speakerOf(message);
                    const isUser = message.role === "user";
                    const fold = isUser && !message.diagram ? firstWords(message.content) : null;
                    const folded = Boolean(fold?.folded) && !unfolded.has(key);
                    const forks = item.children.filter((child) => child !== GHOST && child !== WORK).length - 1;
                    const isCurrent = key === current;
                    const canAsk = canBranch && Boolean(message.id || key === latest)
                        && !(isCurrent && branchFrom) && !(composing && !branching && key === latest);
                    const askAt = (at: string) => {
                        setPreview(null);
                        if (at === latest) {
                            // The newest node: no branch, just the box right below it.
                            if (branchFrom) onCancelBranch();
                            setComposeLatest(true);
                        } else {
                            setComposeLatest(false);
                            onBranch(at);
                        }
                    };
                    return (
                        <div
                            key={key}
                            ref={(element) => {
                                if (element) nodeRefs.current.set(key, element);
                                else {
                                    const gone = nodeRefs.current.get(key);
                                    if (gone) resizeObserver.current?.unobserve(gone);
                                    nodeRefs.current.delete(key);
                                }
                            }}
                            className={`convTreeNode convTreeNode-${message.role}${message.diagram ? " isBoard" : ""}${tree.main.has(key) ? "" : " isBranch"}${isCurrent ? " isCurrent" : ""}${dragging?.key === key ? " isDragging" : ""}${resizing?.key === key ? " isResizing" : ""}`}
                            style={{ left: spot?.x ?? 0, top: spot?.y ?? 0, width: message.diagram ? undefined : widthOf(key), minWidth: message.diagram ? NODE_WIDTH : undefined }}
                            data-message-id={message.id}
                        >
                            <div className={`convTreeHead${onMoveNode ? " isMovable" : ""}`} onPointerDown={(event) => startDrag(event, key)}
                                title={onMoveNode ? "Drag to move this node" : undefined}>
                                <strong style={speaker.color ? { color: speaker.color } : undefined}>{speaker.name}</strong>
                                {forks > 0 && (
                                    <span className="convTreeForks" title={`${forks} ${forks === 1 ? "branch" : "branches"} start here`}>
                                        <GitBranch size={12} aria-hidden="true" /> {forks}
                                    </span>
                                )}
                                {canBranch && (message.id || key === latest) && (isCurrent && branchFrom
                                    ? <span className="convTreeHere">Next question goes here</span>
                                    : composing && !branching && key === latest ? <span className="convTreeHere">Latest</span>
                                    : (
                                        <button type="button" className="convTreeAsk"
                                            onClick={() => askAt(key)}
                                            onMouseEnter={() => setPreview(key)} onMouseLeave={() => setPreview(null)}
                                            onFocus={() => setPreview(key)} onBlur={() => setPreview(null)}
                                            title={key === latest ? "Ask here: the conversation goes on below" : "Ask about this block: the answer branches off here"}>
                                            <CornerDownRight size={13} aria-hidden="true" /> Ask here
                                        </button>
                                    ))}
                                {onAskAgain && isUser && key === latest && !composing && (
                                    <button type="button" className="convTreeAgain" onClick={() => onAskAgain(key)}
                                        title="Ask this again: a new answer, from the conversation as it is now">
                                        <RotateCcw size={12} aria-hidden="true" /> Ask again
                                    </button>
                                )}
                                {onDeleteNode && (
                                    <button type="button" className="convTreeDelete" onClick={() => setConfirmDelete(key)}
                                        aria-label="Delete this node" title="Delete this node"><Trash2 size={13} /></button>
                                )}
                            </div>
                            {confirmDelete === key && onDeleteNode && (
                                <div className="convTreeConfirm" role="alertdialog" aria-label="Delete this node?">
                                    <span>Delete this node?{item.children.some((child) => child !== GHOST && child !== WORK) ? " Its replies stay and hang from the node above." : ""}</span>
                                    <button type="button" className="isDanger" autoFocus onClick={() => {
                                        setConfirmDelete(null);
                                        onDeleteNode(key, item.children.filter((child) => child !== GHOST && child !== WORK), item.parent);
                                    }}>Delete</button>
                                    <button type="button" onClick={() => setConfirmDelete(null)}>Cancel</button>
                                </div>
                            )}
                            {fold?.folded ? (
                                <>
                                    <button type="button" className="convTreeFold" onClick={() => toggle(key)} aria-expanded={!folded}
                                        title={folded ? "Show the whole text" : "Fold"}>
                                        {folded ? <>{fold.short} <span>…</span></> : message.content}
                                    </button>
                                    {/* Attached files stay visible (and can be opened) while the text is folded. */}
                                    {message.attachments?.length ? <AttachmentChips attachments={message.attachments} /> : null}
                                </>
                            ) : (
                                <ClampedBody
                                    clamp={message.role === "assistant" && !message.diagram}
                                    open={answerOpen.get(key) ?? (openLatest && key === latest)}
                                    onToggle={(open) => setAnswerOpen((map) => new Map(map).set(key, open))}>
                                    {renderContent(message)}
                                </ClampedBody>
                            )}
                            {/* A second "Ask here" at the bottom edge: no scrolling back up past a long answer. */}
                            {canAsk && !message.diagram && (heights.get(key) ?? 0) > 150 && (
                                <button type="button" className={`convTreeAskBottom${key === latest ? " isLatest" : ""}`}
                                    onClick={() => askAt(key)}
                                    onMouseEnter={() => setPreview(key)} onMouseLeave={() => setPreview(null)}
                                    onFocus={() => setPreview(key)} onBlur={() => setPreview(null)}
                                    title={key === latest ? "Ask here: the conversation goes on below" : "Ask about this block: the answer branches off here"}>
                                    <CornerDownRight size={13} aria-hidden="true" /> Ask here
                                </button>
                            )}
                            {onResizeNode && !message.diagram && (
                                <div className="convTreeResize" onPointerDown={(event) => startResize(event, key)}
                                    onDoubleClick={() => onResizeNode(key, null)}
                                    title="Drag to make this node wider or narrower (double click: usual width)" aria-hidden="true" />
                            )}
                        </div>
                    );
                })}
            </div>
            {footer}
        </div>
    );
}

/** Where a branch grows: type the question right here (Enter sends, Shift+Enter new line, Esc cancels). */
function TreeComposer({ onAsk, onCancel, about }: { onAsk: (text: string) => void; onCancel: () => void; about: string }) {
    const [text, setText] = useState("");
    const box = useRef<HTMLTextAreaElement>(null);
    useEffect(() => {
        // After the frame in which starting a conversation focuses the input below.
        let frame = requestAnimationFrame(() => { frame = requestAnimationFrame(() => box.current?.focus({ preventScroll: true })); });
        return () => cancelAnimationFrame(frame);
    }, []);
    const send = () => {
        if (!text.trim()) return;
        onAsk(text);
        setText("");
    };
    return (
        <>
            <div className="convTreeHead">
                <strong>Your question</strong>
                <button type="button" className="convTreeComposerClose" onClick={onCancel}
                    aria-label="Continue at the latest block instead" title="Continue at the latest block instead"><X size={14} /></button>
            </div>
            {about && <div className="convTreeComposerAbout"><CornerDownRight size={12} aria-hidden="true" /> about {about}</div>}
            <textarea ref={box} className="convTreeComposerInput" rows={3} value={text} placeholder="Ask about this block… (files can be dropped in)"
                onChange={(event) => setText(event.target.value)}
                onKeyDown={(event) => {
                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) { event.preventDefault(); send(); }
                    else if (event.key === "Escape") { event.preventDefault(); onCancel(); }
                }} />
            <div className="convTreeComposerActions">
                <small>Enter sends · Shift+Enter new line · Esc cancels</small>
                <button type="button" className="convTreeComposerSend" onClick={send} disabled={!text.trim()} aria-label="Send">
                    <SendHorizontal size={15} />
                </button>
            </div>
        </>
    );
}

/** About five lines of a node's text (14px, line height 1.45). */
const CLAMP_HEIGHT = Math.round(5 * 14 * 1.45);

/** A long answer cut after a few lines, with a button to show all of it (and fold it again). */
function ClampedBody({ clamp, open, onToggle, children }: { clamp: boolean; open: boolean; onToggle: (open: boolean) => void; children: ReactNode }) {
    const inner = useRef<HTMLDivElement>(null);
    const [long, setLong] = useState(false);
    // Measured after every render: a streaming answer grows past the limit while it is written.
    useLayoutEffect(() => {
        const next = clamp && (inner.current?.scrollHeight ?? 0) > CLAMP_HEIGHT + 12;
        if (next !== long) setLong(next);
    });
    const folded = long && !open;
    return (
        <div className="convTreeBody">
            <div ref={inner} className={folded ? "convTreeClamp isFolded" : "convTreeClamp"} style={folded ? { maxHeight: CLAMP_HEIGHT } : undefined}>
                {children}
            </div>
            {long && (
                <button type="button" className="convTreeMore" onClick={() => onToggle(!open)} aria-expanded={open}>
                    {open ? "Show less" : "Show more"}
                </button>
            )}
        </div>
    );
}

/** What a character is doing right now, with a running clock. */
function WorkNode({ work }: { work: TreeWork }) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    const seconds = Math.max(0, Math.round((now - work.since) / 1000));
    return (
        <div className="convTreeWorkLine">
            <span className="convTreeSpinner" aria-hidden="true" />
            <span>
                <strong style={work.color ? { color: work.color } : undefined}>{work.name}</strong> {work.text} · {seconds} s
            </span>
        </div>
    );
}
