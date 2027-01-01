/**
 * On a Netflix episode: its Chinese subtitles in our own line (simplified characters, pinyin above the words, each word
 * translated on hover, a click keeps it), the translation in a second line, ←/→ a short step back or on, shift+←/→ the previous or next line, and the
 * vocabulary of the episode at the side; a click on a word there goes back to where it was picked.
 */
import * as OpenCC from "opencc-js/t2cn";
import {
    DEFAULT_SETTINGS, netflixVideo, toneMarks, videoKey, wordKey,
    type HistoryEntry, type Library, type LibraryEntry, type Settings, type VocabWord,
} from "./shared";

type Track = { language: string; label: string; kind: string; forced: boolean; url: string; format: "vtt" | "ttml" };
type Cue = { start: number; end: number; text: string };
type WordInfo = { word: string; pronunciation: string; translation: string; source: "dictionary" | "ai" };
type DictionaryEntry = [pronunciation: string, definitions: string[]];
type Shard = Record<string, DictionaryEntry[]>;

const SOURCE = "aibot-netflix";
const toSimplified = OpenCC.Converter({ from: "tw", to: "cn" });

/* ---------- talking to the background and to Netflix's page ---------- */

async function ask<T>(request: object): Promise<T> {
    const answer = await chrome.runtime.sendMessage(request) as T & { error?: string };
    if (answer && typeof answer === "object" && "error" in answer && answer.error) throw new Error(answer.error);
    return answer;
}

function seek(seconds: number) {
    window.postMessage({ source: `${SOURCE}-command`, type: "seek", seconds }, location.origin);
}

/* ---------- settings and library (chrome.storage, shared with the background's sync) ---------- */

let settings: Settings = { ...DEFAULT_SETTINGS };
let library: Library = {};

async function loadStorage() {
    const stored = await chrome.storage.local.get(["settings", "library"]);
    settings = { ...DEFAULT_SETTINGS, ...(stored.settings ?? {}) };
    library = (stored.library as Library | undefined) ?? {};
}

chrome.storage.onChanged.addListener((changes, area) => {
    if (area !== "local") return;
    if (changes.settings) {
        const before = settings.translation;
        settings = { ...DEFAULT_SETTINGS, ...(changes.settings.newValue ?? {}) };
        if (before !== settings.translation) void chooseTracks();
        render(true);
    }
    if (changes.library) { library = (changes.library.newValue as Library | undefined) ?? {}; renderVocab(); }
    if (changes.syncState) renderVocab();
});

const nextChange = (id: string) => Math.max(Date.now(), (library[id]?.updatedAt ?? 0) + 1);

async function change(entries: LibraryEntry[]) {
    // Read first: the background may have merged the server's library meanwhile.
    library = ((await chrome.storage.local.get("library")).library as Library | undefined) ?? {};
    for (const entry of entries) library[entry.id] = entry;
    await chrome.storage.local.set({ library });
    renderVocab();
}

function vocabulary(video: string): VocabWord[] {
    return Object.values(library)
        .flatMap((entry) => "kind" in entry && entry.kind === "word" && entry.video === video ? [entry.data] : [])
        .sort((a, b) => a.at - b.at);
}

function netflixWords(): { video: string; word: VocabWord }[] {
    return Object.values(library)
        .flatMap((entry) => "kind" in entry && entry.kind === "word" && entry.video.startsWith("nf-") ? [{ video: entry.video, word: entry.data }] : [])
        .sort((a, b) => b.word.addedAt - a.word.addedAt);
}

function videoTitle(video: string) {
    const entry = library[videoKey(video)];
    return entry && "kind" in entry && entry.kind === "video" ? entry.data.title : "Netflix";
}

/** The title shown in Netflix's player (only there while its controls are visible). */
function shownTitle() {
    const element = document.querySelector('[data-uia="video-title"]');
    if (!element) return "";
    const parts = [...element.querySelectorAll("h4, span")].map((part) => part.textContent?.trim() ?? "").filter(Boolean);
    return (parts.length ? parts.join(" · ") : element.textContent?.trim() ?? "").slice(0, 300);
}

let rememberedAt = 0;
function rememberEpisode() {
    if (!movieId) return;
    const video = netflixVideo(movieId);
    const id = videoKey(video);
    const known = library[id] && "kind" in library[id] ? (library[id] as Extract<LibraryEntry, { kind: "video" }>).data : undefined;
    const title = shownTitle() || known?.title || document.title.replace(/\s*[-|]\s*Netflix\s*$/i, "") || "Netflix";
    const duration = Math.round(currentVideo()?.duration || known?.duration || 0);
    // Once per hour of watching, or when the title becomes known.
    if (known && known.title === title && Date.now() - rememberedAt < 3_600_000 && Date.now() - known.watchedAt < 3_600_000) return;
    rememberedAt = Date.now();
    const data: HistoryEntry = {
        id: video, title, channelTitle: "Netflix", thumbnail: "", duration: Number.isFinite(duration) ? duration : 0,
        watchedAt: Date.now(), firstWatchedAt: known?.firstWatchedAt ?? known?.watchedAt ?? Date.now(),
    };
    void change([{ id, updatedAt: nextChange(id), kind: "video", data }]);
}

