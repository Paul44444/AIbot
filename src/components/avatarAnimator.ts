// Brings a VRM character to life on top of its idle animation, every frame:
// - the mouth follows the voice that is actually heard (loudness opens the jaw, brightness picks i/e vs o/u);
// - the face shows the current emotion, mixed from separate brow, eye and mouth shapes (VRoid models have
//   these as morph targets: Fcl_BRW_*, Fcl_EYE_*, Fcl_MTH_*), blending smoothly from one feeling to the next;
// - small signs of life: irregular blinking, eye saccades, brows and head that move with stressed syllables,
//   a slow sway, occasional nods while listening;
// - gestures (nod, shrug, laugh, an explaining hand, hand on heart …) made from bone rotations, so they work
//   on every VRM model without animation files.

import * as THREE from "three";
import type { VRM, VRMHumanBoneName } from "@pixiv/three-vrm";
import type { Emotion, Gesture } from "../utils/avatarMood";
import { readVoice } from "../utils/voiceMeter";

type Face = { parts?: Record<string, number>; tilt?: number; pitch?: number; gaze?: [number, number] };

/** Each emotion as a mix of brow (BRW), eye (EYE) and mouth (MTH) shapes, plus a little head posture. */
const FACES: Record<Emotion, Face> = {
    neutral: {},
    warm: { parts: { BRW_Joy: 0.3, EYE_Joy: 0.2, MTH_Fun: 0.4, MTH_Up: 0.15 } },
    happy: { parts: { BRW_Joy: 0.6, EYE_Joy: 0.45, MTH_Fun: 0.6 } },
    amused: { parts: { BRW_Fun: 0.5, EYE_Joy: 0.7, MTH_Joy: 0.45 }, pitch: -0.04 },
    playful: { parts: { BRW_Fun: 0.4, EYE_Joy_L: 0.6, EYE_Joy: 0.1, MTH_Fun: 0.45, MTH_SkinFung_R: 0.5 }, tilt: 0.08 },
    empathetic: { parts: { BRW_Sorrow: 0.6, EYE_Sorrow: 0.15, MTH_Fun: 0.22 }, tilt: 0.14, pitch: 0.03 },
    sad: { parts: { BRW_Sorrow: 0.85, EYE_Sorrow: 0.5, MTH_Sorrow: 0.45 }, pitch: 0.1, gaze: [0, -0.35] },
    concerned: { parts: { BRW_Sorrow: 0.5, BRW_Angry: 0.2, MTH_Down: 0.35 }, tilt: 0.06 },
    surprised: { parts: { BRW_Surprised: 0.9, EYE_Surprised: 0.6, MTH_Surprised: 0.35 }, pitch: -0.07 },
    curious: { parts: { BRW_Surprised: 0.4, EYE_Spread: 0.25, MTH_Small: 0.15 }, tilt: 0.13 },
    thoughtful: { parts: { BRW_Angry: 0.22, MTH_Small: 0.25 }, gaze: [0.45, 0.3], tilt: 0.05 },
    annoyed: { parts: { BRW_Angry: 0.65, EYE_Angry: 0.35, MTH_Angry: 0.35 } },
    proud: { parts: { BRW_Joy: 0.25, EYE_Joy: 0.15, MTH_Fun: 0.5 }, pitch: -0.08 },
    shy: { parts: { BRW_Sorrow: 0.3, EYE_Joy: 0.3, MTH_Fun: 0.3 }, pitch: 0.1, gaze: [-0.3, -0.4] },
};

/** For models without separate shapes: the closest whole-face preset. */
const PRESET: Partial<Record<Emotion, [string, number]>> = {
    warm: ["relaxed", 0.5], happy: ["happy", 0.6], amused: ["happy", 0.8], playful: ["relaxed", 0.6], empathetic: ["sad", 0.35],
    sad: ["sad", 0.8], concerned: ["sad", 0.45], surprised: ["surprised", 0.8], curious: ["surprised", 0.3],
    thoughtful: ["angry", 0.2], annoyed: ["angry", 0.6], proud: ["happy", 0.4], shy: ["relaxed", 0.5],
};

