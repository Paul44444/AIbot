import { useEffect, useImperativeHandle, useRef, useState, type Ref } from "react";
import { ArrowLeft, ChevronDown, ChevronUp, History, MicOff, Search, Sparkles, Trash2, X } from "lucide-react";
import { forgetVideo, onLibraryChange, rememberVideo, videoHistory, vocabulary, type HistoryEntry } from "../utils/videoLibrary";
import { preparedShare } from "../utils/preparedSubtitles";
import { formatTime, videoIdFromUrl, type VideoDetails, type VideoPlayback, type VideoSummary } from "../types/youtube";
import { CHARACTERS, CHARACTER_BY_ID, type CharacterId } from "../data/characters";
import WatchAlong from "./WatchAlong";
import type { CommentSize } from "../utils/watchAlong";

/** Opening the viewer from a character's PC: their feed, maybe a video right away. */
export type YouTubeRequest = { feed: CharacterId; videoId?: string; nonce: number };
type Tab = "trending" | "history" | CharacterId;

// An in-app YouTube browser: search and trending via /api/youtube, playback with
// the official IFrame player (youtube.com itself refuses to be embedded).

type YTPlayer = {
    getCurrentTime: () => number;
    getPlayerState: () => number;
    pauseVideo: () => void;
    playVideo: () => void;
    seekTo: (seconds: number, allowSeekAhead: boolean) => void;
    setVolume: (volume: number) => void;
    loadVideoById: (id: string) => void;
    destroy: () => void;
};
type YTNamespace = {
    Player: new (element: HTMLElement, options: object) => YTPlayer;
    PlayerState: { PLAYING: number };
};

let iframeApi: Promise<YTNamespace> | null = null;
function loadIframeApi() {
    iframeApi ??= new Promise((resolve) => {
        const w = window as unknown as { YT?: YTNamespace; onYouTubeIframeAPIReady?: () => void };
        if (w.YT?.Player) return resolve(w.YT);
        w.onYouTubeIframeAPIReady = () => resolve(w.YT!);
        const script = document.createElement("script");
        script.src = "https://www.youtube.com/iframe_api";
        document.head.append(script);
    });
    return iframeApi;
}

export type YouTubeHandle = {
    playback: () => VideoPlayback | null;
    pause: () => void;
    /** Watching along: a small picture of the video right now. */
    still: () => string | null;
};

type ApiError = "missing_key" | "quota" | "failed";

async function api<T>(params: Record<string, string>): Promise<T> {
    const response = await fetch(`/api/youtube?${new URLSearchParams(params)}`);
    if (!response.ok) {
        const body = await response.json().catch(() => ({})) as { error?: string };
        throw new Error(body.error === "missing_key" || body.error === "quota" ? body.error : "failed");
    }
    return response.json() as Promise<T>;
}

const region = (navigator.language.split("-")[1] ?? "US").toUpperCase();
const language = navigator.language.split("-")[0];
/** Search for videos in this language (learning it): what you type is translated first. */
const SEARCH_LANGUAGES: [string, string][] = [
    ["", "Any language"], ["zh", "中文"], ["ja", "日本語"], ["ko", "한국어"], ["en", "English"], ["es", "Español"],
    ["fr", "Français"], ["de", "Deutsch"], ["it", "Italiano"], ["pt", "Português"], ["ru", "Русский"],
];
const SEARCH_LANGUAGE_KEY = "youtubeSearchLanguage";

function compactViews(views: number | null) {
    if (views === null) return "";
    return `${new Intl.NumberFormat(undefined, { notation: "compact" }).format(views)} views`;
}

function VideoCard({ video, compact = false, onOpen }: { video: VideoSummary; compact?: boolean; onOpen: (video: VideoSummary) => void }) {
    return (
        <button type="button" className={`ytCard${compact ? " isCompact" : ""}`} onClick={() => onOpen(video)}>
            <span className="ytThumb">
                <img src={video.thumbnail} alt="" loading="lazy" />
                {video.duration > 0 && <span className="ytDuration">{formatTime(video.duration)}</span>}
            </span>
            <span className="ytCardText">
                <strong>{video.title}</strong>
                <small>{video.channelTitle}</small>
                {video.views !== null && <small>{compactViews(video.views)}</small>}
            </span>
        </button>
    );
}