async function addWord(word: string, info: WordInfo | null, cue: Cue) {
    if (!movieId) return;
    const video = netflixVideo(movieId);
    const key = wordKey(video, word);
    const before = library[key];
    // Kept already: it keeps the place where it was first clicked.
    if (before && "kind" in before) { flash(`„${word}“ ist schon in der Liste`); return; }
    rememberEpisode();
    const data: VocabWord = {
        word, pronunciation: info ? toneMarks(info.pronunciation) : "", translation: info?.translation ?? "",
        at: Math.round(cue.start * 100) / 100, line: cue.text.slice(0, 400), addedAt: Date.now(),
    };
    await change([{ id: key, updatedAt: nextChange(key), kind: "word", video, data }]);
    flash(`„${word}“ gemerkt`);
}

function removeWord(video: string, word: string) {
    const key = wordKey(video, word);
    void change([{ id: key, updatedAt: nextChange(key), deleted: true }]);
}

/* ---------- the dictionary (CC-CEDICT, from the AIbot) ---------- */

const shards = new Map<string, Shard>();
const shardRequests = new Map<string, Promise<Shard | null>>();
const shardOf = (word: string) => /\p{Script=Han}/u.test(word) ? ((word.codePointAt(0) ?? 0) % 256).toString(16).padStart(2, "0") : null;

function loadShard(id: string) {
    if (shards.has(id)) return Promise.resolve(shards.get(id)!);
    if (!shardRequests.has(id)) {
        shardRequests.set(id, ask<{ shard: Shard }>({ type: "dictionary", shard: id })
            .then(({ shard }) => { shards.set(id, shard); return shard; })
            .catch(() => { shardRequests.delete(id); return null; }));
    }
    return shardRequests.get(id)!;
}

const loadDictionaryFor = (text: string) => Promise.all([...new Set(Array.from(text).map(shardOf).filter((id): id is string => Boolean(id)))].map(loadShard));
const inDictionary = (word: string) => Boolean(shardOf(word) && shards.get(shardOf(word)!)?.[word]?.length);
const isHan = (text: string) => /^\p{Script=Han}+$/u.test(text);

function dictionaryInfo(word: string): WordInfo | null {
    const entries = shardOf(word) ? shards.get(shardOf(word)!)?.[word] : undefined;
    if (!entries?.length) return null;
    const ordered = [...entries].sort((a, b) => Number(/^[A-Z]/.test(a[0])) - Number(/^[A-Z]/.test(b[0])));
    const definitions = [...new Set(ordered.flatMap((entry) => entry[1]))].filter((definition) => !definition.startsWith("CL:"));
    return {
        word,
        pronunciation: [...new Set(ordered.map((entry) => entry[0]))].join(" / "),
        translation: definitions.slice(0, 6).join("; "),
        source: "dictionary",
    };
}

function longestWords(text: string) {
    const chars = Array.from(text);
    const words: string[] = [];
    for (let at = 0; at < chars.length;) {
        let size = Math.min(6, chars.length - at);
        while (size > 1 && !inDictionary(chars.slice(at, at + size).join(""))) size--;
        words.push(chars.slice(at, at + size).join(""));
        at += size;
    }
    return words;
}

function fromParts(word: string): WordInfo | null {
    const infos = longestWords(word).map(dictionaryInfo);
    if (infos.length < 2 || infos.some((info) => !info)) return null;
    return {
        word,
        pronunciation: infos.map((info) => info!.pronunciation.split(" / ")[0]).join(" "),
        translation: infos.map((info) => `${info!.word}: ${info!.translation.split("; ").slice(0, 2).join("; ")}`).join(" · "),
        source: "dictionary",
    };
}

type Segment = { segment: string; isWordLike?: boolean };
const segmenter = new Intl.Segmenter("zh", { granularity: "word" });

/** The browser's word split, mended by the dictionary (as in the AIbot: src/utils/wordLookup.ts). */
function splitLine(text: string): Segment[] {
    const result: Segment[] = [...segmenter.segment(text)].map(({ segment, isWordLike }) => ({ segment, isWordLike }));
    const han = (part?: Segment) => Boolean(part?.isWordLike && isHan(part.segment));
    for (let index = 0; index + 1 < result.length; index++) {
        const [a, b] = [result[index], result[index + 1]];
        if (han(a) && han(b) && Array.from(a.segment).length === 1 && Array.from(b.segment).length === 1 && inDictionary(a.segment + b.segment)) {
            result.splice(index, 2, { segment: a.segment + b.segment, isWordLike: true });
        }
    }
    for (let index = 0; index < result.length; index++) {
        const part = result[index];
        if (!part.isWordLike || !isHan(part.segment) || inDictionary(part.segment)) continue;
        const before = index > 0 && han(result[index - 1]) ? 1 : 0;
        const after = index + 1 < result.length && han(result[index + 1]) ? 1 : 0;
        const window = result.slice(index - before, index + 1 + after).map((other) => other.segment).join("");
        const words = longestWords(window);
        if (!words.some((word) => Array.from(word).length > 1)) continue;
        result.splice(index - before, before + 1 + after, ...words.map((word) => ({ segment: word, isWordLike: true })));
        index = index - before + words.length - 1;
    }
    return result;
}

