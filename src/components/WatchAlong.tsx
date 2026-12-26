import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { BookmarkPlus, Eye, EyeOff, Trash2 } from "lucide-react";
import { addVocab, notePrepared, onLibraryChange, removeVocab, vocabulary, type VocabWord } from "../utils/videoLibrary";
import type { CharacterId } from "../data/characters";
import { formatClock, startWatchAlong, tabShared, type CommentSize, type Commentary, type SeeingStatus, type SubtitleLine, type WatchAlong as Session } from "../utils/watchAlong";
import { useSimplified } from "../utils/simplified";
import { alignLineWords, loadDictionaryFor, lookupLineWords, lookupWordInfo, needsLineSplit, refineChineseSegments, type LineWord, type WordInfo } from "../utils/wordLookup";
import {
    cancelPreparing,
    linesAt,
    onPreparedChange,
    prepareState,
    prepareSubtitles,
    preparedLines,
    preparedOffset,
    preparedRanges,
    preparedShare,
    preparingProgress,
    setPreparedOffset,
    type PrepareState,
    type PreparedLine,
} from "../utils/preparedSubtitles";

// Under the YouTube player: "Watch along" lets the characters watch live (see utils/watchAlong), with
// subtitles made from what the video says: the line itself, how to pronounce it and a translation.

const LANGUAGES: [string, string][] = [
    ["", "Detect"], ["zh", "中文"], ["ja", "日本語"], ["ko", "한국어"], ["en", "English"], ["es", "Español"],
    ["fr", "Français"], ["de", "Deutsch"], ["it", "Italiano"], ["pt", "Português"], ["ru", "Русский"],
];
const TARGETS = ["English", "German"];

type Settings = {
    language: string;
    target: string;
    original: boolean;
    romanization: boolean;
    translation: boolean;
    commentary: Commentary;
    /** Start watching along by itself when a video starts playing (Chrome asks once to share the tab). */
    auto: boolean;
};
const SETTINGS_KEY = "watchAlong";
/** Which is in front at the side while watching: "vocabulary" (the default) or "transcript". */
const SIDE_KEY = "watchSidePanel";
/** Prepared by themselves while watching along: this far ahead, again when less than AUTO_LOW is left (seconds). */
const AUTO_AHEAD = 600;
const AUTO_LOW = 240;
const DEFAULTS: Settings = { language: "", target: "English", original: true, romanization: true, translation: true, commentary: "sometimes", auto: true };

function loadSettings(): Settings {
    try {
        return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings> };
    } catch {
        return DEFAULTS;
    }
}

function Words({ text, language, target, onHover, saved, onPick }: {
    text: string;
    language: string;
    target: string;
    onHover: (on: boolean) => void;
    /** Words already in the video's vocabulary list. */
    saved: Set<string>;
    /** A word clicked: into the vocabulary list. */
    onPick: (word: string, info: WordInfo | undefined) => void;
}) {
    const [word, setWord] = useState<{ text: string; info?: WordInfo } | null>(null);
    const segmenter = useRef(new Intl.Segmenter(language || undefined, { granularity: "word" }));
    // The browser's split first; for Chinese, mended by the dictionary once its sections are there; for Chinese and
    // Japanese then the AI's split of the line, each word with its meaning in it (so no word is left without one).
    const [parts, setParts] = useState<LineWord[]>(() => Array.from(segmenter.current.segment(text)));
    useEffect(() => {
        const split = Array.from(segmenter.current.segment(text));
        setParts(split);
        let current = true;
        let byAi = false;
        void loadDictionaryFor(text).then((chinese) => { if (chinese && current && !byAi) setParts(refineChineseSegments(split)); });
        if (needsLineSplit(text)) {
            lookupLineWords(text, target).then((words) => {
                const aligned = alignLineWords(text, words);
                if (aligned && current) { byAi = true; setParts(aligned); }
            }).catch(() => { /* The dictionary's split stays. */ });
        }
        return () => { current = false; };
    }, [text, target]);
    const show = (part: LineWord) => {
        const segment = part.segment;
        onHover(true);
        if (part.info) {
            setWord({ text: segment, info: part.info });
            return;
        }
        setWord({ text: segment });
        lookupWordInfo(segment, text)
            .then((info) => setWord((current) => current?.text === segment ? { text: segment, info } : current))
            .catch(() => setWord((current) => current?.text === segment
                ? { text: segment, info: { word: segment, pronunciation: "", translation: "no translation found, hover again to retry" } }
                : current));
    };
    const pick = (part: LineWord) => {
        show(part);
        if (part.info) return onPick(part.segment, part.info);
        lookupWordInfo(part.segment, text).then((info) => onPick(part.segment, info)).catch(() => onPick(part.segment, undefined));
    };
    return (
        <span className="watchWords" onMouseLeave={() => { setWord(null); onHover(false); }}>
            {parts.map((part, index) => part.isWordLike
                ? <span key={index} className={`watchWord${saved.has(part.segment) ? " isSaved" : ""}`} onMouseEnter={() => show(part)} onClick={() => pick(part)}>{part.segment}</span>
                : <span key={index}>{part.segment}</span>)}
            {word && (
                <span className="watchWordInfo" role="status">
                    <strong>{word.text}</strong>
                    {word.info ? <> {word.info.pronunciation} · {word.info.translation}</> : " …"}
                    <em className="watchWordSave">{saved.has(word.text) ? "✓ in your vocabulary" : "click to add to vocabulary"}</em>
                </span>
            )}
        </span>
    );
}

