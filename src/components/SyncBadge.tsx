import { useEffect, useState, type FormEvent } from "react";
import { Cloud, CloudOff, LoaderCircle, RefreshCw } from "lucide-react";
import { onSyncStatus, setOwnerPassword, syncNow, syncStatus } from "../data/conversationSync";
import "./SyncBadge.css";

// Whether the conversations and the calendar are in step with the server, and where to give the password
// on a computer that doesn't have it yet.

export default function SyncBadge({ compact = false }: { compact?: boolean }) {
    const [status, setStatus] = useState(syncStatus);
    const [open, setOpen] = useState(false);
    const [value, setValue] = useState("");
    useEffect(() => onSyncStatus(() => setStatus(syncStatus())), []);
    useEffect(() => { if (status.state === "needsPassword") setOpen(true); }, [status.state]);

    const submit = (event: FormEvent) => {
        event.preventDefault();
        if (!value.trim()) return;
        setOwnerPassword(value.trim());
        setValue("");
        setOpen(false);
    };

    const label = status.state === "ok" ? (compact ? "Synced" : `Synced · ${status.total} on the server`)
        : status.state === "syncing" ? "Syncing…"
            : status.state === "needsPassword" ? "Sign in to sync all computers"
                : status.state === "notConfigured" ? "Sync not set up yet"
                    : status.state === "error" ? "Sync failed"
                        : status.state === "paused" ? "Sync paused · saved here" : "Sync";
    const title = status.state === "ok" ? `Last synced ${new Date(status.at).toLocaleTimeString(undefined, { timeStyle: "short" })}. Click to sync now.`
        : status.state === "notConfigured" ? `Missing on the server: ${status.missing.join(", ")}`
            : status.state === "error" || status.state === "paused" ? status.message : label;

    return (
        <div className="syncBadge">
            <button type="button" className={`syncBadgeButton is-${status.state}`} title={title}
                onClick={() => status.state === "needsPassword" ? setOpen((shown) => !shown) : void syncNow()}>
                {status.state === "syncing" ? <LoaderCircle size={15} className="speechPreparingIcon" aria-hidden="true" />
                    : status.state === "ok" ? <Cloud size={15} aria-hidden="true" />
                        : status.state === "error" || status.state === "paused" ? <RefreshCw size={15} aria-hidden="true" />
                            : <CloudOff size={15} aria-hidden="true" />}
                <span>{label}</span>
            </button>
            {open && status.state === "needsPassword" && (
                <form className="syncBadgeForm" onSubmit={submit}>
                    <p>
                        Your conversations and calendar from every computer. The password is the one you set in Vercel as
                        {" "}<code>USAGE_PASSWORD</code> (the usage panel asks for the same one).
                    </p>
                    {status.wrong && <p className="syncBadgeError">That password was not accepted.</p>}
                    <div>
                        <input type="password" autoFocus placeholder="Password" value={value}
                            onChange={(event) => setValue(event.target.value)} aria-label="Password" />
                        <button type="submit">Sign in</button>
                    </div>
                </form>
            )}
        </div>
    );
}