const aiInfos = new Map<string, Promise<WordInfo | null>>();
async function lookup(word: string, context: string): Promise<WordInfo | null> {
    await loadDictionaryFor(word);
    const known = dictionaryInfo(word);
    if (known) return known;
    const key = `${word}\n${context}`;
    if (!aiInfos.has(key)) {
        aiInfos.set(key, ask<{ info: WordInfo }>({ type: "wordInfo", word, context })
            .then(({ info }) => ({ ...info, source: "ai" as const }))
            .catch(() => fromParts(word)));
    }
    return aiInfos.get(key)!;
}

/** Particles: in a line almost always in the neutral tone (吧 ba, not bā as in "bar"). */
const PARTICLES = new Set(Array.from("吧吗嗎呢了的啊着著过過么麼呀啦嘛哦喔呗唄咯"));

/** A word's reading in tone marks, for above it: the first in the dictionary, the neutral one for particles. */
function pinyinOf(word: string) {
    const info = dictionaryInfo(word) ?? fromParts(word);
    if (!info) return "";
    const readings = info.pronunciation.split(" / ");
    const reading = PARTICLES.has(word) ? readings.find((item) => /5$/.test(item)) ?? readings[0] : readings[0];
    return toneMarks(reading).toLowerCase();
}

/* ---------- subtitles ---------- */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: "\"", apos: "'", nbsp: " ", lrm: "", rlm: "" };
const clean = (text: string) => text
    .replace(/<br\s*\/?>/gi, " ").replace(/<[^>]+>/g, "")
    .replace(/&(#\d+|#x[0-9a-f]+|\w+);/gi, (all, name: string) => name.startsWith("#x") ? String.fromCodePoint(parseInt(name.slice(2), 16))
        : name.startsWith("#") ? String.fromCodePoint(Number(name.slice(1))) : ENTITIES[name.toLowerCase()] ?? all)
    .replace(/[\u200e\u200f\u202a-\u202e]/g, "").replace(/\s+/g, " ").trim();

function vttTime(value: string) {
    const parts = value.trim().split(":").map(Number);
    return parts.reduce((sum, part) => sum * 60 + part, 0);
}

export function parseVtt(text: string): Cue[] {
    const cues: Cue[] = [];
    for (const block of text.replace(/\r/g, "").split(/\n{2,}/)) {
        const lines = block.split("\n");
        const timing = lines.findIndex((line) => line.includes("-->"));
        if (timing < 0) continue;
        const [from, to] = lines[timing].split("-->");
        const body = clean(lines.slice(timing + 1).join("\n"));
        if (body) cues.push({ start: vttTime(from), end: vttTime(to.trim().split(/\s+/)[0]), text: body });
    }
    return cues.sort((a, b) => a.start - b.start);
}

function parseTtml(text: string): Cue[] {
    const xml = new DOMParser().parseFromString(text, "text/xml");
    const root = xml.documentElement;
    const tickRate = Number(root.getAttribute("ttp:tickRate") ?? root.getAttributeNS("http://www.netflix.com/ns/ttml#parameter", "tickRate")) || 10_000_000;
    const time = (value: string | null) => {
        if (!value) return 0;
        if (value.endsWith("t")) return Number(value.slice(0, -1)) / tickRate;
        if (value.endsWith("ms")) return Number(value.slice(0, -2)) / 1000;
        if (value.endsWith("s")) return Number(value.slice(0, -1));
        return vttTime(value);
    };
    const cues: Cue[] = [];
    for (const p of xml.getElementsByTagName("p")) {
        const body = clean(new XMLSerializer().serializeToString(p));
        if (body) cues.push({ start: time(p.getAttribute("begin")), end: time(p.getAttribute("end")), text: body });
    }
    return cues.sort((a, b) => a.start - b.start);
}

/** Lines that overlap are shown together (two speakers). */
function cueAt(cues: Cue[], time: number): { index: number; cue: Cue | null } {
    let low = 0;
    let high = cues.length - 1;
    let index = -1;
    while (low <= high) {
        const middle = (low + high) >> 1;
        if (cues[middle].start <= time) { index = middle; low = middle + 1; } else high = middle - 1;
    }
    if (index < 0) return { index, cue: null };
    const showing = [];
    for (let at = index; at >= 0 && at > index - 4; at--) if (cues[at].start <= time && time < cues[at].end) showing.unshift(cues[at]);
    if (!showing.length) return { index, cue: null };
    return { index, cue: { start: showing[0].start, end: Math.max(...showing.map((cue) => cue.end)), text: showing.map((cue) => cue.text).join(" ") } };
}

const tracksByMovie = new Map<string, Track[]>();
let movieId = "";
let chinese: Cue[] = [];
let translation: Cue[] = [];
let trackInfo = "";
let loadingFor = "";

function pick(tracks: Track[], prefix: RegExp) {
    const fitting = tracks.filter((track) => prefix.test(track.language) && !track.forced);
    const score = (track: Track) => (/hans|cn|sg/i.test(track.language) ? 4 : 0) + (/subtitles/i.test(track.kind) ? 2 : 0) + (track.format === "vtt" ? 1 : 0);
    return fitting.sort((a, b) => score(b) - score(a))[0];
}

async function loadCues(track: Track) {
    const { text } = await ask<{ text: string }>({ type: "fetchText", url: track.url });
    return track.format === "vtt" ? parseVtt(text) : parseTtml(text);
}

/** Tracks Netflix announced under another id (or none): taken if they came while this episode is open. */
let latest: { tracks: Track[]; at: number } | null = null;
let enteredAt = 0;

async function chooseTracks() {
    const tracks = tracksByMovie.get(movieId) ?? (latest && latest.at >= enteredAt - 15_000 ? latest.tracks : undefined);
    if (!tracks) return;
    const wanted = `${movieId}:${settings.translation}`;
    if (loadingFor === wanted) return;
    loadingFor = wanted;
    const zh = pick(tracks, /^(zh|cmn|yue)/i);
    const other = pick(tracks, settings.translation === "German" ? /^de/i : /^en/i) ?? pick(tracks, /^en/i);
    try {
        const [zhCues, otherCues] = await Promise.all([zh ? loadCues(zh) : [], other ? loadCues(other) : []]);
        if (loadingFor !== wanted) return;
        chinese = zhCues.map((cue) => ({ ...cue, text: toSimplified(cue.text) }));
        translation = otherCues;
        trackInfo = zh ? `${zh.label}${other ? ` + ${other.label}` : ""}` : "";
        setStatus(zh ? "" : "Diese Folge hat keine chinesischen Untertitel.");
        void loadDictionaryFor(chinese.slice(0, 60).map((cue) => cue.text).join(""));
    } catch (error) {
        loadingFor = "";
        setStatus(`Untertitel konnten nicht geladen werden (${error instanceof Error ? error.message : error}).`);
    }
    render(true);
}

window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== SOURCE || event.data.type !== "tracks") return;
    const tracks = (event.data.tracks as Track[]).filter((track) => typeof track.url === "string");
    tracksByMovie.set(String(event.data.movieId), tracks);
    latest = { tracks, at: Date.now() };
    if (String(event.data.movieId) === movieId || !tracksByMovie.has(movieId)) { loadingFor = ""; void chooseTracks(); }
});

