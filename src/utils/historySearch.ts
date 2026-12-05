// Lets the characters look things up in the user's past conversations and sketches
// ("we talked about semiconductors once, can you find it?"). The search runs here in the
// browser over the saved conversations; only the hits go to the character's model.

import type { StoredConversation } from "../data/conversationStorage";
import { allConversationsForSearch } from "../data/conversationSync";
import type { ChatMessage } from "../data/exampleConversations";
import { characterBySpeaker } from "../data/characters";
import { describeSpec } from "./describeSketch";
import { CREATE_FILE_TOOL } from "./fileTools";

export const SEARCH_HISTORY_TOOL = {
    type: "function",
    name: "search_history",
    description: "Search the user's past conversations with the group and the sketches made in them. "
        + "Use it when the user refers to something from earlier (\"we talked about X once\", \"the sketch about Y\", "
        + "\"what did we discuss last week\"). Returns the best matching conversations and sketches with their ids.",
    parameters: {
        type: "object",
        properties: {
            terms: {
                type: "array",
                items: { type: "string" },
                description: "Words to look for: the topic plus synonyms, related words and both German and English forms "
                    + "(for example [\"Halbleiter\", \"semiconductor\", \"Chip\", \"TSMC\"]). Short word stems match longer words. "
                    + "Empty to list conversations by date only.",
            },
            since: { type: "string", description: "Optional: only from this date on (YYYY-MM-DD)." },
            until: { type: "string", description: "Optional: only up to this date (YYYY-MM-DD)." },
        },
        required: ["terms"],
    },
} as const;

export const RECALL_TOOL = {
    type: "function",
    name: "recall",
    description: "Open one result of search_history by its id. A conversation id (c:…) returns what was said in it. "
        + "A sketch id (s:…) puts that sketch on the shared whiteboard for the user and returns its content; "
        + "to change it afterwards, use draw_diagram with revise true.",
    parameters: {
        type: "object",
        properties: { id: { type: "string", description: "The id from search_history, such as c:… or s:…" } },
        required: ["id"],
    },
} as const;

export const READ_ATTACHMENT_TOOL = {
    type: "function",
    name: "read_attachment",
    description: "Read a file the user attached in this conversation (a PDF, text file, code, picture …) again, "
        + "for example when the user asks about it later or you no longer have its content. "
        + "Without a name it lists the files attached in this conversation.",
    parameters: {
        type: "object",
        properties: { name: { type: "string", description: "The file's name, or part of it (empty: list the files)." } },
        required: ["name"],
    },
} as const;

export const HISTORY_TOOLS = [SEARCH_HISTORY_TOOL, RECALL_TOOL, READ_ATTACHMENT_TOOL, CREATE_FILE_TOOL];
export const isHistoryTool = (name: string) => HISTORY_TOOLS.some((tool) => tool.name === name);

/** A sketch found again, for the whiteboard. */
export type RecalledSketch = { conversationId: string; index: number; message: ChatMessage };

const day = (time: number) => {
    const date = new Date(time);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
};

/** Lower case without accents, ß as ss, so "Größe" finds "grosse" and "Halbleiter" finds "halbleiterindustrie". */
const fold = (text: string) => text.toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").replace(/ß/g, "ss");

const speakerOf = (message: ChatMessage) => message.role === "user"
    ? "User"
    : characterBySpeaker(message.speaker)?.name ?? message.speakerName ?? "Assistant";

const sketchesOf = (conversation: StoredConversation) => conversation.messages.flatMap((message, index) => message.diagram
    ? [{ id: `s:${conversation.id}:${index}`, title: message.diagram.title, by: message.role === "user" ? "the user" : speakerOf(message), message, index }]
    : []);

/** Up to `max` short passages around the first hits. */
function snippets(text: string, terms: string[], max = 2) {
    const folded = fold(text);
    const found: string[] = [];
    let from = 0;
    while (found.length < max) {
        let best = -1;
        for (const term of terms) {
            const at = folded.indexOf(term, from);
            if (at >= 0 && (best < 0 || at < best)) best = at;
        }
        if (best < 0) break;
        const start = Math.max(0, best - 90);
        const end = Math.min(text.length, best + 130);
        found.push(`${start > 0 ? "…" : ""}${text.slice(start, end).replace(/\s+/g, " ").trim()}${end < text.length ? "…" : ""}`);
        from = end;
    }
    return found;
}

function count(folded: string, term: string, cap: number) {
    let hits = 0;
    for (let at = folded.indexOf(term); at >= 0 && hits < cap; at = folded.indexOf(term, at + term.length)) hits++;
    return hits;
}

