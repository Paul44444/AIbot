import { useEffect, useMemo, useState } from "react";
import { Check, ExternalLink, X } from "lucide-react";

// Pokémon on TOGGO (free, with ads): remembers which episodes the user has seen and up to which minute, and opens the
// episode on TOGGO in a new tab. TOGGO's player can't be started at a minute from a link, and its page can't be read
// from here, so the minute is estimated from how long the user was away and confirmed (or corrected) on return.

export type PokemonSeries = { id: string; uName: string; title: string; seasons: [number, number] };
export type PokemonEpisode = {
    id: string;
    uName: string;
    title: string;
    season: number;
    episode: number;
    duration: number;
    free: boolean;
    image: string;
};

type Current = {
    seriesId: string;
    seriesUName: string;
    seriesTitle: string;
    episodeId: string;
    uName: string;
    title: string;
    season: number;
    episode: number;
    duration: number;
};
type Progress = {
    current?: Current;
    /** Per episode: how far the user got (seconds) and whether it is finished. */
    seen: Record<string, { position: number; done: boolean; at: number }>;
    /** An episode opened on TOGGO and not checked in yet. */
    open?: { episodeId: string; from: number; openedAt: number };
};

const KEY = "pokemonProgress";
/** TOGGO plays ads before an episode (and sometimes in between); the estimate leaves this much out. */
const AD_ALLOWANCE = 45;

export function loadPokemonProgress(): Progress {
    try {
        const raw = localStorage.getItem(KEY);
        if (raw) return { seen: {}, ...JSON.parse(raw) as Partial<Progress> };
    } catch {
        // A fresh start then.
    }
    return { seen: {} };
}

function saveProgress(progress: Progress) {
    try {
        localStorage.setItem(KEY, JSON.stringify(progress));
    } catch {
        // Only for this visit then.
    }
}

export const pokemonEpisodeUrl = (seriesUName: string, episodeUName: string) =>
    `https://www.toggo.de/pokemon/serien/${seriesUName}/folge/${episodeUName}`;

const clock = (seconds: number) => {
    const total = Math.max(0, Math.round(seconds));
    return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
};

async function getJson<T>(url: string): Promise<T> {
    const response = await fetch(url);
    if (!response.ok) throw new Error(`${response.status}`);
    return response.json() as Promise<T>;
}

