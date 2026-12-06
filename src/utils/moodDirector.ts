// Reads the conversation as it happens and sets the characters' feelings and gestures (avatarMood):
// each sentence a character says is read by a small model (api/_mood.ts) for emotion, intensity and gesture,
// and what the user says gets a reaction from the one listening.
// Text often arrives faster than it is spoken (the voice reads it afterwards), so a character's moods
// queue up and are shown one after the other while they actually speak.

import { CHARACTER_BY_ID, type CharacterId } from "../data/characters";
import { EMOTIONS, GESTURES, playGesture, setMood, type Emotion, type Gesture } from "./avatarMood";

type Reading = { emotion: Emotion; intensity: number; gesture: Gesture };

const SENTENCE_END = /[.!?…]+["»“”')\]]*(\s|$)/g;
/** At most one mood per this many milliseconds while speaking. */
const PACE = 3200;

export function createMoodDirector() {
    let lastUser = "";
    let speaking: CharacterId | null = null;
    const read = new Map<CharacterId, number>();
    const queue = new Map<CharacterId, Reading[]>();
    const lastShown = new Map<CharacterId, number>();
    let stopped = false;

    async function ask(id: CharacterId, text: string): Promise<Reading | null> {
        const character = CHARACTER_BY_ID[id];
        try {
            const response = await fetch("/api/brain", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ task: "mood", name: character.name, manner: character.tagline, user: lastUser, text }),
            });
            if (!response.ok) return null;
            const reading = await response.json() as Reading;
            if (!EMOTIONS.includes(reading.emotion) || !GESTURES.includes(reading.gesture)) return null;
            return reading;
        } catch {
            return null;
        }
    }

    function show(id: CharacterId, reading: Reading) {
        setMood(id, reading.emotion, reading.intensity);
        playGesture(id, reading.gesture);
        lastShown.set(id, Date.now());
    }

    // Shows the next queued mood of whoever speaks, at a natural pace.
    const timer = window.setInterval(() => {
        if (!speaking) return;
        const waiting = queue.get(speaking);
        if (!waiting?.length || Date.now() - (lastShown.get(speaking) ?? 0) < PACE) return;
        show(speaking, waiting.shift()!);
    }, 250);

    function sentences(id: CharacterId, text: string, all: boolean) {
        const from = read.get(id) ?? 0;
        const rest = text.slice(from);
        let end = 0;
        for (const match of rest.matchAll(SENTENCE_END)) end = match.index! + match[0].length;
        if (all) end = rest.length;
        // Short bits wait for more (or for the end).
        if (!end || (!all && rest.slice(0, end).trim().length < 25)) return;
        read.set(id, from + end);
        const chunk = rest.slice(0, end).trim();
        if (!chunk) return;
        void ask(id, chunk).then((reading) => {
            if (!reading || stopped) return;
            const waiting = queue.get(id) ?? [];
            // A long answer read far ahead: keep the newest few.
            queue.set(id, [...waiting, reading].slice(-5));
        });
    }

    return {
        /** The user said or typed something: the one addressed reacts while hearing it. */
        user(text: string, listener: CharacterId) {
            lastUser = text;
            void ask(listener, "").then((reading) => {
                if (reading && !stopped && speaking !== listener) show(listener, reading);
            });
        },
        delta(id: CharacterId, text: string) {
            // A new answer starts over.
            if (text.length < (read.get(id) ?? 0)) read.set(id, 0);
            sentences(id, text, false);
        },
        done(id: CharacterId, text: string) {
            sentences(id, text, true);
            read.set(id, 0);
        },
        speaking(id: CharacterId | null) {
            speaking = id;
            // The first mood of an answer shows as soon as the voice starts.
            if (id) lastShown.set(id, Math.min(lastShown.get(id) ?? 0, Date.now() - PACE));
        },
        stop() {
            stopped = true;
            window.clearInterval(timer);
        },
    };
}
