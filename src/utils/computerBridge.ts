// The website's side of the aibot bridge (public/bridge/aibot-bridge.mjs), a small program
// on the user's computer that lets the characters work with files and commands there.

const BRIDGE = "http://127.0.0.1:47613";
const TOKEN_KEY = "computerBridgeToken";

export type BridgeState =
    | { status: "checking" }
    | { status: "offline" }
    | { status: "unpaired" }
    | { status: "connected"; info: BridgeInfo };

export type BridgeInfo = { os: string; user: string; home: string; shared_folders: string[]; shell: string };

export type ToolResult = { ok: boolean; result?: unknown; error?: string };

function token() {
    try {
        return localStorage.getItem(TOKEN_KEY);
    } catch {
        return null;
    }
}

async function call(path: string, body?: object, timeout = 8000) {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    const saved = token();
    if (saved) headers.Authorization = `Bearer ${saved}`;
    return fetch(`${BRIDGE}${path}`, {
        method: body ? "POST" : "GET",
        headers,
        body: body ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(timeout),
    });
}

export async function checkBridge(): Promise<BridgeState> {
    try {
        const status = await (await call("/status", undefined, 2500)).json() as { app?: string; paired?: boolean };
        if (status.app !== "aibot-bridge") return { status: "offline" };
        if (!status.paired) return { status: "unpaired" };
        const info = await (await call("/info")).json() as BridgeInfo;
        return { status: "connected", info };
    } catch {
        return { status: "offline" };
    }
}

export async function pairBridge(code: string): Promise<boolean> {
    const response = await call("/pair", { code });
    if (!response.ok) return false;
    const { token: newToken } = await response.json() as { token: string };
    try {
        localStorage.setItem(TOKEN_KEY, newToken);
    } catch {
        return false;
    }
    return true;
}

export async function unpairBridge() {
    await call("/unpair", {}).catch(() => {});
    try {
        localStorage.removeItem(TOKEN_KEY);
    } catch {
        // Gone with the visit then.
    }
}

export async function changeFolders(change: { add: string } | { remove: string }): Promise<string[]> {
    const response = await call("/folders", change);
    const body = await response.json() as { shared_folders?: string[]; error?: string };
    if (!response.ok) throw new Error(body.error ?? "Could not change the folders");
    return body.shared_folders ?? [];
}

export async function runBridgeTool(name: string, args: object): Promise<ToolResult> {
    try {
        // Commands may run for up to two minutes on the computer.
        const response = await call("/tool", { name, args }, name === "run_command" ? 130_000 : 30_000);
        if (response.status === 401) return { ok: false, error: "The computer is no longer paired with this website." };
        return await response.json() as ToolResult;
    } catch {
        return { ok: false, error: "The computer bridge is not reachable (is it still running?)." };
    }
}

// ---- Tools for the characters ------------------------------------------------

const path = { type: "string", description: "A path; ~ is the home folder, relative paths start in the first shared folder." } as const;

export const COMPUTER_TOOLS = [
    {
        type: "function",
        name: "computer_list_dir",
        description: "List a folder on the user's computer (names, sizes, dates).",
        parameters: { type: "object", properties: { path }, required: ["path"] },
    },
    {
        type: "function",
        name: "computer_read_file",
        description: "Read a text file on the user's computer (up to 60,000 characters; use offset for more).",
        parameters: { type: "object", properties: { path, offset: { type: "number", description: "Character to start at; 0 for the beginning." } }, required: ["path", "offset"] },
    },
    {
        type: "function",
        name: "computer_search_files",
        description: "Find files under a folder on the user's computer by part of their name and/or a text they contain.",
        parameters: {
            type: "object",
            properties: {
                path,
                name: { type: "string", description: "Part of the file name, or empty." },
                text: { type: "string", description: "Text the file contains, or empty." },
            },
            required: ["path", "name", "text"],
        },
    },
    {
        type: "function",
        name: "computer_write_file",
        description: "Create or overwrite a text file on the user's computer (or append to it). The user is asked first.",
        parameters: {
            type: "object",
            properties: { path, content: { type: "string" }, append: { type: "boolean", description: "true adds to the end instead of replacing." } },
            required: ["path", "content", "append"],
        },
    },
    {
        type: "function",
        name: "computer_make_dir",
        description: "Create a folder on the user's computer. The user is asked first.",
        parameters: { type: "object", properties: { path }, required: ["path"] },
    },
    {
        type: "function",
        name: "computer_move_path",
        description: "Move or rename a file or folder on the user's computer. The user is asked first.",
        parameters: { type: "object", properties: { from: path, to: path }, required: ["from", "to"] },
    },
    {
        type: "function",
        name: "computer_run_command",
        description: "Run a shell command on the user's computer and get its output (stops after 2 minutes). The user is asked first. Prefer the file tools for plain file work.",
        parameters: {
            type: "object",
            properties: { command: { type: "string" }, cwd: { type: "string", description: "Folder to run in, or empty for the first shared folder." } },
            required: ["command", "cwd"],
        },
    },
    {
        type: "function",
        name: "computer_open",
        description: "Open a file with its usual program, or a web address in the browser, on the user's computer. The user is asked first.",
        parameters: { type: "object", properties: { target: { type: "string", description: "A path or an http(s) address." } }, required: ["target"] },
    },
] as const;

/** Tools that only look; everything else changes something and is asked first. */
const READ_ONLY = new Set(["computer_list_dir", "computer_read_file", "computer_search_files"]);

export const isComputerTool = (name: string) => COMPUTER_TOOLS.some((tool) => tool.name === name);
export const needsApproval = (name: string) => !READ_ONLY.has(name);

/** One line for the approval dialog and the transcript. */
export function describeComputerCall(name: string, args: Record<string, unknown>) {
    const p = String(args.path ?? "");
    switch (name) {
        case "computer_list_dir": return `looks into ${p}`;
        case "computer_read_file": return `reads ${p}`;
        case "computer_search_files": return `searches ${p} for ${[args.name, args.text].filter(Boolean).map((value) => `“${value}”`).join(" / ") || "files"}`;
        case "computer_write_file": return `${args.append ? "adds to" : "writes"} ${p} (${String(args.content ?? "").length} characters)`;
        case "computer_make_dir": return `creates the folder ${p}`;
        case "computer_move_path": return `moves ${String(args.from)} to ${String(args.to)}`;
        case "computer_run_command": return `runs: ${String(args.command)}`;
        case "computer_open": return `opens ${String(args.target)}`;
        default: return name;
    }
}

/** What the characters are told while it is not. */
export const COMPUTER_OFFLINE_NOTE = `[Computer] The user's computer is not connected right now. If they want you to see or do something on it (files, folders, commands), tell them in one sentence: click the screen button at the top left, start the bridge program and enter its pairing code; then you can work on their computer directly. Don't suggest uploading files instead.`;

/** What the characters are told while the computer is connected. */
export function computerContext(info: BridgeInfo) {
    const folders = info.shared_folders.length ? info.shared_folders.join(", ") : "none yet (ask the user to share one under the Computer button)";
    return `[Computer] The user connected their computer (${info.os}, home ${info.home}). Shared folders: ${folders}.
With the computer_* tools you can look into, read, search, write, move and open files there and run commands. Use them whenever the user asks for something on their computer, instead of asking them to copy things back and forth; chain several calls if needed. Changes and commands need the user's approval, which the website asks for; if they decline, accept it. Never touch the computer for anything the user didn't ask for. Afterwards say briefly what you did; don't read long file contents or paths aloud.`;
}

export const toolNameForBridge = (name: string) => name.replace(/^computer_/, "").replace(/^open$/, "open_path");
