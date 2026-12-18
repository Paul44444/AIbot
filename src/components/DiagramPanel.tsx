import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { ArrowLeftRight, Check, Download, LayoutGrid, List, Maximize2, Minimize2, PencilLine, Plus, Redo2, Scan, Send, Trash2, Undo2, X } from "lucide-react";
import { DIAGRAM_COLORS, type DiagramColor, type DiagramSpec } from "../types/diagram";
import { FONT, GROUP_PAD, NEUTRAL, PALETTE, edgePath, frozenPositions, placeSpec, type Box, type Placed } from "../utils/diagramLayout";
import "./DiagramEditor.css";

// The shared whiteboard: shows a planned sketch, and lets the user edit it (move boxes,
// connect them, change texts and colours) and hand their version back to the group.

type Point = { x: number; y: number };
type View = { zoom: number; x: number; y: number };
const FIT: View = { zoom: 1, x: 0, y: 0 };

type Selection = { kind: "node"; id: string } | { kind: "edge"; index: number } | { kind: "group"; id: string } | null;

type EditLayer = {
    selection: Selection;
    lockedBox: Box | null;
    connect: { from: Point; to: Point } | null;
    contentRef: React.Ref<SVGGElement>;
    onNodeDown: (id: string, event: React.PointerEvent) => void;
    onHandleDown: (id: string, event: React.PointerEvent) => void;
    onEdgeDown: (index: number, event: React.PointerEvent) => void;
    onGroupDown: (id: string, event: React.PointerEvent) => void;
    onNodeDoubleClick: (id: string) => void;
};