/** When the tracks could not be read: the line Netflix shows (with Chinese chosen in Netflix's menu). */
function shownLine(): string {
    const container = document.querySelector(".player-timedtext");
    return container ? clean(container.innerHTML) : "";
}

/* ---------- the overlay ---------- */

/** The vocabulary list's width: the film makes room for it (Netflix's player gets narrower). */
const PANEL_WIDTH = 360;

const host = document.createElement("div");
host.id = "aibot-netflix";
const shadow = host.attachShadow({ mode: "open" });
shadow.innerHTML = `
<style>
  :host { all: initial; }
  .line { position: fixed; left: 50%; bottom: 11%; transform: translateX(-50%); max-width: 86vw; z-index: 2147483000;
    text-align: center; font-family: "Noto Sans SC", "PingFang SC", "Microsoft YaHei", system-ui, sans-serif; pointer-events: auto; }
  .zh { display: inline-block; padding: .15em .45em; border-radius: 10px; background: rgba(0,0,0,.55); color: #fff;
    font-size: clamp(22px, 2.6vw, 44px); line-height: 1.55; text-shadow: 0 1px 3px #000; }
  .zh ruby { ruby-position: over; }
  .zh rt { font-size: .38em; color: #ffd76a; letter-spacing: .02em; }
  .w { cursor: pointer; border-radius: 6px; padding: 0 .04em; transition: background .1s; }
  .w:hover, .w.active { background: rgba(229,9,20,.75); }
  .w.saved { box-shadow: inset 0 -.12em 0 #ffd76a; }
  .tr { display: block; margin: .35em auto 0; width: fit-content; max-width: 80vw; padding: .1em .5em; border-radius: 8px;
    background: rgba(0,0,0,.45); color: #ddd; font: 500 clamp(14px, 1.3vw, 22px)/1.4 system-ui, sans-serif; }
  .tr.hidden { filter: blur(6px); cursor: pointer; }
  .tip { position: fixed; z-index: 2147483002; max-width: 360px; padding: 10px 12px; border-radius: 12px; background: #141414f2;
    color: #eee; font: 14px/1.4 system-ui, sans-serif; box-shadow: 0 8px 30px #000a; border: 1px solid #ffffff22; pointer-events: none; }
  .tip b { font-size: 22px; font-family: "Noto Sans SC", "PingFang SC", system-ui, sans-serif; margin-right: 8px; }
  .tip .py { color: #ffd76a; font-size: 16px; }
  .tip .tl { margin-top: 4px; }
  .tip small { display: block; margin-top: 6px; color: #999; }
  .toggle { position: fixed; top: 84px; right: 18px; z-index: 2147483001; display: flex; gap: 6px; align-items: center;
    padding: 8px 12px; border-radius: 999px; border: 1px solid #ffffff33; background: rgba(20,20,20,.7); color: #fff;
    font: 600 14px system-ui, sans-serif; cursor: pointer; opacity: .55; transition: opacity .2s; }
  .toggle:hover { opacity: 1; }
  .toggle.open { display: none; }
  .toggle .count { background: #e50914; border-radius: 999px; padding: 0 7px; font-size: 12px; }
  .panel { position: fixed; top: 0; right: 0; bottom: 0; width: ${PANEL_WIDTH}px; z-index: 2147483001; display: none;
    flex-direction: column; background: #141414; color: #eee; border-left: 1px solid #ffffff22;
    font: 14px/1.4 system-ui, sans-serif; overflow: hidden; }
  .line.narrow { left: calc((100vw - ${PANEL_WIDTH}px) / 2); max-width: calc(100vw - ${PANEL_WIDTH + 40}px); }
  .head { position: relative; }
  .close { position: absolute; top: 8px; right: 8px; border: 0; background: none; color: #aaa; font-size: 22px; cursor: pointer; line-height: 1; }
  .close:hover { color: #fff; }
  .panel.open { display: flex; }
  .head { padding: 12px 14px 8px; border-bottom: 1px solid #ffffff1a; }
  .head h3 { margin: 0 28px 6px 0; font-size: 15px; }
  .tabs { display: flex; gap: 6px; }
  .tabs button, .foot button { border: 1px solid #ffffff2a; background: transparent; color: #ccc; border-radius: 999px;
    padding: 3px 10px; font: inherit; font-size: 12px; cursor: pointer; }
  .tabs button.on { background: #e50914; border-color: #e50914; color: #fff; }
  ol { list-style: none; margin: 0; padding: 6px; overflow-y: auto; flex: 1; }
  li { display: grid; grid-template-columns: 1fr auto; gap: 2px 8px; padding: 8px 10px; border-radius: 10px; cursor: pointer; }
  li:hover { background: #ffffff12; }
  li .word { font-size: 20px; font-family: "Noto Sans SC", "PingFang SC", system-ui, sans-serif; }
  li .word span { font-size: 13px; color: #ffd76a; margin-left: 8px; font-family: system-ui, sans-serif; }
  li .meaning { grid-column: 1 / -1; color: #ccc; font-size: 13px; }
  li .context { grid-column: 1 / -1; color: #888; font-size: 12px; }
  li .side { display: flex; gap: 6px; align-items: center; }
  li .when { color: #888; font-size: 12px; }
  li .del { visibility: hidden; border: 0; background: none; color: #aaa; cursor: pointer; font-size: 16px; padding: 0 2px; }
  li:hover .del { visibility: visible; }
  li .del:hover { color: #e50914; }
  .empty { padding: 18px 14px; color: #999; }
  .foot { padding: 8px 12px; border-top: 1px solid #ffffff1a; color: #888; font-size: 12px; display: flex; gap: 8px; align-items: center; justify-content: space-between; }
  .status { position: fixed; top: 130px; right: 18px; z-index: 2147483001; max-width: 320px; padding: 8px 12px; border-radius: 10px;
    background: rgba(20,20,20,.85); color: #ddd; font: 13px/1.4 system-ui, sans-serif; display: none; }
  .status.show { display: block; }
  .panel.open ~ .status { display: none; }
  .flash { position: fixed; left: 50%; top: 18%; transform: translateX(-50%); z-index: 2147483003; padding: 8px 16px; border-radius: 999px;
    background: #e50914; color: #fff; font: 600 15px system-ui, sans-serif; opacity: 0; transition: opacity .25s; pointer-events: none; }
  .flash.show { opacity: 1; }
</style>
<div class="line" part="line"><div class="zh"></div><span class="tr"></span></div>
<button class="toggle" type="button" title="Vokabelliste (Taste V)">📖 Vokabeln <span class="count">0</span></button>
<aside class="panel">
  <div class="head"><button type="button" class="close" title="Schließen (Taste V)">×</button><h3></h3><div class="tabs"><button type="button" data-tab="episode" class="on">Diese Folge</button><button type="button" data-tab="all">Alle Netflix-Wörter</button></div></div>
  <ol></ol>
  <div class="foot"><span class="sync"></span><button type="button" class="settings">Einstellungen</button></div>
</aside>
<div class="status"></div>
<div class="tip" hidden></div>
<div class="flash"></div>`;

