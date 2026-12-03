import type { DiagramSpec } from "../types/diagram";

/** The sketch in words, for the conversation: what the user changed is read from this. */
export function describeSpec(spec: DiagramSpec) {
    const groupName = new Map(spec.groups.map((group) => [group.id, group.label]));
    const label = new Map(spec.nodes.map((node) => [node.id, node.label]));
    const lines = [`Title: ${spec.title}${spec.subtitle ? ` (${spec.subtitle})` : ""}`];
    if (spec.groups.length) lines.push(`Groups: ${spec.groups.map((group) => `${group.label} (${group.color})`).join("; ")}`);
    lines.push("Boxes:");
    for (const node of spec.nodes) {
        const extras = [
            node.group && groupName.get(node.group) ? `in ${groupName.get(node.group)}` : null,
            node.emphasis !== "normal" ? node.emphasis : null,
            node.color ? `colour ${node.color}` : null,
        ].filter(Boolean);
        lines.push(`- ${node.icon ? `${node.icon} ` : ""}${node.label}${node.detail ? ` — ${node.detail}` : ""}${extras.length ? ` [${extras.join(", ")}]` : ""}`);
    }
    if (spec.edges.length) {
        lines.push("Arrows:");
        for (const edge of spec.edges) {
            if (!label.has(edge.from) || !label.has(edge.to)) continue;
            lines.push(`- ${label.get(edge.from)} → ${label.get(edge.to)}${edge.label ? ` "${edge.label}"` : ""}${edge.dashed ? " (dashed)" : ""}`);
        }
    }
    if (spec.takeaway) lines.push(`Key insight: ${spec.takeaway}`);
    return lines.join("\n");
}
