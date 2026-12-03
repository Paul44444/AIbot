#!/usr/bin/env node
// aibot bridge: lets the aibot website work on this computer.
//
//   node aibot-bridge.mjs              start it (prints a pairing code)
//   node aibot-bridge.mjs --install    start it now and at every login (Linux, systemd)
//   node aibot-bridge.mjs --uninstall  remove that again
//   node aibot-bridge.mjs --pair       forget paired websites and print a new code
//
// It listens on 127.0.0.1 only, so nothing outside this computer can reach it. A website
// must be paired once with the code shown here; it then gets a token that every request
// needs. Files are reached only inside the folders you share; the website asks you before
// anything changes something or runs a command. Needs Node.js 18 or newer, nothing else.

import http from "node:http";
import os from "node:os";
import fs from "node:fs/promises";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { spawn, execFile } from "node:child_process";
import { fileURLToPath } from "node:url";

const VERSION = "1.0.0";
const PORT = Number(process.env.AIBOT_BRIDGE_PORT ?? 47613);
const HOME = os.homedir();
const CONFIG_DIR = path.join(process.env.XDG_CONFIG_HOME ?? path.join(HOME, ".config"), "aibot-bridge");
const CONFIG_FILE = path.join(CONFIG_DIR, "config.json");
const MAX_READ = 60_000;
const MAX_OUTPUT = 30_000;
const SKIP_DIRS = new Set(["node_modules", ".git", ".cache", ".venv", "venv", "__pycache__", ".next", "dist", ".Trash"]);

// ---- Config -----------------------------------------------------------------

function loadConfig() {
    try {
        return JSON.parse(readFileSync(CONFIG_FILE, "utf8"));
    } catch {
        return { folders: [], clients: [] };
    }
}

function saveConfig() {
    mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
    writeFileSync(CONFIG_FILE, JSON.stringify(config, null, 2), { mode: 0o600 });
}

const config = loadConfig();
config.folders ??= [];
config.clients ??= [];

let pairingCode = newCode();
let wrongTries = 0;

function newCode() {
    return String(crypto.randomInt(0, 1_000_000)).padStart(6, "0");
}

function hash(token) {
    return crypto.createHash("sha256").update(token).digest("hex");
}

function showCode() {
    console.log(`\n  Pairing code: ${pairingCode.slice(0, 3)} ${pairingCode.slice(3)}\n  Enter it on the website (Computer button) to connect.\n`);
}

// ---- Paths ------------------------------------------------------------------

function expand(input) {
    const text = String(input ?? "").trim();
    if (text === "~") return HOME;
    if (text.startsWith("~/")) return path.join(HOME, text.slice(2));
    return text;
}

/** An absolute, real path inside a shared folder, or an error. Paths that don't exist yet are checked by their parent. */
async function inside(input, { mustExist = true } = {}) {
    if (config.folders.length === 0) throw new Error("No folder is shared yet. The user can share one under the Computer button on the website.");
    let target = expand(input);
    if (!target) target = config.folders[0];
    if (!path.isAbsolute(target)) target = path.join(config.folders[0], target);
    target = path.resolve(target);
    let real;
    try {
        real = await fs.realpath(target);
    } catch (error) {
        if (mustExist) throw new Error(`Not found: ${target}`);
        // The deepest part that exists is resolved, so a link higher up cannot lead outside.
        let existing = path.dirname(target);
        const missing = [path.basename(target)];
        for (;;) {
            try {
                real = path.join(await fs.realpath(existing), ...missing);
                break;
            } catch {
                const parent = path.dirname(existing);
                if (parent === existing) throw new Error(`Not found: ${target}`);
                missing.unshift(path.basename(existing));
                existing = parent;
            }
        }
    }
    const allowed = config.folders.some((folder) => real === folder || real.startsWith(folder + path.sep));
    if (!allowed) throw new Error(`${target} is outside the shared folders (${config.folders.join(", ")}).`);
    return real;
}

function cut(text, max) {
    return text.length > max ? `${text.slice(0, max)}\n… [${text.length - max} more characters cut]` : text;
}

// ---- Tools ------------------------------------------------------------------

