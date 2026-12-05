import type { DiagramSpec } from "./diagram";

export type Role = "user" | "assistant" | "system";

/** A file attached to a message; the file itself is kept apart (see data/attachments). */
export type Attachment = {
    id: string;
    name: string;
    type: string;
    size: number;
    /** image: shown to the characters; document: its text is read (PDF, text files); file: kept only. */
    kind: "image" | "document" | "file";
    width?: number;
    height?: number;
    pages?: number;
    chars?: number;
};

export interface Message {
    role: Role;
    content: string;
    /** Stable key for a reply that is still streaming. */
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
    /** A whiteboard sketch, reopenable from the transcript. */
    diagram?: DiagramSpec;
}

export interface ChatRequest {
    messages: Message[];
}

export interface ChatResponse {
    reply: string;
}