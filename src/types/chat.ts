import type { DiagramSpec } from "./diagram";

export type Role = "user" | "assistant" | "system";

export interface Message {
    role: Role;
    content: string;
    /** Stable key for a reply that is still streaming. */
    id?: string;
    /** Set when this message continues an earlier block instead of the one before it (a branch). */
    parentId?: string;
    /** Which group member said an assistant message. */
    speaker?: string;
    /** Name shown for a speaker outside the group (Claude, in imported conversations). */
    speakerName?: string;
    /** A whiteboard sketch, reopenable from the transcript. */
    diagram?: DiagramSpec;
}

export interface ChatRequest {
    messages: Message[];
}

export interface ChatResponse {
    reply: string;
}