const tools = {
    async system_info() {
        return {
            os: `${os.type()} ${os.release()} (${process.platform})`,
            user: os.userInfo().username,
            home: HOME,
            shared_folders: config.folders,
            time: new Date().toString(),
            shell: process.env.SHELL ?? (process.platform === "win32" ? "cmd" : "sh"),
        };
    },

    async list_dir({ path: dir }) {
        const real = await inside(dir);
        const entries = await fs.readdir(real, { withFileTypes: true });
        const rows = await Promise.all(entries.slice(0, 400).map(async (entry) => {
            const full = path.join(real, entry.name);
            const stat = await fs.stat(full).catch(() => null);
            return {
                name: entry.name + (entry.isDirectory() ? "/" : ""),
                size: entry.isDirectory() ? undefined : stat?.size,
                modified: stat?.mtime.toISOString().slice(0, 16).replace("T", " "),
            };
        }));
        rows.sort((a, b) => Number(b.name.endsWith("/")) - Number(a.name.endsWith("/")) || a.name.localeCompare(b.name));
        return { path: real, entries: rows, more: Math.max(0, entries.length - 400) };
    },

    async read_file({ path: file, offset = 0 }) {
        const real = await inside(file);
        const stat = await fs.stat(real);
        if (stat.isDirectory()) throw new Error(`${real} is a folder; use list_dir.`);
        const buffer = await fs.readFile(real);
        if (buffer.subarray(0, 8000).includes(0)) {
            return { path: real, size: stat.size, binary: true, note: "Binary file. For PDFs, Word or other documents, a command such as pdftotext or libreoffice --convert-to txt may extract the text." };
        }
        const text = buffer.toString("utf8");
        const start = Math.max(0, Number(offset) || 0);
        return { path: real, size: stat.size, content: text.slice(start, start + MAX_READ), next_offset: start + MAX_READ < text.length ? start + MAX_READ : null };
    },

    async search_files({ path: dir, name = "", text = "" }) {
        const root = await inside(dir);
        const nameNeedle = String(name).toLowerCase();
        const textNeedle = String(text).toLowerCase();
        const results = [];
        let visited = 0;
        async function walk(folder, depth) {
            if (results.length >= 100 || depth > 8 || visited > 20_000) return;
            const entries = await fs.readdir(folder, { withFileTypes: true }).catch(() => []);
            for (const entry of entries) {
                if (results.length >= 100) return;
                visited++;
                const full = path.join(folder, entry.name);
                if (entry.isDirectory()) {
                    if (!SKIP_DIRS.has(entry.name)) await walk(full, depth + 1);
                    continue;
                }
                if (nameNeedle && !entry.name.toLowerCase().includes(nameNeedle)) continue;
                if (textNeedle) {
                    const stat = await fs.stat(full).catch(() => null);
                    if (!stat || stat.size > 2_000_000) continue;
                    const content = await fs.readFile(full, "utf8").catch(() => "");
                    const at = content.toLowerCase().indexOf(textNeedle);
                    if (at < 0) continue;
                    const line = content.slice(0, at).split("\n").length;
                    results.push({ path: full, line, excerpt: content.slice(Math.max(0, at - 60), at + 100).replace(/\s+/g, " ") });
                } else {
                    results.push({ path: full });
                }
            }
        }
        await walk(root, 0);
        return { results, complete: results.length < 100 };
    },

    async write_file({ path: file, content = "", append = false }) {
        const real = await inside(file, { mustExist: false });
        await fs.mkdir(path.dirname(real), { recursive: true });
        if (append) await fs.appendFile(real, String(content));
        else await fs.writeFile(real, String(content));
        return { path: real, written: String(content).length, appended: Boolean(append) };
    },

    async make_dir({ path: dir }) {
        const real = await inside(dir, { mustExist: false });
        await fs.mkdir(real, { recursive: true });
        return { path: real };
    },

    async move_path({ from, to }) {
        const source = await inside(from);
        let target = await inside(to, { mustExist: false });
        const stat = await fs.stat(target).catch(() => null);
        if (stat?.isDirectory()) target = path.join(target, path.basename(source));
        if (existsSync(target)) throw new Error(`${target} already exists.`);
        await fs.mkdir(path.dirname(target), { recursive: true });
        await fs.rename(source, target);
        return { from: source, to: target };
    },

    async run_command({ command, cwd }) {
        const dir = cwd ? await inside(cwd) : (config.folders[0] ?? HOME);
        const shell = process.platform === "win32" ? "cmd.exe" : (process.env.SHELL || "/bin/sh");
        const args = process.platform === "win32" ? ["/d", "/s", "/c", command] : ["-lc", command];
        return await new Promise((resolve) => {
            const child = spawn(shell, args, { cwd: dir, env: process.env });
            let output = "";
            const add = (chunk) => { if (output.length < MAX_OUTPUT * 2) output += chunk.toString(); };
            child.stdout.on("data", add);
            child.stderr.on("data", add);
            const timer = setTimeout(() => child.kill("SIGTERM"), 120_000);
            child.on("close", (code, signal) => {
                clearTimeout(timer);
                resolve({ cwd: dir, exit_code: code, killed: signal ? `stopped after 2 minutes (${signal})` : undefined, output: cut(output, MAX_OUTPUT) });
            });
            child.on("error", (error) => {
                clearTimeout(timer);
                resolve({ cwd: dir, error: error.message });
            });
        });
    },

    async open_path({ target }) {
        const text = String(target ?? "");
        const isUrl = /^https?:\/\//i.test(text);
        const resolved = isUrl ? text : await inside(text);
        const [cmd, args] = process.platform === "darwin" ? ["open", [resolved]]
            : process.platform === "win32" ? ["cmd", ["/c", "start", "", resolved]]
                : ["xdg-open", [resolved]];
        await new Promise((resolve, reject) => execFile(cmd, args, (error) => error ? reject(error) : resolve()));
        return { opened: resolved };
    },
};