export default function PokemonPanel({ onClose }: { onClose: () => void }) {
    const [progress, setProgressState] = useState<Progress>(loadPokemonProgress);
    const [series, setSeries] = useState<PokemonSeries[]>([]);
    const [episodes, setEpisodes] = useState<Record<string, PokemonEpisode[]>>({});
    const [selected, setSelected] = useState<string | null>(progress.current?.seriesId ?? null);
    const [error, setError] = useState<string | null>(null);
    const [now, setNow] = useState(() => Date.now());
    /** The minute being confirmed or corrected (check-in after watching, or a manual correction). */
    const [draft, setDraft] = useState<number | null>(null);

    const setProgress = (update: (previous: Progress) => Progress) => {
        setProgressState((previous) => {
            const next = update(previous);
            saveProgress(next);
            return next;
        });
    };

    useEffect(() => {
        getJson<{ series: PokemonSeries[] }>("/api/youtube?action=toggo-series")
            .then(({ series: list }) => {
                setSeries(list);
                setSelected((current) => current ?? list[0]?.id ?? null);
            })
            .catch(() => setError("TOGGO's episode list could not be loaded just now. Try again in a moment."));
    }, []);

    // The episodes of the chosen series and of the one being watched (for "next episode").
    const wanted = [selected, progress.current?.seriesId].filter((id): id is string => Boolean(id));
    useEffect(() => {
        for (const id of wanted) {
            if (episodes[id]) continue;
            setEpisodes((previous) => ({ ...previous, [id]: previous[id] ?? [] }));
            getJson<{ episodes: PokemonEpisode[] }>(`/api/youtube?action=toggo-episodes&id=${id}`)
                .then(({ episodes: list }) => setEpisodes((previous) => ({ ...previous, [id]: list })))
                .catch(() => {
                    setEpisodes((previous) => {
                        const next = { ...previous };
                        delete next[id];
                        return next;
                    });
                    setError("The episodes could not be loaded just now. Try again in a moment.");
                });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [wanted.join(",")]);

    // Back from TOGGO: the time away (minus the ads) is the first guess of how far the user got.
    useEffect(() => {
        const update = () => setNow(Date.now());
        document.addEventListener("visibilitychange", update);
        window.addEventListener("focus", update);
        const timer = window.setInterval(update, 15_000);
        return () => {
            document.removeEventListener("visibilitychange", update);
            window.removeEventListener("focus", update);
            window.clearInterval(timer);
        };
    }, []);

    const current = progress.current;
    const open = progress.open && current && progress.open.episodeId === current.episodeId ? progress.open : null;
    const away = open ? (now - open.openedAt) / 1000 : 0;
    const estimate = open && current ? Math.min(current.duration, open.from + Math.max(0, away - AD_ALLOWANCE)) : 0;
    const checkingIn = Boolean(open && away > 60 && document.visibilityState === "visible");
    const shownDraft = draft ?? (checkingIn ? Math.round(estimate / 10) * 10 : null);
    const currentSeen = current ? progress.seen[current.episodeId] : undefined;

    const seriesById = useMemo(() => new Map(series.map((item) => [item.id, item])), [series]);

    /** The episode after the current one: in its series, or the first of the next series. */
    const nextEpisode = (() => {
        if (!current) return null;
        const list = episodes[current.seriesId] ?? [];
        const index = list.findIndex((item) => item.id === current.episodeId);
        if (index >= 0 && index + 1 < list.length) return { series: seriesById.get(current.seriesId), episode: list[index + 1] };
        const seriesIndex = series.findIndex((item) => item.id === current.seriesId);
        const following = series[seriesIndex + 1];
        const first = following ? episodes[following.id]?.[0] : undefined;
        return following && first ? { series: following, episode: first } : null;
    })();

    const makeCurrent = (item: PokemonSeries, episode: PokemonEpisode): Current => ({
        seriesId: item.id,
        seriesUName: item.uName,
        seriesTitle: item.title,
        episodeId: episode.id,
        uName: episode.uName,
        title: episode.title,
        season: episode.season,
        episode: episode.episode,
        duration: episode.duration,
    });

    const watch = (target: Current) => {
        const from = progress.seen[target.episodeId]?.done ? 0 : progress.seen[target.episodeId]?.position ?? 0;
        window.open(pokemonEpisodeUrl(target.seriesUName, target.uName), "_blank", "noopener");
        setDraft(null);
        setProgress((previous) => ({ ...previous, current: target, open: { episodeId: target.episodeId, from, openedAt: Date.now() } }));
    };

    const savePosition = (position: number) => {
        if (!current) return;
        const done = position >= current.duration - 60;
        setDraft(null);
        setProgress((previous) => ({
            ...previous,
            open: undefined,
            seen: { ...previous.seen, [current.episodeId]: { position: done ? current.duration : position, done, at: Date.now() } },
        }));
    };

    const finish = () => {
        if (!current) return;
        setDraft(null);
        setProgress((previous) => ({
            ...previous,
            open: undefined,
            seen: { ...previous.seen, [current.episodeId]: { position: current.duration, done: true, at: Date.now() } },
            // Straight on to the next one.
            current: nextEpisode?.series ? makeCurrent(nextEpisode.series, nextEpisode.episode) : previous.current,
        }));
    };

    const toggleSeen = (item: PokemonSeries, episode: PokemonEpisode) => {
        setProgress((previous) => {
            const seen = { ...previous.seen };
            if (seen[episode.id]?.done) delete seen[episode.id];
            else seen[episode.id] = { position: episode.duration, done: true, at: Date.now() };
            return { ...previous, seen, current: previous.current ?? makeCurrent(item, episode) };
        });
    };

    const shownSeries = selected ? seriesById.get(selected) : undefined;
    const shownEpisodes = selected ? episodes[selected] : undefined;

    return (
        <section className="pokemonPanel" aria-label="Pokémon on TOGGO">
            <header className="pokemonHeader">
                <strong>Pokémon on TOGGO</strong>
                <button type="button" className="ytIconButton" onClick={onClose} title="Close" aria-label="Close Pokémon">
                    <X size={18} />
                </button>
            </header>

            {error && <p className="ytError" role="status">{error}</p>}

            {current ? (
                <div className="pokemonCurrent">
                    <small>{current.seriesTitle} · Season {current.season}, episode {current.episode}</small>
                    <strong>{current.title}</strong>
                    {shownDraft !== null ? (
                        <div className="pokemonCheckIn">
                            <span>{checkingIn && draft === null
                                ? `Welcome back! You were away ${Math.round(away / 60)} min. Watched up to about:`
                                : "Watched up to:"}</span>
                            <div className="pokemonAdjust">
                                <button type="button" onClick={() => setDraft(Math.max(0, shownDraft - 60))}>−1:00</button>
                                <button type="button" onClick={() => setDraft(Math.max(0, shownDraft - 10))}>−0:10</button>
                                <b>{clock(shownDraft)}</b>
                                <button type="button" onClick={() => setDraft(Math.min(current.duration, shownDraft + 10))}>+0:10</button>
                                <button type="button" onClick={() => setDraft(Math.min(current.duration, shownDraft + 60))}>+1:00</button>
                            </div>
                            <input
                                type="range"
                                min={0}
                                max={current.duration}
                                step={10}
                                value={shownDraft}
                                onChange={(event) => setDraft(Number(event.target.value))}
                                aria-label="Watched up to"
                            />
                            <div className="pokemonActions">
                                <button type="button" className="pokemonPrimary" onClick={() => savePosition(shownDraft)}>Save {clock(shownDraft)}</button>
                                <button type="button" onClick={finish}>Episode finished</button>
                                {checkingIn && draft === null && (
                                    <button type="button" onClick={() => setProgress((previous) => ({ ...previous, open: undefined }))}>Didn't watch</button>
                                )}
                                {draft !== null && <button type="button" onClick={() => setDraft(null)}>Cancel</button>}
                            </div>
                        </div>
                    ) : (
                        <>
                            <div className="pokemonProgress">
                                <span style={{ width: `${Math.min(100, ((currentSeen?.position ?? 0) / Math.max(1, current.duration)) * 100)}%` }} />
                            </div>
                            <div className="pokemonWhere">
                                {currentSeen?.done
                                    ? <>Finished ({clock(current.duration)})</>
                                    : currentSeen?.position
                                        ? <>Stopped at <b>{clock(currentSeen.position)}</b> of {clock(current.duration)}: on TOGGO, jump to {clock(currentSeen.position)}</>
                                        : <>Not started ({clock(current.duration)})</>}
                                <button type="button" className="pokemonLink" onClick={() => setDraft(currentSeen?.done ? 0 : currentSeen?.position ?? 0)}>correct</button>
                            </div>
                            <div className="pokemonActions">
                                <button type="button" className="pokemonPrimary" onClick={() => watch(current)}>
                                    {currentSeen?.position && !currentSeen.done ? `Continue at ${clock(currentSeen.position)}` : "Watch"} on TOGGO <ExternalLink size={14} />
                                </button>
                                {currentSeen?.done && nextEpisode?.series && (
                                    <button type="button" onClick={() => watch(makeCurrent(nextEpisode.series!, nextEpisode.episode))}>
                                        Next: {nextEpisode.episode.title} <ExternalLink size={14} />
                                    </button>
                                )}
                            </div>
                        </>
                    )}
                </div>
            ) : (
                <p className="pokemonHint">Pick an episode below: it opens on TOGGO in a new tab. When you come back, say how far you got, and next time you can go straight on.</p>
            )}

            <label className="pokemonSeriesPicker">
                <span>Series</span>
                <select value={selected ?? ""} onChange={(event) => setSelected(event.target.value)}>
                    {series.map((item) => (
                        <option key={item.id} value={item.id}>
                            {item.seasons[0] === item.seasons[1] ? `S${item.seasons[0]}` : `S${item.seasons[0]}–${item.seasons[1]}`} · {item.title}
                        </option>
                    ))}
                </select>
            </label>

            <ol className="pokemonEpisodes">
                {shownEpisodes === undefined || (shownEpisodes.length === 0 && !error)
                    ? <li className="pokemonHint">Loading episodes…</li>
                    : shownEpisodes.map((episode) => {
                        const seen = progress.seen[episode.id];
                        const isCurrent = current?.episodeId === episode.id;
                        return (
                            <li key={episode.id} className={`${isCurrent ? "isCurrent" : ""}${seen?.done ? " isDone" : ""}`}>
                                <button
                                    type="button"
                                    className="pokemonSeen"
                                    onClick={() => shownSeries && toggleSeen(shownSeries, episode)}
                                    aria-pressed={Boolean(seen?.done)}
                                    title={seen?.done ? "Seen (click: not seen)" : "Mark as seen"}
                                >
                                    {seen?.done && <Check size={13} />}
                                </button>
                                <button
                                    type="button"
                                    className="pokemonEpisode"
                                    disabled={!episode.free}
                                    onClick={() => shownSeries && watch(makeCurrent(shownSeries, episode))}
                                    title={episode.free ? "Watch on TOGGO (new tab)" : "Not free on TOGGO right now (RTL+ only)"}
                                >
                                    <span className="pokemonNumber">{episode.season}.{episode.episode}</span>
                                    <span className="pokemonTitle">{episode.title}</span>
                                    <span className="pokemonState">
                                        {!episode.free ? "RTL+" : seen?.done ? "seen" : seen?.position ? `at ${clock(seen.position)}` : clock(episode.duration)}
                                    </span>
                                </button>
                            </li>
                        );
                    })}
            </ol>
        </section>
    );
}
