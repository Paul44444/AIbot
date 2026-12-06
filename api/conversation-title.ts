import type { VercelRequest, VercelResponse } from "@vercel/node";

type ConversationMetadata = {
    title: string;
    summary: string;
    icon: string;
};

const ICON_RULE = "The icon is ONE emoji that fits the specific subject as closely as possible (a career talk: 💼 or 🪜, a CV: 📄, "
    + "semiconductors: 🔌 or 💾, cooking: 🍳, travel to Japan: 🗾, a bug in code: 🐛, physics: ⚛️ …). Prefer concrete, specific emoji; "
    + "avoid generic ones (💬 🧠 🤖 ✨ ⭐ 🎙️ 📝) unless the subject really is about that.";

/** One emoji (with its modifiers), or the fallback. */
function cleanIcon(icon: unknown, fallback = "💬") {
    const text = typeof icon === "string" ? icon.trim() : "";
    return text && text.length <= 12 && /\p{Extended_Pictographic}/u.test(text) && !/[\p{L}\p{N}]/u.test(text.replace(/[\u{1F1E6}-\u{1F1FF}#*0-9\uFE0F\u20E3]/gu, "")) ? text : fallback;
}

/** Icons for many saved conversations at once, from their titles and summaries ({ items: [{ id, title, summary }] }). */
async function iconsFor(items: unknown, res: VercelResponse) {
    const list = (Array.isArray(items) ? items : [])
        .slice(0, 60)
        .map((item: any) => ({
            id: String(item?.id ?? "").slice(0, 80),
            text: `${String(item?.title ?? "").slice(0, 100)} — ${String(item?.summary ?? "").slice(0, 160)}`,
        }))
        .filter((item) => item.id);
    if (!list.length) return res.status(400).json({ error: "No items" });
    const response = await fetch("https://api.openai.com/v1/responses", {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
        body: JSON.stringify({
            model: "gpt-5.4-mini",
            reasoning: { effort: "low" },
            instructions: `Pick an icon for each conversation (title — summary). ${ICON_RULE} Neighbouring conversations on different subjects should get different icons. Answer with every number.`,
            input: list.map((item, index) => `${index + 1}. ${item.text}`).join("\n"),
            text: {
                format: {
                    type: "json_schema",
                    name: "icons",
                    strict: true,
                    schema: {
                        type: "object",
                        properties: { icons: { type: "array", items: { type: "object", properties: { n: { type: "integer" }, icon: { type: "string" } }, required: ["n", "icon"], additionalProperties: false } } },
                        required: ["icons"],
                        additionalProperties: false,
                    },
                },
            },
        }),
    });
    const data = await response.json();
    if (!response.ok) {
        console.error("Conversation icons OpenAI error:", data);
        return res.status(502).json({ error: "Icon generation failed" });
    }
    const picked = (JSON.parse(extractOutputText(data)) as { icons: { n: number; icon: string }[] }).icons;
    const icons: Record<string, string> = {};
    for (const { n, icon } of picked) {
        const item = list[n - 1];
        const clean = cleanIcon(icon, "");
        if (item && clean) icons[item.id] = clean;
    }
    return res.status(200).json({ icons });
}

function extractOutputText(data: any): string {
    if (typeof data?.output_text === "string") return data.output_text;

    for (const item of data?.output ?? []) {
        for (const content of item?.content ?? []) {
            if (typeof content?.text === "string") return content.text;
        }
    }

    return "";
}

export default async function handler(req: VercelRequest, res: VercelResponse) {
    if (req.method !== "POST") {
        return res.status(405).json({ error: "Method not allowed" });
    }
    if (req.body?.task === "icons") {
        try {
            return await iconsFor(req.body.items, res);
        } catch (error) {
            console.error("Conversation icons error:", error);
            return res.status(500).json({ error: "Icon generation failed" });
        }
    }

    const messages = Array.isArray(req.body?.messages)
        ? req.body.messages
            .slice(0, 16)
            .filter((message: any) => message?.role === "user" || message?.role === "assistant")
            .map((message: any) => ({
                role: message.role,
                content: typeof message.content === "string"
                    ? message.content.trim().slice(0, 700)
                    : "",
            }))
            .filter((message: any) => message.content)
        : [];

    if (messages.length < 2) {
        return res.status(400).json({ error: "At least two messages are required" });
    }

    try {
        const response = await fetch("https://api.openai.com/v1/responses", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            },
            body: JSON.stringify({
                model: "gpt-4o-mini",
                instructions: "Create concise English metadata for a language-learning conversation. The title must describe the actual subject discussed, use 2 to 6 words, and never use generic titles such as New Discussion, Conversation, or Language Practice. The summary must be one short sentence describing the main content. " + ICON_RULE,
                input: messages.map((message: any) => `${message.role}: ${message.content}`).join("\n"),
                max_output_tokens: 120,
                text: {
                    format: {
                        type: "json_schema",
                        name: "conversation_metadata",
                        strict: true,
                        schema: {
                            type: "object",
                            properties: {
                                title: { type: "string" },
                                summary: { type: "string" },
                                icon: { type: "string" },
                            },
                            required: ["title", "summary", "icon"],
                            additionalProperties: false,
                        },
                    },
                },
            }),
        });

        const data = await response.json();
        if (!response.ok) {
            console.error("Conversation title OpenAI error:", data);
            return res.status(response.status).json({ error: "Title generation failed" });
        }

        const metadata = JSON.parse(extractOutputText(data)) as ConversationMetadata;
        return res.status(200).json({
            title: metadata.title.trim().slice(0, 70),
            summary: metadata.summary.trim().slice(0, 220),
            icon: cleanIcon(metadata.icon),
        });
    } catch (error) {
        console.error("Conversation title error:", error);
        return res.status(500).json({ error: "Title generation failed" });
    }
}