// Changes to the shared folders themselves (from the website's Computer panel).
async function shareFolder(folder) {
    const real = await fs.realpath(path.resolve(expand(folder)));
    if (!(await fs.stat(real)).isDirectory()) throw new Error(`${real} is not a folder.`);
    if (real === "/" || real === path.parse(real).root) throw new Error("The whole disk cannot be shared; choose a folder.");
    if (!config.folders.includes(real)) config.folders.push(real);
    saveConfig();
    return { shared_folders: config.folders };
}

function unshareFolder(folder) {
    config.folders = config.folders.filter((candidate) => candidate !== folder);
    saveConfig();
    return { shared_folders: config.folders };
}

// ---- Server -----------------------------------------------------------------

function send(res, status, body, origin) {
    res.writeHead(status, {
        "Content-Type": "application/json",
        ...(origin ? { "Access-Control-Allow-Origin": origin, Vary: "Origin" } : {}),
    });
    res.end(JSON.stringify(body));
}

async function readBody(req) {
    let raw = "";
    for await (const chunk of req) {
        raw += chunk;
        if (raw.length > 5_000_000) throw new Error("Request too large");
    }
    return raw ? JSON.parse(raw) : {};
}

const server = http.createServer(async (req, res) => {
    // Another site that resolves its own name to 127.0.0.1 (DNS rebinding) is turned away.
    const host = (req.headers.host ?? "").replace(/:\d+$/, "");
    if (host !== "127.0.0.1" && host !== "localhost") return send(res, 403, { error: "Wrong host" });
    const origin = typeof req.headers.origin === "string" ? req.headers.origin : "";
    if (req.method === "OPTIONS") {
        res.writeHead(204, {
            "Access-Control-Allow-Origin": origin || "*",
            "Access-Control-Allow-Methods": "GET, POST",
            "Access-Control-Allow-Headers": "Content-Type, Authorization",
            "Access-Control-Allow-Private-Network": "true",
            "Access-Control-Max-Age": "600",
            Vary: "Origin",
        });
        return res.end();
    }
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    try {
        const token = (req.headers.authorization ?? "").replace(/^Bearer\s+/i, "");
        const client = token ? config.clients.find((candidate) => candidate.tokenHash === hash(token) && candidate.origin === origin) : null;

        if (url.pathname === "/status") {
            return send(res, 200, { app: "aibot-bridge", version: VERSION, paired: Boolean(client), platform: process.platform }, origin);
        }
        if (url.pathname === "/pair" && req.method === "POST") {
            if (!origin) return send(res, 400, { error: "No origin" }, origin);
            const { code } = await readBody(req);
            if (String(code ?? "").replace(/\D/g, "") !== pairingCode) {
                // Guessing is pointless: a few wrong tries and the code changes.
                if (++wrongTries >= 5) {
                    wrongTries = 0;
                    pairingCode = newCode();
                    console.log("  Too many wrong codes; here is a new one.");
                    showCode();
                }
                return send(res, 401, { error: "Wrong code" }, origin);
            }
            const newToken = crypto.randomBytes(32).toString("hex");
            config.clients = config.clients.filter((candidate) => candidate.origin !== origin);
            config.clients.push({ origin, tokenHash: hash(newToken), since: new Date().toISOString() });
            saveConfig();
            wrongTries = 0;
            pairingCode = newCode();
            console.log(`  Paired with ${origin}. For another website or browser:`);
            showCode();
            return send(res, 200, { token: newToken }, origin);
        }
        if (!client) return send(res, 401, { error: "Not paired" }, origin);

        if (url.pathname === "/info") return send(res, 200, await tools.system_info(), origin);
        if (url.pathname === "/unpair" && req.method === "POST") {
            config.clients = config.clients.filter((candidate) => candidate !== client);
            saveConfig();
            return send(res, 200, { ok: true }, origin);
        }
        if (url.pathname === "/folders" && req.method === "POST") {
            const { add, remove } = await readBody(req);
            const result = add ? await shareFolder(add) : unshareFolder(remove);
            console.log(`  Shared folders: ${config.folders.join(", ") || "none"}`);
            return send(res, 200, result, origin);
        }
        if (url.pathname === "/tool" && req.method === "POST") {
            const { name, args } = await readBody(req);
            const tool = Object.hasOwn(tools, name) ? tools[name] : null;
            if (!tool) return send(res, 404, { error: `Unknown tool ${name}` }, origin);
            console.log(`  ${name} ${JSON.stringify(args ?? {}).slice(0, 160)}`);
            try {
                return send(res, 200, { ok: true, result: await tool(args ?? {}) }, origin);
            } catch (error) {
                return send(res, 200, { ok: false, error: error instanceof Error ? error.message : String(error) }, origin);
            }
        }
        return send(res, 404, { error: "Not found" }, origin);
    } catch (error) {
        return send(res, 400, { error: error instanceof Error ? error.message : String(error) }, origin);
    }
});

