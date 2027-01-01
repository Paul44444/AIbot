// Builds the Cyberpunk 2077 mod (cyberpunk/mod) into the site's dist/ as /aibot-cyberpunk.zip: unzipped into the game's
// folder, it lands in bin/x64/plugins/cyber_engine_tweaks/mods/aibot. The dictionary goes along as cedict.tsv (the
// mod can't go online), made from the AIbot's CC-CEDICT shards: word \t pinyin \t meaning (\t pinyin \t meaning ...),
// with tone marks, the neutral reading first for particles. Run after `vite build`.
import { zipSync } from "fflate";
import { readdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";

const here = new URL("../", import.meta.url).pathname;
const mod = join(here, "cyberpunk", "mod");
const shards = join(here, "public", "dictionaries", "cedict-c0247e44fb33");
const site = join(here, "dist");

const TONES = { a: "āáǎà", e: "ēéěè", i: "īíǐì", o: "ōóǒò", u: "ūúǔù", ü: "ǖǘǚǜ" };
/** "ni3 hao3" → "nǐ hǎo", as toneMarks in extension/src/shared.ts. */
const toneMarks = (pinyin) => pinyin.replace(/([a-zü:]+)([1-5])/gi, (_all, syllable, tone) => {
    const plain = syllable.replace(/u:/g, "ü").replace(/U:/g, "Ü");
    const number = Number(tone);
    if (number === 5) return plain;
    const lower = plain.toLowerCase();
    let at = lower.search(/[ae]/);
    if (at < 0) at = lower.indexOf("ou");
    if (at < 0) for (let index = lower.length - 1; index >= 0; index--) if ("iouü".includes(lower[index])) { at = index; break; }
    if (at < 0) return plain;
    const marked = TONES[lower[at]]?.[number - 1];
    if (!marked) return plain;
    return plain.slice(0, at) + (plain[at] !== lower[at] ? marked.toUpperCase() : marked) + plain.slice(at + 1);
});

const PARTICLES = new Set(Array.from("吧吗嗎呢了的啊着著过過么麼呀啦嘛哦喔呗唄咯"));
const clean = (text) => String(text).replace(/[\t\r\n]+/g, " ");
const rows = [];
for (const name of readdirSync(shards).filter((file) => file.endsWith(".json")).sort()) {
    for (const [word, entries] of Object.entries(JSON.parse(readFileSync(join(shards, name), "utf8")))) {
        // The same reading once, its meanings together; variants ("variant of ...") after the real meanings.
        const byReading = new Map();
        for (const [pinyin, meanings] of entries) {
            const list = byReading.get(pinyin) ?? [];
            list.push(...meanings);
            byReading.set(pinyin, list);
        }
        let readings = [...byReading].map(([pinyin, meanings]) => ({
            pinyin, meanings: [...meanings.filter((m) => !/variant of/.test(m)), ...meanings.filter((m) => /variant of/.test(m))],
            onlyVariant: meanings.every((m) => /variant of|surname /i.test(m)),
        }));
        readings.sort((a, b) => Number(a.onlyVariant) - Number(b.onlyVariant));
        if (PARTICLES.has(word)) readings.sort((a, b) => Number(!/5$/.test(a.pinyin)) - Number(!/5$/.test(b.pinyin)));
        rows.push([word, ...readings.flatMap((r) => [clean(toneMarks(r.pinyin)), clean(r.meanings.join("; "))])].join("\t"));
    }
}

const dictionary = Buffer.from(rows.join("\n") + "\n");
const readme = `AIbot für Cyberpunk 2077
========================

Chinesische Untertitel mit Pinyin in einem eigenen Fenster. Mit offenem CET-Overlay zeigt die Maus auf einem Wort
dessen Bedeutung, ein Klick nimmt es in die Vokabelliste. Die deutsche Zeile darunter und die Vokabeln in der
AIbot-Cloud kommen vom Begleiter (AIbot-Begleiter.cmd), der beim Spielen nebenher läuft.

Voraussetzung: Cyber Engine Tweaks (CET), https://www.nexusmods.com/cyberpunk2077/mods/107
Spiel: Einstellungen > Sprache > Untertitel: Chinesisch (vereinfacht), Untertitel an.

Tasten
  CET-Overlay-Taste (beim ersten CET-Start festgelegt): Overlay auf/zu. Offen: Maus auf ein Wort = Bedeutung,
  Klick = merken, Knöpfe < > für frühere Zeilen, „Vokabeln“ für die Liste. Das Spiel hält solange an.
  Weitere Tasten (vorige/nächste Zeile, Fenster ein/aus) im Overlay unter „Bindings“ > AIbot festlegen.

Chinesische Schrift als Kästchen? Im Overlay unter „Settings“ bei Font die Glyph ranges auf „ChineseFull“
(oder „ChineseSimplifiedCommon“) stellen, evtl. als Font-Pfad C:\\Windows\\Fonts\\msyh.ttc eintragen, Spiel neu starten.

Dateien hier: words.tsv (deine Wörter), translations.tsv (übersetzte Zeilen), passwort.dat (dein AIbot-Passwort,
verschlüsselt für deinen Windows-Benutzer). Passwort ändern: passwort.dat löschen, Begleiter neu starten.

Wörterbuch: CC-CEDICT (https://www.mdbg.net/chinese/dictionary?page=cc-cedict), Lizenz CC BY-SA 4.0.
`;
const place = "bin/x64/plugins/cyber_engine_tweaks/mods/aibot/";
const files = {
    [`${place}init.lua`]: readFileSync(join(mod, "init.lua")),
    // With a BOM, so Windows PowerShell 5 reads the umlauts as UTF-8.
    [`${place}AIbot-Begleiter.ps1`]: Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), readFileSync(join(mod, "AIbot-Begleiter.ps1"))]),
    [`${place}AIbot-Begleiter.cmd`]: readFileSync(join(mod, "AIbot-Begleiter.cmd")),
    [`${place}cedict.tsv`]: dictionary,
    [`${place}LIESMICH.txt`]: Buffer.from(readme.replace(/\n/g, "\r\n")),
};
if (!existsSync(site)) throw new Error("dist/ missing: run vite build first");
writeFileSync(join(site, "aibot-cyberpunk.zip"), zipSync(files, { level: 9 }));
console.log(`aibot-cyberpunk.zip: ${rows.length} dictionary words`);