/**
 * A thin timeline under the video: which parts have their subtitles ready (green), which are being prepared now
 * (amber, with a guess of how long it still takes) and which come next. A click jumps there.
 */
function PrepareTimeline({ duration, now, ranges, progress, onSeek }: {
    duration: number;
    now: number;
    ranges: [number, number][];
    progress: ReturnType<typeof preparingProgress>;
    onSeek: (seconds: number) => void;
}) {
    const at = (seconds: number) => `${Math.min(100, Math.max(0, (seconds / duration) * 100))}%`;
    const span = (from: number, to: number) => ({ left: at(from), width: `calc(${at(to)} - ${at(from)})` });
    const working = progress?.working ?? [];
    // The part that matters most: the one being prepared nearest after where the video is.
    const focus = [...working].sort((a, b) => (a.to < now ? 1e9 : Math.abs(a.from - now)) - (b.to < now ? 1e9 : Math.abs(b.from - now)))[0];
    const ticks = [0, 0.25, 0.5, 0.75, 1].map((part) => part * duration);
    return (
        <div className="prepareTimeline">
            <div
                className="prepareTrack"
                onClick={(event) => {
                    const box = event.currentTarget.getBoundingClientRect();
                    onSeek(Math.max(0, ((event.clientX - box.left) / box.width) * duration));
                }}
                title="Subtitles: green ready, amber being prepared, grey next. Click to jump."
            >
                {(progress?.queued ?? []).map(([from, to]) => <span key={`q${from}`} className="prepareQueued" style={span(from, to)} />)}
                {ranges.map(([from, to]) => <span key={`r${from}`} className="prepareDone" style={span(from, to)} />)}
                {working.map((part) => (
                    <span key={`w${part.from}`} className="prepareWorking" style={span(part.from, part.to)}
                        title={`${formatClock(part.from)}–${formatClock(part.to)}: about ${part.left} s left`} />
                ))}
                <span className="prepareNow" style={{ left: at(now) }} />
            </div>
            <div className="prepareLabels">
                {ticks.map((tick, index) => <span key={index} style={{ left: at(tick) }}>{formatClock(tick)}</span>)}
            </div>
            {focus && (
                <p className="prepareStatus">
                    Preparing subtitles {formatClock(focus.from)}–{formatClock(focus.to)}
                    {focus.left > 0 ? ` · about ${focus.left} s left` : " · almost there"}
                    {working.length > 1 ? ` (+${working.length - 1} more at once)` : ""}
                </p>
            )}
        </div>
    );
}

/** A line of the subtitles shown under the video: said live, or prepared ahead (then with its end). */
/** A few of the lines in the list of all lines, to see whether they are Chinese. */
const allLinesTexts = (prepared: { text: string }[], heard: { text: string }[]) => (prepared.length ? prepared : heard).slice(0, 5).map((line) => line.text);

type ShownLine = SubtitleLine & { end?: number };

const fromPrepared = (line: PreparedLine): ShownLine => ({
    id: `p${line.start}`,
    at: line.start,
    end: line.end,
    text: line.text,
    original: line.text,
    romanization: line.romanization,
    translation: line.translation,
    final: true,
});

