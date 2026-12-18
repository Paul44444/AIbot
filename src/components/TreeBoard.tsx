import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent as ReactKeyboardEvent, type PointerEvent as ReactPointerEvent } from "react";
import "./TreeBoard.css";
import { Star, Trash2 } from "lucide-react";
import { DIAGRAM_COLORS, type DiagramColor, type DiagramSpec } from "../types/diagram";
import { GROUP_PAD, PALETTE, edgePath, frozenPositions, placeSpec } from "../utils/diagramLayout";

// A sketch in the conversation tree: its boxes are blocks on the same canvas as the
// conversation, at full size, with the arrows between them. The user and the characters
// work on it together: the user edits it right here, a character's revision arrives in place.

type Point = { x: number; y: number };
type Selection = { kind: "node"; id: string } | { kind: "edge"; index: number } | null;
type Editing = { kind: "node"; id: string } | { kind: "edge"; index: number } | { kind: "title" } | null;

/** Sketches in the tree lean wide, like the conversation canvas. */
const ASPECT = 1.5;
/** Room above the boxes for the sketch's title. */
const TITLE_SPACE = 34;

/** Every box with a position, so the sketch keeps its look while it is edited. */
function withPositions(spec: DiagramSpec): DiagramSpec {
    const ids = new Set(spec.nodes.map((node) => node.id));
    const positions = spec.positions ?? {};
    if (spec.nodes.every((node) => positions[node.id]) && Object.keys(positions).every((id) => ids.has(id))) return spec;
    return { ...spec, positions: frozenPositions(placeSpec(spec, ASPECT)) };
}