// ---- Autostart (Linux) ------------------------------------------------------

function systemd(action) {
    if (process.platform !== "linux") {
        console.log("Autostart is set up for Linux only so far. Start the bridge with: node aibot-bridge.mjs");
        process.exit(1);
    }
    const unitDir = path.join(HOME, ".config", "systemd", "user");
    const unit = path.join(unitDir, "aibot-bridge.service");
    const run = (args) => new Promise((resolve) => execFile("systemctl", ["--user", ...args], (error, stdout, stderr) => resolve(error ? stderr || error.message : stdout)));
    return (async () => {
        if (action === "install") {
            // A stable copy, so the download can be deleted.
            const home = path.join(CONFIG_DIR, "aibot-bridge.mjs");
            mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
            writeFileSync(home, readFileSync(fileURLToPath(import.meta.url)));
            mkdirSync(unitDir, { recursive: true });
            writeFileSync(unit, `[Unit]\nDescription=aibot bridge\n\n[Service]\nExecStart=${process.execPath} ${home}\nRestart=on-failure\n\n[Install]\nWantedBy=default.target\n`);
            await run(["daemon-reload"]);
            console.log(await run(["enable", "--now", "aibot-bridge.service"]));
            console.log("Installed: the bridge now runs in the background and starts at every login.");
            console.log("Pairing code:  journalctl --user -u aibot-bridge -n 20");
        } else {
            await run(["disable", "--now", "aibot-bridge.service"]);
            await fs.rm(unit, { force: true });
            await run(["daemon-reload"]);
            console.log("Removed. Your settings stay in " + CONFIG_DIR);
        }
        process.exit(0);
    })();
}

const flag = process.argv[2];
if (flag === "--install") await systemd("install");
else if (flag === "--uninstall") await systemd("uninstall");
else {
    if (flag === "--pair") {
        config.clients = [];
        saveConfig();
        console.log("Forgot all paired websites.");
    }
    server.on("error", (error) => {
        if (error.code === "EADDRINUSE") console.log(`The bridge is already running (port ${PORT} is in use).`);
        else console.error(error);
        process.exit(1);
    });
    server.listen(PORT, "127.0.0.1", () => {
        console.log(`aibot bridge ${VERSION} is running on http://127.0.0.1:${PORT}`);
        console.log(`Shared folders: ${config.folders.join(", ") || "none yet (share one on the website)"}`);
        showCode();
    });
}