export default function WatchAlong({
    videoId,
    duration,
    onSeek,
    videoTitle,
    subtitleHost,
    playback,
    playerRect,
    playing,
    addressee,
    speaking,
    onHeard,
    onSeen,
    onMoment,
    onSession,
    recentTalk,
}: {
    /** The YouTube video (its subtitles can be prepared ahead) and its length in seconds. */
    videoId: string;
    duration: number;
    /** Jump in the video (a click on a line of the subtitles). */
    onSeek: (seconds: number) => void;
    videoTitle: string;
    /** Where the subtitles go: over the bottom of the video, like real subtitles. */
    subtitleHost: HTMLElement | null;
    playback: () => { seconds: number; playing: boolean } | null;
    playerRect: () => DOMRect | null;
    /** The video plays right now. */
    playing: boolean;
    addressee: CharacterId;
    /** A character is talking (their voice is in this tab too and must not be written down). */
    speaking: boolean;
    onHeard: (line: string) => void;
    onMoment: (who: CharacterId, about: string, frame: string | null, size: CommentSize) => void;
    onSeen?: (line: string, notable: boolean) => void;
    /** Watching along started (with the tab's own sound, or through the microphone) or ended. */
    /** What the friends said lately. */
    recentTalk: () => string[];
    onSession: (session: { viaMicrophone: boolean; still: () => string | null } | null) => void;
}) {
    const [settings, setSettings] = useState(loadSettings);
    const [session, setSession] = useState<Session | null>(null);
    const [starting, setStarting] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [lines, setLines] = useState<SubtitleLine[]>([]);
    const [seeing, setSeeing] = useState<SeeingStatus | null>(null);
    // The session reads the newest values through this.
    const live = useRef({ settings, videoTitle, addressee, playback, playerRect, onHeard, onSeen, onMoment, recentTalk });
    live.current = { settings, videoTitle, addressee, playback, playerRect, onHeard, onSeen, onMoment, recentTalk };

    const change = (patch: Partial<Settings>) => {
        const next = { ...settings, ...patch };
        setSettings(next);
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    };

    const start = async (automatic = false) => {
        // Sharing needs a click just before: without one, the next click asks (see below).
        const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        if (automatic && activation && !activation.isActive && !tabShared()) {
            setWaitingForClick(true);
            return;
        }
        setError(null);
        setStarting(true);
        try {
            const started = await startWatchAlong({
                language: settings.language,
                target: settings.target,
                // Prepared subtitles need no live pronunciation and translation.
                gloss: () => (live.current.settings.romanization || live.current.settings.translation) && !preparedHere.current,
                commentary: () => live.current.settings.commentary,
                recentTalk: () => live.current.recentTalk(),
                playback: () => live.current.playback(),
                playerRect: () => live.current.playerRect(),
                video: () => live.current.videoTitle,
                addressee: () => live.current.addressee,
                learning: () => live.current.settings.romanization || live.current.settings.translation,
                onLines: setLines,
                onSeeing: setSeeing,
                onHeard: (line) => live.current.onHeard(line),
                onSeen: (line, notable) => live.current.onSeen?.(line, notable),
                onMoment: (who, about, frame, size) => live.current.onMoment(who, about, frame, size),
                onEnded: (reason) => {
                    setSession(null);
                    setSeeing(null);
                    if (reason) setError(reason);
                },
            });
            setLines([]);
            setSession(started);
        } catch (failure) {
            const name = (failure as Error).name;
            // Cancelling the share dialog is no error.
            // No click just before (the browser wants one): asked again at the next click anywhere, also in the player.
            if (automatic && name === "InvalidStateError") setWaitingForClick(true);
            else {
                if (automatic) declined.current = true;
                if (name !== "NotAllowedError" && name !== "AbortError") setError((failure as Error).message);
            }
        } finally {
            setStarting(false);
        }
    };

    useEffect(() => { session?.setListening(!speaking); }, [session, speaking]);

    // Started by itself when the video plays: the click that started it (on a video, or play in the player) lets
    // the page ask to share the tab right away. Declined once, it is not asked again until the page is reloaded.
    const declined = useRef(false);
    const [waitingForClick, setWaitingForClick] = useState(false);
    const canShareTab = "userAgentData" in navigator && Boolean(navigator.mediaDevices?.getDisplayMedia);
    useEffect(() => {
        if (!playing || !settings.auto || !canShareTab || session || starting || declined.current || waitingForClick) return;
        void start(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, settings.auto, session, starting, waitingForClick]);
    // A click anywhere counts, also in the YouTube player (the browser passes it on to this page): then ask.
    useEffect(() => {
        if (!waitingForClick || session || !settings.auto) return;
        const activation = (navigator as Navigator & { userActivation?: { isActive: boolean } }).userActivation;
        const ask = () => {
            setWaitingForClick(false);
            void start(true);
        };
        const timer = activation ? window.setInterval(() => { if (activation.isActive) ask(); }, 250) : 0;
        window.addEventListener("pointerdown", ask, { capture: true, once: true });
        return () => {
            window.clearInterval(timer);
            window.removeEventListener("pointerdown", ask, { capture: true });
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [waitingForClick, session, settings.auto]);
    const reportSession = useRef(onSession);
    reportSession.current = onSession;
    useEffect(() => {
        reportSession.current(session ? { viaMicrophone: session.viaMicrophone, still: session.still } : null);
    }, [session]);
    useEffect(() => () => reportSession.current(null), []);
    // Leaving (a new search, the panel closed) keeps the tab shared: the next video needs no new question.
    useEffect(() => () => session?.release(), [session]);

    // Prepared subtitles of this video (made ahead), and how far preparing them has got.
    const [prepared, setPrepared] = useState<PreparedLine[]>(() => preparedLines(videoId, settings.target));
    const [preparing, setPreparing] = useState<PrepareState | null>(() => prepareState(videoId, settings.target));
    const [offset, setOffset] = useState(() => preparedOffset(videoId, settings.target));
    const [ranges, setRanges] = useState(() => preparedRanges(videoId, settings.target));
    useEffect(() => {
        const refresh = () => {
            setRanges(preparedRanges(videoId, settings.target));
            setPrepared(preparedLines(videoId, settings.target));
            setPreparing(prepareState(videoId, settings.target));
            setOffset(preparedOffset(videoId, settings.target));
        };
        refresh();
        return onPreparedChange((id, target) => { if (id === videoId && target === settings.target) refresh(); });
    }, [videoId, settings.target]);
    // How much is ready, for the history on every computer.
    useEffect(() => { notePrepared(videoId, preparedShare(videoId)); }, [videoId, ranges]);

    // Where the video is (the subtitles follow it).
    const [now, setNow] = useState(0);
    useEffect(() => {
        const timer = window.setInterval(() => setNow(live.current.playback()?.seconds ?? 0), 200);
        return () => window.clearInterval(timer);
    }, []);

    // The live lines of this video, kept, so jumping back shows them again (a new video starts a new list).
    const archive = useRef<{ video: string; lines: SubtitleLine[]; before: Set<string> }>({ video: videoId, lines: [], before: new Set() });
    if (archive.current.video !== videoId) archive.current = { video: videoId, lines: [], before: new Set(lines.map((line) => line.id)) };
    for (const line of lines) {
        if (!line.final || !line.text.trim() || archive.current.before.has(line.id)) continue;
        const kept = archive.current.lines;
        const same = kept.findIndex((old) => old.id === line.id);
        if (same >= 0) kept[same] = line;
        // Heard again after jumping back: the line is there already.
        else if (!kept.some((old) => Math.abs(old.at - line.at) < 2)) {
            kept.push(line);
            kept.sort((a, b) => a.at - b.at);
        }
    }
    const heardLines: PreparedLine[] = archive.current.lines.map((line, index, all) => ({
        start: line.at,
        end: Math.min(all[index + 1]?.at ?? line.at + 5, line.at + 5),
        text: line.original ?? line.text,
        romanization: line.romanization ?? "",
        translation: line.translation ?? "",
    }));

    // This moment is prepared: then the prepared lines are the subtitles, right on time.
    const preparedNear = ranges.some(([from, to]) => from - 1 <= now && now < to);
    const preparedHere = useRef(false);
    preparedHere.current = preparedNear;
    const timed = (source: PreparedLine[]) => {
        const { current, index } = linesAt(source, now);
        const before = index > 0 ? source[current ? index - 1 : index] : undefined;
        return [before, current].filter((line): line is PreparedLine => Boolean(line)).map(fromPrepared);
    };
    // Jumped back behind the newest live line: the live lines of that moment again.
    const rewound = !preparedNear && heardLines.length > 0 && now < heardLines[heardLines.length - 1].start - 4;
    const latest: ShownLine[] = preparedNear ? timed(prepared) : rewound ? timed(heardLines) : lines.filter((line) => line.text.trim()).slice(-2);
    // While the mouse is on a word, the lines stay put (new ones would move the word away).
    const [held, setHeld] = useState<ShownLine[] | null>(null);
    const shown = held ?? latest;
    const simplified = useSimplified([...shown.map((line) => line.original ?? line.text), ...allLinesTexts(prepared, heardLines)], settings.language);
    const hold = (on: boolean) => setHeld(on ? (current) => current ?? latest : null);

    // All lines, to scroll back through and jump to.
    const [showAll, setShowAll] = useState(false);
    // The words picked from this video's subtitles, with where they first come up.
    const [vocab, setVocab] = useState<VocabWord[]>(() => vocabulary(videoId));
    // At the side: the vocabulary or the transcript, whichever was in front last time (until switched by hand).
    const [showVocab, setShowVocabState] = useState(() => {
        try { return localStorage.getItem(SIDE_KEY) !== "transcript"; } catch { return true; }
    });
    const setShowVocab = (value: boolean | ((before: boolean) => boolean)) => setShowVocabState((before) => {
        const next = typeof value === "function" ? value(before) : value;
        try { localStorage.setItem(SIDE_KEY, next ? "vocabulary" : "transcript"); } catch { /* only for this visit */ }
        return next;
    });
    useEffect(() => {
        setVocab(vocabulary(videoId));
        return onLibraryChange(() => setVocab(vocabulary(videoId)));
    }, [videoId]);
    const saved = new Set(vocab.map((entry) => entry.word));
    const pick = (lineAt: number, lineText: string) => (word: string, info: WordInfo | undefined) => {
        // Where it first comes up in the subtitles (else where it was clicked).
        const first = allLines.find((line) => simplified(line.text).includes(word));
        const earlier = first && first.start < lineAt;
        addVocab(videoId, {
            word,
            pronunciation: info?.pronunciation ?? "",
            translation: info?.translation ?? "",
            at: earlier ? first.start : lineAt,
            line: earlier ? simplified(first.text) : lineText,
            addedAt: Date.now(),
        });
    };
    const allLines = prepared.length ? prepared : heardLines;
    const currentIndex = linesAt(allLines, now).index;
    // The words of the next two prepared lines asked for ahead, so hovering works the moment they are shown.
    useEffect(() => {
        if (!settings.original) return;
        for (const line of prepared.slice(currentIndex + 1, currentIndex + 3)) {
            const text = simplified(line.text);
            if (needsLineSplit(text)) lookupLineWords(text, settings.target).catch(() => { /* Asked again when shown. */ });
        }
    }, [currentIndex, prepared.length, settings.original, settings.target]); // eslint-disable-line react-hooks/exhaustive-deps
    const listElement = useRef<HTMLOListElement | null>(null);
    const overList = useRef(false);
    useEffect(() => {
        if (!showAll || overList.current) return;
        listElement.current?.querySelector(".isNow")?.scrollIntoView({ block: "nearest" });
    }, [showAll, currentIndex]);
    // As soon as a video is open, its subtitles are prepared by themselves from where the video is, in short
    // stretches first, then kept about ten minutes ahead (not the whole video, which may be left after a minute).
    // After a jump, from there.
    const autoStarted = useRef(0);
    const second = Math.floor(now);
    let preparedUntil = now;
    for (const [from, to] of ranges) if (from - 1 <= preparedUntil && to > preparedUntil) preparedUntil = to;
    const needsMore = !preparedNear || (preparedUntil - now < AUTO_LOW && preparedUntil < duration - 2);
    useEffect(() => {
        if (!videoId || !duration || !needsMore) return;
        // A running job just goes on from here; a new one at most every half minute (not over and over if it fails).
        if (preparing?.running ? preparedNear : Date.now() - autoStarted.current < 30_000) return;
        if (!preparing?.running) autoStarted.current = Date.now();
        prepareSubtitles(videoId, duration, settings.language, settings.target, preparedNear ? preparedUntil : second, AUTO_AHEAD, !preparedNear);
    }, [videoId, duration, needsMore, preparedNear, preparing?.running, second, settings.language, settings.target]);

    const percent = preparing ? Math.min(100, Math.round((preparing.done / Math.max(1, preparing.total)) * 100)) : 0;
    const ready = preparing && !preparing.running && preparing.done >= preparing.total - 3;

    return (
        <div className="watchAlong">
            <div className="watchBar">
                <button
                    type="button"
                    className={`watchToggle${session ? " isOn" : ""}`}
                    onClick={() => {
                        if (!session) return void start();
                        // Stopped on purpose: not started again by itself until the page is reloaded.
                        declined.current = true;
                        session.stop();
                    }}
                    disabled={starting}
                    title={session ? "Stop watching along" : "The friends watch along: share this tab (with its sound) once"}
                >
                    {session ? <EyeOff size={15} aria-hidden="true" /> : <Eye size={15} aria-hidden="true" />}
                    {session ? "Stop watching along" : starting ? "Starting…" : "Watch along"}
                </button>
                <label>
                    Video
                    <select value={settings.language} onChange={(event) => change({ language: event.target.value })} disabled={Boolean(session)}>
                        {LANGUAGES.map(([code, name]) => <option key={code} value={code}>{name}</option>)}
                    </select>
                </label>
                <label>
                    Translate to
                    <select value={settings.target} onChange={(event) => change({ target: event.target.value })} disabled={Boolean(session)}>
                        {TARGETS.map((target) => <option key={target} value={target}>{target}</option>)}
                    </select>
                </label>
                <span className="watchShow" role="group" aria-label="Subtitle lines">
                    {(["original", "romanization", "translation"] as const).map((key) => (
                        <button type="button" key={key} aria-pressed={settings[key]} onClick={() => change({ [key]: !settings[key] })}>
                            {key === "original" ? "Text" : key === "romanization" ? "Pinyin / reading" : "Translation"}
                        </button>
                    ))}
                </span>
                <label className="watchAuto" title="Watching along starts by itself when a video plays">
                    <input type="checkbox" checked={settings.auto} onChange={(event) => change({ auto: event.target.checked })} />
                    Always
                </label>
                <label>
                    Comments
                    <select value={settings.commentary} onChange={(event) => change({ commentary: event.target.value as Commentary })}>
                        <option value="off">Off</option>
                        <option value="sometimes">Sometimes</option>
                        <option value="often">Often</option>
                        <option value="very_often">Very often</option>
                    </select>
                </label>
            </div>
            {error && <p className="watchError" role="status">{error}</p>}
            {!session && waitingForClick && settings.auto && (
                <p className="watchNote" role="status">Click anywhere once (e.g. on the video) and share this tab: then the friends watch along.</p>
            )}
            {!session && !canShareTab && (
                <p className="watchNote">In this browser the friends can only hear the video (through the microphone), not see it: in Chrome or Edge they watch along with picture and sound, by themselves.</p>
            )}
            {session && seeing && <SeeingPanel status={seeing} videoTitle={videoTitle} playing={playing} />}
            {session && !session.viaMicrophone && (
                <p className="watchNote">You can talk with the friends while the video plays: switch the microphone on (headphones work best).</p>
            )}
            {session?.viaMicrophone && (
                <p className="watchNote" role="status">
                    Listening through the microphone (no tab sound was shared): play the video through the speakers, not
                    headphones. Directly, without the microphone, works in Chrome or Edge: share a Chrome tab (“this tab”)
                    and leave “Also share tab audio” on.
                </p>
            )}
            <div className="watchPrepare">
                {preparing?.quota ? (
                    <span className="watchError">
                        Gemini's daily limit is used up (the free plan allows only a few requests a day), so subtitles can't be
                        prepared right now; the live subtitles go on. Tried again in a quarter of an hour.
                    </span>
                ) : preparing?.running ? (
                    <>
                        <span>Preparing subtitles… {percent}% (from where you are, then onwards)</span>
                        <button type="button" onClick={() => cancelPreparing(videoId, settings.target)}>Stop</button>
                    </>
                ) : ready ? (
                    <>
                        <span>Subtitles ready ✓</span>
                        <span className="watchOffset" title="If the subtitles come too early or too late">
                            Timing
                            <button type="button" onClick={() => setPreparedOffset(videoId, settings.target, offset - 0.5)}>−0.5 s</button>
                            <b>{offset > 0 ? "+" : ""}{offset.toFixed(1)} s</b>
                            <button type="button" onClick={() => setPreparedOffset(videoId, settings.target, offset + 0.5)}>+0.5 s</button>
                        </span>
                    </>
                ) : (
                    <>
                        <button
                            type="button"
                            className="watchPrepareButton"
                            onClick={() => prepareSubtitles(videoId, duration, settings.language, settings.target, now)}
                            disabled={!duration}
                            title="Gemini listens to the whole video ahead and writes the subtitles with pronunciation and translation: then they appear right on time"
                        >
                            {preparing && preparing.done > 0 ? `Finish preparing subtitles (${percent}% done)` : "Prepare subtitles"}
                        </button>
                        {preparing && preparing.failed > 0 && <span className="watchError">{preparing.failed} part(s) failed; try again.</span>}
                        {!preparing && <span className="watchHint">Made ahead for the whole video: right on time, no delay, in {settings.language ? LANGUAGES.find(([code]) => code === settings.language)?.[1] : "the video's language"} with {settings.target}.</span>}
                    </>
                )}
            </div>
            {(session || prepared.length > 0 || preparing?.running || vocab.length > 0) && subtitleHost && createPortal(
                <div className="watchSubtitles" aria-live="polite">
                    {duration > 0 && (prepared.length > 0 || preparing?.running) && (
                        <PrepareTimeline
                            duration={duration}
                            now={now}
                            ranges={ranges}
                            progress={preparingProgress(videoId, settings.target)}
                            onSeek={onSeek}
                        />
                    )}
                    {shown.length === 0 && (prepared.length || !session
                        ? <p className="watchWaiting">{preparedNear ? "…" : "Subtitles for this part are still being prepared."}</p>
                        : <p className="watchWaiting">Listening… subtitles appear a moment after something is said.</p>)}
                    {shown.map((line, index) => (
                        <div key={line.id} className={`watchLine${index < shown.length - 1 ? " isOlder" : ""}${line.final ? "" : " isPartial"}`}>
                            {settings.original && (
                                <p className="watchOriginal">
                                    {line.final ? <Words text={simplified(line.original ?? line.text)} language={settings.language} target={settings.target} onHover={hold}
                                        saved={saved} onPick={pick(line.at, simplified(line.original ?? line.text))} /> : simplified(line.text)}
                                </p>
                            )}
                            {settings.romanization && line.romanization && <p className="watchRomanization">{line.romanization}</p>}
                            {settings.translation && line.translation && <p className="watchTranslation">{line.translation}</p>}
                        </div>
                    ))}
                    <div className="watchToggles">
                        {allLines.length > 0 && (
                            <button type="button" className="watchAllToggle" onClick={() => setShowAll((value) => !value)} aria-expanded={showAll}>
                                {showAll ? "Hide all lines" : `All lines (${allLines.length})`}
                            </button>
                        )}
                        <button type="button" className="watchAllToggle" onClick={() => setShowVocab((value) => !value)} aria-expanded={showVocab}
                            title="Words you clicked in the subtitles of this video, at the side (in place of the transcript)">
                            <BookmarkPlus size={13} aria-hidden="true" /> {showVocab ? "Hide vocabulary" : `Vocabulary (${vocab.length})`}
                        </button>
                    </div>
                    {showAll && (
                        <ol
                            className="watchAllLines"
                            ref={listElement}
                            onMouseEnter={() => { overList.current = true; }}
                            onMouseLeave={() => { overList.current = false; }}
                        >
                            {allLines.map((line, index) => (
                                <li key={`${line.start}-${index}`} className={index === currentIndex ? "isNow" : ""}>
                                    <button type="button" onClick={() => onSeek(Math.max(0, line.start - 0.3))} title="Jump here in the video">
                                        <span className="watchAllTime">{formatClock(line.start)}</span>
                                        <span className="watchAllText">
                                            {settings.original && <span>{simplified(line.text)}</span>}
                                            {settings.romanization && line.romanization && <small>{line.romanization}</small>}
                                            {settings.translation && line.translation && <small>{line.translation}</small>}
                                        </span>
                                    </button>
                                </li>
                            ))}
                        </ol>
                    )}
                </div>,
                subtitleHost,
            )}
            <VocabPanel
                open={showVocab}
                onOpen={setShowVocab}
                vocab={vocab}
                videoTitle={videoTitle}
                onSeek={onSeek}
                onRemove={(word) => removeVocab(videoId, word)}
            />
        </div>
    );
}

/** Where the transcript panel is, followed as it moves or changes size (null when there is none). */
function useTranscriptRect() {
    const [rect, setRect] = useState<DOMRect | null>(null);
    useEffect(() => {
        let observed: Element | null = null;
        const observer = new ResizeObserver(() => measure());
        const measure = () => {
            const panel = document.querySelector(".uiAnswer");
            if (panel !== observed) {
                if (observed) observer.unobserve(observed);
                if (panel) observer.observe(panel);
                observed = panel;
            }
            const box = panel?.getBoundingClientRect();
            setRect((before) => !box || box.width < 100 ? null
                : before && before.left === box.left && before.top === box.top && before.width === box.width && before.height === box.height ? before : box);
        };
        measure();
        // Its size animates and its place depends on the layout: looked at again now and then.
        const timer = window.setInterval(measure, 500);
        window.addEventListener("resize", measure);
        return () => { window.clearInterval(timer); window.removeEventListener("resize", measure); observer.disconnect(); };
    }, []);
    return rect;
}

/**
 * The vocabulary of the video at the side, over the transcript panel; a switch just above that panel goes between
 * the two. Where there is no transcript panel, the list is under the video's subtitles instead.
 */
function VocabPanel({ open, onOpen, vocab, videoTitle, onSeek, onRemove }: {
    open: boolean;
    onOpen: (open: boolean) => void;
    vocab: VocabWord[];
    videoTitle: string;
    onSeek: (seconds: number) => void;
    onRemove: (word: string) => void;
}) {
    const rect = useTranscriptRect();
    const list = vocab.length === 0
        ? <p className="watchVocabEmpty">Click a word in the subtitles to add it here. Click a word here to jump to where it first comes up.</p>
        : (
            <ol className="watchVocab">
                {vocab.map((entry) => (
                    <li key={entry.word}>
                        <button type="button" className="watchVocabJump" onClick={() => onSeek(Math.max(0, entry.at - 0.3))}
                            title={`Jump to where it first comes up: ${entry.line}`}>
                            <span className="watchAllTime">{formatClock(entry.at)}</span>
                            <span className="watchVocabText">
                                <span><strong>{entry.word}</strong>{entry.pronunciation && <span className="watchVocabSay">{entry.pronunciation}</span>}</span>
                                <span className="watchVocabMeaning">{entry.translation}</span>
                            </span>
                        </button>
                        <button type="button" className="watchVocabDelete" onClick={() => onRemove(entry.word)}
                            title="Remove from the list" aria-label={`Remove ${entry.word} from the list`}>
                            <Trash2 size={15} />
                        </button>
                    </li>
                ))}
            </ol>
        );
    if (!rect) return open ? <div className="watchVocabInline">{list}</div> : null;
    // Above the panel when there is room, else inside its top edge.
    const switchTop = rect.top >= 40 ? rect.top - 32 : rect.top + 8;
    return createPortal(
        <>
            <div className="vocabSwitch" role="tablist" aria-label="Side panel" style={{ left: rect.left + 12, top: switchTop }}>
                <button type="button" role="tab" aria-selected={!open} onClick={() => onOpen(false)}>Transcript</button>
                <button type="button" role="tab" aria-selected={open} onClick={() => onOpen(true)}>
                    <BookmarkPlus size={13} aria-hidden="true" /> Vocabulary ({vocab.length})
                </button>
            </div>
            {open && (
                <section className="vocabPanel" aria-label="Vocabulary of this video"
                    style={{ left: rect.left, top: rect.top, width: rect.width, height: rect.height, maxHeight: `calc(100dvh - ${Math.round(rect.top) + 90}px)` }}>
                    <h3>Vocabulary <small title={videoTitle}>{videoTitle}</small></h3>
                    {list}
                </section>
            )}
        </>,
        document.body,
    );
}

/** What the friends get of the video: picture and sound, which video, which stretches they have seen. */
function SeeingPanel({ status, videoTitle, playing }: { status: SeeingStatus; videoTitle: string; playing: boolean }) {
    const [all, setAll] = useState(false);
    const clips = status.clips.slice().reverse();
    const shown = all ? clips : clips.slice(0, 3);
    const picture = status.picture === "on" ? "Picture ✓" : status.picture === "unavailable" ? "Picture ✗ (Gemini not set up)" : "Picture ✗ (only sound; use Chrome)";
    const sound = status.sound === "tab" ? "Sound ✓ (tab)" : "Sound ✓ (microphone)";
    const now = status.recordingFrom !== null ? `watching ${formatClock(status.recordingFrom)}–…`
        : playing ? "starting…" : "paused";
    return (
        <div className="watchSeeing" aria-live="off">
            <div className="watchSeeingHead">
                <span className={`watchSeeingDot${status.recordingFrom !== null ? " isLive" : ""}`} aria-hidden="true" />
                <span className={status.picture === "on" ? "isOk" : "isOff"}>{picture}</span>
                <span className="isOk">{sound}</span>
                <span className="watchSeeingNow">{now}{status.watching > 0 ? ` · ${status.watching} clip${status.watching > 1 ? "s" : ""} with Gemini` : ""}</span>
            </div>
            <div className="watchSeeingTitle" title={videoTitle}>Video: {videoTitle}</div>
            {status.error && <div className="watchSeeingError">{status.error}</div>}
            {shown.length > 0 && (
                <ol className="watchSeeingClips">
                    {shown.map((clip) => (
                        <li key={`${clip.video}-${clip.from}`} className={clip.notable ? "isNotable" : undefined}>
                            <span className="watchSeeingTime">{formatClock(clip.from)}–{formatClock(clip.to)}</span>
                            {clip.sudden && <span className="watchSeeingTag" title="A sudden change was noticed: watched with more frames">⚡</span>}
                            <span className="watchSeeingWhat">
                                {clip.video !== videoTitle && <em>{clip.video}: </em>}
                                {clip.what}{clip.sound ? <span className="watchSeeingSound"> · Sound: {clip.sound}</span> : null}
                            </span>
                        </li>
                    ))}
                </ol>
            )}
            {clips.length > 3 && (
                <button type="button" className="watchSeeingMore" onClick={() => setAll((open) => !open)}>
                    {all ? "Fewer" : `All ${clips.length} seen stretches`}
                </button>
            )}
        </div>
    );
}