export default function TreeBoard({ spec, onChange }: { spec: DiagramSpec; onChange: (spec: DiagramSpec) => void }) {
    const [draft, setDraft] = useState(spec);
    const history = useRef<DiagramSpec[]>([]);
    // The version last handed out (or received): a different one from outside is a character's revision.
    const known = useRef(spec);
    const [selection, setSelection] = useState<Selection>(null);
    const [editing, setEditing] = useState<Editing>(null);
    const [connect, setConnect] = useState<{ from: string; to: Point } | null>(null);
    // While a box is dragged, the board keeps its origin (it grows to the right and down).
    const [origin, setOrigin] = useState<Point | null>(null);
    const root = useRef<HTMLDivElement>(null);

    useEffect(() => {
        if (spec === known.current) return;
        history.current.push(draft);
        known.current = spec;
        setDraft(spec);
        setSelection(null);
        setEditing(null);
    // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [spec]);

    const placed = useMemo(() => placeSpec(draft, ASPECT), [draft]);
    const box = { x: origin?.x ?? placed.box.x, y: origin?.y ?? placed.box.y };
    const width = Math.max(300, placed.box.x + placed.box.width - box.x);
    const height = placed.box.y + placed.box.height - box.y;
    const local = (point: Point) => ({ x: point.x - box.x, y: point.y - box.y + TITLE_SPACE });

    const commit = (next: DiagramSpec) => {
        history.current.push(draft);
        if (history.current.length > 60) history.current.shift();
        known.current = next;
        setDraft(next);
        onChange(next);
    };
    const undo = () => {
        const previous = history.current.pop();
        if (!previous) return;
        known.current = previous;
        setDraft(previous);
        setSelection(null);
        setEditing(null);
        onChange(previous);
    };
    // After typing, the keys (Delete, Ctrl+Z) go to the board again, unless the user clicked somewhere else.
    const refocus = () => requestAnimationFrame(() => {
        if (!document.activeElement || document.activeElement === document.body) root.current?.focus({ preventScroll: true });
    });
    const toBoard = (clientX: number, clientY: number): Point => {
        const rect = root.current!.getBoundingClientRect();
        return { x: clientX - rect.left + box.x, y: clientY - rect.top - TITLE_SPACE + box.y };
    };
    const updateNode = (id: string, change: Partial<DiagramSpec["nodes"][number]>) => {
        const base = withPositions(draft);
        commit({ ...base, nodes: base.nodes.map((node) => node.id === id ? { ...node, ...change } : node) });
    };
    const removeSelection = () => {
        if (!selection) return;
        const base = withPositions(draft);
        if (selection.kind === "node") {
            const positions = { ...base.positions };
            delete positions[selection.id];
            commit({
                ...base,
                nodes: base.nodes.filter((node) => node.id !== selection.id),
                edges: base.edges.filter((edge) => edge.from !== selection.id && edge.to !== selection.id),
                positions,
            });
        } else {
            commit({ ...base, edges: base.edges.filter((_, index) => index !== selection.index) });
        }
        setSelection(null);
    };
    const addNode = (at: Point, from?: string) => {
        const base = withPositions(draft);
        const id = `n${Date.now().toString(36)}`;
        const group = from ? base.nodes.find((node) => node.id === from)?.group ?? null : null;
        commit({
            ...base,
            nodes: [...base.nodes, { id, label: "", detail: null, icon: null, group, emphasis: "normal" }],
            edges: from ? [...base.edges, { from, to: id, label: null, dashed: false }] : base.edges,
            positions: { ...base.positions, [id]: { x: Math.round(at.x), y: Math.round(at.y) } },
        });
        setSelection({ kind: "node", id });
        setEditing({ kind: "node", id });
    };

    // A box follows the pointer; a click without moving selects it.
    const startNodeDrag = (event: ReactPointerEvent<HTMLDivElement>, id: string) => {
        if (event.button !== 0 || editing?.kind === "node" && editing.id === id) return;
        event.stopPropagation();
        event.preventDefault();
        root.current?.focus({ preventScroll: true });
        setSelection({ kind: "node", id });
        const base = withPositions(draft);
        const start = base.positions![id];
        const startClient = { x: event.clientX, y: event.clientY };
        const startOrigin = { x: placed.box.x, y: placed.box.y };
        const element = event.currentTarget;
        element.setPointerCapture(event.pointerId);
        let moved: DiagramSpec | null = null;
        const node = placed.nodes.find((candidate) => candidate.id === id);
        const move = (moveEvent: PointerEvent) => {
            const dx = moveEvent.clientX - startClient.x;
            const dy = moveEvent.clientY - startClient.y;
            if (!moved && Math.hypot(dx, dy) < 4) return;
            setOrigin(startOrigin);
            // Not past the board's left and top edge: the board grows to the right and down.
            const x = Math.max(startOrigin.x + 8 + (node?.width ?? 0) / 2, start.x + dx);
            const y = Math.max(startOrigin.y + 8 + (node?.height ?? 0) / 2, start.y + dy);
            moved = { ...base, positions: { ...base.positions, [id]: { x: Math.round(x), y: Math.round(y) } } };
            setDraft(moved);
        };
        const end = () => {
            element.removeEventListener("pointermove", move);
            element.removeEventListener("pointerup", end);
            element.removeEventListener("pointercancel", end);
            setOrigin(null);
            if (moved) {
                history.current.push(draft);
                known.current = moved;
                onChange(moved);
            }
        };
        element.addEventListener("pointermove", move);
        element.addEventListener("pointerup", end);
        element.addEventListener("pointercancel", end);
    };

    // From a box's blue dot to another box: an arrow; into free space: a new box at the end of one.
    const startConnect = (event: ReactPointerEvent<HTMLSpanElement>, from: string) => {
        if (event.button !== 0) return;
        event.stopPropagation();
        event.preventDefault();
        root.current?.focus({ preventScroll: true });
        const element = event.currentTarget;
        element.setPointerCapture(event.pointerId);
        setConnect({ from, to: toBoard(event.clientX, event.clientY) });
        const move = (moveEvent: PointerEvent) => setConnect({ from, to: toBoard(moveEvent.clientX, moveEvent.clientY) });
        const end = (upEvent: PointerEvent) => {
            element.removeEventListener("pointermove", move);
            element.removeEventListener("pointerup", end);
            element.removeEventListener("pointercancel", end);
            setConnect(null);
            if (upEvent.type === "pointercancel") return;
            const target = document.elementFromPoint(upEvent.clientX, upEvent.clientY)?.closest<HTMLElement>("[data-board-node]");
            const to = target && root.current?.contains(target) ? target.dataset.boardNode! : null;
            const at = toBoard(upEvent.clientX, upEvent.clientY);
            if (to && to !== from) {
                if (draft.edges.some((edge) => edge.from === from && edge.to === to)) return;
                const base = withPositions(draft);
                commit({ ...base, edges: [...base.edges, { from, to, label: null, dashed: false }] });
                setSelection({ kind: "edge", index: base.edges.length });
            } else if (!to) {
                const source = placed.nodes.find((node) => node.id === from);
                if (source && Math.hypot(at.x - source.x, at.y - source.y) > source.width / 2 + 30) addNode(at, from);
            }
        };
        element.addEventListener("pointermove", move);
        element.addEventListener("pointerup", end);
        element.addEventListener("pointercancel", end);
    };

    const onKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
        if ((event.target as Element).closest("input, textarea")) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "z") {
            event.preventDefault();
            event.stopPropagation();
            undo();
        } else if ((event.key === "Delete" || event.key === "Backspace") && selection) {
            event.preventDefault();
            event.stopPropagation();
            removeSelection();
        } else if (event.key === "Enter" && selection) {
            event.preventDefault();
            event.stopPropagation();
            setEditing(selection);
        } else if (event.key === "Escape") {
            setSelection(null);
        }
    };

    const selectedNode = selection?.kind === "node" ? placed.nodes.find((node) => node.id === selection.id) : undefined;
    const editingEdge = editing?.kind === "edge" ? placed.edges.find((edge) => edge.index === editing.index) : undefined;
    const connectFrom = connect ? placed.nodes.find((node) => node.id === connect.from) : undefined;

    return (
        <>
        <div
            ref={root}
            className="treeBoard"
            tabIndex={0}
            style={{ width, height: height + TITLE_SPACE }}
            onKeyDown={onKeyDown}
            onPointerDown={(event) => {
                root.current?.focus({ preventScroll: true });
                if (!(event.target as Element).closest(".treeBoardBox, .treeBoardEdgeHit, .treeBoardTools, .treeBoardEdit")) setSelection(null);
            }}
            onDoubleClick={(event) => {
                if ((event.target as Element).closest(".treeBoardBox, .treeBoardEdgeHit, .treeBoardTools, .treeBoardEdit, .treeBoardTitle")) return;
                addNode(toBoard(event.clientX, event.clientY));
            }}
            aria-label={`Shared sketch: ${draft.title}`}
        >
            {editing?.kind === "title" ? (
                <TextEdit className="treeBoardTitle isEditing" value={draft.title} placeholder="Title of the sketch"
                    onDone={(title) => {
                        setEditing(null);
                        refocus();
                        if (title !== null && title.trim() && title.trim() !== draft.title) commit({ ...withPositions(draft), title: title.trim() });
                    }} />
            ) : (
                <div className="treeBoardTitle" onDoubleClick={() => setEditing({ kind: "title" })} title="Double click to rename">
                    <strong>{draft.title}</strong>{draft.subtitle && <span>{draft.subtitle}</span>}
                </div>
            )}

            {placed.groups.map((group) => {
                const topLeft = local({ x: group.x - group.width / 2 - GROUP_PAD.side, y: group.y - group.height / 2 - GROUP_PAD.top });
                const paint = PALETTE[group.color] ?? PALETTE.gray;
                return (
                    <div key={group.id} className="treeBoardGroup" style={{
                        left: topLeft.x, top: topLeft.y,
                        width: group.width + GROUP_PAD.side * 2, height: group.height + GROUP_PAD.top + GROUP_PAD.side,
                        borderColor: `${paint.main}99`, background: `${paint.main}14`,
                    }}>
                        <span style={{ color: `color-mix(in srgb, ${paint.main} 55%, white)` }}>{group.label}</span>
                    </div>
                );
            })}

            <svg className="treeBoardEdges" width={width} height={height + TITLE_SPACE}>
                <defs>
                    <marker id="treeBoardArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M0,0 L10,5 L0,10 z" fill="rgba(200, 214, 255, 0.85)" />
                    </marker>
                    <marker id="treeBoardArrowOn" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                        <path d="M0,0 L10,5 L0,10 z" fill="#7fb0ff" />
                    </marker>
                </defs>
                {placed.edges.map((edge) => {
                    const d = edgePath(edge.points.map(local));
                    const on = selection?.kind === "edge" && selection.index === edge.index;
                    const label = edge.labelX !== undefined && edge.labelY !== undefined ? local({ x: edge.labelX, y: edge.labelY }) : null;
                    return (
                        <g key={`${edge.index}-${edge.from}-${edge.to}`}>
                            <path d={d} className={`treeBoardEdge${on ? " isSelected" : ""}`} strokeDasharray={edge.dashed ? "6 5" : undefined}
                                markerEnd={`url(#${on ? "treeBoardArrowOn" : "treeBoardArrow"})`} />
                            <path d={d} className="treeBoardEdgeHit"
                                onPointerDown={(event) => { event.stopPropagation(); root.current?.focus({ preventScroll: true }); setSelection({ kind: "edge", index: edge.index }); }}
                                onDoubleClick={(event) => { event.stopPropagation(); setEditing({ kind: "edge", index: edge.index }); }}>
                                <title>Click to select (Delete removes it) · double click to label it</title>
                            </path>
                            {edge.label && label && !(editing?.kind === "edge" && editing.index === edge.index) && (
                                <g className="treeBoardEdgeLabel" onDoubleClick={(event) => { event.stopPropagation(); setEditing({ kind: "edge", index: edge.index }); }}>
                                    <rect x={label.x - edge.labelWidth / 2} y={label.y - 10} width={edge.labelWidth} height={20} rx={6} />
                                    <text x={label.x} y={label.y + 4} textAnchor="middle">{edge.label}</text>
                                </g>
                            )}
                        </g>
                    );
                })}
                {connect && connectFrom && (() => {
                    const from = local({ x: connectFrom.x + connectFrom.width / 2, y: connectFrom.y });
                    const to = local(connect.to);
                    return <path d={`M${from.x},${from.y} L${to.x},${to.y}`} className="treeBoardEdge isSelected" strokeDasharray="5 4" markerEnd="url(#treeBoardArrowOn)" />;
                })()}
            </svg>

            {placed.nodes.map((node) => {
                const at = local({ x: node.x - node.width / 2, y: node.y - node.height / 2 });
                const on = selection?.kind === "node" && selection.id === node.id;
                const isEditing = editing?.kind === "node" && editing.id === node.id;
                return (
                    <div key={node.id} data-board-node={node.id}
                        className={`treeBoardBox${on ? " isSelected" : ""}${node.emphasis === "key" ? " isKey" : ""}${node.emphasis === "note" ? " isNote" : ""}${isEditing ? " isEditing" : ""}`}
                        style={{ left: at.x, top: at.y, width: node.width, minHeight: node.height, "--box-color": node.paint.main } as CSSProperties}
                        onPointerDown={(event) => startNodeDrag(event, node.id)}
                        onDoubleClick={(event) => { event.stopPropagation(); setSelection({ kind: "node", id: node.id }); setEditing({ kind: "node", id: node.id }); }}
                        title={isEditing ? undefined : "Drag to move · double click to edit · drag the blue dot to another box for an arrow"}>
                        {isEditing ? (
                            <NodeEdit label={node.label} detail={node.detail}
                                onDone={(result) => {
                                    setEditing(null);
                                    refocus();
                                    const isNew = !node.label;
                                    if (!result) {
                                        if (isNew) {
                                            // A new box left empty goes away again.
                                            const base = withPositions(draft);
                                            const positions = { ...base.positions };
                                            delete positions[node.id];
                                            commit({ ...base, nodes: base.nodes.filter((n) => n.id !== node.id), edges: base.edges.filter((e) => e.from !== node.id && e.to !== node.id), positions });
                                            setSelection(null);
                                        }
                                        return;
                                    }
                                    if (result.label !== node.label || result.detail !== node.detail) updateNode(node.id, result);
                                }} />
                        ) : (
                            <>
                                {node.icon && <span className="treeBoardIcon">{node.icon}</span>}
                                <span className="treeBoardText">
                                    <strong>{node.labelLines.join("\n")}</strong>
                                    {node.detailLines.length > 0 && <small>{node.detailLines.join("\n")}</small>}
                                </span>
                                <span className="treeBoardDot" onPointerDown={(event) => startConnect(event, node.id)}
                                    title="Drag to another box for an arrow, or into free space for a new box" />
                            </>
                        )}
                    </div>
                );
            })}

            {selectedNode && !editing && (
                <div className="treeBoardTools" style={{ left: local({ x: selectedNode.x - selectedNode.width / 2, y: 0 }).x, top: local({ x: 0, y: selectedNode.y - selectedNode.height / 2 }).y - 34 }}
                    onPointerDown={(event) => event.stopPropagation()}>
                    {DIAGRAM_COLORS.map((color: DiagramColor) => (
                        <button key={color} type="button" className={`treeBoardSwatch${selectedNode.paint.main === PALETTE[color].main ? " isActive" : ""}`}
                            style={{ background: PALETTE[color].main }} aria-label={`Colour ${color}`} title={color}
                            onClick={() => updateNode(selectedNode.id, { color })} />
                    ))}
                    <button type="button" className={selectedNode.emphasis === "key" ? "isActive" : ""} title="Mark as key point"
                        onClick={() => updateNode(selectedNode.id, { emphasis: selectedNode.emphasis === "key" ? "normal" : "key" })}>
                        <Star size={13} aria-hidden="true" />
                    </button>
                    <button type="button" title="Delete this box (Delete key)" onClick={removeSelection}><Trash2 size={13} aria-hidden="true" /></button>
                </div>
            )}

            {editingEdge && (() => {
                const from = placed.nodes.find((node) => node.id === editingEdge.from);
                const to = placed.nodes.find((node) => node.id === editingEdge.to);
                const mid = editingEdge.labelX !== undefined && editingEdge.labelY !== undefined
                    ? { x: editingEdge.labelX, y: editingEdge.labelY }
                    : from && to ? { x: (from.x + to.x) / 2, y: (from.y + to.y) / 2 } : { x: 0, y: 0 };
                const at = local(mid);
                return (
                    <TextEdit className="treeBoardEdit" style={{ left: at.x - 80, top: at.y - 14 }} value={editingEdge.label ?? ""} placeholder="Label of the arrow"
                        onDone={(text) => {
                            setEditing(null);
                            refocus();
                            if (text === null) return;
                            const label = text.trim() || null;
                            if (label === editingEdge.label) return;
                            const base = withPositions(draft);
                            commit({ ...base, edges: base.edges.map((edge, index) => index === editingEdge.index ? { ...edge, label } : edge) });
                        }} />
                );
            })()}

        </div>
        {draft.takeaway && <div className="treeBoardTakeaway" style={{ maxWidth: width }}><strong>Key insight</strong> {draft.takeaway}</div>}
        </>
    );
}