const PART = /Fcl_(BRW|EYE|MTH)_([A-Za-z]+(?:_[LR])?)$/;
/** Shapes the VRM expressions own (visemes, blinks): never set directly. */
const OWNED = new Set(["MTH_A", "MTH_I", "MTH_U", "MTH_E", "MTH_O", "EYE_Close", "EYE_Close_L", "EYE_Close_R"]);

type Target = { influences: number[]; index: number };
type Bones = Partial<Record<VRMHumanBoneName, THREE.Object3D>>;

const smooth = (current: number, target: number, rate: number, delta: number) => current + (target - current) * (1 - Math.exp(-rate * delta));
const clamp01 = (value: number) => Math.min(1, Math.max(0, value));
const ease = (t: number) => t * t * (3 - 2 * t);
const rand = (min: number, max: number) => min + Math.random() * (max - min);

/** How long each gesture lasts (seconds). */
const DURATION: Record<Exclude<Gesture, "none">, number> = {
    nod: 0.9, shake: 1.1, tilt: 2.6, shrug: 1.7, laugh: 1.7, explain: 2.6, heart: 2.4, wave: 2.0, lean_in: 2.6, think: 3.0, facepalm: 2.2,
};

export type AnimatorState = {
    speaking: boolean;
    thinking: boolean;
    addressed: boolean;
    emotion: Emotion;
    intensity: number;
};

