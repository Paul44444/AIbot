import type { DiagramSpec } from "../types/diagram";
import type { Attachment } from "../types/chat";

// src/data/exampleConversations.ts

export type ChatMessage = {
    role: "user" | "assistant";
    content: string;
    id?: string;
    /** Set when this message continues an earlier block instead of the one before it (a branch). */
    parentId?: string;
    attachments?: Attachment[];
    /** Where the user put this node in the tree view (else it is placed automatically); `relative`:
     * x/y are the shift from its automatic place, so it moves along when the nodes above it grow. */
    pos?: { x: number; y: number; relative?: boolean };
    /** A node the user made wider or narrower in the tree view, in pixels. */
    width?: number;
    /** Which group member said an assistant message. */
    speaker?: string;
    /** Name shown for a speaker outside the group (Claude, in imported conversations). */
    speakerName?: string;
    /** Whiteboard sketches are saved with the conversation they were drawn in. */
    diagram?: DiagramSpec;
};

export type ExampleConversation = {
    id: string;
    title: string;
    summary: string;
    icon: string;
    x: number;
    y: number;
    messages: ChatMessage[];
    createdAt?: number;
};

export const exampleConversations: ExampleConversation[] = [
    {
        id: "openai-realtime",
        title: "Realtime Voice",
        summary: "Realtime API and WebRTC voice conversation.",
        icon: "🎙️",
        x: 60,
        y: -80,
        messages: [
            { role: "user", content: "How do I make the bot answer instantly by voice?" },
            { role: "assistant", content: "Use the OpenAI Realtime API with WebRTC." },
        ],
    },
    {
        id: "vrm-avatar",
        title: "VRM Avatar",
        summary: "VRM character animation and expressions.",
        icon: "🧍",
        x: -120,
        y: -80,
        messages: [
            { role: "user", content: "Can my AI bot use a VRM avatar?" },
            { role: "assistant", content: "Yes. You can load a VRM model and animate expressions." },
        ],
    },
    {
        id: "language-learning",
        title: "Language Learning",
        summary: "Practicing Chinese, Japanese and English with the AI character.",
        icon: "🗣️",
        x: -150,
        y: 40,
        messages: [
            { role: "user", content: "Can this bot help me practice Chinese?" },
            { role: "assistant", content: "Yes. It can roleplay conversations and correct your language naturally." },
        ],
    },
    {
        id: "web-deployment",
        title: "Web Deployment",
        summary: "Deploying the Vite React chatbot project to Vercel.",
        icon: "🌐",
        x: 140,
        y: 30,
        messages: [
            { role: "user", content: "How do I deploy my Vite project?" },
            { role: "assistant", content: "You can push it to GitHub and import the repository in Vercel." },
        ],
    },
    {
        id: "ai-research",
        title: "AI Research",
        summary: "LLMs, computer vision, diffusion models and agentic AI research topics.",
        icon: "🧠",
        x: 20,
        y: 130,
        messages: [
            { role: "user", content: "What are good AI research topics in 2026?" },
            { role: "assistant", content: "Promising areas include agentic AI, LLM evaluation, efficient vision models and synthetic data." },
        ],
    },
];
