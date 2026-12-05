// Compiles a LaTeX file in OpenAI's code sandbox (a short-lived container with TeX Live), like the real
// Claude does in its own sandbox: the user needs nothing installed and no computer connected.
// The container gets the .tex file, a small model runs latexmk there with the python tool (the container
// has no direct "run" endpoint), and the PDF is read back from the container's files. Then it is deleted.

import type { VercelResponse } from "@vercel/node";

const OPENAI = "https://api.openai.com/v1";
const RUNNER_MODEL = "gpt-5.4-mini";
const MAX_CHARS = 400_000;
const MAX_PDF_BYTES = 3_000_000; // the reply has to stay under Vercel's 4.5 MB response limit as base64

type Body = { name?: unknown; content?: unknown };

export async function compileLatexInSandbox(body: Body, res: VercelResponse) {
    const key = process.env.OPENAI_API_KEY;
    if (!key) return res.status(500).json({ ok: false, error: "No OpenAI key on the server." });
    const name = typeof body.name === "string" ? body.name : "";
    const content = typeof body.content === "string" ? body.content : "";
    if (!/^[\w.\- ]{1,120}\.tex$/i.test(name) || name.startsWith(".")) return res.status(400).json({ ok: false, error: "Bad file name." });
    if (!content.trim() || content.length > MAX_CHARS) return res.status(400).json({ ok: false, error: "Empty or too long." });
    const auth = { Authorization: `Bearer ${key}` };
    let containerId = "";
    try {
        const created = await fetch(`${OPENAI}/containers`, {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            body: JSON.stringify({ name: "aibot-latex", expires_after: { anchor: "last_active_at", minutes: 2 } }),
        });
        if (!created.ok) throw new Error(`container ${created.status}: ${(await created.text()).slice(0, 300)}`);
        containerId = (await created.json() as { id: string }).id;

        const form = new FormData();
        form.append("file", new Blob([content], { type: "application/x-tex" }), name);
        const uploaded = await fetch(`${OPENAI}/containers/${containerId}/files`, { method: "POST", headers: auth, body: form });
        if (!uploaded.ok) throw new Error(`upload ${uploaded.status}: ${(await uploaded.text()).slice(0, 300)}`);
        const path = (await uploaded.json() as { path?: string }).path ?? `/mnt/data/${name}`;
        const folder = path.slice(0, path.lastIndexOf("/")) || "/mnt/data";
        const stem = name.replace(/\.tex$/i, "");

        const code = [
            "import subprocess, os, shutil",
            `os.chdir(${JSON.stringify(folder)})`,
            // Uploaded files are stored with a hash in front of the name.
            `src = [f for f in os.listdir(".") if f.endswith(${JSON.stringify(name)})]`,
            `if src and src[0] != ${JSON.stringify(name)}: shutil.copy(src[0], ${JSON.stringify(name)})`,
            `r = subprocess.run(["latexmk", "-pdf", "-interaction=nonstopmode", "-halt-on-error", ${JSON.stringify(name)}], capture_output=True, text=True, timeout=150)`,
            `print("EXIT", r.returncode, "PDF", os.path.exists(${JSON.stringify(`${stem}.pdf`)}))`,
            // The lines starting with "!" in the .log are the actual LaTeX errors.
            `log = ${JSON.stringify(`${stem}.log`)}`,
            "lines = open(log, errors='replace').read().splitlines() if os.path.exists(log) else []",
            "errors = [i for i, l in enumerate(lines) if l.startswith('!')][:5]",
            "print('\\n'.join('\\n'.join(lines[i:i + 4]) for i in errors) or '(no LaTeX error lines)')",
            "print('--- end of output ---')",
            "print((r.stdout + r.stderr)[-2000:])",
        ].join("\n");
        const ran = await fetch(`${OPENAI}/responses`, {
            method: "POST",
            headers: { ...auth, "Content-Type": "application/json" },
            body: JSON.stringify({
                model: RUNNER_MODEL,
                instructions: "Run the user's Python code exactly as given, once, with the python tool. Then reply only: done.",
                input: code,
                tools: [{ type: "code_interpreter", container: containerId }],
                tool_choice: "required",
                include: ["code_interpreter_call.outputs"],
                reasoning: { effort: "low" },
            }),
        });
        if (!ran.ok) throw new Error(`run ${ran.status}: ${(await ran.text()).slice(0, 300)}`);
        const response = await ran.json() as { output?: { type: string; outputs?: { type: string; logs?: string }[] }[] };
        const log = (response.output ?? [])
            .filter((item) => item.type === "code_interpreter_call")
            .flatMap((item) => item.outputs ?? [])
            .map((output) => output.logs ?? "")
            .join("\n");

        const listed = await fetch(`${OPENAI}/containers/${containerId}/files?limit=100`, { headers: auth });
        const files = listed.ok ? (await listed.json() as { data?: { id: string; path: string; bytes?: number }[] }).data ?? [] : [];
        const pdfFile = files.find((file) => file.path === `${folder}/${stem}.pdf`) ?? files.find((file) => file.path.endsWith(`/${stem}.pdf`));
        if (!pdfFile) return res.status(200).json({ ok: false, error: `LaTeX failed:\n${log.slice(0, 5000) || "(no output)"}` });
        const pdf = await fetch(`${OPENAI}/containers/${containerId}/files/${pdfFile.id}/content`, { headers: auth });
        if (!pdf.ok) throw new Error(`download ${pdf.status}`);
        const bytes = Buffer.from(await pdf.arrayBuffer());
        if (bytes.length > MAX_PDF_BYTES) return res.status(200).json({ ok: false, error: "The PDF is too large to send back (over 3 MB)." });
        return res.status(200).json({ ok: true, pdf: bytes.toString("base64"), log: log.slice(-1500) });
    } catch (error) {
        console.error("Sandbox compile failed:", error);
        return res.status(502).json({ ok: false, error: `The sandbox could not compile it (${error instanceof Error ? error.message : "unknown error"}).` });
    } finally {
        if (containerId) await fetch(`${OPENAI}/containers/${containerId}`, { method: "DELETE", headers: auth }).catch(() => undefined);
    }
}
