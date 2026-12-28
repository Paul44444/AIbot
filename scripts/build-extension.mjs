// Builds the Netflix extension (extension/) into extension/dist, and puts it zipped into the site's dist/
// (to download from the AIbot: /aibot-netflix.zip). Run after `vite build`.
import { build } from "esbuild";
import { zipSync } from "fflate";
import { copyFileSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";

const root = new URL("../extension/", import.meta.url).pathname;
const out = join(root, "dist");
rmSync(out, { recursive: true, force: true });
mkdirSync(out, { recursive: true });

await build({
    entryPoints: ["hook", "content", "background", "options"].map((name) => join(root, "src", `${name}.ts`)),
    outdir: out,
    bundle: true,
    format: "iife",
    target: "chrome120",
    minify: true,
    legalComments: "none",
    charset: "utf8",
    logLevel: "warning",
});
copyFileSync(join(root, "manifest.json"), join(out, "manifest.json"));
copyFileSync(join(root, "options.html"), join(out, "options.html"));

/** The icon: a red rounded square with an open white book (drawn here, so no image files are needed). */
function icon(size) {
    const crc = (bytes) => {
        let c = ~0;
        for (const byte of bytes) { c ^= byte; for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1)); }
        return ~c >>> 0;
    };
    const chunk = (type, data) => {
        const length = Buffer.alloc(4); length.writeUInt32BE(data.length);
        const body = Buffer.concat([Buffer.from(type), data]);
        const sum = Buffer.alloc(4); sum.writeUInt32BE(crc(body));
        return Buffer.concat([length, body, sum]);
    };
    const rows = [];
    const radius = size * 0.22;
    for (let y = 0; y < size; y++) {
        const row = [0];
        for (let x = 0; x < size; x++) {
            const u = (x + 0.5) / size, v = (y + 0.5) / size;
            const dx = Math.max(radius - (x + 0.5), 0, x + 0.5 - (size - radius));
            const dy = Math.max(radius - (y + 0.5), 0, y + 0.5 - (size - radius));
            const inside = dx * dx + dy * dy <= radius * radius;
            // Two pages, tilted a little, with a gap in the middle.
            const page = v > 0.3 + Math.abs(u - 0.5) * 0.18 && v < 0.74 + Math.abs(u - 0.5) * 0.12 && u > 0.18 && u < 0.82 && Math.abs(u - 0.5) > 0.025;
            const [r, g, b] = page ? [255, 255, 255] : [229, 9, 20];
            row.push(r, g, b, inside ? 255 : 0);
        }
        rows.push(Buffer.from(row));
    }
    const header = Buffer.alloc(13);
    header.writeUInt32BE(size, 0); header.writeUInt32BE(size, 4);
    header[8] = 8; header[9] = 6;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", header), chunk("IDAT", deflateSync(Buffer.concat(rows))), chunk("IEND", Buffer.alloc(0))]);
}
for (const size of [16, 48, 128]) writeFileSync(join(out, `icon${size}.png`), icon(size));

const site = new URL("../dist/", import.meta.url).pathname;
if (existsSync(site)) {
    const files = Object.fromEntries(readdirSync(out).map((name) => [`aibot-netflix/${name}`, readFileSync(join(out, name))]));
    writeFileSync(join(site, "aibot-netflix.zip"), zipSync(files, { level: 9 }));
}
console.log(`Netflix extension built: ${out}`);