const $ = <T extends Element>(selector: string) => shadow.querySelector(selector) as T;
const lineBox = $<HTMLDivElement>(".line");
const zhBox = $<HTMLDivElement>(".zh");
const trBox = $<HTMLSpanElement>(".tr");
const tip = $<HTMLDivElement>(".tip");
const toggle = $<HTMLButtonElement>(".toggle");
const panel = $<HTMLElement>(".panel");
const list = $<HTMLOListElement>("ol");
const statusBox = $<HTMLDivElement>(".status");
const flashBox = $<HTMLDivElement>(".flash");
let tab: "episode" | "all" = "episode";

// Netflix pauses or plays on a click anywhere in its player: clicks on our parts stay ours.
for (const type of ["click", "mousedown", "mouseup", "pointerdown", "pointerup", "dblclick", "wheel"]) {
    host.addEventListener(type, (event) => event.stopPropagation());
}

let flashTimer: ReturnType<typeof setTimeout> | undefined;
function flash(text: string) {
    flashBox.textContent = text;
    flashBox.classList.add("show");
    clearTimeout(flashTimer);
    flashTimer = setTimeout(() => flashBox.classList.remove("show"), 1400);
}

function setStatus(text: string) {
    statusBox.textContent = text;
    statusBox.classList.toggle("show", Boolean(text));
}

