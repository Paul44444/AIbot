// A conversation as a tree: every message hangs below the one before it, unless it says
// otherwise (parentId), which is how a question asked at an earlier point starts a branch.
// Only messages that jump carry a parentId, so plain conversations stay plain lists.

export type TreeMessage = { id?: string; parentId?: string };

export type TreeItem<M> = { key: string; message: M; index: number; parent: string | null; children: string[] };

export type Tree<M> = { items: Map<string, TreeItem<M>>; order: string[]; roots: string[]; main: Set<string> };

export const messageKey = (message: TreeMessage, index: number) => message.id ?? `m${index}`;

export function buildTree<M extends TreeMessage>(messages: M[]): Tree<M> {
    const items = new Map<string, TreeItem<M>>();
    const order: string[] = [];
    messages.forEach((message, index) => {
        let key = messageKey(message, index);
        if (items.has(key)) key = `${key}~${index}`;
        const previous = order.at(-1) ?? null;
        const parent = message.parentId && items.has(message.parentId) ? message.parentId : previous;
        items.set(key, { key, message, index, parent, children: [] });
        order.push(key);
        if (parent) items.get(parent)!.children.push(key);
    });
    const roots = order.filter((key) => !items.get(key)!.parent);
    // The main thread: from the start, always the first continuation.
    const main = new Set<string>();
    for (let key: string | undefined = roots[0]; key; key = items.get(key)!.children[0]) main.add(key);
    return { items, order, roots, main };
}

export type Placed = { x: number; y: number; column: number };
export type TreeEdge = { from: string; to: string; branch: boolean };

/**
 * Places the tree in columns: a thread runs straight down; a branch starts beside the message it
 * asks about, in the first column to the right that is free from there on down.
 */
export function layoutTree<M>(tree: Tree<M>, heights: Map<string, number>, options: { width: number; gapX: number; gapY: number; drop: number; placeLast?: string; widthOf?: (key: string) => number }) {
    const { width, gapX, gapY, drop } = options;
    const placed = new Map<string, Placed>();
    const bottoms: number[] = [];
    const queue: { key: string; column: number; y: number }[] = [];
    const height = (key: string) => heights.get(key) ?? 72;

    const placeThread = (start: string, column: number, startY: number) => {
        let y = startY;
        for (let key: string | undefined = start; key; key = tree.items.get(key)!.children[0]) {
            y = Math.max(y, (bottoms[column] ?? -Infinity) + gapY);
            placed.set(key, { x: column * (width + gapX), y, column });
            bottoms[column] = y + height(key);
            for (const branch of tree.items.get(key)!.children.slice(1)) queue.push({ key: branch, column, y: y + drop });
            y += height(key) + gapY;
        }
    };

    tree.roots.forEach((root, index) => {
        if (index === 0) placeThread(root, 0, 0);
        else queue.push({ key: root, column: 0, y: 0 });
    });
    while (queue.length) {
        const { key, column, y } = queue.shift()!;
        // A preview goes where it fits after everything else, so nothing moves for it.
        if (key === options.placeLast && queue.length) {
            queue.push({ key, column, y });
            continue;
        }
        let target = column + 1;
        while ((bottoms[target] ?? -Infinity) + gapY > y) target++;
        placeThread(key, target, y);
    }

    // A column is as wide as its widest node (nodes can be made wider).
    const columnWidths = bottoms.map(() => width);
    if (options.widthOf) {
        for (const [key, spot] of placed) columnWidths[spot.column] = Math.max(columnWidths[spot.column] ?? width, options.widthOf(key));
        const lefts: number[] = [];
        columnWidths.forEach((_, column) => { lefts[column] = column ? lefts[column - 1] + columnWidths[column - 1] + gapX : 0; });
        for (const spot of placed.values()) spot.x = lefts[spot.column];
    }

    const edges: TreeEdge[] = [];
    for (const item of tree.items.values()) {
        if (!item.parent) continue;
        edges.push({ from: item.parent, to: item.key, branch: placed.get(item.parent)?.column !== placed.get(item.key)?.column });
    }
    return {
        placed,
        edges,
        width: Math.max(width, columnWidths.reduce((sum, columnWidth) => sum + columnWidth + gapX, 0) - gapX),
        height: Math.max(0, ...bottoms),
    };
}

/** The first words of a text, for a folded block. */
export function firstWords(text: string, words = 12, characters = 90) {
    const clean = text.replace(/\s+/g, " ").trim();
    const parts = clean.split(" ");
    let short = parts.slice(0, words).join(" ");
    if (short.length > characters) short = `${short.slice(0, characters).replace(/\s+\S*$/, "")}`;
    return { short, folded: short.length < clean.length };
}