/** One line of text edited in place: Enter keeps it, Esc goes back, clicking elsewhere keeps it. */
function TextEdit({ value, placeholder, className, style, onDone }: {
    value: string; placeholder: string; className: string; style?: CSSProperties; onDone: (value: string | null) => void;
}) {
    const [text, setText] = useState(value);
    const done = useRef(false);
    const finish = (result: string | null) => {
        if (done.current) return;
        done.current = true;
        onDone(result);
    };
    return (
        <input className={className} style={style} autoFocus value={text} placeholder={placeholder}
            onPointerDown={(event) => event.stopPropagation()}
            onChange={(event) => setText(event.target.value)}
            onKeyDown={(event) => {
                event.stopPropagation();
                if (event.key === "Enter") { event.preventDefault(); finish(text); }
                else if (event.key === "Escape") { event.preventDefault(); finish(null); }
            }}
            onBlur={() => finish(text)} />
    );
}

/** A box's title and details edited in place. Enter keeps them (Shift+Enter: new line in the details). */
function NodeEdit({ label, detail, onDone }: { label: string; detail: string | null; onDone: (value: { label: string; detail: string | null } | null) => void }) {
    const [title, setTitle] = useState(label);
    const [more, setMore] = useState(detail ?? "");
    const done = useRef(false);
    const finish = (keep: boolean) => {
        if (done.current) return;
        done.current = true;
        onDone(keep && title.trim() ? { label: title.trim(), detail: more.trim() || null } : null);
    };
    const keys = (event: ReactKeyboardEvent) => {
        event.stopPropagation();
        if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); finish(true); }
        else if (event.key === "Escape") { event.preventDefault(); finish(false); }
    };
    return (
        <div className="treeBoardNodeEdit" onPointerDown={(event) => event.stopPropagation()}
            onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget as Node | null)) finish(true); }}>
            <input autoFocus value={title} placeholder="Box title" onChange={(event) => setTitle(event.target.value)} onKeyDown={keys} />
            <textarea rows={2} value={more} placeholder="Details (optional)" onChange={(event) => setMore(event.target.value)} onKeyDown={keys} />
        </div>
    );
}