const style = document.createElement("style");
style.textContent = `html.aibotHidesNetflixSubtitles .player-timedtext { visibility: hidden !important; }`;

/** In fullscreen only the fullscreen element is shown: the overlay goes inside it. */
function place() {
    if (!location.pathname.startsWith("/watch")) { host.remove(); return; }
    const parent = document.fullscreenElement ?? document.body;
    if (host.parentElement !== parent) parent.appendChild(host);
    if (!style.isConnected) document.head.appendChild(style);
}
document.addEventListener("fullscreenchange", place);

/* ---------- the line ---------- */

const currentVideo = () => document.querySelector<HTMLVideoElement>("video");
let shownKey = "";
let currentCue: Cue | null = null;
let currentIndex = -1;
let pausedByHover = false;
let pausedAtLine = -1;
let fallbackStart = 0;

function savedWords() {
    return movieId ? new Set(vocabulary(netflixVideo(movieId)).map((word) => word.word)) : new Set<string>();
}

function renderLine(cue: Cue) {
    zhBox.replaceChildren();
    const saved = savedWords();
    for (const part of splitLine(cue.text)) {
        if (!part.isWordLike || !/[\p{L}\p{N}]/u.test(part.segment)) { zhBox.append(part.segment); continue; }
        const word = document.createElement("span");
        word.className = `w${saved.has(part.segment) ? " saved" : ""}`;
        word.dataset.word = part.segment;
        const pinyin = settings.pinyin && isHan(part.segment) ? pinyinOf(part.segment) : "";
        if (pinyin) {
            const ruby = document.createElement("ruby");
            ruby.append(part.segment);
            const rt = document.createElement("rt");
            rt.textContent = pinyin;
            ruby.append(rt);
            word.append(ruby);
        } else word.textContent = part.segment;
        zhBox.append(word);
    }
}

function render(force = false) {
    place();
    // Netflix's own line stays hidden while ours is on (without the tracks, ours is read from it).
    document.documentElement.classList.toggle("aibotHidesNetflixSubtitles", settings.enabled && location.pathname.startsWith("/watch"));
    const video = currentVideo();
    if (!video || !settings.enabled || !location.pathname.startsWith("/watch")) { lineBox.style.display = "none"; return; }
    const time = video.currentTime;
    let cue: Cue | null;
    if (chinese.length) {
        const found = cueAt(chinese, time);
        cue = found.cue;
        currentIndex = found.index;
        // Pause at the end of each line, if wanted (once per line).
        if (settings.autoPause && !video.paused && currentCue && currentIndex >= 0 && pausedAtLine !== currentIndex
            && time >= chinese[currentIndex].end - 0.12 && time < chinese[currentIndex].end + 0.4) {
            pausedAtLine = currentIndex;
            video.pause();
        }
    } else {
        const text = toSimplified(shownLine());
        if (text !== currentCue?.text) fallbackStart = Math.max(0, time - 0.3);
        cue = text ? { start: fallbackStart, end: time + 1, text } : null;
    }
    const translated = !cue ? "" : translation.length
        ? cueAt(translation, (cue.start + Math.min(cue.end, cue.start + 2)) / 2).cue?.text ?? cueAt(translation, time).cue?.text ?? ""
        : translatedByAi(cue.text);
    const key = `${cue?.start}|${cue?.text}|${translated}`;
    currentCue = cue;
    if (!force && key === shownKey) return;
    shownKey = key;
    lineBox.style.display = cue ? "" : "none";
    tip.hidden = true;
    if (!cue) return;
    renderLine(cue);
    trBox.textContent = translated;
    trBox.style.display = translated ? "" : "none";
    // A line whose dictionary parts are not loaded yet: shown again once they are (split and pinyin by the dictionary).
    if (Array.from(cue.text).some((char) => shardOf(char) && !shards.has(shardOf(char)!))) {
        void loadDictionaryFor(cue.text).then(() => { if (shownKey === key) render(true); });
    }
}

/** Without a translation track (only the line Netflix shows is known): the line translated by the AI, once each. */
const aiLines = new Map<string, string | null>();
function translatedByAi(line: string): string {
    const key = `${settings.translation}\n${line}`;
    if (aiLines.has(key)) return aiLines.get(key) ?? "";
    aiLines.set(key, null);
    if (aiLines.size > 800) aiLines.delete(aiLines.keys().next().value!);
    void ask<{ translation: string }>({ type: "translateLine", line, target: settings.translation })
        .then(({ translation: text }) => { aiLines.set(key, text); if (currentCue?.text === line) render(true); })
        .catch(() => aiLines.delete(key));
    return "";
}

/* ---------- hover and click on words ---------- */

let hovered: HTMLElement | null = null;