/** Episodes watched on Netflix with the AIbot extension (extension/): "nf-<Netflix id>". */
const NETFLIX_PREFIX = "nf-";
/** Words picked in Cyberpunk 2077 with the AIbot mod (cyberpunk/): "cp-cyberpunk2077". */
const GAME_PREFIX = "cp-";

/** Most of its subtitles ready: marked in the history (ready to practise without waiting). */
const MOSTLY_PREPARED = 0.5;

/** The videos watched lately, to watch again for practice; each opens with its vocabulary list. */
function VideoHistory({ onOpen }: { onOpen: (id: string) => void }) {
    const [entries, setEntries] = useState<HistoryEntry[]>(videoHistory);
    useEffect(() => onLibraryChange(() => setEntries(videoHistory())), []);
    if (!entries.length) return <p className="ytLoading">Videos you watch appear here, to watch again with their subtitles and your vocabulary.</p>;
    return (
        <ol className="ytHistory">
            {entries.map((entry) => {
                const game = entry.id.startsWith(GAME_PREFIX);
                const netflix = game || entry.id.startsWith(NETFLIX_PREFIX);
                const share = netflix ? 0 : Math.max(preparedShare(entry.id), entry.prepared ?? 0);
                const words = vocabulary(entry.id).length;
                const percent = Math.round(share * 100);
                return (
                    <li key={entry.id} className={share >= MOSTLY_PREPARED ? "isPrepared" : game ? "isGame" : netflix ? "isNetflix" : undefined}>
                        <button type="button" className="ytHistoryOpen"
                            onClick={() => game ? undefined : netflix ? window.open(`https://www.netflix.com/watch/${entry.id.slice(NETFLIX_PREFIX.length)}`, "_blank", "noopener") : onOpen(entry.id)}
                            title={`${entry.title} · ${entry.channelTitle}\nLast watched ${new Date(entry.watchedAt).toLocaleString()}${game ? "\nIn the game (the AIbot mod for Cyberpunk 2077)" : netflix ? "\nOpens on Netflix (with the AIbot extension)" : ""}`}>
                            <span className="ytThumb">
                                {game ? <span className="ytNetflixThumb ytGameThumb" aria-hidden="true">CP</span> : netflix ? <span className="ytNetflixThumb" aria-hidden="true">N</span> : <img src={entry.thumbnail} alt="" loading="lazy" />}
                                {entry.duration > 0 && <span className="ytDuration">{formatTime(entry.duration)}</span>}
                                {words > 0 && <span className="ytHistoryWords">{words} word{words > 1 ? "s" : ""}</span>}
                                {!netflix && (
                                    <span className="ytHistoryBar" title={`Subtitles prepared for ${percent}% of the video`}>
                                        <span style={{ width: `${percent}%` }} />
                                    </span>
                                )}
                            </span>
                            <span className="ytCardText">
                                <strong>{entry.title}</strong>
                                <small className="ytHistoryWhen">
                                    First watched {new Date(entry.firstWatchedAt ?? entry.watchedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })}
                                </small>
                                <small>{game ? "Game" : netflix ? "Netflix" : percent > 0 ? `Subtitles ${percent}%` : "No subtitles yet"}</small>
                            </span>
                        </button>
                        <button
                            type="button"
                            className="ytHistoryDelete"
                            title="Delete from the history (with its vocabulary and subtitles)"
                            aria-label={`Delete ${entry.title} from the history`}
                            onClick={() => {
                                if (words > 0 && !window.confirm(`Delete “${entry.title}” with its ${words} vocabulary word${words > 1 ? "s" : ""}?`)) return;
                                forgetVideo(entry.id);
                            }}
                        >
                            <Trash2 size={15} />
                        </button>
                    </li>
                );
            })}
        </ol>
    );
}

function errorText(error: ApiError) {
    if (error === "missing_key") return "Search needs a YouTube API key (YOUTUBE_API_KEY in Vercel). Until then, paste a YouTube link into the search bar.";
    if (error === "quota") return "Today's YouTube search quota is used up. Pasting a link still works.";
    return "YouTube did not answer. Please try again.";
}

