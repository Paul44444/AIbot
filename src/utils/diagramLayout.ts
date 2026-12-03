import dagre from "@dagrejs/dagre";
import type { DiagramColor, DiagramSpec } from "../types/diagram";

// Where everything in a sketch goes. Planned sketches are laid out automatically (dagre);
// once the user moves boxes by hand, the sketch keeps their positions (spec.positions).

export const PALETTE: Record<DiagramColor, { main: string; soft: string }> = {
    blue: { main: "#3f7be0", soft: "#e8f0fd" },
    green: { main: "#2f9e6a", soft: "#e5f5ec" },
    orange: { main: "#e48a2c", soft: "#fdf0e2" },
    purple: { main: "#7d5ce0", soft: "#efeafd" },
    pink: { main: "#d9558f", soft: "#fce9f1" },
    teal: { main: "#22a3a0", soft: "#e2f5f4" },
    red: { main: "#d9473f", soft: "#fce8e6" },
    gray: { main: "#6f7889", soft: "#eef0f4" },
};
export const NEUTRAL = PALETTE.gray;
export const FONT = "system-ui, -apple-system, 'Segoe UI', sans-serif";
const LABEL_FONT = `650 14px ${FONT}`;
const DETAIL_FONT = `400 12px ${FONT}`;
const EDGE_FONT = `500 11px ${FONT}`;
const TEXT_WIDTH = 168;
/** Space around a group's members: sides, and the top, where the group's label sits. */
export const GROUP_PAD = { side: 10, top: 26 };

let measureContext: CanvasRenderingContext2D | null = null;
function textWidth(text: string, font: string) {
    measureContext ??= document.createElement("canvas").getContext("2d")!;
    measureContext.font = font;
    return measureContext.measureText(text).width;
}

function wrap(text: string, font: string, maxWidth: number) {
    const lines: string[] = [];
    let line = "";
    for (const word of text.split(/\s+/).filter(Boolean)) {
        const next = line ? `${line} ${word}` : word;
        if (line && textWidth(next, font) > maxWidth) {
            lines.push(line);
            line = word;
        } else {
            line = next;
        }
    }
    if (line) lines.push(line);
    return lines;
}

type Point = { x: number; y: number };
export type PlacedNode = DiagramSpec["nodes"][number] & {
    x: number; y: number; width: number; height: number;
    labelLines: string[]; detailLines: string[];
    /** The colours it is drawn in (its own colour or its group's). */
    paint: { main: string; soft: string };
};
export type PlacedGroup = DiagramSpec["groups"][number] & { x: number; y: number; width: number; height: number };
export type PlacedEdge = DiagramSpec["edges"][number] & {
    /** Position in spec.edges. */
    index: number;
    points: Point[];
    labelX?: number; labelY?: number; labelWidth: number;
};
export type Box = { x: number; y: number; width: number; height: number };
export type Placed = { nodes: PlacedNode[]; groups: PlacedGroup[]; edges: PlacedEdge[]; box: Box };

function uniqueNodes(spec: DiagramSpec) {
    return spec.nodes.filter((node, index, all) => all.findIndex((n) => n.id === node.id) === index);
}

function measure(node: DiagramSpec["nodes"][number]) {
    const labelLines = wrap(node.label || " ", LABEL_FONT, TEXT_WIDTH);
    const detailLines = node.detail ? wrap(node.detail, DETAIL_FONT, TEXT_WIDTH) : [];
    const widest = Math.max(...labelLines.map((l) => textWidth(l, LABEL_FONT)), ...detailLines.map((l) => textWidth(l, DETAIL_FONT)), 60);
    const width = Math.round(widest + (node.icon ? 66 : 32));
    const height = Math.max(54, 24 + labelLines.length * 18 + (detailLines.length ? 4 + detailLines.length * 15 : 0));
    return { width, height, labelLines, detailLines };
}

