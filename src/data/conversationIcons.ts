// Icons for the conversation map picked by the AI from each conversation's title and summary, for
// conversations whose icon was only guessed from keywords (older ones, imports from Claude).
// Kept in this browser; asked for once per conversation, in batches.

const ICONS_KEY = "conversationIcons";
export const ICONS_UPDATED_EVENT = "conversation-icons-updated";
const BATCH = 40;
const asked = new Set<string>();

export function loadIcons(): Record<string, string> {
    try {
        return JSON.parse(localStorage.getItem(ICONS_KEY) ?? "{}") as Record<string, string>;
    } catch {
        return {};
    }
}

/** Asks for icons of the conversations that have none yet (each one at most once per page load). */
export async function fillIcons(items: { id: string; title: string; summary: string }[]) {
    const have = loadIcons();
    const missing = items.filter((item) => !have[item.id] && !asked.has(item.id) && item.title);
    for (let start = 0; start < missing.length; start += BATCH) {
        const batch = missing.slice(start, start + BATCH);
        batch.forEach((item) => asked.add(item.id));
        try {
            const response = await fetch("/api/conversation-title", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ task: "icons", items: batch.map(({ id, title, summary }) => ({ id, title, summary })) }),
            });
            if (!response.ok) throw new Error(`Icons failed: ${response.status}`);
            const { icons } = await response.json() as { icons: Record<string, string> };
            localStorage.setItem(ICONS_KEY, JSON.stringify({ ...loadIcons(), ...icons }));
            window.dispatchEvent(new Event(ICONS_UPDATED_EVENT));
        } catch (error) {
            console.error("Could not pick conversation icons:", error);
            return;
        }
    }
}