export function DiagramSvg({ spec, svgRef, boardAspect = 16 / 9, view = FIT, edit, placed: given }: {
    spec: DiagramSpec;
    svgRef?: React.Ref<SVGSVGElement>;
    boardAspect?: number;
    view?: View;
    edit?: EditLayer;
    placed?: Placed;
}) {
    const computed = useMemo(() => given ?? placeSpec(spec, boardAspect), [given, spec, boardAspect]);
    const placed = computed;
    const box = edit?.lockedBox ?? placed.box;
    const selection = edit?.selection ?? null;

    return (
        <svg
            ref={svgRef}
            className={`diagramSvg${edit ? " isEditing" : ""}`}
            viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
            xmlns="http://www.w3.org/2000/svg"
            role="img"
            aria-label={spec.title}
            fontFamily={FONT}
        >
            <defs>
                <pattern id="diagramDots" width="18" height="18" patternUnits="userSpaceOnUse">
                    <circle cx="1.5" cy="1.5" r="1.1" fill="#dfe3ea" />
                </pattern>
                <marker id="diagramArrow" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0,0 L10,5 L0,10 z" fill="#7b8496" />
                </marker>
                <marker id="diagramArrowSelected" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                    <path d="M0,0 L10,5 L0,10 z" fill="#3f7be0" />
                </marker>
                <filter id="diagramShadow" x="-10%" y="-10%" width="120%" height="140%">
                    <feDropShadow dx="0" dy="2" stdDeviation="2.5" floodColor="#1d2433" floodOpacity="0.12" />
                </filter>
            </defs>
            <rect className="diagramBackground" x={box.x - box.width} y={box.y - box.height} width={box.width * 3} height={box.height * 3} fill="#fbfbfd" />
            <rect x={box.x - box.width} y={box.y - box.height} width={box.width * 3} height={box.height * 3} fill="url(#diagramDots)" pointerEvents="none" />
            <g ref={edit?.contentRef} transform={`translate(${view.x} ${view.y}) scale(${view.zoom})`}>

            {placed.groups.map((group) => {
                const color = PALETTE[group.color] ?? NEUTRAL;
                const x = group.x - group.width / 2 - GROUP_PAD.side;
                const y = group.y - group.height / 2 - GROUP_PAD.top;
                const selected = selection?.kind === "group" && selection.id === group.id;
                return (
                    <g key={group.id} className="diagramGroup" onPointerDown={edit ? (event) => edit.onGroupDown(group.id, event) : undefined}>
                        <rect x={x} y={y} width={group.width + GROUP_PAD.side * 2} height={group.height + GROUP_PAD.top + GROUP_PAD.side} rx={18}
                            fill={color.soft} fillOpacity={0.75} stroke={color.main} strokeOpacity={selected ? 0.9 : 0.35}
                            strokeWidth={selected ? 2 : 1} strokeDasharray="6 5" />
                        <text x={x + 14} y={y + 20} fill={color.main} fontSize={11.5} fontWeight={750} letterSpacing="0.06em">
                            {group.label.toUpperCase()}
                        </text>
                    </g>
                );
            })}

            {placed.edges.map((edge) => {
                const selected = selection?.kind === "edge" && selection.index === edge.index;
                const d = edgePath(edge.points);
                return (
                    <g key={edge.index} className="diagramEdge">
                        {edit && <path d={d} fill="none" stroke="transparent" strokeWidth={14} onPointerDown={(event) => edit.onEdgeDown(edge.index, event)} />}
                        <path d={d} fill="none" stroke={selected ? "#3f7be0" : "#7b8496"} strokeWidth={selected ? 2.6 : 1.8}
                            strokeDasharray={edge.dashed ? "6 5" : undefined} markerEnd={selected ? "url(#diagramArrowSelected)" : "url(#diagramArrow)"}
                            pointerEvents="none" />
                        {edge.label && edge.labelX !== undefined && edge.labelY !== undefined && (
                            <g onPointerDown={edit ? (event) => edit.onEdgeDown(edge.index, event) : undefined}>
                                <rect x={edge.labelX - edge.labelWidth / 2} y={edge.labelY - 10} width={edge.labelWidth} height={20} rx={10}
                                    fill="#ffffff" stroke={selected ? "#3f7be0" : "#d6dbe4"} />
                                <text x={edge.labelX} y={edge.labelY + 4} textAnchor="middle" fontSize={11} fontWeight={500} fill="#4a5263">
                                    {edge.label}
                                </text>
                            </g>
                        )}
                    </g>
                );
            })}

            {placed.nodes.map((node) => {
                const left = node.x - node.width / 2;
                const top = node.y - node.height / 2;
                const isKey = node.emphasis === "key";
                const isNote = node.emphasis === "note";
                const selected = selection?.kind === "node" && selection.id === node.id;
                const textX = left + (node.icon ? 54 : 18);
                const textBlock = node.labelLines.length * 18 + (node.detailLines.length ? 4 + node.detailLines.length * 15 : 0);
                const textTop = node.y - textBlock / 2;
                return (
                    <g key={node.id} className="diagramNode"
                        onPointerDown={edit ? (event) => edit.onNodeDown(node.id, event) : undefined}
                        onDoubleClick={edit ? (event) => { event.stopPropagation(); edit.onNodeDoubleClick(node.id); } : undefined}>
                        <g filter="url(#diagramShadow)">
                            <rect x={left} y={top} width={node.width} height={node.height} rx={12}
                                fill={isNote ? "#fff8dd" : "#ffffff"}
                                stroke={isKey ? node.paint.main : isNote ? "#e3bd4f" : "#d9dee8"}
                                strokeWidth={isKey ? 2.4 : 1.2}
                                strokeDasharray={isNote ? "5 4" : undefined} />
                        </g>
                        {!isNote && <rect x={left} y={top + 10} width={4} height={node.height - 20} rx={2} fill={node.paint.main} />}
                        {node.icon && (
                            <g>
                                <circle cx={left + 30} cy={node.y} r={16} fill={isNote ? "#fdeeb8" : node.paint.soft} />
                                <text x={left + 30} y={node.y + 6} textAnchor="middle" fontSize={17}>{node.icon}</text>
                            </g>
                        )}
                        {node.labelLines.map((line, index) => (
                            <text key={`l${index}`} x={textX} y={textTop + 14 + index * 18} fontSize={14} fontWeight={650} fill="#1f2633">{line}</text>
                        ))}
                        {node.detailLines.map((line, index) => (
                            <text key={`d${index}`} x={textX} y={textTop + node.labelLines.length * 18 + 16 + index * 15} fontSize={12} fill="#5b6475">{line}</text>
                        ))}
                        {isKey && (
                            <g>
                                <circle cx={left + node.width - 4} cy={top + 4} r={9} fill={node.paint.main} />
                                <text x={left + node.width - 4} y={top + 8} textAnchor="middle" fontSize={11} fill="#fff">★</text>
                            </g>
                        )}
                        {selected && (
                            <rect x={left - 5} y={top - 5} width={node.width + 10} height={node.height + 10} rx={15}
                                fill="none" stroke="#3f7be0" strokeWidth={2} strokeDasharray="5 4" pointerEvents="none" />
                        )}
                        {edit && (
                            // Drag from this dot to another box to draw an arrow (or into free space for a new box).
                            <g className="diagramHandle" onPointerDown={(event) => { event.stopPropagation(); edit.onHandleDown(node.id, event); }}>
                                <circle cx={left + node.width + 1} cy={node.y} r={13} fill="transparent" />
                                <circle cx={left + node.width + 1} cy={node.y} r={7} fill="#3f7be0" stroke="#fff" strokeWidth={2} />
                                <path d={`M${left + node.width - 2},${node.y} h6 M${left + node.width + 1},${node.y - 3} v6`} stroke="#fff" strokeWidth={1.6} />
                            </g>
                        )}
                    </g>
                );
            })}

            {edit?.connect && (
                <path d={`M${edit.connect.from.x},${edit.connect.from.y} L${edit.connect.to.x},${edit.connect.to.y}`}
                    stroke="#3f7be0" strokeWidth={2} strokeDasharray="5 4" markerEnd="url(#diagramArrowSelected)" pointerEvents="none" />
            )}
            </g>
        </svg>
    );
}

export type DiagramState = {
    status: "drawing" | "ready" | "error" | "empty";
    artistName: string;
    artistColor: string;
    request: string;
    spec?: DiagramSpec;
    /** Identifies the sketch in the library, to highlight it there. */
    key?: string;
};

export type SketchEntry = { key: string; spec: DiagramSpec; artistName: string; artistColor: string };
export type SketchLibrary = {
    current: SketchEntry[];
    earlier: { id: string; title: string; sketches: SketchEntry[] }[];
};

