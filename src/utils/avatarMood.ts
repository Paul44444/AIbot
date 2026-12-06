// What each character feels and does right now, set from the conversation (see Chat: the mood of each
// sentence and of what the user says) and read every frame by the 3D characters (avatarAnimator).
// A plain store outside React: changing a face must not re-render the scene.

import type { CharacterId } from "../data/characters";

export const EMOTIONS = [
    "neutral", "warm", "happy", "amused", "playful", "empathetic", "sad", "concerned",
    "surprised", "curious", "thoughtful", "annoyed", "proud", "shy",
] as const;
export type Emotion = (typeof EMOTIONS)[number];

export const GESTURES = [
    "none", "nod", "shake", "tilt", "shrug", "laugh", "explain", "heart", "wave", "lean_in", "think", "facepalm",
] as const;
export type Gesture = (typeof GESTURES)[number];

type Mood = { emotion: Emotion; intensity: number; since: number };

const moods = new Map<CharacterId, Mood>();
const gestures = new Map<CharacterId, { name: Gesture; at: number }[]>();

export function setMood(id: CharacterId, emotion: Emotion, intensity = 0.6) {
    moods.set(id, { emotion, intensity: Math.min(1, Math.max(0, intensity)), since: performance.now() });
}

export function moodOf(id: CharacterId): Mood {
    return moods.get(id) ?? { emotion: "neutral", intensity: 0, since: 0 };
}

export function playGesture(id: CharacterId, name: Gesture) {
    if (name === "none") return;
    const queue = gestures.get(id) ?? [];
    // Only the newest two wait; stale ones would come too late to fit.
    gestures.set(id, [...queue, { name, at: performance.now() }].slice(-2));
}

/** The next gesture to start, if one is waiting (dropped when it waited too long to still fit). */
export function takeGesture(id: CharacterId): Gesture | null {
    const queue = gestures.get(id);
    while (queue?.length) {
        const next = queue.shift()!;
        if (performance.now() - next.at < 6000) return next.name;
    }
    return null;
}

if (import.meta.env.DEV) {
    (window as unknown as { __aibotMood?: unknown }).__aibotMood = { setMood, playGesture };
}