export default function YouTubePanel({
    ref,
    request,
    duck,
    micPaused,
    addressee,
    onClose,
    onVideoChange,
    onPlayingChange,
    onHeard,
    onSeen,
    onMoment,
    onWatchingChange,
    recentTalk,
}: {
    ref?: Ref<YouTubeHandle>;
    request: YouTubeRequest | null;
    /** Lower the video while a character is speaking. */
    duck: boolean;
    micPaused: boolean;
    /** Whom the user talks with (they comment first when watching along). */
    addressee: CharacterId;
    onClose: () => void;
    onVideoChange: (video: VideoDetails | null) => void;
    onPlayingChange: (playing: boolean) => void;
    /** Watching along: a line the video just said, and a moment a friend would comment on. */
    onHeard: (line: string) => void;
    onSeen?: (line: string, notable: boolean) => void;
    onMoment: (who: CharacterId, about: string, frame: string | null, size: CommentSize) => void;
    /** Watching along: "tab" hears the video by itself (the microphone stays free for talking), "microphone" through it. */
    onWatchingChange: (mode: "tab" | "microphone" | null) => void;
    /** What the friends said lately (watching along: so comments don't repeat). */
    recentTalk: () => string[];
}) {
    const [query, setQuery] = useState("");
    const [searchLanguage, setSearchLanguage] = useState(() => {
        try {
            return localStorage.getItem(SEARCH_LANGUAGE_KEY) ?? "";
        } catch {
            return "";
        }
    });
    const [tab, setTab] = useState<Tab | null>(request?.feed ?? "trending");
    const [results, setResults] = useState<{ title: string; videos: VideoSummary[]; nextPageToken?: string | null; q?: string; searched?: string | null } | null>(null);
    const [loading, setLoading] = useState(false);
    const [error, setError] = useState<ApiError | null>(null);
    const [video, setVideo] = useState<VideoDetails | null>(null);
    const [related, setRelated] = useState<VideoSummary[]>([]);
    const [showDescription, setShowDescription] = useState(false);
    const [position, setPosition] = useState(0);
    const playerElement = useRef<HTMLDivElement>(null);
    const [subtitleHost, setSubtitleHost] = useState<HTMLDivElement | null>(null);
    const player = useRef<YTPlayer | null>(null);
    const [playing, setPlaying] = useState(false);
    const callbacks = useRef({ onPlayingChange, onWatchingChange });
    callbacks.current = { onPlayingChange, onWatchingChange };
    const still = useRef<(() => string | null) | null>(null);

    useImperativeHandle(ref, () => ({
        playback: () => player.current && video
            ? { seconds: player.current.getCurrentTime(), playing: player.current.getPlayerState() === 1 }
            : null,
        pause: () => player.current?.pauseVideo(),
        still: () => still.current?.() ?? null,
    }), [video]);

    const run = async (load: () => Promise<void>) => {
        setLoading(true);
        setError(null);
        try {
            await load();
        } catch (failure) {
            setError((failure as Error).message as ApiError);
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        if (!tab || tab === "history") return;
        void run(async () => {
            if (tab === "trending") {
                const data = await api<{ videos: VideoSummary[] }>({ action: "trending", region });
                setResults({ title: "Trending", videos: data.videos });
            } else {
                const data = await api<{ topic: string; videos: VideoSummary[] }>({ action: "feed", character: tab, lang: language });
                setResults({ title: `${CHARACTER_BY_ID[tab].name}'s picks · today: ${data.topic}`, videos: data.videos });
            }
        });
    }, [tab]);

    const openVideo = (id: string) => void run(async () => {
        const details = await api<VideoDetails>({ action: "video", id });
        setVideo(details);
        rememberVideo(details);
        setShowDescription(false);
        setRelated([]);
        onVideoChange(details);
        if (details.channelId) {
            api<{ videos: VideoSummary[] }>({ action: "channel", channelId: details.channelId, exclude: id })
                .then((data) => setRelated(data.videos))
                .catch(() => setRelated([]));
        }
    });

    // Opened (again) from a PC: show that character's feed and maybe play a video.
    useEffect(() => {
        if (!request) return;
        setTab(request.feed);
        if (request.videoId) openVideo(request.videoId);
        // openVideo is recreated every render; the request's nonce drives this.
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [request?.nonce]);

    const search = (text: string, pageToken?: string) => {
        const id = videoIdFromUrl(text);
        if (id) return openVideo(id);
        if (!text.trim()) return;
        void run(async () => {
            // More results of a translated search: the same translated words (YouTube's page token belongs to them).
            const translated = pageToken ? results?.searched : null;
            const params: Record<string, string> = translated
                ? { action: "search", q: translated, lang: searchLanguage || language }
                : { action: "search", q: text.trim(), lang: language, ...(searchLanguage ? { in: searchLanguage } : {}) };
            if (pageToken) params.pageToken = pageToken;
            const data = await api<{ videos: VideoSummary[]; nextPageToken: string | null; searched?: string | null }>(params);
            setResults((previous) => ({
                title: pageToken && previous ? previous.title : data.searched && data.searched !== text.trim()
                    ? `Results for “${text.trim()}” (searched as “${data.searched}”)`
                    : `Results for “${text.trim()}”`,
                q: text.trim(),
                searched: translated ?? data.searched ?? null,
                videos: pageToken && previous ? [...previous.videos, ...data.videos] : data.videos,
                nextPageToken: data.nextPageToken,
            }));
            if (!pageToken) {
                setTab(null);
                setVideo(null);
                onVideoChange(null);
            }
        });
    };

    // One player for the panel's lifetime; later videos load into it.
    useEffect(() => {
        if (!video) return;
        if (player.current) {
            player.current.loadVideoById(video.id);
            return;
        }
        let cancelled = false;
        void loadIframeApi().then((YT) => {
            if (cancelled || !playerElement.current) return;
            // The player replaces its element with an iframe; give it one React does not own.
            const host = document.createElement("div");
            playerElement.current.append(host);
            player.current = new YT.Player(host, {
                videoId: video.id,
                playerVars: { autoplay: 1, rel: 0, playsinline: 1, modestbranding: 1, disablekb: 1 },
                events: {
                    onStateChange: (event: { data: number }) => {
                        setPlaying(event.data === YT.PlayerState.PLAYING);
                        callbacks.current.onPlayingChange(event.data === YT.PlayerState.PLAYING);
                    },
                },
            });
        });
        return () => { cancelled = true; };
    }, [video]);

    useEffect(() => () => {
        player.current?.destroy();
        player.current = null;
        callbacks.current.onPlayingChange(false);
        callbacks.current.onWatchingChange(null);
    }, []);

    // Arrow keys jump a third as far as on YouTube (5 s / 3), space pauses. The player's own keys are off and a click
    // into it gives the keyboard back to the page (keys pressed in the player never reach it). In a text field only
    // while it is empty, so moving the cursor still works.
    useEffect(() => {
        if (!video) return;
        const step = 5 / 3;
        const onKey = (event: KeyboardEvent) => {
            const control = player.current;
            if (!control || event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
            if (!["ArrowLeft", "ArrowRight", " "].includes(event.key)) return;
            const target = event.target as HTMLElement | null;
            if (target?.isContentEditable || target instanceof HTMLSelectElement) return;
            if (target instanceof HTMLInputElement && (target.type === "range" || target.value)) return;
            if (target instanceof HTMLTextAreaElement && target.value) return;
            if (event.key === " " && (target instanceof HTMLInputElement || target instanceof HTMLTextAreaElement || target instanceof HTMLButtonElement)) return;
            event.preventDefault();
            if (event.key === " ") {
                if (control.getPlayerState() === 1) control.pauseVideo(); else control.playVideo();
                return;
            }
            control.seekTo(Math.max(0, control.getCurrentTime() + (event.key === "ArrowLeft" ? -step : step)), true);
        };
        const onBlur = () => window.setTimeout(() => {
            const active = document.activeElement;
            if (active instanceof HTMLIFrameElement && playerElement.current?.contains(active)) active.blur();
        }, 0);
        window.addEventListener("keydown", onKey);
        window.addEventListener("blur", onBlur);
        return () => {
            window.removeEventListener("keydown", onKey);
            window.removeEventListener("blur", onBlur);
        };
    }, [video]);

    useEffect(() => {
        player.current?.setVolume(duck ? 20 : 100);
    }, [duck]);

    // The current chapter follows playback.
    useEffect(() => {
        if (!video?.chapters.length) return;
        const timer = window.setInterval(() => setPosition(player.current?.getCurrentTime() ?? 0), 1000);
        return () => window.clearInterval(timer);
    }, [video]);
    const currentChapter = video?.chapters.filter((chapter) => chapter.start <= position).at(-1);

    return (
        <section className={`ytPanel${video ? " isWatching" : ""}`} aria-label="YouTube">
            <header className="ytHeader">
                {video && (
                    <button type="button" className="ytIconButton" onClick={() => { setVideo(null); onVideoChange(null); player.current?.pauseVideo(); }} title="Back to results" aria-label="Back to results">
                        <ArrowLeft size={18} />
                    </button>
                )}
                <form
                    className="ytSearch"
                    onSubmit={(event) => {
                        event.preventDefault();
                        search(query);
                    }}
                >
                    <input
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                        placeholder="Search YouTube or paste a link"
                        aria-label="Search YouTube or paste a link"
                    />
                    <select
                        className="ytSearchLanguage"
                        value={searchLanguage}
                        onChange={(event) => {
                            setSearchLanguage(event.target.value);
                            try { localStorage.setItem(SEARCH_LANGUAGE_KEY, event.target.value); } catch { /* only for this visit */ }
                        }}
                        title="Videos in this language: type in any language, the search is translated"
                        aria-label="Videos in language"
                    >
                        {SEARCH_LANGUAGES.map(([code, name]) => <option key={code} value={code}>{code ? `Videos in ${name}` : name}</option>)}
                    </select>
                    <button type="submit" aria-label="Search"><Search size={17} /></button>
                </form>
                <button type="button" className="ytIconButton" onClick={onClose} title="Close YouTube" aria-label="Close YouTube">
                    <X size={18} />
                </button>
            </header>

            {/* While watching, a missing key does not matter; only show it where search is used. */}
            {error && !(video && error === "missing_key") && <p className="ytError" role="status">{errorText(error)}</p>}

            <div className="ytBody">
                {/* The player element stays mounted so the iframe survives going back to results. */}
                <div className="ytWatch" hidden={!video}>
                    <div className="ytPlayerFrame"><div ref={playerElement} /></div>
                    {/* The subtitles of watching along: under the video, not over it. */}
                    <div className="watchSubtitleHost" ref={setSubtitleHost} />
                    {video && (
                        <WatchAlong
                            videoId={video.id}
                            duration={video.duration}
                            onSeek={(seconds) => { player.current?.seekTo(seconds, true); player.current?.playVideo(); }}
                            videoTitle={`"${video.title}" by ${video.channelTitle}`}
                            subtitleHost={subtitleHost}
                            playback={() => player.current ? { seconds: player.current.getCurrentTime(), playing: player.current.getPlayerState() === 1 } : null}
                            playerRect={() => playerElement.current?.parentElement?.getBoundingClientRect() ?? null}
                            playing={playing}
                            addressee={addressee}
                            speaking={duck}
                            onHeard={onHeard}
                            onSeen={onSeen}
                            onMoment={onMoment}
                            recentTalk={recentTalk}
                            onSession={(session) => {
                                still.current = session?.still ?? null;
                                callbacks.current.onWatchingChange(session ? session.viaMicrophone ? "microphone" : "tab" : null);
                            }}
                        />
                    )}
                    {video && (
                        <div className="ytInfo">
                            <h2>{video.title}</h2>
                            <p className="ytMeta">
                                {video.channelTitle}
                                {video.views !== null && ` · ${compactViews(video.views)}`}
                                {currentChapter && <span className="ytNowChapter"> · Now: {currentChapter.title}</span>}
                            </p>
                            {micPaused && (
                                <p className="ytMicHint"><MicOff size={14} aria-hidden="true" /> The microphone pauses while the video plays. Press the mic button to pause the video and talk.</p>
                            )}
                            {video.chapters.length > 0 && (
                                <div className="ytChapters">
                                    {video.chapters.map((chapter) => (
                                        <button
                                            type="button"
                                            key={chapter.start}
                                            className={chapter === currentChapter ? "isCurrent" : undefined}
                                            onClick={() => { player.current?.seekTo(chapter.start, true); player.current?.playVideo(); }}
                                        >
                                            <span>{formatTime(chapter.start)}</span> {chapter.title}
                                        </button>
                                    ))}
                                </div>
                            )}
                            {video.description && (
                                <div className="ytDescription">
                                    <p className={showDescription ? "isOpen" : undefined}>{video.description}</p>
                                    <button type="button" onClick={() => setShowDescription((open) => !open)}>
                                        {showDescription ? <>Less <ChevronUp size={14} /></> : <>More <ChevronDown size={14} /></>}
                                    </button>
                                </div>
                            )}
                        </div>
                    )}
                </div>

                {video ? (
                    <aside className="ytSide">
                        {/* Without an API key (no channel id) there is no search to find similar videos. */}
                        {video.channelId && (
                            <button type="button" className="ytSimilar" onClick={() => search(video.title.split(/[|([\]–—-]/)[0])}>
                                <Sparkles size={15} aria-hidden="true" /> Similar videos
                            </button>
                        )}
                        {related.length > 0 && <h3>More from {video.channelTitle}</h3>}
                        {related.map((item) => <VideoCard key={item.id} video={item} compact onOpen={(v) => openVideo(v.id)} />)}
                    </aside>
                ) : (
                    <div className="ytResults">
                        <div className="ytTabs" role="tablist" aria-label="Feeds">
                            {(["trending", "history", ...CHARACTERS.map((character) => character.id)] as Tab[]).map((item) => (
                                <button
                                    type="button"
                                    role="tab"
                                    key={item}
                                    aria-selected={tab === item}
                                    style={item === "trending" || item === "history" ? undefined : { "--member-color": CHARACTER_BY_ID[item].color } as React.CSSProperties}
                                    onClick={() => setTab(item)}
                                    title={item === "history" ? "Videos watched lately, to watch again with their vocabulary" : undefined}
                                >
                                    {item === "trending" ? "Trending" : item === "history" ? <><History size={13} aria-hidden="true" /> History</> : `${CHARACTER_BY_ID[item].name}'s picks`}
                                </button>
                            ))}
                        </div>
                        {tab === "history" ? (
                            <>
                                <h2>Watched lately</h2>
                                <VideoHistory onOpen={(id) => openVideo(id)} />
                                <p className="ytNetflixHint">
                                    Netflix too: <a href="/aibot-netflix.zip" download>the AIbot extension for Chrome</a> shows Chinese subtitles
                                    with pinyin and hover translations on netflix.com; the words you pick there appear here.
                                    (Unzip, open chrome://extensions, turn on developer mode, “Load unpacked”, choose the folder.)
                                </p>
                                <p className="ytNetflixHint">
                                    Cyberpunk 2077 too: <a href="/aibot-cyberpunk.zip" download>the AIbot mod</a> (for Cyber Engine Tweaks)
                                    shows the game’s Chinese subtitles with pinyin and hover meanings; unzip it into the game’s folder and
                                    start AIbot-Begleiter.cmd in its folder for the German line and these words (LIESMICH.txt).
                                </p>
                            </>
                        ) : (
                            <>
                                {results && <h2>{results.title}</h2>}
                                <div className="ytGrid">
                                    {results?.videos.map((item) => <VideoCard key={item.id} video={item} onOpen={(v) => openVideo(v.id)} />)}
                                </div>
                            </>
                        )}
                        {tab !== "history" && results?.nextPageToken && results.q && (
                            <button type="button" className="ytMore" onClick={() => search(results.q!, results.nextPageToken!)} disabled={loading}>
                                More results
                            </button>
                        )}
                        {loading && <p className="ytLoading">Loading…</p>}
                    </div>
                )}
            </div>
        </section>
    );
}