async function downloadImage(svg: SVGSVGElement, title: string, format: "jpeg" | "png") {
    // Always export the whole sketch, not the zoomed view, and without the editing aids.
    const copy = svg.cloneNode(true) as SVGSVGElement;
    copy.querySelector(":scope > g[transform]")?.removeAttribute("transform");
    copy.querySelectorAll(".diagramHandle").forEach((handle) => handle.remove());
    const source = new XMLSerializer().serializeToString(copy);
    const image = new Image();
    image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(source)}`;
    await image.decode();
    const box = svg.viewBox.baseVal;
    const canvas = document.createElement("canvas");
    canvas.width = box.width * 2;
    canvas.height = box.height * 2;
    const context = canvas.getContext("2d")!;
    context.scale(2, 2);
    // JPEG has no transparency; start from the whiteboard colour.
    context.fillStyle = "#fbfbfd";
    context.fillRect(0, 0, box.width, box.height);
    context.drawImage(image, 0, 0, box.width, box.height);
    const link = document.createElement("a");
    const extension = format === "jpeg" ? "jpg" : "png";
    link.download = `${title.replace(/[^\p{L}\p{N}]+/gu, "-").replace(/^-|-$/g, "") || "sketch"}.${extension}`;
    link.href = canvas.toDataURL(`image/${format}`, 0.92);
    link.click();
}

function LibraryItem({ entry, active, onOpen }: { entry: SketchEntry; active: boolean; onOpen: (entry: SketchEntry) => void }) {
    return (
        <button
            type="button"
            className={`diagramLibraryItem${active ? " isActive" : ""}`}
            style={{ "--artist-color": entry.artistColor } as CSSProperties}
            onClick={() => onOpen(entry)}
            aria-current={active ? "true" : undefined}
        >
            <strong>{entry.spec.title}</strong>
            <small>{entry.artistName}</small>
        </button>
    );
}

const newId = (prefix: string) => `${prefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 5)}`;

function ColorSwatches({ value, onChange, allowAuto }: { value: DiagramColor | null | undefined; onChange: (color: DiagramColor | null) => void; allowAuto?: boolean }) {
    return (
        <div className="diagramSwatches" role="radiogroup" aria-label="Colour">
            {allowAuto && (
                <button type="button" className={`diagramSwatch isAuto${!value ? " isActive" : ""}`} onClick={() => onChange(null)}
                    aria-pressed={!value} title="Colour of its group">A</button>
            )}
            {DIAGRAM_COLORS.map((color) => (
                <button key={color} type="button" className={`diagramSwatch${value === color ? " isActive" : ""}`}
                    style={{ background: PALETTE[color].main }} onClick={() => onChange(color)} aria-pressed={value === color} title={color} />
            ))}
        </div>
    );
}

/** The shared whiteboard: shows a sketch while it is drawn and when it is ready, plus all saved sketches. */
export default function DiagramPanel({ diagram, library, onOpen, onClose, onSave, onShare, shareTarget, embedded = false }: {
    diagram: DiagramState;
    library?: SketchLibrary;
    onOpen?: (entry: SketchEntry) => void;
    onClose?: () => void;
    /**
     * A board inside the conversation tree, shared with the characters: always editable,
     * changes are kept as they happen, and a character's new version arrives in place.
     */
    embedded?: boolean;
    /** Keeps the user's edited version of the sketch. */
    onSave?: (spec: DiagramSpec) => void;
    /** Hands the (edited) sketch to the group, with what the user wants changed. */
    /** changed: the user changed it just now (not yet saved). */
    onShare?: (spec: DiagramSpec, note: string, changed: boolean) => void;
    /** Who gets the sketch when shared. */
    shareTarget?: string;
}) {
    const sketchCount = library ? library.current.length + library.earlier.reduce((sum, group) => sum + group.sketches.length, 0) : 0;
    const [showLibrary, setShowLibrary] = useState(() => !embedded && sketchCount > 0 && window.innerWidth >= 1000);
    const svgRef = useRef<SVGSVGElement>(null);
    const contentRef = useRef<SVGGElement>(null);
    const boardRef = useRef<HTMLDivElement>(null);
    const [boardAspect, setBoardAspect] = useState(16 / 9);
    const [maximized, setMaximized] = useState(false);
    const [view, setView] = useState<View>(FIT);
    const pan = useRef<{ x: number; y: number; view: View } | null>(null);

    // ---- Editing -----------------------------------------------------------
    const [draft, setDraft] = useState<DiagramSpec | null>(null);
    const draftRef = useRef<DiagramSpec | null>(null);
    draftRef.current = draft;
    const history = useRef<{ past: DiagramSpec[]; future: DiagramSpec[]; lastKey: string | null }>({ past: [], future: [], lastKey: null });
    const [historySize, setHistorySize] = useState({ past: 0, future: 0 });
    const [dirty, setDirty] = useState(false);
    const [selection, setSelection] = useState<Selection>(null);
    const [lockedBox, setLockedBox] = useState<Box | null>(null);
    const [connect, setConnect] = useState<{ from: Point; to: Point } | null>(null);
    const [sharing, setSharing] = useState(false);
    const [note, setNote] = useState("");
    const labelInputRef = useRef<HTMLInputElement>(null);
    const editing = draft !== null;
    const shown = draft ?? diagram.spec;
    const placed = useMemo(() => (shown ? placeSpec(shown, boardAspect) : null), [shown, boardAspect]);
    const placedRef = useRef(placed);
    placedRef.current = placed;

    /** Applies a change to the draft; changes with the same key (typing in one field) undo together. */
    const change = useCallback((update: (spec: DiagramSpec) => DiagramSpec, mergeKey: string | null = null) => {
        const current = draftRef.current;
        if (!current) return;
        const next = update(current);
        if (next === current) return;
        const h = history.current;
        if (!mergeKey || mergeKey !== h.lastKey) {
            h.past.push(current);
            if (h.past.length > 80) h.past.shift();
        }
        h.future = [];
        h.lastKey = mergeKey;
        setHistorySize({ past: h.past.length, future: 0 });
        draftRef.current = next;
        setDraft(next);
        setDirty(true);
    }, []);

    const undo = useCallback(() => {
        const h = history.current;
        const previous = h.past.pop();
        if (!previous || !draftRef.current) return;
        h.future.push(draftRef.current);
        h.lastKey = null;
        setHistorySize({ past: h.past.length, future: h.future.length });
        setDraft(previous);
        setDirty(true);
    }, []);

    const redo = useCallback(() => {
        const h = history.current;
        const next = h.future.pop();
        if (!next || !draftRef.current) return;
        h.past.push(draftRef.current);
        h.lastKey = null;
        setHistorySize({ past: h.past.length, future: h.future.length });
        setDraft(next);
        setDirty(true);
    }, []);

    const startEditing = () => {
        if (!diagram.spec || !placed) return;
        // Keeps the sketch exactly as it looks now; from here on boxes stay where the user puts them.
        const start = { ...diagram.spec, positions: frozenPositions(placed) };
        history.current = { past: [], future: [], lastKey: null };
        setHistorySize({ past: 0, future: 0 });
        setDraft(start);
        setDirty(false);
        setSelection(null);
        setView(FIT);
    };

    /** Leaves editing, keeping the changes. */
    const finishEditing = useCallback(() => {
        const current = draftRef.current;
        if (current && dirty) onSave?.(current);
        setDraft(null);
        setSelection(null);
        setDirty(false);
        setSharing(false);
    }, [dirty, onSave]);

    // On the shared board: editing all the time, each change kept a moment later.
    const savedSpec = useRef<DiagramSpec | undefined>(undefined);
    useEffect(() => {
        if (!embedded || !diagram.spec) return;
        if (diagram.spec === savedSpec.current) return;
        const next = diagram.spec.positions ? diagram.spec : { ...diagram.spec, positions: frozenPositions(placeSpec(diagram.spec, boardAspect)) };
        if (draftRef.current) {
            // Someone else's new version: one undo step brings the previous one back.
            const h = history.current;
            h.past.push(draftRef.current);
            h.future = [];
            h.lastKey = null;
            setHistorySize({ past: h.past.length, future: 0 });
        } else {
            history.current = { past: [], future: [], lastKey: null };
        }
        savedSpec.current = diagram.spec;
        draftRef.current = next;
        setDraft(next);
        setDirty(false);
        setSelection(null);
        // eslint-disable-next-line react-hooks/exhaustive-deps -- a new version from outside
    }, [embedded, diagram.spec]);
    useEffect(() => {
        if (!embedded || !dirty || !draft) return;
        const timer = window.setTimeout(() => {
            savedSpec.current = draft;
            setDirty(false);
            onSave?.(draft);
        }, 700);
        return () => window.clearTimeout(timer);
    }, [embedded, dirty, draft, onSave]);
    // Several boards can be on the page: keys act on the one last clicked.
    const sectionRef = useRef<HTMLElement>(null);
    const [active, setActive] = useState(!embedded);
    useEffect(() => {
        if (!embedded) return;
        const down = (event: PointerEvent) => setActive(Boolean(sectionRef.current?.contains(event.target as Node)));
        window.addEventListener("pointerdown", down, true);
        return () => window.removeEventListener("pointerdown", down, true);
    }, [embedded]);

    // A different sketch replaces the one being edited (after keeping the edits).
    const shownKey = diagram.key;
    const editedKey = useRef<string | undefined>(undefined);
    useEffect(() => {
        // The shared board keeps its draft; new versions come in through the effect above.
        if (embedded) return;
        if (draftRef.current && editedKey.current !== shownKey) finishEditing();
        editedKey.current = shownKey;
        // eslint-disable-next-line react-hooks/exhaustive-deps -- only when another sketch is shown
    }, [shownKey]);

    // A new sketch starts fitted to the board.
    useEffect(() => setView(FIT), [diagram.spec]);

    /** Pointer position in the sketch's own coordinates. */
    const toSketch = (event: { clientX: number; clientY: number }): Point => {
        const matrix = contentRef.current?.getScreenCTM();
        if (!matrix) return { x: 0, y: 0 };
        const point = new DOMPoint(event.clientX, event.clientY).matrixTransform(matrix.inverse());
        return { x: point.x, y: point.y };
    };

    /** Follows the pointer until it is released. */
    const follow = (onMove: (event: PointerEvent) => void, onUp: (event: PointerEvent) => void) => {
        const move = (event: PointerEvent) => onMove(event);
        const up = (event: PointerEvent) => {
            window.removeEventListener("pointermove", move);
            window.removeEventListener("pointerup", up);
            window.removeEventListener("pointercancel", up);
            onUp(event);
        };
        window.addEventListener("pointermove", move);
        window.addEventListener("pointerup", up);
        window.addEventListener("pointercancel", up);
    };

    const moveNodes = (ids: string[], event: React.PointerEvent, mergeKey: string) => {
        const current = draftRef.current;
        if (!current?.positions || !placed) return;
        const start = toSketch(event);
        const origins = new Map(ids.map((id) => [id, current.positions![id]]).filter(([, p]) => p) as [string, Point][]);
        let moved = false;
        setLockedBox(placed.box);
        follow((move) => {
            const p = toSketch(move);
            const dx = p.x - start.x;
            const dy = p.y - start.y;
            if (!moved && Math.hypot(dx, dy) < 3) return;
            moved = true;
            change((spec) => {
                const positions = { ...spec.positions };
                for (const [id, origin] of origins) positions[id] = { x: Math.round(origin.x + dx), y: Math.round(origin.y + dy) };
                return { ...spec, positions };
            }, mergeKey);
        }, () => {
            setLockedBox(null);
            history.current.lastKey = null;
        });
    };

    const nodeAt = (p: Point) => placedRef.current?.nodes.find((node) =>
        Math.abs(p.x - node.x) <= node.width / 2 + 4 && Math.abs(p.y - node.y) <= node.height / 2 + 4);

    const addNode = (at: Point, extra: Partial<DiagramSpec["nodes"][number]> = {}, mergeKey?: string) => {
        const id = newId("n");
        change((spec) => ({
            ...spec,
            nodes: [...spec.nodes, { id, label: "New box", detail: null, icon: null, group: null, emphasis: "normal", ...extra }],
            positions: { ...spec.positions, [id]: { x: Math.round(at.x), y: Math.round(at.y) } },
        }), mergeKey);
        setSelection({ kind: "node", id });
        requestAnimationFrame(() => { labelInputRef.current?.focus(); labelInputRef.current?.select(); });
        return id;
    };

    const editLayer: EditLayer | undefined = editing ? {
        selection,
        lockedBox,
        connect,
        contentRef,
        onNodeDown: (id, event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            setSelection({ kind: "node", id });
            moveNodes([id], event, `move:${id}:${Date.now()}`);
        },
        onGroupDown: (id, event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            setSelection({ kind: "group", id });
            const members = draftRef.current?.nodes.filter((node) => node.group === id).map((node) => node.id) ?? [];
            moveNodes(members, event, `group:${id}:${Date.now()}`);
        },
        onEdgeDown: (index, event) => {
            if (event.button !== 0) return;
            event.stopPropagation();
            setSelection({ kind: "edge", index });
        },
        onHandleDown: (id, event) => {
            if (event.button !== 0) return;
            const node = placed?.nodes.find((candidate) => candidate.id === id);
            if (!node) return;
            const from = { x: node.x + node.width / 2, y: node.y };
            setLockedBox(placed!.box);
            setConnect({ from, to: from });
            follow((move) => setConnect({ from, to: toSketch(move) }), (up) => {
                setConnect(null);
                setLockedBox(null);
                const p = toSketch(up);
                if (Math.hypot(p.x - from.x, p.y - from.y) < 12) return;
                const target = nodeAt(p);
                if (target && target.id === id) return;
                if (target) {
                    const exists = draftRef.current?.edges.some((edge) => edge.from === id && edge.to === target.id);
                    if (exists) return;
                    change((spec) => ({ ...spec, edges: [...spec.edges, { from: id, to: target.id, label: null, dashed: false }] }));
                    setSelection({ kind: "edge", index: draftRef.current!.edges.length - 1 });
                    return;
                }
                // Into free space: a new box there, connected.
                const source = draftRef.current?.nodes.find((candidate) => candidate.id === id);
                // One undo step for the box and its arrow.
                const key = `branch:${id}:${Date.now()}`;
                const created = addNode(p, { group: source?.group ?? null }, key);
                change((spec) => ({ ...spec, edges: [...spec.edges, { from: id, to: created, label: null, dashed: false }] }), key);
                history.current.lastKey = null;
            });
        },
        onNodeDoubleClick: (id) => {
            setSelection({ kind: "node", id });
            requestAnimationFrame(() => { labelInputRef.current?.focus(); labelInputRef.current?.select(); });
        },
    } : undefined;

    const deleteSelection = useCallback(() => {
        if (!selection) return;
        if (selection.kind === "node") {
            change((spec) => {
                const positions = { ...spec.positions };
                delete positions[selection.id];
                return {
                    ...spec,
                    nodes: spec.nodes.filter((node) => node.id !== selection.id),
                    edges: spec.edges.filter((edge) => edge.from !== selection.id && edge.to !== selection.id),
                    positions,
                };
            });
        } else if (selection.kind === "edge") {
            change((spec) => ({ ...spec, edges: spec.edges.filter((_, index) => index !== selection.index) }));
        } else {
            change((spec) => ({
                ...spec,
                groups: spec.groups.filter((group) => group.id !== selection.id),
                nodes: spec.nodes.map((node) => node.group === selection.id ? { ...node, group: null } : node),
            }));
        }
        setSelection(null);
    }, [selection, change]);

    // Keyboard while editing: Delete removes, Ctrl+Z / Ctrl+Y undo and redo, Escape deselects.
    useEffect(() => {
        if (!editing || !active) return;
        const onKey = (event: KeyboardEvent) => {
            const typing = event.target instanceof HTMLElement && event.target.closest("input, textarea, select");
            if (typing) return;
            const mod = event.ctrlKey || event.metaKey;
            if (mod && event.key.toLowerCase() === "z") {
                event.preventDefault();
                if (event.shiftKey) redo();
                else undo();
            } else if (mod && event.key.toLowerCase() === "y") {
                event.preventDefault();
                redo();
            } else if (event.key === "Delete" || event.key === "Backspace") {
                if (!selection) return;
                event.preventDefault();
                deleteSelection();
            } else if (event.key === "Escape" && selection) {
                event.stopPropagation();
                setSelection(null);
            }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [editing, active, selection, undo, redo, deleteSelection]);

    const share = () => {
        const spec = draftRef.current ?? diagram.spec;
        if (!spec || !onShare) return;
        const changed = !!draftRef.current && dirty;
        if (draftRef.current) {
            setDraft(null);
            setSelection(null);
            setDirty(false);
        }
        onShare(spec, note.trim(), changed);
        setSharing(false);
        setNote("");
    };

    /** Zooms around a point given in board-relative fractions (0–1). */
    const zoomAt = (factor: number, fx = 0.5, fy = 0.5) => {
        const box = svgRef.current?.viewBox.baseVal;
        if (!box) return;
        setView((current) => {
            const zoom = Math.min(6, Math.max(1, current.zoom * factor));
            const px = box.x + fx * box.width;
            const py = box.y + fy * box.height;
            if (zoom === 1) return FIT;
            return { zoom, x: px - ((px - current.x) / current.zoom) * zoom, y: py - ((py - current.y) / current.zoom) * zoom };
        });
    };
    const style = { "--artist-color": diagram.artistColor } as CSSProperties;

    useEffect(() => {
        const board = boardRef.current;
        if (!board) return;
        const observer = new ResizeObserver(([entry]) => {
            const { width, height } = entry.contentRect;
            // Round so tiny resizes do not lay the diagram out again.
            if (width && height) setBoardAspect(Math.round((width / height) * 4) / 4);
        });
        observer.observe(board);
        return () => observer.disconnect();
    }, []);

    // Ctrl + wheel zooms the board, not the whole page.
    useEffect(() => {
        const board = boardRef.current;
        if (!board || !embedded) return;
        const wheel = (event: WheelEvent) => { if (event.ctrlKey) event.preventDefault(); };
        board.addEventListener("wheel", wheel, { passive: false });
        return () => board.removeEventListener("wheel", wheel);
    }, [embedded]);

    const selectedNode = selection?.kind === "node" ? draft?.nodes.find((node) => node.id === selection.id) : undefined;
    const selectedEdge = selection?.kind === "edge" ? draft?.edges[selection.index] : undefined;
    const selectedGroup = selection?.kind === "group" ? draft?.groups.find((group) => group.id === selection.id) : undefined;
    const updateNode = (id: string, patch: Partial<DiagramSpec["nodes"][number]>, mergeKey: string | null = null) =>
        change((spec) => ({ ...spec, nodes: spec.nodes.map((node) => node.id === id ? { ...node, ...patch } : node) }), mergeKey);
    const updateEdge = (index: number, patch: Partial<DiagramSpec["edges"][number]>, mergeKey: string | null = null) =>
        change((spec) => ({ ...spec, edges: spec.edges.map((edge, i) => i === index ? { ...edge, ...patch } : edge) }), mergeKey);
    const updateGroup = (id: string, patch: Partial<DiagramSpec["groups"][number]>, mergeKey: string | null = null) =>
        change((spec) => ({ ...spec, groups: spec.groups.map((group) => group.id === id ? { ...group, ...patch } : group) }), mergeKey);
    const newGroupFor = (nodeId: string) => {
        const id = newId("g");
        change((spec) => {
            const used = new Set(spec.groups.map((group) => group.color));
            const color = DIAGRAM_COLORS.find((candidate) => !used.has(candidate)) ?? "gray";
            return {
                ...spec,
                groups: [...spec.groups, { id, label: "New group", color }],
                nodes: spec.nodes.map((node) => node.id === nodeId ? { ...node, group: id } : node),
            };
        });
        setSelection({ kind: "group", id });
    };

    const centre = (): Point => {
        const box = placed?.box ?? { x: 0, y: 0, width: 400, height: 300 };
        const taken = (p: Point) => placed?.nodes.some((node) => Math.abs(node.x - p.x) < node.width && Math.abs(node.y - p.y) < node.height);
        let p = { x: box.x + box.width / 2, y: box.y + box.height / 2 };
        for (let i = 0; i < 12 && taken(p); i++) p = { x: p.x + 30, y: p.y + 70 };
        return p;
    };

    const sketchOwner = diagram.artistName === "You" ? "Your sketch" : `${diagram.artistName}'s sketch`;

    return (
        <section ref={sectionRef} className={`diagramPanel${embedded ? " isEmbedded" : ""}${maximized ? " isMaximized" : ""}${editing ? " isEditing" : ""}`} style={style} aria-label={sketchOwner}>
            <header className="diagramHeader">
                <div>
                    <small><PencilLine size={13} aria-hidden="true" /> {embedded ? `Shared whiteboard · ${diagram.artistName === "You" ? "by you" : `started by ${diagram.artistName}`}` : editing ? "Your version" : sketchOwner}</small>
                    <h2>{shown?.title ?? (diagram.status === "error" ? "Could not draw this" : diagram.status === "empty" ? "Whiteboard" : "Sketching…")}</h2>
                    {shown?.subtitle && <p>{shown.subtitle}</p>}
                </div>
                <div className="diagramActions">
                    {!editing && library && (
                        <button
                            type="button"
                            onClick={() => setShowLibrary((value) => !value)}
                            title="Earlier sketches"
                            aria-label="Show earlier sketches"
                            aria-pressed={showLibrary}
                            className={showLibrary ? "isOn" : undefined}
                        >
                            <List size={17} />
                        </button>
                    )}
                    {diagram.spec && !editing && onSave && (
                        <button type="button" className="diagramDownload diagramEditButton" onClick={startEditing} title="Move boxes, connect them, change texts and colours">
                            <PencilLine size={15} aria-hidden="true" /> Edit
                        </button>
                    )}
                    {shown && onShare && !embedded && (
                        <button type="button" className="diagramDownload diagramShareButton" onClick={() => setSharing((value) => !value)}
                            aria-expanded={sharing} title={`Give this version to ${shareTarget ?? "the group"}`}>
                            <Send size={15} aria-hidden="true" /> To {shareTarget ?? "the group"}
                        </button>
                    )}
                    {editing && !embedded && (
                        <button type="button" className="diagramDownload diagramDoneButton" onClick={finishEditing} title="Keep the changes">
                            <Check size={15} aria-hidden="true" /> Done
                        </button>
                    )}
                    {shown && (!editing || embedded) && (["jpeg", "png"] as const).map((format) => (
                        <button
                            key={format}
                            type="button"
                            className="diagramDownload"
                            onClick={() => svgRef.current && void downloadImage(svgRef.current, shown.title, format)}
                            title={`Download as ${format === "jpeg" ? "JPG" : "PNG"}`}
                        >
                            <Download size={15} aria-hidden="true" /> {format === "jpeg" ? "JPG" : "PNG"}
                        </button>
                    ))}
                    {!embedded && <button
                        type="button"
                        className="diagramMaximize"
                        onClick={() => setMaximized((value) => !value)}
                        title={maximized ? "Smaller" : "Larger"}
                        aria-label={maximized ? "Make sketch smaller" : "Make sketch larger"}
                        aria-pressed={maximized}
                    >
                        {maximized ? <Minimize2 size={16} /> : <Maximize2 size={16} />}
                    </button>}
                    {onClose && <button type="button" onClick={() => { if (editing) finishEditing(); onClose(); }} title="Close" aria-label="Close sketch">
                        <X size={18} />
                    </button>}
                </div>
            </header>
            {sharing && (
                <form className="diagramShare" onSubmit={(event) => { event.preventDefault(); share(); }}>
                    <textarea
                        autoFocus
                        value={note}
                        onChange={(event) => setNote(event.target.value)}
                        onKeyDown={(event) => { if (event.key === "Enter" && !event.shiftKey) { event.preventDefault(); share(); } }}
                        placeholder={`What should ${shareTarget ?? "the group"} change or add? (optional, e.g. "This is how I imagine it. Now add the timeline.")`}
                        rows={2}
                    />
                    <button type="submit"><Send size={15} aria-hidden="true" /> Send</button>
                </form>
            )}
            {editing && (
                <div className="diagramToolbar" role="toolbar" aria-label="Edit the sketch">
                    <button type="button" onClick={() => addNode(centre())}><Plus size={15} aria-hidden="true" /> Box</button>
                    <button type="button" onClick={undo} disabled={!historySize.past} title="Undo (Ctrl+Z)" aria-label="Undo"><Undo2 size={15} /></button>
                    <button type="button" onClick={redo} disabled={!historySize.future} title="Redo (Ctrl+Y)" aria-label="Redo"><Redo2 size={15} /></button>
                    <button type="button" title="Arrange all boxes automatically again"
                        onClick={() => change((spec) => {
                            const { positions: _drop, ...rest } = spec;
                            void _drop;
                            return { ...rest, positions: frozenPositions(placeSpec(rest, boardAspect)) };
                        })}>
                        <LayoutGrid size={15} aria-hidden="true" /> Tidy up
                    </button>
                    {embedded && dirty && <span className="diagramSaving">saving…</span>}
                    <span className="diagramHint">Drag boxes to move them · drag the blue dot to another box for an arrow · double-click free space for a new box</span>
                </div>
            )}
            <div className="diagramBody">
            {showLibrary && !editing && library && onOpen && (
                <aside className="diagramLibrary" aria-label="Sketches">
                    <h3>This conversation</h3>
                    {library.current.length === 0 && <p>No sketches yet.</p>}
                    {library.current.slice().reverse().map((entry) => (
                        <LibraryItem key={entry.key} entry={entry} active={entry.key === diagram.key} onOpen={onOpen} />
                    ))}
                    {library.earlier.length > 0 && <h3>Earlier conversations</h3>}
                    {library.earlier.map((group) => (
                        <div key={group.id} className="diagramLibraryGroup">
                            <small>{group.title}</small>
                            {group.sketches.slice().reverse().map((entry) => (
                                <LibraryItem key={entry.key} entry={entry} active={entry.key === diagram.key} onOpen={onOpen} />
                            ))}
                        </div>
                    ))}
                </aside>
            )}
            <div
                className={`diagramBoard${view.zoom > 1 ? " isZoomed" : ""}${editing ? " isEditing" : ""}`}
                ref={boardRef}
                onWheel={(event) => {
                    // On the board in the conversation the wheel scrolls the conversation; Ctrl + wheel zooms.
                    if (embedded && !event.ctrlKey) return;
                    const rect = event.currentTarget.getBoundingClientRect();
                    zoomAt(event.deltaY < 0 ? 1.15 : 1 / 1.15, (event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
                }}
                onPointerDown={(event) => {
                    if (editing && !(event.target as Element).closest(".diagramInspector, .diagramZoom")) setSelection(null);
                    if (view.zoom === 1 || (event.target as Element).closest(".diagramInspector")) return;
                    event.currentTarget.setPointerCapture(event.pointerId);
                    pan.current = { x: event.clientX, y: event.clientY, view };
                }}
                onPointerMove={(event) => {
                    const start = pan.current;
                    const box = svgRef.current?.viewBox.baseVal;
                    if (!start || !box) return;
                    const rect = event.currentTarget.getBoundingClientRect();
                    const unitsPerPixel = Math.max(box.width / rect.width, box.height / rect.height);
                    setView({ ...start.view, x: start.view.x + (event.clientX - start.x) * unitsPerPixel, y: start.view.y + (event.clientY - start.y) * unitsPerPixel });
                }}
                onPointerUp={() => { pan.current = null; }}
                onDoubleClick={(event) => {
                    if ((event.target as Element).closest(".diagramInspector, .diagramZoom")) return;
                    if (editing) {
                        addNode(toSketch(event));
                        return;
                    }
                    const rect = event.currentTarget.getBoundingClientRect();
                    zoomAt(2, (event.clientX - rect.left) / rect.width, (event.clientY - rect.top) / rect.height);
                }}
            >
                {diagram.status === "drawing" && (
                    <div className="diagramDrawing" role="status">
                        <PencilLine size={30} className="diagramPencil" aria-hidden="true" />
                        <span>{diagram.artistName} is sketching</span>
                        <small>{diagram.request}</small>
                    </div>
                )}
                {diagram.status === "empty" && (
                    <div className="diagramDrawing" role="status">
                        <PencilLine size={30} aria-hidden="true" />
                        <span>No sketches yet</span>
                        <small>Ask Jenny, Jinx or Smyth to sketch something, for example an overview of a topic.</small>
                    </div>
                )}
                {diagram.status === "error" && (
                    <div className="diagramDrawing" role="status"><span>The sketch did not work this time. Ask again in a moment.</span></div>
                )}
                {shown && placed && diagram.status !== "drawing" && (
                    <DiagramSvg spec={shown} placed={placed} svgRef={svgRef} boardAspect={boardAspect} view={view} edit={editLayer} />
                )}
                {shown && (
                    <div className="diagramZoom" aria-label="Zoom">
                        <button type="button" onClick={() => zoomAt(1.4)} aria-label="Zoom in" title="Zoom in">+</button>
                        <button type="button" onClick={() => zoomAt(1 / 1.4)} aria-label="Zoom out" title="Zoom out">−</button>
                        <button type="button" onClick={() => setView(FIT)} aria-label="Fit to board" title="Fit to board"><Scan size={15} /></button>
                    </div>
                )}
                {editing && draft && (!embedded || selection) && (
                    <aside className="diagramInspector" aria-label="Selected item" onPointerDown={(event) => event.stopPropagation()}>
                        {selectedNode && (
                            <>
                                <h4>Box</h4>
                                <label>Text<input ref={labelInputRef} value={selectedNode.label}
                                    onChange={(event) => updateNode(selectedNode.id, { label: event.target.value }, `label:${selectedNode.id}`)} /></label>
                                <label>Detail<textarea rows={2} value={selectedNode.detail ?? ""}
                                    onChange={(event) => updateNode(selectedNode.id, { detail: event.target.value || null }, `detail:${selectedNode.id}`)} /></label>
                                <label>Icon <small>(an emoji)</small><input value={selectedNode.icon ?? ""} placeholder="e.g. 🎯"
                                    onChange={(event) => updateNode(selectedNode.id, { icon: event.target.value.trim() || null }, `icon:${selectedNode.id}`)} /></label>
                                <span className="diagramFieldLabel">Colour</span>
                                <ColorSwatches allowAuto value={selectedNode.color} onChange={(color) => updateNode(selectedNode.id, { color })} />
                                <label>Group<select value={selectedNode.group ?? ""}
                                    onChange={(event) => event.target.value === "__new"
                                        ? newGroupFor(selectedNode.id)
                                        : updateNode(selectedNode.id, { group: event.target.value || null })}>
                                    <option value="">None</option>
                                    {draft.groups.map((group) => <option key={group.id} value={group.id}>{group.label}</option>)}
                                    <option value="__new">+ New group…</option>
                                </select></label>
                                <span className="diagramFieldLabel">Style</span>
                                <div className="diagramSegments">
                                    {(["normal", "key", "note"] as const).map((emphasis) => (
                                        <button key={emphasis} type="button" className={selectedNode.emphasis === emphasis ? "isActive" : ""}
                                            onClick={() => updateNode(selectedNode.id, { emphasis })}>
                                            {emphasis === "normal" ? "Normal" : emphasis === "key" ? "★ Key" : "Note"}
                                        </button>
                                    ))}
                                </div>
                                <button type="button" className="diagramDelete" onClick={deleteSelection}><Trash2 size={14} aria-hidden="true" /> Delete box</button>
                            </>
                        )}
                        {selectedEdge && selection?.kind === "edge" && (
                            <>
                                <h4>Arrow</h4>
                                <label>Label<input autoFocus value={selectedEdge.label ?? ""} placeholder="e.g. leads to"
                                    onChange={(event) => updateEdge(selection.index, { label: event.target.value || null }, `edge:${selection.index}`)} /></label>
                                <label className="diagramCheck"><input type="checkbox" checked={selectedEdge.dashed}
                                    onChange={(event) => updateEdge(selection.index, { dashed: event.target.checked })} /> Dashed (weak or indirect link)</label>
                                <button type="button" onClick={() => updateEdge(selection.index, { from: selectedEdge.to, to: selectedEdge.from })}>
                                    <ArrowLeftRight size={14} aria-hidden="true" /> Reverse direction
                                </button>
                                <button type="button" className="diagramDelete" onClick={deleteSelection}><Trash2 size={14} aria-hidden="true" /> Delete arrow</button>
                            </>
                        )}
                        {selectedGroup && (
                            <>
                                <h4>Group</h4>
                                <label>Name<input autoFocus value={selectedGroup.label}
                                    onChange={(event) => updateGroup(selectedGroup.id, { label: event.target.value }, `group:${selectedGroup.id}`)} /></label>
                                <span className="diagramFieldLabel">Colour</span>
                                <ColorSwatches value={selectedGroup.color} onChange={(color) => color && updateGroup(selectedGroup.id, { color })} />
                                <button type="button" className="diagramDelete" onClick={deleteSelection}><Trash2 size={14} aria-hidden="true" /> Remove group (keeps the boxes)</button>
                            </>
                        )}
                        {!selection && (
                            <>
                                <h4>Sketch</h4>
                                <label>Title<input value={draft.title}
                                    onChange={(event) => change((spec) => ({ ...spec, title: event.target.value }), "title")} /></label>
                                <label>Subtitle<input value={draft.subtitle ?? ""}
                                    onChange={(event) => change((spec) => ({ ...spec, subtitle: event.target.value || null }), "subtitle")} /></label>
                                <label>Key insight<textarea rows={3} value={draft.takeaway ?? ""}
                                    onChange={(event) => change((spec) => ({ ...spec, takeaway: event.target.value || null }), "takeaway")} /></label>
                                <p className="diagramInspectorHint">Click a box, arrow or group to change it.</p>
                            </>
                        )}
                    </aside>
                )}
            </div>
            </div>
            {shown?.takeaway && (
                <footer className="diagramTakeaway"><strong>Key insight</strong> {shown.takeaway}</footer>
            )}
        </section>
    );
}
