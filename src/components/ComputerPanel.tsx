import { useCallback, useEffect, useState } from "react";
import { Check, Copy, FolderPlus, LoaderCircle, Monitor, RefreshCw, Unplug, X } from "lucide-react";
import { changeFolders, checkBridge, pairBridge, unpairBridge, type BridgeState } from "../utils/computerBridge";
import type { ComputerCall } from "../utils/groupConversation";
import { CHARACTER_BY_ID } from "../data/characters";
import "./ComputerPanel.css";

const TOKEN_KEY = "computerBridgeToken";

/** The bridge's state. Only checked once the user has paired or opens the panel, so other visitors never see the browser's local-network prompt. */
export function useComputerBridge() {
    const [state, setState] = useState<BridgeState>({ status: "offline" });
    const refresh = useCallback(async () => {
        setState((previous) => previous.status === "connected" ? previous : { status: "checking" });
        const next = await checkBridge();
        setState(next);
        return next;
    }, []);
    useEffect(() => {
        let paired = false;
        try {
            paired = Boolean(localStorage.getItem(TOKEN_KEY));
        } catch {
            // Not paired then.
        }
        if (paired) void refresh();
    }, [refresh]);
    // Notices when the bridge stops or comes back while connected.
    useEffect(() => {
        if (state.status !== "connected") return;
        const timer = window.setInterval(() => { void checkBridge().then(setState); }, 30_000);
        return () => window.clearInterval(timer);
    }, [state.status]);
    return { state, setState, refresh };
}

function CopyLine({ text }: { text: string }) {
    const [copied, setCopied] = useState(false);
    return (
        <div className="computerCopy">
            <code>{text}</code>
            <button
                type="button"
                aria-label="Copy"
                onClick={() => {
                    void navigator.clipboard?.writeText(text).then(() => {
                        setCopied(true);
                        window.setTimeout(() => setCopied(false), 1500);
                    });
                }}
            >
                {copied ? <Check size={14} /> : <Copy size={14} />}
            </button>
        </div>
    );
}

const QUICK_FOLDERS = ["~/Documents", "~/Downloads", "~/Desktop"];