export function createAvatarAnimator(vrm: VRM, temperament: { emotion: Emotion; intensity: number }) {
    // Separate face shapes, by part name ("BRW_Sorrow" …), on every mesh that has them.
    const parts = new Map<string, Target[]>();
    vrm.scene.traverse((object) => {
        const mesh = object as THREE.Mesh;
        if (!mesh.morphTargetDictionary || !mesh.morphTargetInfluences) return;
        for (const [name, index] of Object.entries(mesh.morphTargetDictionary)) {
            const match = PART.exec(name);
            if (!match) continue;
            const part = `${match[1]}_${match[2]}`;
            if (OWNED.has(part)) continue;
            parts.set(part, [...(parts.get(part) ?? []), { influences: mesh.morphTargetInfluences, index }]);
        }
    });
    const hasParts = parts.has("BRW_Sorrow") && parts.has("MTH_Fun");
    const weights = new Map<string, number>([...parts.keys()].map((part) => [part, 0]));
    const presetWeights = new Map<string, number>();

    const bones: Bones = {};
    for (const name of ["head", "neck", "spine", "chest", "upperChest", "leftShoulder", "rightShoulder", "leftUpperArm", "rightUpperArm",
        "leftLowerArm", "rightLowerArm", "leftHand", "rightHand"] as VRMHumanBoneName[]) {
        const node = vrm.humanoid.getNormalizedBoneNode(name);
        if (node) bones[name] = node;
    }
    // VRM 0.x models face -Z: rotations about x and z (and the sides) are mirrored.
    const mirror = vrm.meta.metaVersion === "0" ? -1 : 1;

    const q = new THREE.Quaternion();
    const e = new THREE.Euler();
    /** Rotates a bone in its parent's frame (≈ the body's axes for arms hanging from the shoulders). */
    const turnInParent = (bone: THREE.Object3D | undefined, x: number, y: number, z: number) => {
        if (!bone || (!x && !y && !z)) return;
        bone.quaternion.premultiply(q.setFromEuler(e.set(x, y, z)));
    };
    /** Rotates a bone about its own axes. */
    const turn = (bone: THREE.Object3D | undefined, x: number, y: number, z: number) => {
        if (!bone || (!x && !y && !z)) return;
        bone.quaternion.multiply(q.setFromEuler(e.set(x, y, z)));
    };
    /**
     * One arm: forward swing, sideways raise, elbow bend (forearm comes forward/up), forearm twist
     * (palm up), all in radians and the same for both sides (side: 1 left, -1 right).
     */
    const arm = (side: 1 | -1, forward: number, raise: number, elbow: number, twist: number, inward = 0, forearmUp = 0) => {
        const name = side === 1 ? "left" : "right";
        turnInParent(bones[`${name}UpperArm`], -forward * mirror, -inward * side, raise * side * mirror);
        turn(bones[`${name}LowerArm`], twist * side * mirror, -elbow * side, forearmUp * side * mirror);
    };
    const head = (pitch: number, yaw: number, roll: number) => {
        turn(bones.neck, pitch * 0.4 * mirror, yaw * 0.4, roll * 0.4 * mirror);
        turn(bones.head, pitch * 0.6 * mirror, yaw * 0.6, roll * 0.6 * mirror);
    };

    let time = Math.random() * 100;
    let mouth = 0;
    let bright = 0.5;
    let level = 0;
    let lastLevel = 0;
    let beat = 0;
    let lastBeat = 0;
    let nextBlink = rand(1, 4);
    let blinkStart = -1;
    let doubleBlink = false;
    let gaze = { x: 0, y: 0 };
    let gazeTarget = { x: 0, y: 0 };
    let nextSaccade = rand(0.5, 2);
    let nextNod = rand(3, 7);
    let posture = { tilt: 0, pitch: 0, gazeX: 0, gazeY: 0 };
    let gesture: { name: Exclude<Gesture, "none">; start: number } | null = null;

    function playGesture(name: Gesture) {
        if (name === "none") return;
        gesture = { name, start: time };
    }

    function applyGesture() {
        if (!gesture) return;
        const length = DURATION[gesture.name];
        // Development only: a gesture held at one moment (to look at it).
        const held = import.meta.env.DEV ? (window as unknown as { __aibotGestureT?: number }).__aibotGestureT : undefined;
        if (held !== undefined) gesture.start = time - held * length;
        const t = (time - gesture.start) / length;
        if (t >= 1) {
            gesture = null;
            return;
        }
        // In and out softly; holds in between.
        const w = ease(clamp01(t / 0.22)) * ease(clamp01((1 - t) / 0.28));
        const s = time - gesture.start;
        switch (gesture.name) {
            case "nod":
                head(0.13 * Math.sin(t * Math.PI * 4) * Math.sin(t * Math.PI), 0, 0);
                break;
            case "shake":
                head(0.02, 0.15 * Math.sin(t * Math.PI * 4) * Math.sin(t * Math.PI), 0);
                break;
            case "tilt":
                head(0.03 * w, 0.05 * w, 0.17 * w);
                break;
            case "shrug": {
                const up = w * (0.7 + 0.3 * Math.sin(Math.min(1, t * 2) * Math.PI));
                turnInParent(bones.leftShoulder, 0, 0, 0.3 * up * mirror);
                turnInParent(bones.rightShoulder, 0, 0, -0.3 * up * mirror);
                arm(1, 0.15 * w, 0.4 * w, 1.25 * w, 1.2 * w, -0.25 * w);
                arm(-1, 0.15 * w, 0.4 * w, 1.25 * w, 1.2 * w, -0.25 * w);
                head(-0.03 * w, 0, 0.14 * w);
                break;
            }
            case "laugh": {
                const bounce = Math.sin(s * Math.PI * 2 * 4.5) * w;
                turn(bones.chest, (-0.05 * w + 0.025 * bounce) * mirror, 0, 0);
                turnInParent(bones.leftShoulder, 0, 0, 0.05 * bounce * mirror);
                turnInParent(bones.rightShoulder, 0, 0, -0.05 * bounce * mirror);
                head(-0.12 * w + 0.03 * bounce, 0, 0.05 * w);
                break;
            }
            case "explain": {
                const beatMove = Math.sin(s * Math.PI * 2 * 1.4) * 0.12 * w;
                arm(-1, 0.35 * w, 0.15 * w, 1.35 * w + beatMove, 1.0 * w);
                arm(1, 0.12 * w, 0.03 * w, 0.35 * w, 0.4 * w);
                turn(bones.spine, 0, -0.06 * w, 0);
                break;
            }
            case "heart":
                arm(-1, 0.3 * w, -0.05 * w, 2.15 * w, 0.2 * w, 0.6 * w);
                head(0.06 * w, 0, 0.12 * w);
                break;
            case "wave":
                arm(-1, 0.35 * w, 1.15 * w, 0.2 * w, 0, 0, (1.35 + 0.3 * Math.sin(s * Math.PI * 2 * 2.2)) * w);
                head(0, 0, -0.06 * w);
                break;
            case "lean_in":
                turn(bones.spine, 0.08 * w * mirror, 0, 0);
                turn(bones.chest, 0.05 * w * mirror, 0, 0);
                head(0.04 * w, 0, 0.06 * w);
                break;
            case "think":
                arm(-1, 0.55 * w, -0.1 * w, 2.3 * w, 0.5 * w, 0.4 * w);
                head(-0.06 * w, 0.1 * w, 0.1 * w);
                break;
            case "facepalm":
                arm(-1, 1.15 * w, -0.05 * w, 2.45 * w, 0.4 * w, 0.5 * w);
                head(0.25 * w, 0, 0.04 * w);
                break;
        }
    }

    function setPart(part: string, value: number) {
        const targets = parts.get(part);
        if (!targets) return;
        for (const target of targets) target.influences[target.index] = value;
    }

    /**
     * Call after the animation mixer (it sets the idle pose) and before vrm.update().
     * Returns where the eyes drift to (added to the look target), in units of the screen.
     */
    let frames = 0;
    function update(delta: number, state: AnimatorState) {
        time += delta;
        frames += 1;
        const manager = vrm.expressionManager;

        // --- Voice: mouth shapes and beats ---
        const voice = state.speaking ? readVoice() : { level: 0, bright: 0.5, live: false };
        let target = 0;
        if (state.speaking) {
            target = voice.live
                ? voice.level
                // No sound to follow (e.g. Safari): a syllable-like rhythm.
                : clamp01(0.55 + 0.45 * Math.sin(time * 11) * Math.sin(time * 3.7 + 1)) * (Math.sin(time * 1.3) > -0.85 ? 1 : 0.2);
            bright = smooth(bright, voice.live ? voice.bright : 0.5 + 0.3 * Math.sin(time * 5.3), 14, delta);
        }
        // Opens fast, closes a little slower: like a real jaw.
        mouth = smooth(mouth, target, target > mouth ? 28 : 16, delta);
        level = smooth(level, target, 10, delta);
        // A stressed syllable: loud after quieter. Brows flick, the head dips a little.
        if (state.speaking && level > 0.55 && lastLevel < 0.4 && time - lastBeat > 0.45) {
            beat = 1;
            lastBeat = time;
        }
        lastLevel = level;
        beat = smooth(beat, 0, 4, delta);

        const open = Math.min(0.95, mouth);
        const spread = clamp01((bright - 0.5) * 2.2);
        const round = clamp01((0.45 - bright) * 2.4);
        manager?.setValue("aa", open * (0.75 - 0.35 * Math.max(spread, round)));
        manager?.setValue("ih", open * spread * 0.55);
        manager?.setValue("ee", open * clamp01((bright - 0.4) * 1.5) * 0.35);
        manager?.setValue("ou", open * round * 0.6);
        manager?.setValue("oh", open * clamp01((0.55 - bright) * 1.6) * 0.45);

        // --- Blinking: irregular, sometimes twice, more often while thinking ---
        if (blinkStart < 0 && time >= nextBlink) {
            blinkStart = time;
            doubleBlink = Math.random() < 0.15;
        }
        let blink = 0;
        if (blinkStart >= 0) {
            const t = time - blinkStart;
            blink = t < 0.07 ? t / 0.07 : t < 0.11 ? 1 : t < 0.24 ? 1 - (t - 0.11) / 0.13 : 0;
            if (t >= 0.24) {
                if (doubleBlink) {
                    doubleBlink = false;
                    blinkStart = time + 0.06;
                } else {
                    blinkStart = -1;
                    nextBlink = time + (state.thinking ? rand(1.2, 3) : rand(2, 5.5));
                }
            }
        }

        // --- Emotion: the mood (or the character's usual temperament once it has faded) ---
        const emotion = state.intensity > 0.05 ? state.emotion : temperament.emotion;
        const intensity = state.intensity > 0.05 ? state.intensity : temperament.intensity;
        const face = FACES[emotion] ?? FACES.neutral;
        const strength = 0.45 + 0.75 * intensity;
        if (hasParts) {
            for (const part of weights.keys()) {
                let goal = (face.parts?.[part] ?? 0) * strength;
                // The mouth speaks: its feeling shows less while it is open.
                if (part.startsWith("MTH_")) goal *= 1 - 0.65 * open;
                // Closed eyes hide what the eye shapes show.
                if (part.startsWith("EYE_")) goal *= 1 - blink;
                if (part === "BRW_Surprised") goal += 0.3 * beat;
                // A slight frown while working something out.
                if (part === "BRW_Angry" && state.thinking) goal = Math.max(goal, 0.2);
                const next = smooth(weights.get(part)!, Math.min(1, goal), 5, delta);
                weights.set(part, next);
                setPart(part, next);
            }
            for (const name of ["happy", "sad", "angry", "relaxed", "surprised", "Surprised"]) manager?.setValue(name, 0);
        } else {
            const [preset, amount] = PRESET[emotion] ?? ["neutral", 0];
            for (const name of ["happy", "sad", "angry", "relaxed", "surprised", "Surprised"]) {
                const next = smooth(presetWeights.get(name) ?? 0, name === preset ? amount * strength * (1 - 0.5 * open) : 0, 5, delta);
                presetWeights.set(name, next);
                manager?.setValue(name, next);
            }
        }
        manager?.setValue("blink", blink);

        // --- Eyes: small saccades, and where the feeling looks ---
        if (time >= nextSaccade) {
            nextSaccade = time + (state.speaking ? rand(0.4, 1.6) : rand(0.8, 3));
            const wander = state.addressed && !state.speaking ? 0.06 : 0.14;
            gazeTarget = { x: rand(-wander, wander), y: rand(-wander, wander) * 0.6 };
        }
        // Saccades are quick jumps.
        gaze = { x: smooth(gaze.x, gazeTarget.x, 30, delta), y: smooth(gaze.y, gazeTarget.y, 30, delta) };

        // --- Head and body: posture of the feeling, sway, beats, listening nods, gestures ---
        const k = 0.5 + 0.5 * intensity;
        posture = {
            tilt: smooth(posture.tilt, (face.tilt ?? 0) * k, 2.5, delta),
            pitch: smooth(posture.pitch, (face.pitch ?? 0) * k, 2.5, delta),
            gazeX: smooth(posture.gazeX, (face.gaze?.[0] ?? 0) * k, 3, delta),
            gazeY: smooth(posture.gazeY, (face.gaze?.[1] ?? 0) * k, 3, delta),
        };
        const swayAmount = state.speaking ? 1 : 0.5;
        const swayPitch = (0.025 * Math.sin(time * 0.9) + 0.012 * Math.sin(time * 2.3 + 1)) * swayAmount + 0.05 * beat;
        const swayYaw = (0.04 * Math.sin(time * 0.6 + 2) + 0.015 * Math.sin(time * 1.9)) * swayAmount;
        const swayRoll = (0.02 * Math.sin(time * 0.7 + 4)) * swayAmount;
        head(posture.pitch + swayPitch, swayYaw, posture.tilt + swayRoll);
        // While listening (addressed, quiet, not thinking): a small nod now and then.
        if (!gesture && state.addressed && !state.speaking && !state.thinking && time >= nextNod) {
            nextNod = time + rand(4, 9);
            gesture = { name: "nod", start: time };
        }
        applyGesture();

        return { gazeX: gaze.x + posture.gazeX, gazeY: gaze.y + posture.gazeY };
    }

    const debug = () => ({ frames, elbow: bones.rightLowerArm?.quaternion.toArray().map((v) => +v.toFixed(2)), time, gesture: gesture?.name ?? null, parts: parts.size, mouth, arm: bones.rightUpperArm?.quaternion.toArray().map((v) => +v.toFixed(3)), raw: vrm.humanoid.getRawBoneNode("rightUpperArm")?.quaternion.toArray().map((v) => +v.toFixed(3)), auto: vrm.humanoid.autoUpdateHumanBones });
    return { update, playGesture, hasParts, debug };
}