async function showTip(element: HTMLElement) {
    const word = element.dataset.word!;
    const context = currentCue?.text ?? word;
    const box = element.getBoundingClientRect();
    tip.hidden = false;
    tip.innerHTML = "";
    const head = document.createElement("div");
    const b = document.createElement("b");
    b.textContent = word;
    const py = document.createElement("span");
    py.className = "py";
    py.textContent = "…";
    head.append(b, py);
    const meaning = document.createElement("div");
    meaning.className = "tl";
    const hint = document.createElement("small");
    hint.textContent = savedWords().has(word) ? "Schon in der Vokabelliste" : "Klick: in die Vokabelliste";
    tip.append(head, meaning, hint);
    const position = () => {
        const width = tip.offsetWidth;
        tip.style.left = `${Math.min(window.innerWidth - width - 8, Math.max(8, box.left + box.width / 2 - width / 2))}px`;
        tip.style.top = `${Math.max(8, box.top - tip.offsetHeight - 10)}px`;
    };
    position();
    const info = await lookup(word, context);
    if (hovered !== element) return;
    py.textContent = info ? toneMarks(info.pronunciation) : "";
    meaning.textContent = info?.translation || "Keine Übersetzung gefunden";
    if (info?.source === "ai") hint.textContent += " · Übersetzung von der KI";
    position();
}

zhBox.addEventListener("mouseover", (event) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>(".w");
    if (!element || element === hovered) return;
    hovered = element;
    void showTip(element);
});
zhBox.addEventListener("mouseout", (event) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>(".w");
    if (element && !element.contains(event.relatedTarget as Node)) { hovered = null; tip.hidden = true; }
});
zhBox.addEventListener("click", async (event) => {
    const element = (event.target as HTMLElement).closest<HTMLElement>(".w");
    const cue = currentCue;
    if (!element || !cue) return;
    const word = element.dataset.word!;
    element.classList.add("saved");
    await addWord(word, await lookup(word, cue.text), cue);
});

// While the mouse is over the line, the video waits.
lineBox.addEventListener("mouseenter", () => {
    const video = currentVideo();
    if (video && !video.paused) { video.pause(); pausedByHover = true; }
});
lineBox.addEventListener("mouseleave", () => {
    const video = currentVideo();
    tip.hidden = true;
    hovered = null;
    if (video && pausedByHover) void video.play();
    pausedByHover = false;
});

/* ---------- keys: ←/→ a short step (as in AIbot's YouTube player), shift+←/→ previous/next line, V the list ---------- */

const STEP = 5 / 3;

window.addEventListener("keydown", (event) => {
    if (!location.pathname.startsWith("/watch") || !settings.enabled) return;
    const target = event.target as HTMLElement | null;
    if (target && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName))) return;
    if (event.ctrlKey || event.metaKey || event.altKey) return;
    if (event.key === "v" || event.key === "V") {
        event.stopImmediatePropagation();
        setPanel(!panel.classList.contains("open"));
        return;
    }
    if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
    const video = currentVideo();
    if (!video) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    pausedAtLine = -1;
    if (!event.shiftKey || !chinese.length) {
        // Netflix's own 10 s are too far for listening again: a sixth of it.
        const to = video.currentTime + (event.key === "ArrowLeft" ? -STEP : STEP);
        seek(Math.max(0, Math.min(to, (video.duration || Infinity) - 0.5)));
        return;
    }
    const { index } = cueAt(chinese, video.currentTime);
    let to: number;
    if (event.key === "ArrowLeft") {
        // Within the first second of a line: the one before; else the start of this one.
        to = index >= 0 && video.currentTime - chinese[index].start > 1 ? index : Math.max(0, index - 1);
    } else to = Math.min(chinese.length - 1, index + 1);
    seek(chinese[to].start + 0.02);
}, true);

/* ---------- the vocabulary list ---------- */

function formatTime(seconds: number) {
    const whole = Math.max(0, Math.floor(seconds));
    const hours = Math.floor(whole / 3600);
    const rest = `${Math.floor((whole % 3600) / 60)}`.padStart(hours ? 2 : 1, "0") + `:${`${whole % 60}`.padStart(2, "0")}`;
    return hours ? `${hours}:${rest}` : rest;
}

function setPanel(open: boolean) {
    panel.classList.toggle("open", open);
    toggle.classList.toggle("open", open);
    lineBox.classList.toggle("narrow", open);
    squeeze();
    renderVocab();
    // Words picked on another computer: asked for when the list is opened.
    if (open) void ask({ type: "sync" }).catch(() => {});
}

/**
 * With the list open, Netflix's player is made narrower so the list sits beside the film, not over it: every element
 * around the video that spans the screen gets the screen's width less the list's (the fullscreen element itself keeps
 * the whole screen; what is inside it makes room). Done again every second, as Netflix redraws its player.
 */
const squeezed = new Set<HTMLElement>();
function squeeze() {
    for (const element of squeezed) { element.style.removeProperty("width"); element.style.removeProperty("max-width"); }
    squeezed.clear();
    const video = currentVideo();
    if (!panel.classList.contains("open") || !video || !location.pathname.startsWith("/watch")) return;
    const full = document.fullscreenElement;
    const wide: HTMLElement[] = [];
    for (let element: HTMLElement | null = video; element && element !== document.body && element !== document.documentElement && element !== full; element = element.parentElement) {
        if (element.getBoundingClientRect().width >= window.innerWidth * 0.9) wide.push(element);
    }
    for (const element of wide) {
        element.style.setProperty("width", `calc(100vw - ${PANEL_WIDTH}px)`, "important");
        element.style.setProperty("max-width", `calc(100vw - ${PANEL_WIDTH}px)`, "important");
        squeezed.add(element);
    }
}
window.addEventListener("resize", () => squeeze());
document.addEventListener("fullscreenchange", () => setTimeout(squeeze, 100));