export function ComputerPanel({ bridge, onClose }: { bridge: ReturnType<typeof useComputerBridge>; onClose: () => void }) {
    const { state, setState, refresh } = bridge;
    const [code, setCode] = useState("");
    const [folder, setFolder] = useState("");
    const [error, setError] = useState<string | null>(null);
    const [busy, setBusy] = useState(false);

    useEffect(() => { void refresh(); }, [refresh]);

    const pair = async () => {
        setBusy(true);
        setError(null);
        try {
            if (await pairBridge(code)) {
                setCode("");
                await refresh();
            } else setError("That code is not right. Check the terminal where the bridge runs.");
        } catch {
            setError("The bridge did not answer.");
        } finally {
            setBusy(false);
        }
    };

    const updateFolders = async (change: { add: string } | { remove: string }) => {
        if (state.status !== "connected") return;
        setError(null);
        try {
            const shared = await changeFolders(change);
            setState({ status: "connected", info: { ...state.info, shared_folders: shared } });
            setFolder("");
        } catch (failure) {
            setError(failure instanceof Error ? failure.message : "Could not change the folders.");
        }
    };

    const download = `${window.location.origin}/bridge/aibot-bridge.mjs`;

    return (
        <section className="computerPanel" aria-label="Computer">
            <header>
                <strong><Monitor size={17} aria-hidden="true" /> Computer</strong>
                <button type="button" className="computerIcon" onClick={onClose} aria-label="Close"><X size={17} /></button>
            </header>

            {state.status === "checking" && <p className="computerMuted"><LoaderCircle className="spin" size={14} /> Looking for the bridge…</p>}

            {state.status === "offline" && (
                <div className="computerSteps">
                    <p>Let Jenny, Jinx and Smyth work on this computer: read and write files, run commands, open programs. A small helper program, the <em>bridge</em>, makes that possible. It needs Node.js 18 or newer.</p>
                    <ol>
                        <li>
                            Download it: <a href="/bridge/aibot-bridge.mjs" download>aibot-bridge.mjs</a>
                            <span className="computerMuted"> or in a terminal:</span>
                            <CopyLine text={`curl -fsSL ${download} -o ~/aibot-bridge.mjs`} />
                        </li>
                        <li>
                            Start it in a terminal:
                            <CopyLine text="node ~/aibot-bridge.mjs" />
                            <span className="computerMuted">To have it start at every login (Linux): </span>
                            <CopyLine text="node ~/aibot-bridge.mjs --install" />
                        </li>
                        <li>Come back here; the browser may ask to allow access to this device. Then enter the code the bridge shows.</li>
                    </ol>
                    <button type="button" className="computerPrimary" onClick={() => void refresh()}><RefreshCw size={14} /> Check again</button>
                </div>
            )}

            {state.status === "unpaired" && (
                <form className="computerPair" onSubmit={(event) => { event.preventDefault(); void pair(); }}>
                    <p>The bridge is running. Enter the pairing code it shows in its terminal{" "}
                        <span className="computerMuted">(with autostart: <code>journalctl --user -u aibot-bridge -n 20</code>)</span>.</p>
                    <div className="computerRow">
                        <input value={code} onChange={(event) => setCode(event.target.value)} inputMode="numeric" placeholder="123 456" autoFocus aria-label="Pairing code" />
                        <button type="submit" className="computerPrimary" disabled={busy || code.replace(/\D/g, "").length !== 6}>Connect</button>
                    </div>
                </form>
            )}

            {state.status === "connected" && (
                <div className="computerConnected">
                    <p className="computerOk"><span className="computerDot" /> Connected · {state.info.os}</p>
                    <h4>Shared folders</h4>
                    <p className="computerMuted">The group can read and change files only here. Changes and commands are always asked first.</p>
                    <ul className="computerFolders">
                        {state.info.shared_folders.length === 0 && <li className="computerMuted">None yet: share a folder to begin.</li>}
                        {state.info.shared_folders.map((shared) => (
                            <li key={shared}>
                                <code>{shared}</code>
                                <button type="button" className="computerIcon" onClick={() => void updateFolders({ remove: shared })} aria-label={`Stop sharing ${shared}`}><X size={14} /></button>
                            </li>
                        ))}
                    </ul>
                    <form className="computerRow" onSubmit={(event) => { event.preventDefault(); if (folder.trim()) void updateFolders({ add: folder.trim() }); }}>
                        <input value={folder} onChange={(event) => setFolder(event.target.value)} placeholder="~/Documents/work" aria-label="Folder to share" />
                        <button type="submit" className="computerPrimary" disabled={!folder.trim()}><FolderPlus size={14} /> Share</button>
                    </form>
                    <div className="computerQuick">
                        {QUICK_FOLDERS.map((quick) => <button key={quick} type="button" onClick={() => void updateFolders({ add: quick })}>{quick}</button>)}
                    </div>
                    <p className="computerMuted">Try: “Smyth, what is in my Downloads folder?”</p>
                    <button type="button" className="computerLink" onClick={() => { void unpairBridge().then(() => setState({ status: "unpaired" })); }}>
                        <Unplug size={14} /> Disconnect this website
                    </button>
                </div>
            )}

            {error && <p className="computerError" role="alert">{error}</p>}
        </section>
    );
}

export type ApprovalAnswer = "allow" | "always" | "deny";

/** Asks before a character changes something on the computer or runs a command. */
export function ApprovalDialog({ call, summary, onAnswer }: { call: ComputerCall; summary: string; onAnswer: (answer: ApprovalAnswer) => void }) {
    const character = CHARACTER_BY_ID[call.id];
    const content = call.name === "computer_write_file" ? String(call.args.content ?? "") : null;
    useEffect(() => {
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") onAnswer("deny");
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onAnswer]);
    return (
        <div className="approvalBackdrop">
            <section className="approvalDialog" role="alertdialog" aria-label="Allow this on your computer?">
                <p className="approvalWho" style={{ color: character.color }}>{character.name} wants to use your computer</p>
                <p className="approvalWhat">{summary}</p>
                {call.name === "computer_run_command" && <pre className="approvalPre">{String(call.args.command ?? "")}</pre>}
                {content !== null && <pre className="approvalPre">{content.length > 1500 ? `${content.slice(0, 1500)}\n…` : content}</pre>}
                <div className="approvalButtons">
                    <button type="button" className="approvalDeny" onClick={() => onAnswer("deny")}>Deny</button>
                    <button type="button" className="approvalAlways" onClick={() => onAnswer("always")}>Allow for this session</button>
                    <button type="button" className="computerPrimary" onClick={() => onAnswer("allow")} autoFocus>Allow</button>
                </div>
            </section>
        </div>
    );
}
