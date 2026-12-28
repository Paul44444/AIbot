/**
 * Runs inside Netflix's own page (not the extension's isolated world), before Netflix's scripts.
 *
 * - When Netflix asks its server for an episode's "manifest", the request also asks for WebVTT subtitles, and every
 *   subtitle track is listed (not only those of the chosen audio). The answer names each track's download address:
 *   those are passed to the extension, so it has the whole subtitles of the episode, in every language offered.
 * - Seeking: setting the video's time directly makes Netflix stop with an error, so the extension asks this script,
 *   which uses Netflix's own player.
 */
export {};

const PROFILE = "webvtt-lssdh-ios8";
const FALLBACK_PROFILES = [PROFILE, "dfxp-ls-sdh", "simplesdh", "nflx-cmisc"];
const SOURCE = "aibot-netflix";

type Track = { language: string; label: string; kind: string; forced: boolean; url: string; format: "vtt" | "ttml" };

const originalParse = JSON.parse;
const originalStringify = JSON.stringify;

function addProfile(value: unknown) {
    const params = (value as { params?: { profiles?: unknown; showAllSubDubTracks?: unknown } } | null)?.params;
    if (!params || !Array.isArray(params.profiles) || !params.profiles.some((profile) => typeof profile === "string" && /^(playready|heaac|xheaac|ddplus|vp9|av1|h264|webvtt|dfxp|simplesdh)/.test(profile))) return;
    if (!params.profiles.includes(PROFILE)) params.profiles.push(PROFILE);
    if ("showAllSubDubTracks" in params) params.showAllSubDubTracks = true;
}

JSON.stringify = function (value: unknown, ...rest: unknown[]) {
    try { addProfile(value); } catch { /* never in Netflix's way */ }
    return (originalStringify as (...args: unknown[]) => string).call(JSON, value, ...rest);
} as typeof JSON.stringify;

function trackUrl(track: Record<string, any>): { url: string; format: "vtt" | "ttml" } | null {
    for (const profile of FALLBACK_PROFILES) {
        const download = track.ttDownloadables?.[profile];
        if (!download) continue;
        const url = download.urls?.[0]?.url
            ?? (download.downloadUrls && Object.values(download.downloadUrls)[0])
            ?? download.url;
        if (typeof url === "string" && url.startsWith("http")) return { url, format: profile.startsWith("webvtt") ? "vtt" : "ttml" };
    }
    return null;
}

function announce(result: Record<string, any>) {
    const movieId = String(result.movieId ?? result.viewableId ?? "");
    const tracks: Track[] = [];
    for (const track of result.timedtexttracks as Record<string, any>[]) {
        if (!track || track.isNoneTrack) continue;
        const found = trackUrl(track);
        if (!found) continue;
        tracks.push({
            language: String(track.language ?? track.bcp47 ?? ""),
            label: String(track.languageDescription ?? track.language ?? ""),
            kind: String(track.rawTrackType ?? track.trackType ?? ""),
            forced: Boolean(track.isForcedNarrative),
            ...found,
        });
    }
    if (!movieId || !tracks.length) return;
    known.set(movieId, tracks);
    window.postMessage({ source: SOURCE, type: "tracks", movieId, tracks }, location.origin);
}

/** Tracks seen so far, told again when the extension's page script starts later than Netflix asked for them. */
const known = new Map<string, Track[]>();

JSON.parse = function (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) {
    const value = originalParse.call(JSON, text, reviver);
    try {
        const result = value?.result ?? value;
        if (result && typeof result === "object" && Array.isArray(result.timedtexttracks)) announce(result);
    } catch { /* never in Netflix's way */ }
    return value;
} as typeof JSON.parse;

function player() {
    const api = (window as any).netflix?.appContext?.state?.playerApp?.getAPI?.()?.videoPlayer;
    const session = api?.getAllPlayerSessionIds?.()?.find((id: string) => id.startsWith("watch")) ?? api?.getAllPlayerSessionIds?.()?.[0];
    return session ? api.getVideoPlayerBySessionId(session) : null;
}

window.addEventListener("message", (event) => {
    if (event.source !== window || event.data?.source !== `${SOURCE}-command`) return;
    const { type, seconds } = event.data;
    if (type === "tracks?") {
        for (const [movieId, tracks] of known) window.postMessage({ source: SOURCE, type: "tracks", movieId, tracks }, location.origin);
        return;
    }
    try {
        const netflix = player();
        if (type === "seek" && Number.isFinite(seconds)) {
            if (netflix) netflix.seek(Math.max(0, Math.round(seconds * 1000)));
            else { const video = document.querySelector("video"); if (video) video.currentTime = Math.max(0, seconds); }
        }
    } catch (error) {
        console.warn("AIbot: seeking failed", error);
    }
});