function nodeColor(spec: DiagramSpec, node: DiagramSpec["nodes"][number]) {
    if (node.color && PALETTE[node.color]) return PALETTE[node.color];
    const group = node.group ? spec.groups.find((candidate) => candidate.id === node.group) : undefined;
    return (group && PALETTE[group.color]) || NEUTRAL;
}

/** Too many arrows turn a sketch into spaghetti; keep the meaningful ones. */
function readableEdges(spec: DiagramSpec, nodeIds: Set<string>, all: boolean) {
    const valid = spec.edges.map((edge, index) => ({ edge, index }))
        .filter(({ edge }) => nodeIds.has(edge.from) && nodeIds.has(edge.to) && edge.from !== edge.to);
    const limit = Math.max(6, Math.round(nodeIds.size * 1.4));
    if (all || valid.length <= limit) return valid;
    const rank = ({ edge }: { edge: DiagramSpec["edges"][number] }) => (edge.dashed ? 2 : 0) + (edge.label ? 0 : 1);
    return valid.slice().sort((a, b) => rank(a) - rank(b)).slice(0, limit).sort((a, b) => a.index - b.index);
}

function halfway(points: Point[]) {
    const lengths = points.slice(1).map((point, i) => Math.hypot(point.x - points[i].x, point.y - points[i].y));
    let remaining = lengths.reduce((a, b) => a + b, 0) / 2;
    for (let i = 0; i < lengths.length; i++) {
        if (remaining <= lengths[i]) {
            const t = lengths[i] ? remaining / lengths[i] : 0;
            return { x: points[i].x + (points[i + 1].x - points[i].x) * t, y: points[i].y + (points[i + 1].y - points[i].y) * t };
        }
        remaining -= lengths[i];
    }
    return points[points.length - 1];
}

function edgeLabelWidth(label: string | null) {
    return label ? textWidth(label, EDGE_FONT) + 14 : 0;
}

function autoLayout(spec: DiagramSpec, direction: "LR" | "TB"): Placed {
    const graph = new dagre.graphlib.Graph({ compound: true, multigraph: true });
    graph.setGraph({ rankdir: direction, nodesep: 38, ranksep: 58, edgesep: 12, marginx: 30, marginy: 40 });
    graph.setDefaultEdgeLabel(() => ({}));

    const groupIds = new Set(spec.groups.map((group) => group.id));
    for (const group of spec.groups) graph.setNode(`group:${group.id}`, {});
    const nodes = uniqueNodes(spec);
    const nodeIds = new Set(nodes.map((node) => node.id));
    for (const node of nodes) {
        graph.setNode(node.id, measure(node));
        if (node.group && groupIds.has(node.group)) graph.setParent(node.id, `group:${node.group}`);
    }
    // Groups without members would be laid out as empty boxes.
    for (const group of spec.groups) {
        if (!graph.children(`group:${group.id}`)?.length) graph.removeNode(`group:${group.id}`);
    }
    readableEdges(spec, nodeIds, false).forEach(({ index, edge }) => {
        // Labels are placed on the drawn path afterwards: as dagre nodes they would add
        // a whole extra rank between every pair of ranks and make sketches twice as wide.
        graph.setEdge(edge.from, edge.to, {}, String(index));
    });
    dagre.layout(graph);

    const placedNodes: PlacedNode[] = nodes.map((node) => {
        const placed = graph.node(node.id) as dagre.Node & ReturnType<typeof measure>;
        return {
            ...node,
            x: placed.x, y: placed.y, width: placed.width, height: placed.height,
            labelLines: placed.labelLines, detailLines: placed.detailLines,
            paint: nodeColor(spec, node),
        };
    });
    const groups: PlacedGroup[] = spec.groups.flatMap((group) => {
        const placed = graph.node(`group:${group.id}`);
        return placed ? [{ ...group, x: placed.x, y: placed.y, width: placed.width, height: placed.height }] : [];
    });
    const edges: PlacedEdge[] = graph.edges().map((key) => {
        const placed = graph.edge(key);
        const index = Number(key.name);
        const edge = spec.edges[index];
        const middle = halfway(placed.points);
        return { ...edge, index, points: placed.points, labelX: middle.x, labelY: middle.y, labelWidth: edgeLabelWidth(edge.label) };
    });
    const { width = 400, height = 300 } = graph.graph();
    return { nodes: placedNodes, groups, edges, box: { x: 0, y: 0, width, height } };
}