export async function searchHistory(args: { terms?: unknown; since?: unknown; until?: unknown }, currentId?: string) {
    // Also the conversations held on the server from other computers.
    const conversations = await allConversationsForSearch();
    const terms = (Array.isArray(args.terms) ? args.terms : [])
        .filter((term): term is string => typeof term === "string")
        .map((term) => fold(term.trim()))
        .filter((term) => term.length >= 2);
    // Models often send "" for a date they don't want to limit.
    const date = (value: unknown) => typeof value === "string" && /^\d{4}-\d{2}-\d{2}/.test(value) ? value.slice(0, 10) : null;
    const since = date(args.since);
    const until = date(args.until);

    const scored = conversations
        .filter((conversation) => {
            const date = day(conversation.updatedAt ?? conversation.createdAt);
            const started = day(conversation.createdAt);
            return (!since || date >= since) && (!until || started <= until);
        })
        .map((conversation) => {
            const sketches = sketchesOf(conversation);
            const sketchText = sketches.map((sketch) => describeSpec(sketch.message.diagram!)).join("\n");
            const said = conversation.messages.map((message) => `${speakerOf(message)}: ${message.content}`).join("\n");
            const fields = [
                { text: fold(conversation.title ?? ""), weight: 6, cap: 2 },
                { text: fold(conversation.summary ?? ""), weight: 3, cap: 3 },
                { text: fold(sketchText), weight: 3, cap: 5 },
                { text: fold(said), weight: 1, cap: 12 },
            ];
            let score = 0;
            let matched = 0;
            for (const term of terms) {
                const termScore = fields.reduce((sum, field) => sum + count(field.text, term, field.cap) * field.weight, 0);
                if (termScore) matched++;
                score += termScore;
            }
            // Conversations that hit several of the words come first.
            score *= 1 + matched;
            const matchingSketches = terms.length
                ? sketches.filter((sketch) => terms.some((term) => fold(describeSpec(sketch.message.diagram!)).includes(term)))
                : sketches;
            return { conversation, sketches, matchingSketches, said, score };
        })
        .filter((entry) => !terms.length || entry.score > 0)
        .sort((a, b) => terms.length
            ? b.score - a.score
            : (b.conversation.updatedAt ?? 0) - (a.conversation.updatedAt ?? 0))
        .slice(0, 6);

    return {
        today: day(Date.now()),
        searched: conversations.length,
        results: scored.map(({ conversation, sketches, matchingSketches, said }) => ({
            id: `c:${conversation.id}`,
            title: conversation.title,
            date: day(conversation.createdAt),
            ...(conversation.id === currentId ? { note: "this is the current conversation" } : {}),
            summary: conversation.summary?.slice(0, 200),
            passages: terms.length ? snippets(said, terms) : [],
            sketches: (matchingSketches.length ? matchingSketches : sketches).slice(0, 4)
                .map((sketch) => ({ id: sketch.id, title: sketch.title, by: sketch.by })),
        })),
        ...(scored.length ? {} : { hint: "Nothing found. Try other words, synonyms, the other language, or no date limits." }),
    };
}

const CONVERSATION_BUDGET = 9000;

export async function recall(id: unknown): Promise<{ result: object; sketch?: RecalledSketch }> {
    if (typeof id !== "string") return { result: { ok: false, error: "Give the id from search_history." } };
    const conversations = await allConversationsForSearch();
    if (id.startsWith("s:")) {
        const [, conversationId, rawIndex] = id.split(":");
        const index = Number(rawIndex);
        const conversation = conversations.find((candidate) => candidate.id === conversationId);
        const message = conversation?.messages[index];
        if (!conversation || !message?.diagram) return { result: { ok: false, error: "That sketch is not there any more." } };
        return {
            result: {
                ok: true,
                shown: "The sketch is now on the shared whiteboard; the user sees it.",
                from: `${conversation.title} (${day(conversation.createdAt)}), by ${message.role === "user" ? "the user" : speakerOf(message)}`,
                sketch: describeSpec(message.diagram),
                next: "To change it, use draw_diagram with revise true: it starts from this sketch and keeps its layout.",
            },
            sketch: { conversationId, index, message },
        };
    }
    const conversationId = id.replace(/^c:/, "");
    const conversation = conversations.find((candidate) => candidate.id === conversationId);
    if (!conversation) return { result: { ok: false, error: "No conversation with that id." } };
    const lines = conversation.messages.map((message) => `${speakerOf(message)}: ${message.content.slice(0, 700)}`);
    // Long conversations: the beginning and the end, which usually carry the question and the outcome.
    let said = lines.join("\n");
    if (said.length > CONVERSATION_BUDGET) {
        said = `${said.slice(0, CONVERSATION_BUDGET * 0.55)}\n[… middle left out …]\n${said.slice(-CONVERSATION_BUDGET * 0.45)}`;
    }
    return {
        result: {
            ok: true,
            title: conversation.title,
            date: day(conversation.createdAt),
            said,
            sketches: sketchesOf(conversation).map((sketch) => ({ id: sketch.id, title: sketch.title, by: sketch.by })),
            next: "Tell the user what you found. To show one of its sketches, recall its id.",
        },
    };
}
