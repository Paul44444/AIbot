import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Eye, EyeOff } from "lucide-react";
import type { CharacterId } from "../data/characters";
import { startWatchAlong, type Commentary, type SubtitleLine, type WatchAlong as Session } from "../utils/watchAlong";
import { lookupWordInfo, type WordInfo } from "../utils/wordLookup";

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
const DEFAULTS: Settings = { language: "", target: "English", original: true, romanization: true, translation: true, commentary: "sometimes", auto: true };

function loadSettings(): Settings {
    try {
        return { ...DEFAULTS, ...JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? "{}") as Partial<Settings> };
    } catch {
        return DEFAULTS;
    }
}

function Words({ text, language, onHover }: { text: string; language: string; onHover: (on: boolean) => void }) {
    const [word, setWord] = useState<{ text: string; info?: WordInfo } | null>(null);
    const segmenter = useRef(new Intl.Segmenter(language || undefined, { granularity: "word" }));
    const show = (segment: string) => {
        onHover(true);
        setWord({ text: segment });
        lookupWordInfo(segment, text)
            .then((info) => setWord((current) => current?.text === segment ? { text: segment, info } : current))
            .catch(() => {});
    };
    return (
        <span className="watchWords" onMouseLeave={() => { setWord(null); onHover(false); }}>
            {Array.from(segmenter.current.segment(text)).map((part, index) => part.isWordLike
                ? <span key={index} className="watchWord" onMouseEnter={() => show(part.segment)} onClick={() => show(part.segment)}>{part.segment}</span>
                : <span key={index}>{part.segment}</span>)}
            {word && (
                <span className="watchWordInfo" role="status">
                    <strong>{word.text}</strong>
                    {word.info ? <> {word.info.pronunciation} · {word.info.translation}</> : " …"}
                </span>
            )}
        </span>
    );
}

export default function WatchAlong({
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
    onMoment: (who: CharacterId, about: string, frame: string | null) => void;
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
    // The session reads the newest values through this.
    const live = useRef({ settings, videoTitle, addressee, playback, playerRect, onHeard, onSeen, onMoment, recentTalk });
    live.current = { settings, videoTitle, addressee, playback, playerRect, onHeard, onSeen, onMoment, recentTalk };

    const change = (patch: Partial<Settings>) => {
        const next = { ...settings, ...patch };
        setSettings(next);
        localStorage.setItem(SETTINGS_KEY, JSON.stringify(next));
    };

    const start = async (automatic = false) => {
        setError(null);
        setStarting(true);
        try {
            const started = await startWatchAlong({
                language: settings.language,
                target: settings.target,
                gloss: () => live.current.settings.romanization || live.current.settings.translation,
                commentary: () => live.current.settings.commentary,
                recentTalk: () => live.current.recentTalk(),
                playback: () => live.current.playback(),
                playerRect: () => live.current.playerRect(),
                video: () => live.current.videoTitle,
                addressee: () => live.current.addressee,
                learning: () => live.current.settings.romanization || live.current.settings.translation,
                onLines: setLines,
                onHeard: (line) => live.current.onHeard(line),
                onSeen: (line, notable) => live.current.onSeen?.(line, notable),
                onMoment: (who, about, frame) => live.current.onMoment(who, about, frame),
                onEnded: (reason) => {
                    setSession(null);
                    if (reason) setError(reason);
                },
            });
            setLines([]);
            setSession(started);
        } catch (failure) {
            const name = (failure as Error).name;
            // Cancelling the share dialog is no error.
            if (automatic) declined.current = true;
            if (automatic && name === "InvalidStateError") setError("Click “Watch along” once so the friends can see the video (the browser wants a click first).");
            else if (name !== "NotAllowedError" && name !== "AbortError") setError((failure as Error).message);
        } finally {
            setStarting(false);
        }
    };

    useEffect(() => { session?.setListening(!speaking); }, [session, speaking]);

    // Started by itself when the video plays: the click that started it (on a video, or play in the player) lets
    // the page ask to share the tab right away. Declined once, it is not asked again until the page is reloaded.
    const declined = useRef(false);
    const canShareTab = "userAgentData" in navigator && Boolean(navigator.mediaDevices?.getDisplayMedia);
    useEffect(() => {
        if (!playing || !settings.auto || !canShareTab || session || starting || declined.current) return;
        void start(true);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [playing, settings.auto, session, starting]);
    const reportSession = useRef(onSession);
    reportSession.current = onSession;
    useEffect(() => {
        reportSession.current(session ? { viaMicrophone: session.viaMicrophone, still: session.still } : null);
    }, [session]);
    useEffect(() => () => reportSession.current(null), []);
    useEffect(() => () => session?.stop(), [session]);

    // While the mouse is on a word, the lines stay put (new ones would move the word away).
    const [held, setHeld] = useState<string[] | null>(null);
    const latest = lines.filter((line) => line.text.trim()).slice(-2);
    const shown = held ? held.map((id) => lines.find((line) => line.id === id)).filter((line): line is SubtitleLine => Boolean(line)) : latest;
    const hold = (on: boolean) => setHeld(on ? (current) => current ?? latest.map((line) => line.id) : null);

    return (
        <div className="watchAlong">
            <div className="watchBar">
                <button
                    type="button"
                    className={`watchToggle${session ? " isOn" : ""}`}
                    onClick={() => session ? session.stop() : void start()}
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
            {session && subtitleHost && createPortal(
                <div className="watchSubtitles" aria-live="polite">
                    {shown.length === 0 && <p className="watchWaiting">Listening… subtitles appear a moment after something is said.</p>}
                    {shown.map((line, index) => (
                        <div key={line.id} className={`watchLine${index < shown.length - 1 ? " isOlder" : ""}${line.final ? "" : " isPartial"}`}>
                            {settings.original && (
                                <p className="watchOriginal">
                                    {line.final ? <Words text={line.original ?? line.text} language={settings.language} onHover={hold} /> : line.text}
                                </p>
                            )}
                            {settings.romanization && line.romanization && <p className="watchRomanization">{line.romanization}</p>}
                            {settings.translation && line.translation && <p className="watchTranslation">{line.translation}</p>}
                        </div>
                    ))}
                </div>,
                subtitleHost,
            )}
        </div>
    );
}
