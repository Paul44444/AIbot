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

function urlOf(download: Record<string, any>): string | null {
    const url = download?.urls?.[0]?.url
        ?? (download?.downloadUrls && Object.values(download.downloadUrls)[0])
        ?? download?.url;
    return typeof url === "string" && url.startsWith("http") ? url : null;
}

/** The track's file: WebVTT if offered, else one of the TTML kinds (dfxp, imsc, simplesdh). */
function trackUrl(track: Record<string, any>): { url: string; format: "vtt" | "ttml" } | null {
    const downloads = (track.ttDownloadables ?? {}) as Record<string, Record<string, any>>;
    const profiles = [...FALLBACK_PROFILES, ...Object.keys(downloads).filter((profile) => !FALLBACK_PROFILES.includes(profile))];
    for (const profile of profiles) {
        if (!downloads[profile] || /image|bitmap|nflx-cmisc/i.test(profile)) continue;
        const url = urlOf(downloads[profile]);
        if (url) return { url, format: /webvtt|vtt/i.test(profile) ? "vtt" : "ttml" };
    }
    return null;
}

/** Tracks seen so far, told again when the extension's page script starts later than Netflix asked for them. */
const known = new Map<string, Track[]>();

function announce(result: Record<string, any>, list: Record<string, any>[]) {
    const movieId = String(result.movieId ?? result.viewableId ?? result.id ?? "");
    const tracks: Track[] = [];
    for (const track of list) {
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
    if (!tracks.length) return;
    const id = movieId || "latest";
    if (known.get(id)?.length === tracks.length && known.get(id)?.[0]?.url === tracks[0].url) return;
    known.set(id, tracks);
    console.info(`[AIbot] Untertitel gefunden (${id}):`, tracks.map((track) => track.language).join(", "));
    window.postMessage({ source: SOURCE, type: "tracks", movieId: id, tracks }, location.origin);
}

/** Looks for a list of subtitle tracks in what Netflix received (a few levels deep: its answers vary in shape). */
function inspect(value: unknown, depth = 0) {
    if (!value || typeof value !== "object" || depth > 3) return;
    const object = value as Record<string, any>;
    const list = object.timedtexttracks ?? object.timedTextTracks;
    if (Array.isArray(list)) { announce(object, list); return; }
    if (Array.isArray(object)) { for (const item of object.slice(0, 5)) inspect(item, depth + 1); return; }
    for (const key of ["result", "results", "data", "manifest", "payload"]) if (object[key]) inspect(object[key], depth + 1);
}

const looksLikeManifest = (text: string) => text.length > 200 && (text.includes("timedtexttracks") || text.includes("timedTextTracks"));

JSON.parse = function (text: string, reviver?: (this: unknown, key: string, value: unknown) => unknown) {
    const value = originalParse.call(JSON, text, reviver);
    try { if (typeof text === "string" && looksLikeManifest(text)) inspect(value); } catch { /* never in Netflix's way */ }
    return value;
} as typeof JSON.parse;

// Answers read with response.json() or by XMLHttpRequest don't pass through JSON.parse.
const originalJson = Response.prototype.json;
Response.prototype.json = async function (this: Response) {
    const value = await originalJson.call(this);
    try { if (/manifest|playapi|cadmium/i.test(this.url)) inspect(value); } catch { /* never in Netflix's way */ }
    return value;
};
const originalOpen = XMLHttpRequest.prototype.open;
XMLHttpRequest.prototype.open = function (this: XMLHttpRequest, ...args: unknown[]) {
    const url = String(args[1] ?? "");
    if (/manifest|playapi|cadmium/i.test(url)) {
        this.addEventListener("load", () => {
            try {
                if (this.responseType === "json") inspect(this.response);
                else if (this.responseType === "" || this.responseType === "text") {
                    if (looksLikeManifest(this.responseText)) inspect(originalParse.call(JSON, this.responseText));
                } else if (this.responseType === "arraybuffer" && this.response) {
                    const text = new TextDecoder().decode(this.response as ArrayBuffer);
                    if (looksLikeManifest(text)) inspect(originalParse.call(JSON, text));
                }
            } catch { /* never in Netflix's way */ }
        });
    }
    return (originalOpen as (...args: unknown[]) => void).apply(this, args);
} as typeof XMLHttpRequest.prototype.open;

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
