import { useEffect, useState } from "react";
import { Download, FileText, File as FileIcon, X } from "lucide-react";
import { canView, downloadAttachment, formatSize, openAttachment, previewUrl, type Attachment } from "../data/attachments";
import "./AttachmentChips.css";

// Files as small chips: a picture shows a thumbnail; a click downloads the file.

function Thumb({ meta }: { meta: Attachment }) {
    const [url, setUrl] = useState<string | null>(null);
    useEffect(() => {
        let alive = true;
        void previewUrl(meta).then((value) => { if (alive) setUrl(value); });
        return () => { alive = false; };
    }, [meta]);
    return url ? <img src={url} alt="" /> : <FileIcon size={16} aria-hidden="true" />;
}

export default function AttachmentChips({ attachments, onRemove, previews }: {
    attachments: Attachment[];
    /** Before sending: a chip can be taken off again. */
    onRemove?: (id: string) => void;
    /** Pictures not stored yet (before sending): their own preview URLs. */
    previews?: Record<string, string>;
}) {
    const [error, setError] = useState<string | null>(null);
    if (!attachments.length) return null;
    return (
        <div className="attachmentChips">
            {attachments.map((meta) => (
                <span key={meta.id} className={`attachmentChip is-${meta.kind}`}>
                    <button type="button" className="attachmentChipMain"
                        title={`${meta.name} · ${formatSize(meta.size)}${meta.pages ? ` · ${meta.pages} pages` : ""} — click to ${canView(meta) ? "open" : "download"}`}
                        onClick={(event) => {
                            event.stopPropagation();
                            setError(null);
                            const action = canView(meta) ? openAttachment(meta) : downloadAttachment(meta);
                            void action.catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not open the file"));
                        }}>
                        <span className="attachmentChipIcon">
                            {meta.kind === "image"
                                ? (previews?.[meta.id] ? <img src={previews[meta.id]} alt="" /> : <Thumb meta={meta} />)
                                : meta.kind === "document" ? <FileText size={16} aria-hidden="true" /> : <FileIcon size={16} aria-hidden="true" />}
                        </span>
                        <span className="attachmentChipName">{meta.name}</span>
                        <small>{formatSize(meta.size)}</small>
                    </button>
                    {canView(meta) && !onRemove && (
                        <button type="button" className="attachmentChipSide" aria-label={`Download ${meta.name}`} title="Download"
                            onClick={(event) => {
                                event.stopPropagation();
                                setError(null);
                                void downloadAttachment(meta).catch((reason: unknown) => setError(reason instanceof Error ? reason.message : "Could not download"));
                            }}>
                            <Download size={13} />
                        </button>
                    )}
                    {onRemove && (
                        <button type="button" className="attachmentChipRemove" onClick={() => onRemove(meta.id)} aria-label={`Remove ${meta.name}`}>
                            <X size={13} />
                        </button>
                    )}
                </span>
            ))}
            {error && <span className="attachmentChipError">{error}</span>}
        </div>
    );
}