/** Where a line from a box's centre towards (dx, dy) leaves the box. */
function border(node: PlacedNode, dx: number, dy: number): Point {
    const t = Math.min(
        dx ? (node.width / 2 + 3) / Math.abs(dx) : Infinity,
        dy ? (node.height / 2 + 3) / Math.abs(dy) : Infinity,
    );
    return { x: node.x + dx * t, y: node.y + dy * t };
}

/** Boxes the sketch has no position for yet (new ones from a revision) go next to a neighbour. */
function fillPositions(spec: DiagramSpec, sizes: Map<string, { width: number; height: number }>) {
    const positions = new Map(Object.entries(spec.positions ?? {}));
    const nodes = uniqueNodes(spec);
    const free = (p: Point, id: string) => [...positions].every(([other, q]) => {
        const a = sizes.get(id)!;
        const b = sizes.get(other) ?? a;
        return Math.abs(p.x - q.x) > (a.width + b.width) / 2 + 16 || Math.abs(p.y - q.y) > (a.height + b.height) / 2 + 16;
    });
    for (let pass = 0; pass < 3; pass++) {
        for (const node of nodes) {
            if (positions.has(node.id)) continue;
            const neighbour = spec.edges.find((edge) => (edge.to === node.id && positions.has(edge.from)) || (edge.from === node.id && positions.has(edge.to)));
            // Without a placed neighbour, wait for the next pass (one may get placed meanwhile).
            if (!neighbour && pass < 2) continue;
            const size = sizes.get(node.id)!;
            let start: Point;
            if (neighbour) {
                const anchorId = neighbour.to === node.id ? neighbour.from : neighbour.to;
                const anchor = positions.get(anchorId)!;
                const anchorSize = sizes.get(anchorId) ?? size;
                const forward = neighbour.to === node.id ? 1 : -1;
                start = spec.direction === "TB"
                    ? { x: anchor.x, y: anchor.y + forward * ((anchorSize.height + size.height) / 2 + 60) }
                    : { x: anchor.x + forward * ((anchorSize.width + size.width) / 2 + 70), y: anchor.y };
            } else {
                const right = Math.max(0, ...[...positions].map(([id, p]) => p.x + (sizes.get(id)?.width ?? 0) / 2));
                start = { x: right + size.width / 2 + 70, y: 80 };
            }
            let p = start;
            for (let step = 0; step < 40 && !free(p, node.id); step++) {
                p = spec.direction === "TB" ? { x: p.x + size.width / 2 + 40, y: p.y } : { x: p.x, y: p.y + size.height + 24 };
            }
            positions.set(node.id, p);
        }
    }
    return positions;
}

