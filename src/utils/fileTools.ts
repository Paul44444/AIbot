// Files a character makes for the user (a LaTeX CV, a script, a table …): kept like the user's own
// attachments, shown as a chip on the character's message (open / download), and synced. A .tex file
// is compiled to a PDF on the user's computer when the bridge is connected, otherwise in a cloud sandbox
// (api/_sandbox.ts, like the real Claude's own sandbox); the PDF is added next to it.

import { runBridgeTool } from "./computerBridge";

export const CREATE_FILE_TOOL = {
    type: "function",
    name: "create_file",
    description: "Give the user a file: it appears in the conversation, where they can open and download it "
        + "(LaTeX, Markdown, code, CSV, JSON, plain text …). Write the complete content. "
        + "For a .tex file set compile to true: it is compiled to a PDF with LaTeX (on the user's computer when it is "
        + "connected, otherwise in a cloud sandbox) and the PDF is added; the result tells you whether that worked "
        + "(with the LaTeX errors if not; then fix them and call create_file again).",
    parameters: {
        type: "object",
        properties: {
            name: { type: "string", description: "File name with extension, such as Paul_Richter_CV.tex" },
            content: { type: "string", description: "The whole content of the file." },
            compile: { type: "boolean", description: "Only for .tex files: compile it to a PDF (TeX Live with pdflatex/latexmk)." },
        },
        required: ["name", "content", "compile"],
    },
} as const;

export const MAX_FILE_CHARS = 400_000;

const TYPES: Record<string, string> = {
    tex: "application/x-tex", md: "text/markdown", txt: "text/plain", csv: "text/csv", tsv: "text/tab-separated-values",
    json: "application/json", py: "text/x-python", js: "text/javascript", ts: "text/plain", html: "text/html",
    css: "text/css", xml: "application/xml", yaml: "text/yaml", yml: "text/yaml", sh: "text/x-shellscript", bib: "text/x-bibtex",
};

/** A safe file name (no folders), with an extension. */
export function cleanFileName(name: string) {
    const base = name.split(/[\\/]/).pop()!.replace(/[^\w.\-äöüÄÖÜß ]+/g, "_").replace(/^\.+/, "").trim().slice(0, 120);
    return base.includes(".") ? base : `${base || "file"}.txt`;
}

export const typeOfFile = (name: string) => TYPES[name.split(".").pop()!.toLowerCase()] ?? "text/plain";

/** Folder (inside the first shared folder) where compiled files are made. */
const WORK_DIR = "aibot-files";

/**
 * Compiles a .tex file on the user's computer: writes it, runs latexmk (pdflatex, no shell escape),
 * and reads the PDF back in pieces (the bridge returns text only, so as base64).
 */
export async function compileLatex(name: string, content: string): Promise<{ ok: true; pdf: Blob; pdfName: string } | { ok: false; error: string }> {
    const file = `${WORK_DIR}/${name}`;
    const written = await runBridgeTool("write_file", { path: file, content, append: false });
    if (!written.ok) return { ok: false, error: written.error ?? "Could not write the file on the computer." };
    const stem = name.replace(/\.tex$/i, "");
    const quoted = `'${name.replace(/'/g, "'\\''")}'`;
    const pdfFile = `'${(stem + ".pdf").replace(/'/g, "'\\''")}'`;
    // An old PDF is removed first, so a failed run never brings back a stale one.
    const run = await runBridgeTool("run_command", {
        command: `rm -f ${pdfFile}; (command -v latexmk >/dev/null && latexmk -pdf -interaction=nonstopmode -halt-on-error ${quoted} || pdflatex -interaction=nonstopmode -halt-on-error ${quoted}) 2>&1 | tail -c 6000`,
        cwd: WORK_DIR,
    });
    const result = run.result as { exit_code?: number; output?: string } | undefined;
    if (!run.ok || !result) return { ok: false, error: run.error ?? "Could not run LaTeX on the computer." };
    const size = await runBridgeTool("run_command", { command: `test -f ${pdfFile} && printf '@@SIZE@@%s@@END@@' "$(wc -c < ${pdfFile})"`, cwd: WORK_DIR });
    const bytes = Number(String((size.result as { output?: string } | undefined)?.output ?? "").match(/@@SIZE@@\s*(\d+)\s*@@END@@/)?.[1] ?? 0);
    if (result.exit_code !== 0 || !bytes) {
        const log = String(result.output ?? "").slice(-3000);
        return { ok: false, error: /not found|command not found/i.test(log) ? "LaTeX is not installed on the computer." : `LaTeX failed:\n${log}` };
    }
    if (bytes > 15_000_000) return { ok: false, error: "The PDF is too large to bring back." };
    // 22,000 bytes become 29,336 base64 characters: under the bridge's 30,000 character output limit.
    const CHUNK = 22_000; // plus 14 marker characters
    const parts: Uint8Array[] = [];
    for (let offset = 0; offset < bytes; offset += CHUNK) {
        // Markers around the data: a login shell may print something of its own first.
        const piece = await runBridgeTool("run_command", { command: `printf '@@B64@@'; tail -c +${offset + 1} ${pdfFile} | head -c ${CHUNK} | base64 -w0; printf '@@END@@'`, cwd: WORK_DIR });
        const output = String((piece.result as { output?: string } | undefined)?.output ?? "");
        const text = output.split("@@B64@@")[1]?.split("@@END@@")[0]?.replace(/\s+/g, "") ?? "";
        if (!piece.ok || !text) return { ok: false, error: "Could not read the PDF back from the computer." };
        parts.push(Uint8Array.from(atob(text), (char) => char.charCodeAt(0)));
    }
    return { ok: true, pdf: new Blob(parts as BlobPart[], { type: "application/pdf" }), pdfName: `${stem}.pdf` };
}

/** Compiles a .tex file in the cloud sandbox (see api/_sandbox.ts): used when the user's computer isn't connected. */
export async function compileLatexInCloud(name: string, content: string): Promise<{ ok: true; pdf: Blob; pdfName: string } | { ok: false; error: string }> {
    try {
        const response = await fetch("/api/brain", {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ task: "compile", name, content }),
        });
        const data = await response.json().catch(() => null) as { ok?: boolean; pdf?: string; error?: string } | null;
        if (!data?.ok || !data.pdf) return { ok: false, error: data?.error ?? `The sandbox could not compile it (${response.status}).` };
        const bytes = Uint8Array.from(atob(data.pdf), (char) => char.charCodeAt(0));
        return { ok: true, pdf: new Blob([bytes], { type: "application/pdf" }), pdfName: `${name.replace(/\.tex$/i, "")}.pdf` };
    } catch {
        return { ok: false, error: "The sandbox could not be reached." };
    }
}
