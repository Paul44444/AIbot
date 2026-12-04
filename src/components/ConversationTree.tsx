import { useLayoutEffect, useMemo, useRef, useState, type PointerEvent as ReactPointerEvent, type ReactNode } from "react";
import { CornerDownRight, GitBranch, X } from "lucide-react";
import type { Message } from "../types/chat";
import { buildTree, firstWords, layoutTree } from "../utils/conversationTree";
import "./ConversationTree.css";

// The conversation as a tree of blocks: ask at any block and the answer branches off there
// instead of landing at the bottom. Your own blocks are folded to their first words.

const NODE_WIDTH = 300;
const LAYOUT = { width: NODE_WIDTH, gapX: 44, gapY: 14, drop: 26 };
const GHOST = "__branchPreview";

export default function ConversationTree({
    messages,
    renderContent,
    speakerOf,
    canBranch,
    branchFrom,
    onBranch,
    onCancelBranch,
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
    footer?: ReactNode;
}) {
    // While "Ask here" is hovered, a placeholder shows where the branch would grow.
    const [preview, setPreview] = useState<string | null>(null);
    const shown = useMemo(() => preview
        ? [...messages, { id: GHOST, role: "user", content: "", parentId: preview } as Message]
        : messages, [messages, preview]);
    const tree = useMemo(() => buildTree(shown), [shown]);
    const [heights, setHeights] = useState(() => new Map<string, number>());
    const [unfolded, setUnfolded] = useState(() => new Set<string>());
    const nodeRefs = useRef(new Map<string, HTMLDivElement>());
    const layout = useMemo(() => layoutTree(tree, heights, { ...LAYOUT, placeLast: GHOST }), [tree, heights]);
    const latest = tree.order.filter((key) => key !== GHOST).at(-1) ?? null;
    const current = branchFrom && tree.items.has(branchFrom) ? branchFrom : latest;

    // Blocks are measured after they render (text decides their height), then placed again.
    useLayoutEffect(() => {
        let changed = false;
        const next = new Map(heights);
        for (const [key, element] of nodeRefs.current) {
            const height = element.offsetHeight;
            if (next.get(key) !== height) {
                next.set(key, height);
                changed = true;
            }
        }
        if (changed) setHeights(next);
    });

    // Keeps the place where the conversation goes on in view, once the blocks are measured.
    const lastShown = useRef<string | null>(null);
    useLayoutEffect(() => {
        if (!current || lastShown.current === `${current}:${messages.length}`) return;
        if (!tree.order.every((key) => key === GHOST || heights.has(key))) return;
        lastShown.current = `${current}:${messages.length}`;
        nodeRefs.current.get(current)?.scrollIntoView({ block: "nearest", inline: "nearest" });
    }, [current, messages.length, tree, heights]);

    const toggle = (key: string) => setUnfolded((set) => {
        const next = new Set(set);
        if (next.has(key)) next.delete(key);
        else next.add(key);
        return next;
    });

    const anchor = branchFrom ? tree.items.get(branchFrom) : undefined;

    // Dragging the empty space (or anything, with the middle button) moves the view, like a map.
    const [panning, setPanning] = useState(false);
    const startPan = (event: ReactPointerEvent<HTMLDivElement>) => {
        const onBackground = event.button === 0 && !(event.target as Element).closest(".convTreeNode, .convTreeBranchBar, button, a, input, textarea");
        if (!(onBackground || event.button === 1)) return;
        const scroller = event.currentTarget.closest(".uiAnswer");
        if (!scroller) return;
        event.preventDefault();
        const start = { x: event.clientX, y: event.clientY, left: scroller.scrollLeft, top: scroller.scrollTop };
        const element = event.currentTarget;
        element.setPointerCapture(event.pointerId);
        setPanning(true);
        const move = (moveEvent: PointerEvent) => {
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

    return (
        <div className={`convTree${panning ? " isPanning" : ""}`} onPointerDown={startPan}
            onAuxClick={(event) => { if (event.button === 1) event.preventDefault(); }}>
            <div className="convTreeCanvas" style={{ width: layout.width, height: layout.height + 8 }}>
                <svg className="convTreeEdges" width={layout.width} height={layout.height + 8} aria-hidden="true">
                    {layout.edges.map(({ from, to, branch }) => {
                        const a = layout.placed.get(from);
                        const b = layout.placed.get(to);
                        if (!a || !b) return null;
                        const ha = heights.get(from) ?? 72;
                        if (!branch) {
                            const x = a.x + 22;
                            return <path key={to} d={`M${x},${a.y + ha} V${b.y}`} className="convTreeEdge" />;
                        }
                        // From the side of the block asked about to the top of the branch.
                        const sx = a.x + NODE_WIDTH;
                        const sy = a.y + Math.min(ha / 2, 26);
                        const ex = b.x;
                        const ey = b.y + Math.min((heights.get(to) ?? 72) / 2, 26);
                        const mid = (sx + ex) / 2;
                        return <path key={to} d={`M${sx},${sy} C${mid},${sy} ${mid},${ey} ${ex},${ey}`} className={`convTreeEdge isBranch${to === GHOST ? " isGhost" : ""}`} />;
                    })}
                </svg>
                {tree.order.map((key) => {
                    const item = tree.items.get(key)!;
                    const spot = layout.placed.get(key);
                    if (key === GHOST) {
                        return (
                            <div key={key} ref={(element) => { if (element) nodeRefs.current.set(key, element); else nodeRefs.current.delete(key); }}
                                className="convTreeNode convTreeGhost" style={{ left: spot?.x ?? 0, top: spot?.y ?? 0, width: NODE_WIDTH }} aria-hidden="true">
                                <CornerDownRight size={15} /> Your question branches off here
                            </div>
                        );
                    }
                    const message = item.message;
                    const speaker = speakerOf(message);
                    const isUser = message.role === "user";
                    const fold = isUser && !message.diagram ? firstWords(message.content) : null;
                    const folded = Boolean(fold?.folded) && !unfolded.has(key);
                    const forks = item.children.filter((child) => child !== GHOST).length - 1;
                    const isCurrent = key === current;
                    return (
                        <div
                            key={key}
                            ref={(element) => {
                                if (element) nodeRefs.current.set(key, element);
                                else nodeRefs.current.delete(key);
                            }}
                            className={`convTreeNode convTreeNode-${message.role}${tree.main.has(key) ? "" : " isBranch"}${isCurrent ? " isCurrent" : ""}`}
                            style={{ left: spot?.x ?? 0, top: spot?.y ?? 0, width: NODE_WIDTH }}
                            data-message-id={message.id}
                        >
                            <div className="convTreeHead">
                                <strong style={speaker.color ? { color: speaker.color } : undefined}>{speaker.name}</strong>
                                {forks > 0 && (
                                    <span className="convTreeForks" title={`${forks} ${forks === 1 ? "branch" : "branches"} start here`}>
                                        <GitBranch size={12} aria-hidden="true" /> {forks}
                                    </span>
                                )}
                                {canBranch && message.id && (isCurrent
                                    ? <span className="convTreeHere">{branchFrom ? "Next question goes here" : "Latest"}</span>
                                    : (
                                        <button type="button" className="convTreeAsk"
                                            onClick={() => { setPreview(null); onBranch(key); }}
                                            onMouseEnter={() => setPreview(key)} onMouseLeave={() => setPreview(null)}
                                            onFocus={() => setPreview(key)} onBlur={() => setPreview(null)}
                                            title="Ask about this block: the answer branches off here">
                                            <CornerDownRight size={13} aria-hidden="true" /> Ask here
                                        </button>
                                    ))}
                            </div>
                            {fold?.folded ? (
                                <button type="button" className="convTreeFold" onClick={() => toggle(key)} aria-expanded={!folded}
                                    title={folded ? "Show the whole text" : "Fold"}>
                                    {folded ? <>{fold.short} <span>…</span></> : message.content}
                                </button>
                            ) : (
                                <div className="convTreeBody">{renderContent(message)}</div>
                            )}
                        </div>
                    );
                })}
            </div>
            {footer}
            {anchor && (
                <div className="convTreeBranchBar" role="status">
                    <CornerDownRight size={15} aria-hidden="true" />
                    <span>
                        Your next question branches off at <strong>{speakerOf(anchor.message).name}</strong>:
                        {" "}“{firstWords(anchor.message.content, 10, 70).short}…”
                    </span>
                    <button type="button" onClick={onCancelBranch} aria-label="Continue at the latest block instead"
                        title="Continue at the latest block instead"><X size={15} /></button>
                </div>
            )}
        </div>
    );
}