function renderVocab() {
    const words = movieId ? vocabulary(netflixVideo(movieId)) : [];
    toggle.querySelector(".count")!.textContent = String(words.length);
    if (!panel.classList.contains("open")) return;
    $<HTMLHeadingElement>("h3").textContent = movieId ? videoTitle(netflixVideo(movieId)) : "Vokabeln";
    for (const button of shadow.querySelectorAll<HTMLButtonElement>(".tabs button")) button.classList.toggle("on", button.dataset.tab === tab);
    const items = tab === "episode" ? words.map((word) => ({ video: netflixVideo(movieId), word })) : netflixWords();
    list.replaceChildren();
    if (!items.length) {
        const empty = document.createElement("li");
        empty.className = "empty";
        empty.textContent = tab === "episode"
            ? "Noch keine Wörter aus dieser Folge. Fahr mit der Maus über ein Wort im Untertitel und klick es an."
            : "Noch keine Wörter aus Netflix.";
        list.append(empty);
    }
    for (const { video, word } of items) {
        const item = document.createElement("li");
        const head = document.createElement("div");
        head.className = "word";
        head.textContent = word.word;
        const pinyin = document.createElement("span");
        pinyin.textContent = word.pronunciation;
        head.append(pinyin);
        const when = document.createElement("span");
        when.className = "when";
        when.textContent = video === netflixVideo(movieId) ? formatTime(word.at) : videoTitle(video).slice(0, 24);
        const meaning = document.createElement("div");
        meaning.className = "meaning";
        meaning.textContent = word.translation;
        const context = document.createElement("div");
        context.className = "context";
        context.textContent = word.line;
        const remove = document.createElement("button");
        remove.className = "del";
        remove.type = "button";
        remove.title = "Aus der Liste löschen";
        remove.textContent = "×";
        remove.addEventListener("click", (event) => { event.stopPropagation(); removeWord(video, word.word); });
        item.title = "Zur Stelle springen, wo du das Wort gemerkt hast";
        const side = document.createElement("span");
        side.className = "side";
        side.append(when, remove);
        item.append(head, side, meaning, context);
        item.addEventListener("click", () => {
            if (video === netflixVideo(movieId)) { pausedAtLine = -1; seek(word.at); }
            else location.href = `https://www.netflix.com/watch/${video.slice(3)}?t=${Math.floor(word.at)}`;
        });
        list.append(item);
    }
    void chrome.storage.local.get(["password", "syncState"]).then(({ password, syncState }) => {
        const sync = $<HTMLSpanElement>(".sync");
        if (!password) sync.textContent = "Nur in diesem Browser (Passwort in den Einstellungen für den AIbot-Abgleich)";
        else if (String(syncState ?? "").startsWith("ok")) sync.textContent = `Mit dem AIbot abgeglichen ${new Date(Number(String(syncState).slice(3))).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })}`;
        else sync.textContent = syncState ? `Abgleich: ${syncState}` : "Abgleich ausstehend";
    });
}

toggle.addEventListener("click", () => setPanel(!panel.classList.contains("open")));
$<HTMLButtonElement>(".close").addEventListener("click", () => setPanel(false));
for (const button of shadow.querySelectorAll<HTMLButtonElement>(".tabs button")) {
    button.addEventListener("click", () => { tab = button.dataset.tab as typeof tab; renderVocab(); });
}
$<HTMLButtonElement>(".settings").addEventListener("click", () => void chrome.runtime.sendMessage({ type: "openOptions" }));

/* ---------- following Netflix: which episode, every moment ---------- */

function follow() {
    const match = location.pathname.match(/^\/watch\/(\d+)/);
    const id = match?.[1] ?? "";
    if (id !== movieId) {
        movieId = id;
        enteredAt = Date.now();
        chinese = [];
        translation = [];
        trackInfo = "";
        loadingFor = "";
        currentCue = null;
        shownKey = "";
        pausedAtLine = -1;
        setStatus(id && !tracksByMovie.has(id) ? "Warte auf die Untertitel … (falls nichts kommt: Seite neu laden)" : "");
        if (id) {
            void chooseTracks();
            void ask({ type: "sync" }).catch(() => {});
        }
        renderVocab();
    }
    if (movieId && currentVideo() && !currentVideo()!.paused) rememberEpisode();
    if (panel.classList.contains("open")) squeeze();
    if (movieId && !chinese.length && !tracksByMovie.has(movieId) && shownLine()) setStatus("");
    toggle.title = `Vokabelliste (Taste V)${trackInfo ? ` · Untertitel: ${trackInfo}` : ""}`;
}

void loadStorage().then(() => {
    window.postMessage({ source: `${SOURCE}-command`, type: "tracks?" }, location.origin);
    follow();
    setInterval(follow, 1000);
    setInterval(() => render(), 120);
});
