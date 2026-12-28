import type { VercelRequest, VercelResponse } from "@vercel/node";

type WordInfo = {
    word: string;
    translation: string;
    pronunciation: string;
};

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

    const sentence = typeof req.body?.translate === "string" ? req.body.translate.trim().slice(0, 300) : "";
    if (sentence) return translateLine(sentence, req.body?.target === "German" ? "German" : "English", res);

    const line = typeof req.body?.line === "string" ? req.body.line.trim().slice(0, 300) : "";
    if (line) return splitLine(line, typeof req.body?.target === "string" ? req.body.target.slice(0, 40) : "English", res);

    const word = typeof req.body?.word === "string" ? req.body.word.trim().slice(0, 80) : "";
    const context = typeof req.body?.context === "string" ? req.body.context.trim().slice(0, 500) : "";

    if (!word) return res.status(400).json({ error: "A word is required" });

    try {
        const response = await fetch("https://api.openai.com/v1/responses", {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${process.env.OPENAI_API_KEY}`,
            },
            body: JSON.stringify({
                model: "gpt-4o-mini",
                instructions: "You are a concise language-learning dictionary. Translate the selected word into English based on its sentence context. Give its learner-friendly pronunciation: use numbered-tone pinyin for Chinese, and a simple phonetic pronunciation for other languages. Do not explain anything else.",
                input: `Selected word: ${word}\nSentence context: ${context || word}`,
                max_output_tokens: 120,
                text: {
                    format: {
                        type: "json_schema",
                        name: "word_info",
                        strict: true,
                        schema: {
                            type: "object",
                            properties: {
                                word: { type: "string" },
                                translation: { type: "string" },
                                pronunciation: { type: "string" },
                            },
                            required: ["word", "translation", "pronunciation"],
                            additionalProperties: false,
                        },
                    },
                },
            }),
        });

        const data = await response.json();
        if (!response.ok) {
            console.error("Word lookup OpenAI error:", data);
            return res.status(response.status).json({ error: "Word lookup failed" });
        }

        const info = JSON.parse(extractOutputText(data)) as WordInfo;
        return res.status(200).json(info);
    } catch (error) {
        console.error("Word lookup error:", error);
        return res.status(500).json({ error: "Word lookup failed" });
    }
}

/**
 * A subtitle line split into the words a learner would look up, each with its pronunciation and its meaning in this
 * sentence, so every word of it can be hovered (the dictionary alone misses compounds, names and new words).
 */
async function splitLine(line: string, target: string, res: VercelResponse) {
    try {
        const response = await fetch("https://api.openai.com/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
            body: JSON.stringify({
                model: "gpt-4.1-mini",
                instructions: `You split a subtitle line into words for a language learner who hovers over each word to see it.
Give every word of the line, in order, exactly as written in the line (same characters), so that the words put
together are the whole line without its spaces and punctuation. Keep together what is one word or one fixed name
(e.g. 豆梨树, 纪念馆, 幸存); split off particles and grammar words (的, 了, に, を …). For each word: its pronunciation
(Chinese: Hanyu Pinyin with tone marks only, no tone numbers, syllables of a word written together, e.g. "dòulíshù";
Japanese: the word in hiragana, then romaji; other languages: a simple learner-friendly pronunciation) and a short,
precise translation into ${target} that fits this sentence (for plants, animals, places and names the exact one, e.g.
豆梨树 "Callery pear tree", not just "pear tree"; for grammar words, what they do here).`,
                input: line,
                max_output_tokens: 1500,
                text: {
                    format: {
                        type: "json_schema",
                        name: "line_words",
                        strict: true,
                        schema: {
                            type: "object",
                            properties: {
                                words: {
                                    type: "array",
                                    items: {
                                        type: "object",
                                        properties: {
                                            word: { type: "string" },
                                            pronunciation: { type: "string" },
                                            translation: { type: "string" },
                                        },
                                        required: ["word", "pronunciation", "translation"],
                                        additionalProperties: false,
                                    },
                                },
                            },
                            required: ["words"],
                            additionalProperties: false,
                        },
                    },
                },
            }),
        });
        const data = await response.json();
        if (!response.ok) {
            console.error("Line split OpenAI error:", data?.error?.message ?? data);
            return res.status(502).json({ error: "Line split failed" });
        }
        const { words } = JSON.parse(extractOutputText(data)) as { words: WordInfo[] };
        res.setHeader("Cache-Control", "public, s-maxage=2592000");
        return res.status(200).json({ words });
    } catch (error) {
        console.error("Line split error:", error);
        return res.status(500).json({ error: "Line split failed" });
    }
}

/** A subtitle line translated whole (for the Netflix extension when it only sees the line Netflix shows). */
async function translateLine(line: string, target: string, res: VercelResponse) {
    try {
        const response = await fetch("https://api.openai.com/v1/responses", {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${process.env.OPENAI_API_KEY}` },
            body: JSON.stringify({
                model: "gpt-4.1-mini",
                instructions: `Translate this subtitle line from a TV series into natural, colloquial ${target}, as a subtitle would read. Answer with the translation only.`,
                input: line,
                max_output_tokens: 200,
            }),
        });
        const data = await response.json();
        if (!response.ok) {
            console.error("Line translation OpenAI error:", data?.error?.message ?? data);
            return res.status(502).json({ error: "Translation failed" });
        }
        res.setHeader("Cache-Control", "public, s-maxage=2592000");
        return res.status(200).json({ translation: extractOutputText(data).trim() });
    } catch (error) {
        console.error("Line translation error:", error);
        return res.status(500).json({ error: "Translation failed" });
    }
}