function manualLayout(spec: DiagramSpec): Placed {
    const nodes = uniqueNodes(spec);
    const sizes = new Map(nodes.map((node) => [node.id, measure(node)]));
    const positions = fillPositions(spec, sizes);
    const placedNodes: PlacedNode[] = nodes.map((node) => {
        const size = sizes.get(node.id)!;
        const p = positions.get(node.id) ?? { x: 0, y: 0 };
        return { ...node, ...size, x: p.x, y: p.y, paint: nodeColor(spec, node) };
    });
    const byId = new Map(placedNodes.map((node) => [node.id, node]));

    const groups: PlacedGroup[] = spec.groups.flatMap((group) => {
        const members = placedNodes.filter((node) => node.group === group.id);
        if (!members.length) return [];
        const left = Math.min(...members.map((n) => n.x - n.width / 2)) - 8;
        const right = Math.max(...members.map((n) => n.x + n.width / 2)) + 8;
        const top = Math.min(...members.map((n) => n.y - n.height / 2)) - 8;
        const bottom = Math.max(...members.map((n) => n.y + n.height / 2)) + 8;
        return [{ ...group, x: (left + right) / 2, y: (top + bottom) / 2, width: right - left, height: bottom - top }];
    });

    const edges: PlacedEdge[] = readableEdges(spec, new Set(byId.keys()), true).map(({ edge, index }) => {
        const from = byId.get(edge.from)!;
        const to = byId.get(edge.to)!;
        const dx = to.x - from.x;
        const dy = to.y - from.y;
        const points = [border(from, dx, dy), border(to, -dx, -dy)];
        const middle = halfway(points);
        return { ...edge, index, points, labelX: middle.x, labelY: middle.y, labelWidth: edgeLabelWidth(edge.label) };
    });

    const rects = [
        ...placedNodes.map((n) => ({ left: n.x - n.width / 2, right: n.x + n.width / 2, top: n.y - n.height / 2, bottom: n.y + n.height / 2 })),
        ...groups.map((g) => ({ left: g.x - g.width / 2 - GROUP_PAD.side, right: g.x + g.width / 2 + GROUP_PAD.side, top: g.y - g.height / 2 - GROUP_PAD.top, bottom: g.y + g.height / 2 + GROUP_PAD.side })),
    ];
    const margin = 30;
    const left = rects.length ? Math.min(...rects.map((r) => r.left)) - margin : 0;
    const top = rects.length ? Math.min(...rects.map((r) => r.top)) - margin : 0;
    const right = rects.length ? Math.max(...rects.map((r) => r.right)) + margin : 400;
    const bottom = rects.length ? Math.max(...rects.map((r) => r.bottom)) + margin : 300;
    return { nodes: placedNodes, groups, edges, box: { x: left, y: top, width: Math.max(200, right - left), height: Math.max(150, bottom - top) } };
}

/** Lays the sketch out: by hand where the user placed boxes, otherwise automatically in the direction that fits best. */
export function placeSpec(spec: DiagramSpec, boardAspect: number): Placed {
    if (spec.positions && Object.keys(spec.positions).length) return manualLayout(spec);
    const candidates = [spec.direction, spec.direction === "LR" ? "TB" : "LR"] as const;
    let best: Placed | null = null;
    let bestScale = 0;
    for (const direction of candidates) {
        const placed = autoLayout(spec, direction);
        const scale = Math.min(boardAspect / placed.box.width, 1 / placed.box.height);
        // Prefer the planned direction unless the other one is clearly larger.
        if (!best || scale > bestScale * 1.12) {
            best = placed;
            bestScale = scale;
        }
    }
    return best!;
}

/** Every box's current position, to keep the sketch as it looks while the user edits it. */
export function frozenPositions(placed: Placed): Record<string, Point> {
    return Object.fromEntries(placed.nodes.map((node) => [node.id, { x: Math.round(node.x), y: Math.round(node.y) }]));
}

/** Smooth path through the bend points. */
export function edgePath(points: Point[]) {
    if (points.length < 3) return `M${points[0].x},${points[0].y} L${points[points.length - 1].x},${points[points.length - 1].y}`;
    let d = `M${points[0].x},${points[0].y}`;
    for (let i = 1; i < points.length - 1; i++) {
        const mid = { x: (points[i].x + points[i + 1].x) / 2, y: (points[i].y + points[i + 1].y) / 2 };
        d += ` Q${points[i].x},${points[i].y} ${i === points.length - 2 ? `${points[i + 1].x},${points[i + 1].y}` : `${mid.x},${mid.y}`}`;
    }
    return d;
}
