import { lazy, Suspense, useCallback, useImperativeHandle, useMemo, useState } from "react";
import { outdoorInput } from "./outdoor/input";
import type { CSSProperties, ReactNode, Ref } from "react";
import type { Message } from "../types/chat";

//08062026A import { useEffect, useRef } from 'react'
import { useEffect, useRef } from 'react'

import { loadStoredConversations, updateStoredMessages, upsertConversationNode } from "../data/conversationStorage";
import { recall, searchHistory } from "../utils/historySearch";
import { Mic, MicOff, Lock, Check, LoaderCircle, GitBranch, List, CornerDownRight, Pause, Play, Square, PencilLine, CalendarDays, Maximize2, Minimize2, Volume2, VolumeX, Stethoscope, Shuffle, Undo2, BookOpen, SlidersHorizontal, ChevronDown, Monitor, Expand, Shrink, Briefcase } from "lucide-react";
import { ANSWER_LENGTHS, DATASET_CREDIT, DEFAULT_PATIENT_STYLE, INTENSITIES, PATIENT_CASES, TEMPERAMENTS, randomDatasetCase, type DatasetCase, type PatientStyle, type Temperament } from "../data/patients";
import { useTopicProgress } from "../hooks/useTopicProgress";
import {
    FREE_CONVERSATION_TOPIC_ID,
    TOPIC_TREE,
    isTopicUnlocked,
    getTopicProgress,
    getLevelLabel,
    type Topic,
} from "../data/topicTree";

//upsertConversationNode(
//    conversationNodeIdRef.current,
//    currentMessages
//);

//11062026 import { loadMixamoAnimation }
//11062026   from "../utils/loadMixamoAnimation";

//import { startRealtimeVoiceSession } from "../utils/realtimeVoice";
import { condense, forgetEverything } from "../utils/memory";
import { useChatLogic }
    from "../hooks/useChatLogic";
import {
    cancelSpeech,
    pauseSpeech,
    primeSpeechPlayback,
    resumeSpeech,
    seekSpeechToTextPosition,
    subscribeSpeechPlayback,
    type SpeechPlaybackState,
} from "../utils/speakText";

import { GroupConversation, warmUpBrain, type BrainActivity, type ComputerCall, type DiagramRequest, type RaisedHand } from "../utils/groupConversation";
import { computerContext, describeComputerCall, needsApproval, runBridgeTool, toolNameForBridge, type ToolResult } from "../utils/computerBridge";
import { ApprovalDialog, ComputerPanel, useComputerBridge, type ApprovalAnswer } from "./ComputerPanel";
import UsagePanel, { UsageButton } from "./UsagePanel";
import Timeline, { archivedTimeline, type TimelineEntry } from "./Timeline";
import type { DiagramSpec } from "../types/diagram";
import { describeSpec } from "../utils/describeSketch";
import type { DiagramState, SketchEntry, SketchLibrary } from "./DiagramPanel";
import type { YouTubeHandle, YouTubeRequest } from "./YouTubePanel";
import { formatTime, type VideoDetails } from "../types/youtube";
import { BRAIN_MODEL_OPTIONS, CHARACTERS, CHARACTER_BY_ID, REALTIME_MODEL, START_CHARACTER, characterBySpeaker, type CharacterId, type ConversationMode } from "../data/characters";

//import ChatTranscript from "./ChatTranscript";

//08062026 import { useFBX, useAnimations } from '@react-three/drei'
//08062026 import { useEffect, useRef } from 'react'

//08062026 import { VRMLoaderPlugin } from "@pixiv/three-vrm"

import {
    DICTIONARY_BASE,
    getCachedWordInfo,
    lookupWordInfo,
    prefetchWordDictionary,
    type WordInfo,
} from "../utils/wordLookup";

type GapWord = {
    original: string;
    translation: string;
    pronunciation: string;
};

const wordSegmenter = new Intl.Segmenter(undefined, { granularity: "word" });

function InteractiveText({
                             text,
                             onWord,
                             onWordClick,
                         }: {
    text: string;
    onWord: (word: string, context: string) => void;
    onWordClick?: (characterIndex: number) => void;
}) {
    return Array.from(wordSegmenter.segment(text)).map((part, index) =>
        part.isWordLike ? (
            <button
                className="transcriptWord"
                type="button"
                key={`${part.index}-${index}`}
                onMouseEnter={() => onWord(part.segment, text)}
                onFocus={() => onWord(part.segment, text)}
                onClick={() => {
                    onWord(part.segment, text);
                    onWordClick?.(part.index);
                }}
            >
                {part.segment}
            </button>
        ) : (
            <span key={`${part.index}-${index}`}>{part.segment}</span>
        )
    );
}

/** Markdown links "[title](https://…)" and bare web addresses; only http(s), so nothing else can run on a click. */
const LINK_PATTERN = /\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)|(https?:\/\/[^\s<>()[\]]+[^\s<>()[\].,;:!?"'’”])/g;

/** "nature.com/articles/s41586…" for a bare address. */
function shortUrl(url: string) {
    try {
        const { hostname, pathname } = new URL(url);
        const path = pathname === "/" ? "" : pathname;
        return `${hostname.replace(/^www\./, "")}${path.length > 24 ? `${path.slice(0, 24)}…` : path}`;
    } catch {
        return url;
    }
}

/** A message with its links clickable (opening in a new tab) and the rest as interactive words. */
function LinkedText({ text, onWord, onWordClick }: {
    text: string;
    onWord: (word: string, context: string) => void;
    onWordClick?: (characterIndex: number) => void;
}) {
    // Bold and heading marks are not meant to be seen.
    const clean = text.replace(/\*\*|__|^#+\s*/gm, "");
    const parts: ReactNode[] = [];
    let last = 0;
    const words = (from: number, to: number) => {
        if (to <= from) return;
        parts.push(<InteractiveText
            key={`t${from}`}
            text={clean.slice(from, to)}
            onWord={onWord}
            onWordClick={onWordClick && ((index) => onWordClick(from + index))}
        />);
    };
    for (const match of clean.matchAll(LINK_PATTERN)) {
        words(last, match.index);
        const url = match[2] ?? match[3];
        parts.push(
            <a key={`l${match.index}`} className="transcriptLink" href={url} target="_blank" rel="noopener noreferrer" title={url}>
                {match[1] ?? shortUrl(url)}
            </a>,
        );
        last = match.index + match[0].length;
    }
    words(last, clean.length);
    return parts;
}

/** Where an earlier version remembered the maximized panel; cleared, the panel always starts small. */
const TRANSCRIPT_EXPANDED_KEY = "transcriptExpanded";
/** Patient mode is off unless the user turned it on (a new key, so the hackathon default is forgotten). */
const PATIENT_MODE_ON_KEY = "patientModeOn";
/** How the patients behave (see PatientStyle); remembered, so a student can keep practising one type. */
const PATIENT_STYLE_KEY = "patientStyle";

function loadPatientStyle(): PatientStyle {
    try {
        const saved = JSON.parse(localStorage.getItem(PATIENT_STYLE_KEY) ?? "null");
        if (saved && TEMPERAMENTS.some((t) => t.id === saved.temperament)
            && [1, 2, 3, 4, 5].includes(saved.length) && [1, 2, 3].includes(saved.intensity)) return saved;
    } catch {
        // The default then.
    }
    return DEFAULT_PATIENT_STYLE;
}
const SOUND_OFF_KEY = "soundOff";
const SMYTH_MODEL_KEY = "smythModel";

/** While a character works on a longer answer: what they are doing and for how long. */
function ActivityLine({ activity }: { activity: BrainActivity }) {
    const [now, setNow] = useState(() => Date.now());
    const lineRef = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, []);
    useEffect(() => { lineRef.current?.scrollIntoView({ block: "nearest" }); }, [activity.search, activity.thought]);
    const character = CHARACTER_BY_ID[activity.id];
    const seconds = Math.max(0, Math.round((now - activity.since) / 1000));
    return (
        <div className="transcriptActivity" ref={lineRef} role="status">
            <LoaderCircle className="speechPreparingIcon" size={16} aria-hidden="true" />
            <div>
                <span>
                    <strong style={{ color: character.color }}>{character.name}</strong> is thinking · {seconds} s
                    {activity.estimate && ` of about ${activity.estimate.seconds} s`}
                </span>
                {activity.estimate && <small>Plan: {activity.estimate.plan}</small>}
                {activity.search && <small>Searching the web: “{activity.search}”</small>}
                {activity.thought && <small>{activity.thought}</small>}
            </div>
        </div>
    );
}

/** What the user sees while a character's tool call is being written and run. */
const TOOL_WORK: Record<string, string> = {
    create_file: "is writing a file…",
    read_attachment: "is reading an attached file…",
    search_history: "is looking through earlier conversations…",
    recall: "is opening an earlier conversation…",
    draw_diagram: "is sketching…",
};

type NodeEdits = {
    onMoveNode: (key: string, pos: { x: number; y: number; relative?: boolean }) => void;
    onDeleteNode: (key: string, children: string[], parent: string | null) => void;
    onResetLayout: () => void;
    onResizeNode: (key: string, width: number | null) => void;
    /** The newest node is the user's question: it is answered again. */
    onAskAgain: (key: string) => void;
};

function ChatTranscript({
                            messages,
                            loading,
                            assistantName,
                            onOpenDiagram,
                            onEditBoard,
                            wordHelp,
                            onWordHelpOff,
                            expanded,
                            onToggleExpanded,
                            activity,
                            view,
                            onToggleView,
                            canBranch,
                            branchFrom,
                            onBranch,
                            onCancelBranch,
                            onAsk,
                            filePreviews,
                            nodeEdits,
                            openLatest,
                            working,
                        }: {
    messages: Message[];
    loading: boolean;
    assistantName: string;
    onOpenDiagram: (message: Message) => void;
    /** A sketch on the shared whiteboard in the tree was changed by the user. */
    onEditBoard: (message: Message, spec: DiagramSpec) => void;
    /** Off: hovering a word shows no word helper. */
    wordHelp: boolean;
    onWordHelpOff: () => void;
    /** Covers most of the screen (the menus around it stay visible); the group then works in professional mode. */
    expanded: boolean;
    onToggleExpanded: () => void;
    activity: BrainActivity | null;
    /** A plain list, or the conversation as a tree with branches. */
    view: TranscriptView;
    onToggleView: () => void;
    canBranch: boolean;
    branchFrom: string | null;
    onBranch: (key: string) => void;
    onCancelBranch: () => void;
    /** A question typed at a block of the tree. */
    onAsk: (text: string) => void;
    /** Pictures just sent, before they are stored. */
    filePreviews: Record<string, string>;
    /** Moving and deleting nodes in the tree view. */
    nodeEdits: NodeEdits;
    /** False for a saved conversation that was opened: nothing in it is being written. */
    openLatest: boolean;
    /** Who is working on what (thinking, writing a file …). */
    working: TreeWork | null;
}) {
    const [wordInfo, setWordInfo] = useState<WordInfo | null>(null);
    const [lookupWord, setLookupWord] = useState<string | null>(null);
    const [lookupError, setLookupError] = useState(false);
    const lookupIdRef = useRef(0);

    useEffect(() => {
        if (!wordHelp) return;
        const controller = new AbortController();
        const words = messages.flatMap((message) =>
            Array.from(wordSegmenter.segment(message.content))
                .filter((part) => part.isWordLike)
                .map((part) => part.segment)
        );
        void prefetchWordDictionary(words, controller.signal);
        return () => { controller.abort(); };
    }, [messages, wordHelp]);

    useEffect(() => () => { lookupIdRef.current += 1; }, []);

    useEffect(() => {
        if (wordHelp) return;
        lookupIdRef.current += 1;
        setLookupWord(null);
    }, [wordHelp]);

    const showWordInfo = (word: string, context: string) => {
        if (!wordHelp) return;
        const lookupId = ++lookupIdRef.current;
        setLookupWord(word);
        setLookupError(false);
        const cached = getCachedWordInfo(word, context);
        setWordInfo(cached);
        if (cached) return;

        // Start immediately; shared requests prevent duplicate focus/hover calls.
        void lookupWordInfo(word, context).then((info) => {
            if (lookupId === lookupIdRef.current) setWordInfo(info);
        }).catch((error) => {
            console.error(error);
            if (lookupId === lookupIdRef.current) setLookupError(true);
        });
    };

    const speakerOf = (msg: Message) => ({
        name: msg.role === "user" ? "You" : characterBySpeaker(msg.speaker)?.name ?? msg.speakerName ?? assistantName,
        color: characterBySpeaker(msg.speaker)?.color,
    });
    const renderContent = (msg: Message) => <>
        {msg.diagram && view === "tree" ? (
            // In the tree the sketch's boxes are blocks of the conversation, edited right here by everyone.
            <Suspense fallback={<div className="transcriptSketch">{msg.content}</div>}>
                <LazyTreeBoard spec={msg.diagram} onChange={(spec) => onEditBoard(msg, spec)} />
            </Suspense>
        ) : msg.diagram ? (
            <button type="button" className="transcriptSketch" onClick={() => onOpenDiagram(msg)}>
                {msg.content} <span>Open sketch</span>
            </button>
        ) : <LinkedText
            text={msg.content}
            onWord={showWordInfo}
            onWordClick={msg.role === "assistant" ? (characterIndex) => {
                void seekSpeechToTextPosition(msg.content, characterIndex).catch((error) => {
                    console.error("Could not seek speech:", error);
                });
            } : undefined}
        />}
        {msg.attachments?.length ? <AttachmentChips attachments={msg.attachments} previews={filePreviews} /> : null}
    </>;
    const byId = new Map(messages.filter((msg) => msg.id).map((msg) => [msg.id!, msg]));
    const footer = <>
        {loading && <div>Thinking...</div>}
        {activity && <ActivityLine key={`${activity.id}-${activity.since}`} activity={activity} />}
        {!activity && working && (
            <div className="transcriptActivity" role="status">
                <LoaderCircle className="speechPreparingIcon" size={16} aria-hidden="true" />
                <div><span><strong style={{ color: working.color }}>{working.name}</strong> {working.text}</span></div>
            </div>
        )}
    </>;

    return (
        <>
            <div className={`uiAnswer${expanded ? " isExpanded" : ""}${view === "tree" ? " isTree" : ""}`}>
                <button
                    type="button"
                    className="transcriptViewToggle"
                    onClick={onToggleView}
                    aria-pressed={view === "tree"}
                    aria-label={view === "tree" ? "Show as a list" : "Show as a tree with branches"}
                    title={view === "tree" ? "Show as a list" : "Show as a tree: ask at any block and branch off"}
                >
                    {view === "tree" ? <List size={16} aria-hidden="true" /> : <GitBranch size={16} aria-hidden="true" />}
                </button>
                <button
                    type="button"
                    className="transcriptExpand"
                    onClick={onToggleExpanded}
                    aria-pressed={expanded}
                    aria-label={expanded ? "Shrink the panel" : "Expand the panel"}
                    title={expanded ? "Shrink" : "Expand"}
                >
                    {expanded ? <Minimize2 size={16} aria-hidden="true" /> : <Maximize2 size={16} aria-hidden="true" />}
                </button>
                {view === "tree" ? (
                    <ConversationTree
                        messages={messages}
                        renderContent={renderContent}
                        speakerOf={speakerOf}
                        canBranch={canBranch}
                        branchFrom={branchFrom}
                        onBranch={onBranch}
                        onCancelBranch={onCancelBranch}
                        onAsk={onAsk}
                        {...nodeEdits}
                        openLatest={openLatest}
                        working={working}
                        footer={footer}
                    />
                ) : (
                    <>
                        {messages.map((msg, index) => {
                            const repliesTo = msg.parentId ? byId.get(msg.parentId) : undefined;
                            return (
                                <div className={`transcriptMessage transcriptMessage-${msg.role}`} key={index} data-message-id={msg.id}>
                                    {repliesTo && (
                                        <div className="transcriptReplyTo">
                                            <CornerDownRight size={12} aria-hidden="true" />
                                            <span>about {speakerOf(repliesTo).name}: “{firstWords(repliesTo.content, 8, 60).short}…”</span>
                                        </div>
                                    )}
                                    <strong style={speakerOf(msg).color ? { color: speakerOf(msg).color } : undefined}>
                                        {speakerOf(msg).name}:
                                    </strong>{" "}
                                    {renderContent(msg)}
                                </div>
                            );
                        })}
                        {footer}
                    </>
                )}
            </div>

            {lookupWord && wordHelp && (
                <aside className="wordInfoBox" aria-live="polite">
                    <small className="wordInfoHead">WORD HELPER <button type="button" className="wordHelpOff" onClick={onWordHelpOff} title="Switch word help off (back on in the topic panel)">Turn off</button></small>
                    <strong>{lookupWord}</strong>
                    {!wordInfo && !lookupError && <span className="wordInfoLoading">Looking it up…</span>}
                    {lookupError && <span className="wordInfoError">Could not load this word.</span>}
                    {wordInfo && (
                        <>
                            <span className="wordPronunciation">{wordInfo.pronunciation}</span>
                            <span className="wordTranslation">{wordInfo.translation}</span>
                            {wordInfo.source === "dictionary" && (
                                <small>
                                    Dictionary · <a href="https://www.mdbg.net/chinese/dictionary?page=cedict" target="_blank" rel="noreferrer">CC-CEDICT</a>
                                    {" · "}<a href={`${DICTIONARY_BASE}/NOTICE.txt`} target="_blank" rel="noreferrer">CC BY-SA 4.0</a>
                                </small>
                            )}
                        </>
                    )}
                </aside>
            )}
        </>
    );
}

/** Languages the user can speak in; the transcriber is told which one instead of guessing. */
const SPEECH_LANGUAGES: { code: string; name: string; english: string }[] = [
    { code: "de", name: "Deutsch", english: "German" },
    { code: "en", name: "English", english: "English" },
    { code: "fr", name: "Français", english: "French" },
    { code: "es", name: "Español", english: "Spanish" },
    { code: "it", name: "Italiano", english: "Italian" },
    { code: "pt", name: "Português", english: "Portuguese" },
    { code: "nl", name: "Nederlands", english: "Dutch" },
    { code: "pl", name: "Polski", english: "Polish" },
    { code: "tr", name: "Türkçe", english: "Turkish" },
    { code: "ru", name: "Русский", english: "Russian" },
    { code: "uk", name: "Українська", english: "Ukrainian" },
    { code: "sv", name: "Svenska", english: "Swedish" },
    { code: "ja", name: "日本語", english: "Japanese" },
    { code: "zh", name: "中文", english: "Chinese" },
    { code: "ko", name: "한국어", english: "Korean" },
    { code: "ar", name: "العربية", english: "Arabic" },
];
const AUTO_LANGUAGE = "auto";
const transcriptionLanguage = (code: string) => code === AUTO_LANGUAGE ? null : code;
const SPEECH_LANGUAGE_KEY = "speechLanguage";
const SPEECH_RATE_KEY = "speechRate";
const SPEECH_AUTO_KEY = "speechAuto";

function readStored(key: string) {
    try {
        return localStorage.getItem(key);
    } catch {
        return null;
    }
}

function writeStored(key: string, value: string) {
    try {
        localStorage.setItem(key, value);
    } catch {
        // Only for this visit then.
    }
}
const OPENAI_DOWN_MIC = "Speaking is off right now: OpenAI, which listens, is out of credit. Type instead; Claude answers.";
const WORD_HELP_KEY = "wordHelp";

/** The saved choice, else the browser's language (closer to what people speak than their location). */
function initialSpeechLanguage() {
    try {
        const saved = localStorage.getItem(SPEECH_LANGUAGE_KEY);
        if (saved && (saved === AUTO_LANGUAGE || SPEECH_LANGUAGES.some((language) => language.code === saved))) return saved;
    } catch {
        // Storage can be unavailable; fall back to the browser language.
    }
    const browser = navigator.language.split("-")[0];
    return SPEECH_LANGUAGES.some((language) => language.code === browser) ? browser : AUTO_LANGUAGE;
}

// Small talk stays short either way; the limit only caps longer explanations.
const SENTENCE_OPTIONS = [
    { count: 1, label: "short" },
    { count: 3, label: "normal" },
    { count: 5, label: "detailed" },
    { count: 0, label: "no limit" },
];

function LanguagePanel({
                           open,
                           onClose,
                           sentenceCount,
                           onSentenceCount,
                           speechLanguage,
                           onSpeechLanguage,
                           onForgetMemory,
                           selectedTopic,
                           onTopicChange,
                           progress,
                           onResetProgress,
                           wordHelp,
                           onWordHelp,
                       }: {
    open: boolean;
    onClose: () => void;
    sentenceCount: number;
    onSentenceCount: (count: number) => void;
    speechLanguage: string;
    onSpeechLanguage: (code: string) => void;
    onForgetMemory: () => void;
    selectedTopic: string;
    onTopicChange: (topic: string) => void;
    progress: any;
    onResetProgress: () => void;
    wordHelp: boolean;
    onWordHelp: (on: boolean) => void;
}) {
    if (!open) return null;

    // Group topics by level
    const topicsByLevel: { [level: number]: Topic[] } = {};
    TOPIC_TREE.forEach((topic) => {
        if (!topicsByLevel[topic.level]) {
            topicsByLevel[topic.level] = [];
        }
        topicsByLevel[topic.level].push(topic);
    });

    return (
        <div
            id="language-panel"
            className="languagePanel"
            style={{
                position: "fixed",
                top: 80,
                right: 20,
                width: 400,
                maxHeight: "calc(100vh - 100px)",
                backgroundColor: "rgba(30,30,30,0.95)",
                color: "white",
                padding: 20,
                borderRadius: 12,
                zIndex: 9999,
                backdropFilter: "blur(8px)",
                overflowY: "auto",
            }}
        >
            <h2 style={{ marginTop: 0 }}>Language Learning Path</h2>

            <button
                type="button"
                onClick={() => onTopicChange(FREE_CONVERSATION_TOPIC_ID)}
                aria-pressed={selectedTopic === FREE_CONVERSATION_TOPIC_ID}
                style={{
                    width: "100%",
                    marginBottom: 20,
                    padding: "12px",
                    border: selectedTopic === FREE_CONVERSATION_TOPIC_ID
                        ? "2px solid #7dc4ff"
                        : "1px solid #52637e",
                    borderRadius: 8,
                    color: "white",
                    backgroundColor: selectedTopic === FREE_CONVERSATION_TOPIC_ID
                        ? "#2874b8"
                        : "#3b4659",
                    cursor: "pointer",
                    fontWeight: selectedTopic === FREE_CONVERSATION_TOPIC_ID ? "bold" : "normal",
                }}
            >
                💬 Free conversation — no topic guidance
            </button>

            {[1, 2, 3, 4].map((level) => {
                const topics = topicsByLevel[level] || [];
                if (topics.length === 0) return null;

                return (
                    <div key={level} style={{ marginBottom: 20 }}>
                        <h3
                            style={{
                                fontSize: "0.9rem",
                                color: "#aaa",
                                textTransform: "uppercase",
                                letterSpacing: "0.5px",
                                marginBottom: 10,
                            }}
                        >
                            {getLevelLabel(level)}
                        </h3>
                        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
                            {topics.map((topic) => {
                                const unlocked = isTopicUnlocked(topic.id, progress);
                                const topicProg = getTopicProgress(topic.id, progress);
                                const isActive = selectedTopic === topic.id;
                                const isCompleted = topicProg.completed;

                                return (
                                    <button
                                        key={topic.id}
                                        onClick={() => unlocked && onTopicChange(topic.id)}
                                        disabled={!unlocked}
                                        style={{
                                            padding: "12px",
                                            backgroundColor: isActive
                                                ? "#4a90e2"
                                                : isCompleted
                                                ? "#2d7a3e"
                                                : unlocked
                                                ? "#555"
                                                : "#333",
                                            border: isActive ? "2px solid #6ab0ff" : "1px solid #444",
                                            borderRadius: "8px",
                                            color: unlocked ? "white" : "#888",
                                            cursor: unlocked ? "pointer" : "not-allowed",
                                            fontWeight: isActive ? "bold" : "normal",
                                            textAlign: "left",
                                            position: "relative",
                                            display: "flex",
                                            alignItems: "center",
                                            gap: 10,
                                            opacity: unlocked ? 1 : 0.6,
                                        }}
                                        title={
                                            unlocked
                                                ? topic.description
                                                : `Locked. Complete one of: ${topic.prerequisites.join(", ")}`
                                        }
                                    >
                                        {!unlocked && <Lock size={16} />}
                                        {isCompleted && <Check size={16} color="#7cf57c" />}
                                        <div style={{ flex: 1 }}>
                                            <div>{topic.label}</div>
                                            {unlocked && (
                                                <div
                                                    style={{
                                                        fontSize: "0.75rem",
                                                        color: "#bbb",
                                                        marginTop: 4,
                                                    }}
                                                >
                                                    {topicProg.conversationCount} /{" "}
                                                    {topic.conversationsNeeded} conversations
                                                </div>
                                            )}
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                    </div>
                );
            })}

            <h3 style={{ marginTop: 20, fontSize: "0.9rem" }}>I speak:</h3>
            <select
                value={speechLanguage}
                onChange={(event) => onSpeechLanguage(event.target.value)}
                aria-label="Language you speak in"
                style={{ width: "100%", padding: "6px 8px" }}
            >
                {SPEECH_LANGUAGES.map((language) => (
                    <option key={language.code} value={language.code}>{language.name}</option>
                ))}
                <option value={AUTO_LANGUAGE}>Auto-detect (several languages)</option>
            </select>

            <h3 style={{ marginTop: 20, fontSize: "0.9rem" }}>Sentences per answer (at most):</h3>
            <div style={{ display: "flex", gap: 8 }}>
                {SENTENCE_OPTIONS.map(({ count, label }) => (
                    <button
                        key={count}
                        onClick={() => onSentenceCount(count)}
                        aria-pressed={sentenceCount === count}
                        style={{
                            flex: 1,
                            fontWeight: sentenceCount === count ? 700 : 400,
                            outline: sentenceCount === count ? "2px solid #7aa7ff" : "none",
                        }}
                    >
                        {count ? `${count} · ${label}` : label}
                    </button>
                ))}
            </div>

            <h3 style={{ marginTop: 20, fontSize: "0.9rem" }}>Word help:</h3>
            <label style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: "0.85rem", cursor: "pointer" }}>
                <input type="checkbox" checked={wordHelp} onChange={(event) => onWordHelp(event.target.checked)} />
                <span>Show the word helper on hovered words and the “Words you needed” translations after you speak</span>
            </label>

            <h3 style={{ marginTop: 20, fontSize: "0.9rem" }}>Memory:</h3>
            <p style={{ margin: "0 0 8px", fontSize: "0.8rem", opacity: 0.8 }}>
                Jenny, Jinx and Smyth remember your conversations (in this browser only), so they can pick up where you left off.
            </p>
            <button
                onClick={() => {
                    if (window.confirm("Make Jenny, Jinx and Smyth forget everything they remember about you?")) onForgetMemory();
                }}
                style={{ width: "100%", fontSize: "0.85rem" }}
            >
                Forget everything about me
            </button>

            <div style={{ marginTop: 20, display: "flex", gap: 8 }}>
                <button
                    onClick={onResetProgress}
                    style={{
                        flex: 1,
                        backgroundColor: "#d9534f",
                        fontSize: "0.85rem",
                    }}
                >
                    Reset Progress
                </button>
                <button onClick={onClose} style={{ flex: 1 }}>
                    Close
                </button>
            </div>
        </div>
    );
}

/**
 * The group at a glance: tap someone to talk to them. When a friend raises
 * their hand, their teaser appears and the user decides whether they speak.
 */
/** Patient mode: who the student is seeing, and (after the talk) what they should have found out. */
/** The student sets how the patient behaves, to practise with different kinds of people. */
function PatientBehaviour({ style, onChange }: { style: PatientStyle; onChange: (style: PatientStyle) => void }) {
    const [open, setOpen] = useState(false);
    const temperament = TEMPERAMENTS.find((t) => t.id === style.temperament)!;
    const changed = style.length !== DEFAULT_PATIENT_STYLE.length || style.temperament !== "case";
    return (
        <div className={`patientBehaviour${open ? " isOpen" : ""}`}>
            <button type="button" className="patientBehaviourToggle" onClick={() => setOpen((o) => !o)} aria-expanded={open}>
                <SlidersHorizontal size={14} aria-hidden="true" />
                <span>Patient behaviour</span>
                <small>
                    {ANSWER_LENGTHS[style.length - 1].label}
                    {" · "}
                    {temperament.label}
                </small>
                <ChevronDown size={14} aria-hidden="true" className="patientBehaviourChevron" />
            </button>
            {open && (
                <div className="patientBehaviourBody">
                    <label className="patientSlider">
                        <span>Answer length <strong>{ANSWER_LENGTHS[style.length - 1].label}</strong></span>
                        <input
                            type="range" min={1} max={5} step={1} value={style.length}
                            onChange={(event) => onChange({ ...style, length: Number(event.target.value) })}
                            aria-valuetext={ANSWER_LENGTHS[style.length - 1].label}
                        />
                        <span className="patientSliderEnds"><small>Very short</small><small>Rambling</small></span>
                    </label>
                    <div className="patientTemperaments" role="radiogroup" aria-label="Personality">
                        <span>Personality</span>
                        <div>
                            {TEMPERAMENTS.map((t) => (
                                <button
                                    key={t.id} type="button" role="radio" aria-checked={style.temperament === t.id}
                                    className={style.temperament === t.id ? "isActive" : ""}
                                    onClick={() => onChange({ ...style, temperament: t.id as Temperament })}
                                >
                                    {t.label}
                                </button>
                            ))}
                        </div>
                    </div>
                    {style.temperament !== "case" && (
                        <label className="patientSlider">
                            <span>Intensity <strong>{INTENSITIES[style.intensity - 1]}</strong></span>
                            <input
                                type="range" min={1} max={3} step={1} value={style.intensity}
                                onChange={(event) => onChange({ ...style, intensity: Number(event.target.value) })}
                                aria-valuetext={INTENSITIES[style.intensity - 1]}
                            />
                        </label>
                    )}
                    <p className="patientBehaviourNote">
                        Applies from the next answer; the case's facts stay the same.
                        {changed && <button type="button" onClick={() => onChange(DEFAULT_PATIENT_STYLE)}>Reset</button>}
                    </p>
                </div>
            )}
        </div>
    );
}

function PatientCard({ id, recorded, loadingCase, revealed, onReveal, onAddress, onNewCase, onOwnCase, onExample, style, onStyle }: {
    id: CharacterId;
    /** The recorded case this patient plays, if not their own. */
    recorded: DatasetCase | null;
    loadingCase: boolean;
    revealed: boolean;
    onReveal: () => void;
    onAddress: (id: CharacterId) => void;
    onNewCase: () => void;
    onOwnCase: () => void;
    onExample: () => void;
    style: PatientStyle;
    onStyle: (style: PatientStyle) => void;
}) {
    const patient = PATIENT_CASES[id];
    const name = CHARACTER_BY_ID[id].name;
    const solution = recorded ? { diagnosis: recorded.diagnosis, keyPoints: recorded.keyPoints } : patient.solution;
    return (
        <section className="patientCard" style={{ "--member-color": CHARACTER_BY_ID[id].color } as CSSProperties} aria-label="Current patient">
            <small className="patientCardMode">Patient mode · history-taking practice</small>
            <h2>{recorded ? `${name}${recorded.age ? `, ${recorded.age}` : ""}` : `${patient.fullName}, ${patient.age}`}</h2>
            {recorded && <small className="patientCardSource">{recorded.category} · recorded case {recorded.id}</small>}
            <p className="patientCardReason">{recorded ? `“${recorded.reason}”` : patient.reason}</p>
            <p className="patientCardHint">Take their history: they only tell you what you ask. Speak or type in English.</p>
            <div className="patientCardCases">
                <button type="button" onClick={onNewCase} disabled={loadingCase} data-tooltip="A new patient story from 224 recorded practice interviews">
                    {loadingCase ? <LoaderCircle size={14} className="spin" aria-hidden="true" /> : <Shuffle size={14} aria-hidden="true" />}
                    New case
                </button>
                {recorded && (
                    <button type="button" onClick={onOwnCase} disabled={loadingCase}>
                        <Undo2 size={14} aria-hidden="true" />
                        {patient.fullName.split(" ")[0]}'s own case
                    </button>
                )}
            </div>
            <PatientBehaviour style={style} onChange={onStyle} />
            <button type="button" className="patientCardExample" onClick={onExample}>
                <BookOpen size={14} aria-hidden="true" />
                Not sure what to ask? Watch an example interview
            </button>
            <div className="patientCardOthers">
                {CHARACTERS.filter((character) => character.id !== id).map((character) => (
                    <button key={character.id} type="button" onClick={() => onAddress(character.id)} style={{ "--member-color": character.color } as CSSProperties}>
                        {character.name}
                    </button>
                ))}
            </div>
            <button type="button" className="patientCardReveal" onClick={onReveal} aria-expanded={revealed}>
                {revealed ? "Hide case" : "Reveal case (after the talk)"}
            </button>
            {revealed && (
                <div className="patientCardSolution">
                    <strong>Diagnosis</strong>
                    <p>{solution.diagnosis}</p>
                    <strong>A good history covers</strong>
                    <ul>{solution.keyPoints.map((point) => <li key={point}>{point}</li>)}</ul>
                    {recorded && <small className="patientCardCredit">{DATASET_CREDIT}</small>}
                </div>
            )}
            <a className="patientCardEval" href="/?eval" target="_blank" rel="noopener">How well do the patients answer? Validation ↗</a>
        </section>
    );
}

function GroupBar({
    addressee,
    speakingId,
    hands,
    onAddress,
    onLetSpeak,
    onDismissHand,
}: {
    addressee: CharacterId;
    speakingId: CharacterId | null;
    hands: RaisedHand[];
    onAddress: (id: CharacterId) => void;
    onLetSpeak: (hand: RaisedHand) => void;
    onDismissHand: (id: CharacterId) => void;
}) {
    return (
        <div className="groupBar" aria-label="Group members">
            {hands.length > 0 && (
                <div className="raisedHands" role="status" aria-live="polite">
                    {hands.map((hand) => {
                        const character = CHARACTER_BY_ID[hand.id];
                        return (
                            <div className="raisedHand" key={hand.id} style={{ "--member-color": character.color } as CSSProperties}>
                                <span className="raisedHandText"><strong>{character.name} ✋</strong> “{hand.teaser}”</span>
                                <button type="button" className="raisedHandAllow" onClick={() => onLetSpeak(hand)}>
                                    Let {character.name} speak
                                </button>
                                <button
                                    type="button"
                                    className="raisedHandDismiss"
                                    onClick={() => onDismissHand(hand.id)}
                                    aria-label={`Not now, ${character.name}`}
                                    title="Not now"
                                >
                                    ×
                                </button>
                            </div>
                        );
                    })}
                </div>
            )}
            <div className="groupMembers">
                {CHARACTERS.map((character) => {
                    const hasHand = hands.some((raised) => raised.id === character.id);
                    const isAddressed = addressee === character.id;
                    return (
                        <button
                            type="button"
                            key={character.id}
                            style={{ "--member-color": character.color } as CSSProperties}
                            className={`groupMemberButton${isAddressed ? " isAddressed" : ""}${speakingId === character.id ? " isSpeaking" : ""}`}
                            onClick={() => onAddress(character.id)}
                            aria-pressed={isAddressed}
                            title={isAddressed ? `You are talking to ${character.name}` : `Talk to ${character.name}`}
                        >
                            <span className="groupMemberName">{character.name}{hasHand && <span aria-hidden="true"> ✋</span>}</span>
                            <small>{isAddressed ? "Talking to you" : character.role}</small>
                        </button>
                    );
                })}
            </div>
        </div>
    );
}

/** Walking hints outside; a joystick on touch screens. */
function OutdoorHelp() {
    const [showHint, setShowHint] = useState(true);
    const touch = useMemo(() => window.matchMedia("(pointer: coarse)").matches, []);
    const knob = useRef<HTMLDivElement>(null);
    useEffect(() => {
        const timer = window.setTimeout(() => setShowHint(false), 7000);
        return () => {
            window.clearTimeout(timer);
            outdoorInput.x = 0;
            outdoorInput.y = 0;
        };
    }, []);

    const steer = (event: React.PointerEvent<HTMLDivElement>) => {
        const rect = event.currentTarget.getBoundingClientRect();
        const dx = (event.clientX - rect.left - rect.width / 2) / (rect.width / 2);
        const dy = (event.clientY - rect.top - rect.height / 2) / (rect.height / 2);
        const length = Math.min(1, Math.hypot(dx, dy));
        const angle = Math.atan2(dy, dx);
        outdoorInput.x = Math.cos(angle) * length;
        outdoorInput.y = -Math.sin(angle) * length;
        if (knob.current) knob.current.style.transform = `translate(${Math.cos(angle) * length * 28}px, ${Math.sin(angle) * length * 28}px)`;
    };
    const release = () => {
        outdoorInput.x = 0;
        outdoorInput.y = 0;
        if (knob.current) knob.current.style.transform = "";
    };

    return (
        <>
            {showHint && (
                <p className="outdoorHint" role="status">
                    {touch
                        ? "Joystick to walk · ⤒ to jump · drag to look around"
                        : "WASD or arrow keys to walk · Shift to run · Space to jump · drag to look around"}
                </p>
            )}
            <Suspense fallback={null}>
                <LazyMinimap size={touch ? 124 : 176} />
            </Suspense>
            {touch && (
                <button
                    type="button"
                    className="outdoorJump"
                    aria-label="Jump"
                    onPointerDown={(event) => { event.preventDefault(); outdoorInput.jump = true; }}
                >
                    ⤒
                </button>
            )}
            {touch && (
                <div
                    className="outdoorJoystick"
                    onPointerDown={(event) => { event.currentTarget.setPointerCapture(event.pointerId); steer(event); }}
                    onPointerMove={(event) => { if (event.buttons) steer(event); }}
                    onPointerUp={release}
                    onPointerCancel={release}
                    aria-label="Walk"
                >
                    <div ref={knob} />
                </div>
            )}
        </>
    );
}

/** What to tell the user when the microphone could not be switched on, instead of failing silently. */
function microphoneErrorMessage(error: unknown) {
    const name = error instanceof DOMException ? error.name : "";
    if (name === "NotAllowedError" || name === "SecurityError") {
        // Chrome also takes the permission back from sites that were not visited for a while.
        return "Your browser is blocking the microphone. Click the icon left of the address bar, allow the microphone, then try again.";
    }
    if (name === "NotFoundError" || name === "OverconstrainedError") return "No microphone found. Plug one in or check your system's sound settings.";
    if (name === "NotReadableError" || name === "AbortError") return "The microphone is busy or unavailable. Close other apps using it, then try again.";
    return "The voice chat could not connect. Please try again in a moment.";
}

function ChatInput({
                           input,
                           setInput,
                           sendMessage,
                           onPasteFiles,
                           microphoneEnabled,
                           microphoneConnecting,
                           microphoneError,
                           onDismissMicrophoneError,
                           toggleMicrophone,
                           onFocusInput,
                           smythModel,
                           onSmythModel,
                       }: {
        input: string;
        setInput: (value: string) => void;
        sendMessage: () => void | Promise<void>;
        /** Files pasted into the input (Ctrl+V of a picture). */
        onPasteFiles?: (files: File[]) => void;
        microphoneEnabled: boolean;
        microphoneConnecting: boolean;
        microphoneError: string | null;
        onDismissMicrophoneError: () => void;
        toggleMicrophone: () => void | Promise<void>;
        onFocusInput: () => void;
        /** Null hides the picker (patients always answer with the realtime model). */
        smythModel: string | null;
        onSmythModel: (model: string) => void;
    }) {
        const [microphonePromptDismissed, setMicrophonePromptDismissed] = useState(false);

        return (
            <div className="uiOverlay">
                <div className="chatInputRow">
                    {smythModel !== null && <label className="modelPicker" title={BRAIN_MODEL_OPTIONS.find((option) => option.id === smythModel)?.hint}>
                        <span>Smyth</span>
                        <select value={smythModel} onChange={(event) => onSmythModel(event.target.value)} aria-label="AI model Smyth thinks with">
                            {BRAIN_MODEL_OPTIONS.map((option) => <option key={option.id} value={option.id}>{option.label}</option>)}
                        </select>
                    </label>}
                    <input
                        value={input}
                        onFocus={onFocusInput}
                        onChange={(e) => setInput(e.target.value)}
                        onPaste={(e) => {
                            const files = Array.from(e.clipboardData.files);
                            if (!files.length || !onPasteFiles) return;
                            e.preventDefault();
                            onPasteFiles(files);
                        }}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") {
                                e.preventDefault();
                                void sendMessage();
                            }
                        }}
                    />

                    <button
                        className="sendButton"
                        onClick={() => void sendMessage()}
                        type="button"
                    >
                        Send
                    </button>

                    <div className="microphoneControl">
                        {microphoneError && (
                            <div className="microphonePrompt microphoneError" role="alert">
                                <p>{microphoneError}</p>
                                <button
                                    className="microphonePromptClose"
                                    type="button"
                                    onClick={onDismissMicrophoneError}
                                    aria-label="Dismiss microphone message"
                                    title="Dismiss"
                                >
                                    ×
                                </button>
                            </div>
                        )}
                        {!microphoneError && !microphoneEnabled && !microphonePromptDismissed && (
                            <div className="microphonePrompt" role="status">
                                <button
                                    className="microphonePromptAction"
                                    type="button"
                                    onClick={() => void toggleMicrophone()}
                                >
                                    <Mic size={17} aria-hidden="true" />
                                    Activate microphone
                                </button>
                                <button
                                    className="microphonePromptClose"
                                    type="button"
                                    onClick={() => setMicrophonePromptDismissed(true)}
                                    aria-label="Dismiss microphone prompt"
                                    title="Dismiss"
                                >
                                    ×
                                </button>
                            </div>
                        )}

                        <button
                            className={`microphoneButton ${
                                microphoneEnabled
                                    ? "microphoneOn"
                                    : "microphoneOff"
                            }`}
                            onClick={() => void toggleMicrophone()}
                            type="button"
                            disabled={microphoneConnecting}
                            aria-label={
                                microphoneConnecting
                                    ? "Microphone is on — connecting"
                                    : microphoneEnabled
                                    ? "Turn microphone off"
                                    : "Turn microphone on"
                            }
                            title={
                                microphoneConnecting
                                    ? "Microphone is active — connecting to the conversation"
                                    : microphoneEnabled
                                    ? "Microphone is on — click to mute"
                                    : "Microphone is off — click to activate"
                            }
                            aria-pressed={microphoneEnabled}
                        >
                            {microphoneEnabled ? (
                                <Mic size={23} aria-hidden="true" />
                            ) : (
                                <MicOff size={23} aria-hidden="true" />
                            )}
                        </button>
                    </div>
                </div>
            </div>
        );
}

function getTopicInstructions(topicId: string): string {
    const topicGuides: Record<string, string> = {
        greetings: "Focus on greetings and farewells. Practice hello, goodbye, good morning, good evening, and 'how are you' expressions. Introduce basic polite phrases.",
        introductions: "Focus on self-introductions. Practice introducing yourself, asking for names, talking about age (if appropriate), and where you're from. Use simple present tense.",
        daily_life: "Focus on daily routines, morning/evening activities, household tasks, and everyday life. Ask about their daily schedule, habits, and routines. Introduce vocabulary related to time, activities, and household items.",
        food: "Focus on food, cooking, restaurants, and dining experiences. Ask about favorite foods, cooking methods, meal times, and eating habits. Introduce vocabulary related to ingredients, tastes, and dining etiquette.",
        numbers_time: "Focus on numbers, counting, telling time, dates, and schedules. Practice saying numbers, asking about time, talking about appointments and schedules.",
        travel: "Focus on travel, transportation, and places. Ask about trips, modes of transport, destinations, and travel experiences. Introduce vocabulary related to airports, hotels, directions, and sightseeing.",
        hobbies: "Focus on hobbies, interests, and leisure activities. Ask about what they enjoy doing in their free time, sports, arts, music, or other pastimes. Introduce relevant vocabulary for different activities.",
        shopping: "Focus on shopping, stores, and purchases. Ask about shopping habits, favorite stores, recent purchases, and shopping preferences. Introduce vocabulary related to stores, prices, and shopping expressions.",
        work: "Focus on work, school, studies, and professional life. Ask about their job, studies, career goals, and daily work/school routine. Introduce vocabulary related to professions, education, and workplace situations.",
        weather: "Focus on weather, seasons, and climate. Ask about current weather, favorite seasons, weather preferences, and weather-related activities. Introduce vocabulary for weather conditions and seasonal activities.",
        health: "Focus on health, fitness, and wellness. Ask about exercise routines, healthy habits, sports activities, and well-being. Introduce vocabulary related to body parts, exercises, and health-related activities.",
    };

    return topicGuides[topicId] || topicGuides.greetings;
}

function detectExpression(text: string) {

    const lower = text.toLowerCase();

    if (
        lower.includes("great") ||
        lower.includes("nice") ||
        lower.includes("wonderful") ||
        lower.includes("happy") ||
        lower.includes("yay")
    ) {
        return "happy";
    }

    if (
        lower.includes("sorry") ||
        lower.includes("sad") ||
        lower.includes("unfortunately")
    ) {
        return "sad";
    }

    if (
        lower.includes("wow") ||
        lower.includes("surprising")
    ) {
        return "Surprised";
    }

    return "relaxed";
}

import type { ChatMessage } from "../data/exampleConversations";
import ConversationTree, { type TreeWork } from "./ConversationTree";
import AttachmentChips from "./AttachmentChips";
import { aiAttachmentOf, describeForAi, formatSize, prepareAttachment, storeAttachment, type Attachment, type PreparedAttachment } from "../data/attachments";
import { uploadAttachments } from "../data/conversationSync";
import { createMoodDirector } from "../utils/moodDirector";
import { cleanFileName, compileLatex, compileLatexInCloud, MAX_FILE_CHARS, typeOfFile } from "../utils/fileTools";
import { firstWords, messageKey } from "../utils/conversationTree";

type TranscriptView = "list" | "tree";
const TRANSCRIPT_VIEW_KEY = "transcriptView";

export type ChatHandle = { startNewConversation: () => void };

type ChatProps = {
    ref?: Ref<ChatHandle>;
    loadedMessages?: ChatMessage[] | null;
    /** The time bar saved with the loaded conversation. */
    loadedTimeline?: TimelineEntry[];
    /** The saved conversation that is open, if it is one of this website's. */
    loadedConversationId?: string;
    /** Changes the open conversation (an edited sketch is kept in it); null closes it (it was continued). */
    onLoadedMessagesChange?: (messages: ChatMessage[] | null) => void;
    selectedTopic?: string;
    onTopicChange?: (topicId: string) => void;
    pauseSceneStartup?: boolean;
};

const LazySceneView = lazy(() => import("./SceneView"));
const LazyDiagramPanel = lazy(() => import("./DiagramPanel"));
const LazyTreeBoard = lazy(() => import("./TreeBoard"));
/** Sketches the user edited show up under "You" in this colour. */
const USER_SKETCH_COLOR = "#9fc6ff";
const LazyYouTubePanel = lazy(() => import("./YouTubePanel"));
const LazyPokemonPanel = lazy(() => import("./PokemonPanel"));
const LazyCalendarPanel = lazy(() => import("./CalendarPanel"));
const LazyWorkPanel = lazy(() => import("./WorkPanel"));
const LazyExampleInterview = lazy(() => import("./ExampleInterview"));
const LazyMinimap = lazy(() => import("./outdoor/Minimap"));

/** What the group is told about the video the user is watching. */
function videoContext(video: VideoDetails) {
    const chapters = video.chapters.map((chapter) => `${formatTime(chapter.start)} ${chapter.title}`).join("; ");
    return [
        `[Video] The user is now watching on YouTube: "${video.title}" by ${video.channelTitle}`
            + (video.duration ? ` (${formatTime(video.duration)})` : "") + ` — https://youtu.be/${video.id}`,
        video.description && `Description: ${video.description.slice(0, 1500)}`,
        chapters && `Chapters: ${chapters}`,
    ].filter(Boolean).join("\n");
}
let sceneLoadingHideTimer = 0;

function updateSceneLoadingProgress(progress: number) {
    const percentage = Math.round(Math.min(1, Math.max(0, progress)) * 100);
    document.documentElement.style.setProperty("--scene-progress", `${percentage}%`);
    const progressCard = document.querySelector<HTMLElement>(".sceneLoading");
    if (progressCard) {
        progressCard.dataset.progress = String(percentage);
        progressCard.setAttribute("aria-label", `${progressCard.dataset.label}: ${percentage}%`);
    }

    if (percentage === 100 && document.documentElement.dataset.avatarLoading === "true") {
        window.clearTimeout(sceneLoadingHideTimer);
        sceneLoadingHideTimer = window.setTimeout(() => {
            delete document.documentElement.dataset.avatarLoading;
        }, 450);
    }
}

function limitTextToSentences(text: string, maximumSentences: number): string {
    if (maximumSentences <= 0) return text.trim();
    const minimumMeaningfulCharacters = 15;
    const sentenceEnding = /[.!?。！？]+(?:["'”’」』)\]]*)/gu;
    let sentenceCount = 0;
    let segmentStart = 0;
    let match: RegExpExecArray | null;

    while ((match = sentenceEnding.exec(text)) !== null) {
        const segment = text.slice(segmentStart, match.index);
        const meaningfulCharacters = Array.from(segment).filter((character) =>
            /[\p{L}\p{N}]/u.test(character)
        ).length;

        if (meaningfulCharacters < minimumMeaningfulCharacters) {
            continue;
        }

        sentenceCount += 1;
        segmentStart = match.index + match[0].length;

        if (sentenceCount >= maximumSentences) {
            return text.slice(0, match.index + match[0].length).trim();
        }
    }

    return text.trim();
}

export default function Chat({
    ref,
    loadedMessages,
    loadedTimeline,
    loadedConversationId,
    onLoadedMessagesChange,
    selectedTopic = FREE_CONVERSATION_TOPIC_ID,
    onTopicChange,
    pauseSceneStartup = false,
}: ChatProps) {
    //1206026 const [messages, setMessages] = useState<Message[]>([]);
    //12062026A const [speakingText, setSpeakingText] = useState<string | null>(null);
    //1206026 const [input, setInput] = useState<string>("");
    //12062026A const [loading, setLoading] = useState<boolean>(false);
    const [realtimeSpeaking, setRealtimeSpeaking] = useState(false);
    const [speechPreparing, setSpeechPreparing] = useState(false);
    const [speechPlaybackState, setSpeechPlaybackState] =
        useState<SpeechPlaybackState>("idle");
    const [showLanguagePanel, setShowLanguagePanel] =
        useState(false);
    const [currentExpression, setCurrentExpression] =
        useState("relaxed");
    const [sceneStarted, setSceneStarted] = useState(false);
    void setCurrentExpression;
    void detectExpression;

    useEffect(() => {
        updateSceneLoadingProgress(0.14);
    }, []);

    useEffect(() => {
        if (sceneStarted || pauseSceneStartup || showLanguagePanel) return;

        // Start once the first paint has settled. Interaction no longer postpones
        // it: the room is cheap now and loads quietly behind the poster.
        const start = () => {
            updateSceneLoadingProgress(0.24);
            setSceneStarted(true);
        };
        let startTimer = 0;
        let idleCallback = 0;
        // Safari has no requestIdleCallback.
        const hasIdleCallback = typeof window.requestIdleCallback === "function";
        if (hasIdleCallback) {
            idleCallback = window.requestIdleCallback(start, { timeout: 1500 });
        } else {
            startTimer = window.setTimeout(start, 300);
        }

        return () => {
            window.clearTimeout(startTimer);
            if (hasIdleCallback) window.cancelIdleCallback(idleCallback);
        };
    }, [sceneStarted, pauseSceneStartup, showLanguagePanel]);

    const { progress, incrementTopicConversation, resetProgress, markTopicVisited } =
        useTopicProgress();

    const conversationAbortRef = useRef(new AbortController());
    const [conversationVersion, setConversationVersion] = useState(0);
    const lastSavedMessageCountRef = useRef(0);
    const conversationNodeIdRef = useRef<string>(crypto.randomUUID());
    // No microphone track exists until a voice session has actually started.
    // Starting this as `true` made the UI look live while spoken audio was
    // silently ignored (notably when permission had not already been granted).
    const [microphoneEnabled, setMicrophoneEnabled] = useState(false);
    const [microphoneConnecting, setMicrophoneConnecting] = useState(false);
    const [microphoneError, setMicrophoneError] = useState<string | null>(null);
    // Who the microphone and typed messages go to; others join when given the floor.
    const [addressee, setAddressee] = useState<CharacterId>(START_CHARACTER);
    const [speakingId, setSpeakingId] = useState<CharacterId | null>(null);
    const [thinkingId, setThinkingId] = useState<CharacterId | null>(null);
    const [hands, setHands] = useState<RaisedHand[]>([]);
    const [speechRate, setSpeechRate] = useState(() => {
        const stored = Number(readStored(SPEECH_RATE_KEY));
        return stored >= 0.55 && stored <= 2 ? stored : 1;
    });
    const speechRateRef = useRef(speechRate);
    // Auto speed (on unless switched off): brisk for banter, near normal for serious moments.
    const [speechAuto, setSpeechAuto] = useState(() => readStored(SPEECH_AUTO_KEY) !== "off");
    const speechAutoRef = useRef(speechAuto);
    // Sound off: the group answers in text only, and no voice is generated at all.
    const [soundOff, setSoundOff] = useState(() => {
        try {
            return localStorage.getItem(SOUND_OFF_KEY) === "true";
        } catch {
            return false;
        }
    });
    const soundOffRef = useRef(soundOff);
    // Patient mode: the characters play patients for a medical student to interview.
    const [patientMode, setPatientMode] = useState(() => {
        try {
            localStorage.removeItem("patientModeOff");
            return localStorage.getItem(PATIENT_MODE_ON_KEY) === "true";
        } catch {
            return false;
        }
    });
    const patientModeRef = useRef(patientMode);
    // Whose solution the student has opened; it closes when they see another patient.
    const [revealedCase, setRevealedCase] = useState<CharacterId | null>(null);
    // Patients playing a recorded case instead of their own (see patients.ts).
    const [recordedCases, setRecordedCases] = useState<Partial<Record<CharacterId, DatasetCase>>>({});
    const recordedCasesRef = useRef(recordedCases);
    const [loadingCase, setLoadingCase] = useState(false);
    // The example interview from the dataset, for students who don't know what to ask yet.
    const [exampleOpen, setExampleOpen] = useState(false);
    // Docked beside the consultation by default, so the student can talk while they read.
    const [exampleDocked, setExampleDocked] = useState(true);
    const [patientStyle, setPatientStyle] = useState(loadPatientStyle);
    const patientStyleRef = useRef(patientStyle);
    const changePatientStyle = (style: PatientStyle) => {
        patientStyleRef.current = style;
        setPatientStyle(style);
        groupRef.current?.setPatientStyle(style);
        try {
            localStorage.setItem(PATIENT_STYLE_KEY, JSON.stringify(style));
        } catch {
            // Only for this visit then.
        }
    };
    /** A new consultation with this patient, playing a recorded case (or, null, their own). */
    const startCase = (id: CharacterId, patientCase: DatasetCase | null) => {
        resetConversation();
        const next = { ...recordedCasesRef.current };
        if (patientCase) next[id] = patientCase;
        else delete next[id];
        recordedCasesRef.current = next;
        setRecordedCases(next);
        setRevealedCase(null);
        // The fresh group starts with the first patient; the student stays with this one.
        if (id !== START_CHARACTER) addressCharacter(id);
    };
    const newCase = async (id: CharacterId) => {
        setLoadingCase(true);
        try {
            startCase(id, await randomDatasetCase(id, recordedCasesRef.current[id]?.id));
        } catch (error) {
            console.error("Could not load a case:", error);
        } finally {
            setLoadingCase(false);
        }
    };
    const togglePatientMode = () => {
        const next = !patientModeRef.current;
        // Every switch starts a fresh consultation (or a fresh chat among friends).
        resetConversation();
        patientModeRef.current = next;
        setPatientMode(next);
        setRevealedCase(null);
        try {
            localStorage.setItem(PATIENT_MODE_ON_KEY, String(next));
        } catch {
            // Only for this visit then.
        }
    };
    // The model Smyth thinks with; the realtime model answers by itself, any other writes his replies.
    const [smythModel, setSmythModel] = useState<string>(() => {
        try {
            const saved = localStorage.getItem(SMYTH_MODEL_KEY);
            if (BRAIN_MODEL_OPTIONS.some((option) => option.id === saved)) return saved!;
        } catch {
            // The default then.
        }
        return REALTIME_MODEL;
    });
    const smythModelRef = useRef(smythModel);
    // The maximized text panel is for work: the group switches to professional mode (see ConversationMode).
    const [brainActivity, setBrainActivity] = useState<BrainActivity | null>(null);
    // When each request was asked and answered (see Timeline).
    const [timeline, setTimeline] = useState<TimelineEntry[]>([]);
    const timelineRef = useRef(timeline);
    timelineRef.current = timeline;
    const lastSavedAnsweredRef = useRef(0);
    /** Changes the request still waiting for its answer, if any. */
    const updateOpenRequest = (change: (entry: TimelineEntry) => TimelineEntry) => setTimeline((entries) => {
        const index = entries.length - 1;
        // Only the latest request can still be waiting: a new one closes the one before.
        if (index < 0 || entries[index].doneAt) return entries;
        const next = change(entries[index]);
        return next === entries[index] ? entries : entries.map((entry, position) => position === index ? next : entry);
    });
    const jumpToMessage = (messageId: string) => {
        const element = document.querySelector<HTMLElement>(`[data-message-id="${CSS.escape(messageId)}"]`);
        if (!element) return;
        element.scrollIntoView({ behavior: "smooth", block: "start" });
        element.classList.remove("isFlashing");
        void element.offsetWidth;
        element.classList.add("isFlashing");
    };
    // The panel starts small, so the consultation room stays in view.
    const [transcriptExpanded, setTranscriptExpanded] = useState(false);
    useEffect(() => {
        try {
            localStorage.removeItem(TRANSCRIPT_EXPANDED_KEY);
        } catch {
            // Nothing saved then.
        }
    }, []);
    const conversationModeRef = useRef<ConversationMode>(transcriptExpanded ? "professional" : "casual");
    const toggleTranscriptExpanded = () => {
        const next = !transcriptExpanded;
        setTranscriptExpanded(next);
        conversationModeRef.current = next ? "professional" : "casual";
        groupRef.current?.setMode(conversationModeRef.current);
        // Rebuilds the settings without (or again with) the sentence limit.
        updateRealtimeSession();
    };
    // List or tree; remembered.
    const [transcriptView, setTranscriptView] = useState<TranscriptView>(() =>
        localStorage.getItem(TRANSCRIPT_VIEW_KEY) === "tree" ? "tree" : "list");
    const toggleTranscriptView = () => setTranscriptView((view) => {
        const next = view === "tree" ? "list" : "tree";
        localStorage.setItem(TRANSCRIPT_VIEW_KEY, next);
        return next;
    });
    // Files dropped or pasted in, waiting to go with the next message.
    const [pendingFiles, setPendingFiles] = useState<PreparedAttachment[]>([]);
    const [pendingPreviews, setPendingPreviews] = useState<Record<string, string>>({});
    const [preparingFiles, setPreparingFiles] = useState(0);
    const [draggingFiles, setDraggingFiles] = useState(false);
    const addFiles = (files: File[]) => {
        if (!files.length) return;
        setPreparingFiles((count) => count + files.length);
        for (const file of files) {
            void prepareAttachment(file).then((prepared) => {
                setPendingFiles((list) => [...list, prepared]);
                if (prepared.meta.kind === "image") {
                    setPendingPreviews((map) => ({ ...map, [prepared.meta.id]: URL.createObjectURL(prepared.blob) }));
                }
            }).finally(() => setPreparingFiles((count) => count - 1));
        }
    };
    const removePendingFile = (id: string) => setPendingFiles((list) => list.filter((file) => file.meta.id !== id));
    /** Empties the waiting list; the previews stay valid when the files were sent (their chips still show). */
    const clearPendingFiles = (revoke: boolean) => {
        setPendingFiles([]);
        if (revoke) {
            for (const url of Object.values(pendingPreviews)) URL.revokeObjectURL(url);
            setPendingPreviews({});
        }
    };
    // Files can be dropped anywhere on the page.
    useEffect(() => {
        const hasFiles = (event: DragEvent) => Array.from(event.dataTransfer?.types ?? []).includes("Files");
        let depth = 0;
        const enter = (event: DragEvent) => {
            if (!hasFiles(event)) return;
            depth += 1;
            setDraggingFiles(true);
        };
        const over = (event: DragEvent) => { if (hasFiles(event)) event.preventDefault(); };
        const leave = (event: DragEvent) => {
            if (!hasFiles(event)) return;
            depth = Math.max(0, depth - 1);
            if (!depth) setDraggingFiles(false);
        };
        const drop = (event: DragEvent) => {
            depth = 0;
            setDraggingFiles(false);
            if (!hasFiles(event) || event.defaultPrevented) return;
            event.preventDefault();
            addFilesRef.current(Array.from(event.dataTransfer?.files ?? []));
        };
        window.addEventListener("dragenter", enter);
        window.addEventListener("dragover", over);
        window.addEventListener("dragleave", leave);
        window.addEventListener("drop", drop);
        return () => {
            window.removeEventListener("dragenter", enter);
            window.removeEventListener("dragover", over);
            window.removeEventListener("dragleave", leave);
            window.removeEventListener("drop", drop);
        };
    }, []);
    const addFilesRef = useRef(addFiles);
    addFilesRef.current = addFiles;
    /** The block the next question attaches to, when it isn't the latest one (a branch). */
    const [branchFrom, setBranchFrom] = useState<string | null>(null);
    const branchFromRef = useRef<string | null>(null);
    branchFromRef.current = branchFrom;
    /** The sentence limit applies to casual conversation only. */
    const sentenceLimit = () => conversationModeRef.current === "professional" || patientModeRef.current ? 0 : sentenceCountRef.current;
    const changeSmythModel = (model: string) => {
        smythModelRef.current = model;
        setSmythModel(model);
        try {
            localStorage.setItem(SMYTH_MODEL_KEY, model);
        } catch {
            // Only for this visit then.
        }
        groupRef.current?.setBrainModel("smyth", model === REALTIME_MODEL ? null : model);
    };
    const toggleSound = () => {
        const next = !soundOffRef.current;
        soundOffRef.current = next;
        setSoundOff(next);
        try {
            localStorage.setItem(SOUND_OFF_KEY, String(next));
        } catch {
            // Only for this visit then.
        }
        if (next) {
            cancelSpeech();
            setSpeechPreparing(false);
        }
        groupRef.current?.setMuted(next);
    };
    // 0 means no limit: the characters take as much room as the topic needs.
    const [sentenceCount, setSentenceCount] = useState(0);
    const [speechLanguage, setSpeechLanguage] = useState(initialSpeechLanguage);
    const speechLanguageRef = useRef(speechLanguage);
    const sentenceCountRef = useRef(sentenceCount);
    // The word helper and "Words you needed" are for language learning; they can be switched off.
    const [wordHelp, setWordHelp] = useState(() => {
        try { return localStorage.getItem(WORD_HELP_KEY) !== "off"; } catch { return true; }
    });
    const wordHelpRef = useRef(wordHelp);
    wordHelpRef.current = wordHelp;
    const changeWordHelp = (on: boolean) => {
        setWordHelp(on);
        try { localStorage.setItem(WORD_HELP_KEY, on ? "on" : "off"); } catch { /* not kept */ }
        if (!on) {
            gapWordsRequestRef.current += 1;
            setGapWords([]);
            setGapWordsLoading(false);
            setGapWordsError(false);
        }
    };
    /** OpenAI has no credit left: speaking is off, Claude answers typed messages (a note says so). */
    const [openAiDown, setOpenAiDown] = useState(false);
    const [openAiNoteClosed, setOpenAiNoteClosed] = useState(false);
    const [gapWords, setGapWords] = useState<GapWord[]>([]);
    const [gapWordsLoading, setGapWordsLoading] = useState(false);
    const [gapWordsError, setGapWordsError] = useState(false);
    const lastGapTranscriptRef = useRef("");
    const gapWordsRequestRef = useRef(0);
    const selectedTopicLabel = selectedTopic === FREE_CONVERSATION_TOPIC_ID
        ? "Free conversation"
        : TOPIC_TREE.find((topic) => topic.id === selectedTopic)?.label ?? "Free conversation";

    const detectGapWords = async (transcript: string) => {
        const normalized = transcript.trim();
        if (!wordHelpRef.current || groupRef.current?.withoutOpenAi) return;
        if (!normalized || normalized === lastGapTranscriptRef.current) return;

        lastGapTranscriptRef.current = normalized;
        const requestId = ++gapWordsRequestRef.current;
        setGapWordsLoading(true);
        setGapWordsError(false);

        try {
            const response = await fetch("/api/gap-words", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ transcript: normalized }),
            });

            // 429: OpenAI has no credit left (or is busy); the panel stays away instead of showing an error.
            if (response.status === 429) return;
            if (!response.ok) throw new Error(`Gap-word detection failed: ${response.status}`);

            const data = await response.json() as { words: GapWord[] };
            if (requestId === gapWordsRequestRef.current) setGapWords(data.words);
        } catch (error) {
            console.error(error);
            if (requestId === gapWordsRequestRef.current) setGapWordsError(true);
        } finally {
            if (requestId === gapWordsRequestRef.current) setGapWordsLoading(false);
        }
    };

    const [diagram, setDiagram] = useState<DiagramState | null>(null);
    /** The sketch on the whiteboard now: a revision ("change the sketch") starts from it. */
    const latestSketchRef = useRef<DiagramSpec | null>(null);
    /** The message holding the shared whiteboard in the tree (changed in place by everyone). */
    const boardKeyRef = useRef<string | null>(null);
    /** The whiteboard as the characters last heard it; a changed one goes along with the next message. */
    const boardToldRef = useRef<string | null>(null);
    const transcriptViewRef = useRef<TranscriptView>("list");
    transcriptViewRef.current = transcriptView;
    /** The live messages as last rendered (an answer arriving later must not work from an old list). */
    const realtimeMessagesRef = useRef<Message[]>([]);

    const drawDiagram = async (request: DiagramRequest) => {
        const signal = conversationAbortRef.current.signal;
        const artist = CHARACTER_BY_ID[request.id];
        const sketch = { artistName: artist.name, artistColor: artist.color, request: request.request };
        const base = request.revise ? latestSketchRef.current : null;
        // In the tree a node below the newest one says who is sketching.
        if (transcriptViewRef.current !== "tree") setDiagram({ ...sketch, status: "drawing" });
        try {
            const response = await fetch("/api/diagram", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ request: request.request, depth: request.depth, lines: request.lines, artist: artist.name, base }),
                signal,
            });
            if (!response.ok) throw new Error(`Diagram failed: ${response.status}`);
            const spec = await response.json() as DiagramSpec;
            if (signal.aborted) return;
            // Boxes that stayed keep the place the user gave them; new ones are placed next to their neighbours.
            if (base?.positions) {
                const kept = Object.entries(base.positions).filter(([id]) => spec.nodes.some((node) => node.id === id));
                if (kept.length) spec.positions = Object.fromEntries(kept);
            }
            latestSketchRef.current = spec;
            const inTree = transcriptViewRef.current === "tree";
            const board = boardKeyRef.current;
            const changedInPlace = Boolean(inTree && request.revise && board
                && realtimeMessagesRef.current.some((message) => message.id === board && message.diagram));
            if (changedInPlace) {
                // The shared whiteboard in the tree changes where it is; a line below says who changed it.
                setRealtimeMessages((prev) => {
                    return [
                        ...prev.map((message) => message.id === board ? { ...message, diagram: spec, content: `✏️ ${spec.title}` } : message),
                        { id: crypto.randomUUID(), role: "assistant", speaker: request.id, content: `✏️ ${artist.name} changed the whiteboard “${spec.title}” above.` },
                    ];
                });
            }
            if (!changedInPlace) {
                const messageId = crypto.randomUUID();
                boardKeyRef.current = messageId;
                setRealtimeMessages((prev) => [...prev, { id: messageId, role: "assistant", speaker: request.id, content: `✏️ ${spec.title}`, diagram: spec }]);
                // In the tree the sketch is right there; elsewhere it opens on the whiteboard.
                if (!inTree) setDiagram({ ...sketch, status: "ready", spec, key: messageId });
            }
            if (inTree) setDiagram((current) => current?.status === "drawing" ? null : current);
            else if (changedInPlace) setDiagram({ ...sketch, status: "ready", spec, key: board! });
            // The character hears the whole structure, so it knows what it drew.
            boardToldRef.current = describeSpec(spec);
            groupRef.current?.finishDiagram(request.id, request.callId, {
                ok: true,
                title: spec.title,
                sketch: boardToldRef.current,
                takeaway: spec.takeaway,
                where: inTree ? "on the shared whiteboard in the conversation, where the user can change it" : "on the whiteboard",
            });
        } catch (error) {
            if (signal.aborted) return;
            console.error("Could not draw the sketch:", error);
            setDiagram({ ...sketch, status: "error" });
            groupRef.current?.finishDiagram(request.id, request.callId, { ok: false, error: "The whiteboard sketch failed this time." });
        }
    };

    // The user's computer, through the bridge program (see ComputerPanel).
    const computer = useComputerBridge();
    // The Claude cost panel (top left, next to the computer).
    const [usageOpen, setUsageOpen] = useState(false);
    const closeUsage = useCallback(() => setUsageOpen(false), []);
    const [computerOpen, setComputerOpen] = useState(false);
    const computerNote = computer.state.status === "connected" ? computerContext(computer.state.info) : null;
    const computerNoteRef = useRef(computerNote);
    // Read by the group's callbacks, which are made once per conversation.
    const computerHomeRef = useRef<string | null>(null);
    computerHomeRef.current = computer.state.status === "connected" ? computer.state.info.home : null;
    useEffect(() => {
        computerNoteRef.current = computerNote;
        groupRef.current?.setComputer(computerNote);
    }, [computerNote]);
    const [approvals, setApprovals] = useState<{ call: ComputerCall; summary: string; resolve: (answer: ApprovalAnswer) => void }[]>([]);
    // Kinds of action the user allowed for the rest of this visit.
    const alwaysAllowedRef = useRef(new Set<string>());
    const answerApproval = useCallback((answer: ApprovalAnswer) => {
        setApprovals((queue) => {
            queue[0]?.resolve(answer);
            return queue.slice(1);
        });
    }, []);
    // What a character is busy with besides thinking (writing a file, compiling, searching …), for the user to see.
    const [toolActivity, setToolActivity] = useState<{ id: CharacterId; text: string; since: number } | null>(null);
    const showWork = (id: CharacterId, text: string) => setToolActivity((current) => ({ id, text, since: current?.id === id ? current.since : Date.now() }));
    const endWork = (id: CharacterId) => setToolActivity((current) => current?.id === id ? null : current);

    /** Keeps a file a character made like an attachment (this browser, then the server). */
    const keepMadeFile = async (blob: Blob, name: string) => {
        const prepared = await prepareAttachment(new File([blob], name, { type: blob.type }));
        await storeAttachment(prepared);
        void uploadAttachments().catch((error) => console.error("Could not upload the file:", error));
        return prepared.meta;
    };
    /** create_file: the file shows on a message of the character; a .tex file may be compiled on the user's computer. */
    const createFile = async (call: ComputerCall) => {
        const name = cleanFileName(String(call.args.name ?? "file.txt"));
        const content = String(call.args.content ?? "");
        showWork(call.id, `is saving ${name}…`);
        if (!content.trim()) return { ok: false, error: "The file is empty; write its whole content." };
        if (content.length > MAX_FILE_CHARS) return { ok: false, error: `Too long (${content.length} characters; at most ${MAX_FILE_CHARS}).` };
        const source = await keepMadeFile(new Blob([content], { type: typeOfFile(name) }), name);
        const messageId = crypto.randomUUID();
        setRealtimeMessages((prev) => [...prev, { id: messageId, role: "assistant", speaker: call.id, content: `📄 ${name}`, attachments: [source] }]);
        if (!call.args.compile || !/\.tex$/i.test(name)) return { ok: true, file: name, note: "The user sees the file in the conversation and can open or download it." };
        const onComputer = Boolean(computerHomeRef.current);
        if (onComputer && !alwaysAllowedRef.current.has("compile_latex")) {
            const answer = await new Promise<ApprovalAnswer>((resolve) => setApprovals((queue) => [...queue, {
                call: { ...call, name: "compile_latex" }, summary: `compiles ${name} into a PDF with LaTeX (in the folder aibot-files)`, resolve,
            }]));
            if (answer === "always") alwaysAllowedRef.current.add("compile_latex");
            if (answer === "deny") return { ok: true, file: name, compiled: false, note: "The user declined compiling it on their computer." };
        }
        showWork(call.id, onComputer ? `is compiling ${name} on your computer…` : `is compiling ${name} in the sandbox…`);
        // Without the computer (or if LaTeX is missing there) the cloud sandbox compiles it.
        let compiled = onComputer ? await compileLatex(name, content) : await compileLatexInCloud(name, content);
        if (!compiled.ok && onComputer && /not installed|could not run/i.test(compiled.error)) {
            showWork(call.id, `is compiling ${name} in the sandbox…`);
            compiled = await compileLatexInCloud(name, content);
        }
        if (!compiled.ok) return { ok: true, file: name, compiled: false, error: compiled.error };
        const pdf = await keepMadeFile(compiled.pdf, compiled.pdfName);
        setRealtimeMessages((prev) => prev.map((message) => message.id === messageId
            ? { ...message, content: `📄 ${name} · ${compiled.pdfName}`, attachments: [source, pdf] }
            : message));
        return { ok: true, file: name, compiled: true, pdf: compiled.pdfName, pages: pdf.pages, note: "Both the .tex file and the PDF are in the conversation." };
    };

    const handleComputerCall = async (call: ComputerCall) => {
        const signal = conversationAbortRef.current.signal;
        const home = computerHomeRef.current;
        const describe = describeComputerCall(call.name, call.args);
        // The home folder reads as ~, as in a terminal.
        const summary = home ? describe.split(home).join("~") : describe;
        let result: ToolResult | null = null;
        if (needsApproval(call.name) && !alwaysAllowedRef.current.has(call.name)) {
            const answer = await new Promise<ApprovalAnswer>((resolve) => setApprovals((queue) => [...queue, { call, summary, resolve }]));
            if (answer === "always") alwaysAllowedRef.current.add(call.name);
            if (answer === "deny") result = { ok: false, error: "The user declined this." };
        }
        if (!result) showWork(call.id, `on your computer: ${summary}…`);
        result ??= await runBridgeTool(toolNameForBridge(call.name), call.args);
        endWork(call.id);
        if (signal.aborted) return;
        setRealtimeMessages((prev) => [...prev, {
            id: crypto.randomUUID(),
            role: "assistant",
            speaker: call.id,
            content: `🖥️ ${summary}${result.ok ? "" : ` (${result.error})`}`,
        }]);
        groupRef.current?.finishComputerCall(call.id, call.callId, result);
    };

    const [youtubeOpen, setYoutubeOpen] = useState(false);
    const [pokemonOpen, setPokemonOpen] = useState(false);
    // Full screen hides the browser's tabs and bars (also Chrome's "sharing this tab" bar).
    const [fullscreen, setFullscreen] = useState(() => !!document.fullscreenElement);
    useEffect(() => {
        const update = () => setFullscreen(!!document.fullscreenElement);
        document.addEventListener("fullscreenchange", update);
        return () => document.removeEventListener("fullscreenchange", update);
    }, []);
    const toggleFullscreen = () => {
        const done = document.fullscreenElement
            ? document.exitFullscreen()
            : document.documentElement.requestFullscreen({ navigationUI: "hide" });
        void done.catch((error) => console.error("Full screen failed:", error));
    };
    // Back from an episode on TOGGO: the Pokémon panel opens to ask how far the user got.
    useEffect(() => {
        const back = () => {
            if (document.visibilityState !== "visible") return;
            try {
                const open = (JSON.parse(localStorage.getItem("pokemonProgress") ?? "{}") as { open?: { openedAt: number } }).open;
                if (open && Date.now() - open.openedAt > 60_000) setPokemonOpen(true);
            } catch {
                // Nothing to ask then.
            }
        };
        document.addEventListener("visibilitychange", back);
        return () => document.removeEventListener("visibilitychange", back);
    }, []);
    const [calendarOpen, setCalendarOpen] = useState(false);
    const closeCalendar = useCallback(() => setCalendarOpen(false), []);
    const [workOpen, setWorkOpen] = useState(false);
    const closeWork = useCallback(() => setWorkOpen(false), []);
    /** Where a jump between the calendar and the work panel lands. */
    const [calendarFocus, setCalendarFocus] = useState<string | undefined>();
    const [workFocus, setWorkFocus] = useState<string | undefined>();
    const openWork = useCallback((todoId?: string) => {
        setWorkFocus(todoId);
        setCalendarOpen(false);
        setWorkOpen(true);
    }, []);
    const openCalendarAt = useCallback((eventId?: string) => {
        setCalendarFocus(eventId);
        setWorkOpen(false);
        setCalendarOpen(true);
    }, []);
    // What to show when the viewer is opened from a character's PC.
    const [youtubeRequest, setYoutubeRequest] = useState<YouTubeRequest | null>(null);
    const [focusPc, setFocusPc] = useState<CharacterId | null>(null);
    const [outside, setOutside] = useState(false);
    const [video, setVideo] = useState<VideoDetails | null>(null);
    const [videoPlaying, setVideoPlaying] = useState(false);
    // Watching along with the tab's own sound: the microphone stays on while the video plays, for talking alongside.
    const [watchMode, setWatchMode] = useState<"tab" | "microphone" | null>(null);
    const talkAlong = watchMode === "tab";
    const youtubeRef = useRef<YouTubeHandle>(null);
    const videoRef = useRef<VideoDetails | null>(null);
    videoRef.current = video;

    const videoPosition = () => {
        const playback = youtubeRef.current?.playback();
        const current = videoRef.current;
        if (!playback || !current) return null;
        const chapter = current.chapters.filter((item) => item.start <= playback.seconds).at(-1);
        return `${formatTime(playback.seconds)}${current.duration ? ` of ${formatTime(current.duration)}` : ""}, `
            + `${playback.playing ? "playing" : "paused"}${chapter ? `, chapter "${chapter.title}"` : ""}`;
    };

    const groupRef = useRef<GroupConversation | null>(null);
    // Faces and gestures of the 3D characters follow the conversation (see moodDirector).
    const moodDirectorRef = useRef<ReturnType<typeof createMoodDirector> | null>(null);
    moodDirectorRef.current ??= createMoodDirector();
    useEffect(() => () => { moodDirectorRef.current?.stop(); moodDirectorRef.current = null; }, []);
    const addresseeNowRef = useRef(addressee);
    addresseeNowRef.current = addressee;
    const settingsRef = useRef("");
    // Message id of each character's reply that is still streaming.
    const replyIdsRef = useRef(new Map<CharacterId, string>());

    const historyCall = async (call: ComputerCall): Promise<object> => {
        if (call.name === "search_history") return searchHistory(call.args, conversationNodeIdRef.current);
        if (call.name === "read_attachment") return readAttachment(String(call.args.name ?? ""));
        if (call.name === "create_file") return createFile(call);
        const { result, sketch } = await recall(call.args.id);
        // A sketch found again goes back on the whiteboard, ready to be discussed or changed.
        if (sketch) openSketchRef.current?.(toSketchRef.current!(sketch.message, `${sketch.conversationId}-${sketch.index}`));
        return result;
    };

    const historySeedRef = useRef<{ speaker: string; text: string; files?: Attachment[] }[] | null>(null);
    /** The conversation as shown, for the characters' read_attachment tool. */
    const shownMessagesRef = useRef<Message[]>([]);
    const readAttachment = async (name: string) => {
        const files = shownMessagesRef.current.flatMap((message) => message.attachments ?? []);
        if (!files.length) return { ok: false, error: "No files were attached in this conversation." };
        const wanted = name.trim().toLowerCase();
        const file = wanted ? [...files].reverse().find((candidate) => candidate.name.toLowerCase().includes(wanted)) : undefined;
        if (!file) return { ok: true, files: files.map((candidate) => ({ name: candidate.name, size: formatSize(candidate.size), ...(candidate.pages ? { pages: candidate.pages } : {}) })) };
        const read = await aiAttachmentOf(file);
        if (!read) return { ok: false, error: `${file.name} is not on this computer and the server doesn't have it; ask the user to attach it again.` };
        if (read.kind === "image") return { ok: true, name: file.name, note: "A picture; it was shown to you when it was attached. Ask the user to attach it again if you need to see it now." };
        return { ok: true, name: file.name, content: describeForAi(read, 40_000) };
    };
    // Development only: tests can reach the group (to play a character's tool call).
    if (import.meta.env.DEV) (window as unknown as { __aibotGroup?: () => GroupConversation | null }).__aibotGroup = () => groupRef.current;
    const ensureGroup = () => {
        if (groupRef.current) return groupRef.current;
        const replyIds = replyIdsRef.current;
        const group = new GroupConversation({
            onUserSpeechStart: () => {
                cancelSpeech();
                setSpeechPreparing(false);
            },
            onUserText: (text, attachments) => {
                void detectGapWords(text);
                moodDirectorRef.current?.user(text, addresseeNowRef.current);
                // Replies start when speech ends, so the transcript often arrives
                // after a reply began; keep the user's line above that reply.
                const streaming = new Set(replyIds.values());
                const messageId = crypto.randomUUID();
                // Asked at an earlier block: it hangs there, and what follows continues that branch.
                const parentId = branchFromRef.current ?? undefined;
                setRealtimeMessages((prev) => {
                    const next = [...prev];
                    const insertAt = next.findIndex((message) => message.id !== undefined && streaming.has(message.id));
                    next.splice(insertAt === -1 ? next.length : insertAt, 0, {
                        id: messageId, role: "user", content: text,
                        ...(parentId ? { parentId } : {}),
                        ...(attachments?.length ? { attachments } : {}),
                    });
                    return next;
                });
                branchFromRef.current = null;
                setBranchFrom(null);
                // A new request ends the wait for an earlier one that never got its answer.
                const at = Date.now();
                setTimeline((entries) => [
                    ...entries.map((entry) => entry.doneAt ? entry : { ...entry, doneAt: at }),
                    { id: crypto.randomUUID(), messageId, text, at },
                ]);
                if (!streaming.size) setSpeechPreparing(true);
            },
            onReplyDelta: (id, text) => {
                moodDirectorRef.current?.delta(id, text);
                updateOpenRequest((entry) => entry.firstAt ? entry : { ...entry, firstAt: Date.now(), character: entry.character ?? id });
                let messageId = replyIds.get(id);
                if (!messageId) {
                    messageId = crypto.randomUUID();
                    replyIds.set(id, messageId);
                }
                const content = limitTextToSentences(text, sentenceLimit());
                const replyId = messageId;
                setCurrentExpression(detectExpression(text));
                setSpeechPreparing(false);
                setRealtimeMessages((prev) => prev.some((message) => message.id === replyId)
                    ? prev.map((message) => message.id === replyId ? { ...message, content } : message)
                    : [...prev, { id: replyId, role: "assistant", speaker: id, content }]);
            },
            onReplyDone: (id, text) => {
                moodDirectorRef.current?.done(id, text);
                updateOpenRequest((entry) => ({ ...entry, firstAt: entry.firstAt ?? Date.now(), doneAt: Date.now(), character: entry.character ?? id }));
                const replyId = replyIds.get(id);
                replyIds.delete(id);
                const content = limitTextToSentences(text, sentenceLimit());
                setRealtimeMessages((prev) => replyId && prev.some((message) => message.id === replyId)
                    ? prev.map((message) => message.id === replyId ? { ...message, content } : message)
                    : [...prev, { id: crypto.randomUUID(), role: "assistant", speaker: id, content }]);
            },
            onReplyStopped: (id) => { replyIds.delete(id); },
            onSpeakingChange: (id) => {
                moodDirectorRef.current?.speaking(id);
                setSpeakingId(id);
                setRealtimeSpeaking(id !== null);
                setSpeechPlaybackState(id ? "playing" : "idle");
                if (id) setSpeechPreparing(false);
            },
            onThinkingChange: setThinkingId,
            // A finished character only clears their own line, not one another character just started.
            onActivity: (id, activity) => {
                setBrainActivity((current) => activity ?? (current?.id === id ? null : current));
                if (activity) {
                    updateOpenRequest((entry) => entry.estimate === activity.estimate && entry.character === id
                        ? entry
                        : { ...entry, character: id, estimate: activity.estimate ?? entry.estimate });
                }
            },
            onHands: setHands,
            onAddresseeChange: setAddressee,
            // The whiteboard shows the sketch being drawn from here on.
            onDiagramRequest: (request) => { setToolActivity((current) => current?.text === TOOL_WORK.draw_diagram ? null : current); void drawDiagram(request); },
            onComputerCall: (call) => { void handleComputerCall(call); },
            onHistoryCall: async (call) => {
                try {
                    return await historyCall(call);
                } finally {
                    endWork(call.id);
                }
            },
            onToolStart: (id, name) => showWork(id, TOOL_WORK[name] ?? "is working…"),
            onOpenAiDown: () => {
                setOpenAiDown(true);
                setSpeechPreparing(false);
                if (groupRef.current) groupRef.current.setMicrophoneMuted(true);
                setMicrophoneEnabled(false);
                setMicrophoneConnecting(false);
            },
            onConnectionError: (id, error) => {
                updateOpenRequest((entry) => ({ ...entry, doneAt: Date.now() }));
                console.error(`${CHARACTER_BY_ID[id].name} could not join:`, error);
                setSpeechPreparing(false);
                setRealtimeMessages((prev) => [...prev, {
                    role: "assistant",
                    speaker: id,
                    content: "Sorry, I could not connect just now. Please try again.",
                }]);
            },
        }, conversationAbortRef.current.signal);
        // Before the settings, which start preloading sounds a muted group does not need.
        group.setMuted(soundOffRef.current);
        group.setMode(conversationModeRef.current);
        group.setPatientMode(patientModeRef.current);
        for (const character of CHARACTERS) group.setPatientCase(character.id, recordedCasesRef.current[character.id] ?? null);
        group.setPatientStyle(patientStyleRef.current);
        group.setComputer(computerNoteRef.current);
        group.setBrainModel("smyth", smythModelRef.current === REALTIME_MODEL ? null : smythModelRef.current);
        group.updateSettings(settingsRef.current, speechRateRef.current, transcriptionLanguage(speechLanguageRef.current), speechAutoRef.current);
        if (videoRef.current) group.setVideoContext(videoContext(videoRef.current), videoPosition);
        group.setWatchTalk(watchTalkRef.current);
        // A saved conversation that is being continued: the group knows what was said.
        if (historySeedRef.current) {
            group.seedHistory(historySeedRef.current);
            historySeedRef.current = null;
        }
        groupRef.current = group;
        return group;
    };

    const addressCharacter = (id: CharacterId) => {
        primeSpeechPlayback();
        setFocusPc(null);
        // Picking someone takes you back inside to their room.
        setOutside(false);
        void ensureGroup().setAddressee(id).catch((error) => console.error("Could not switch speaker:", error));
    };

    /** Sitting down at a character's PC also means talking to them. */
    const focusOnPc = (id: CharacterId | null) => {
        if (id && id !== addressee) addressCharacter(id);
        setFocusPc(id);
    };

    useEffect(() => {
        if (!focusPc) return;
        const leave = (event: KeyboardEvent) => { if (event.key === "Escape") setFocusPc(null); };
        window.addEventListener("keydown", leave);
        return () => window.removeEventListener("keydown", leave);
    }, [focusPc]);

    const openYouTube = (request: { feed: CharacterId; videoId?: string }) => {
        setYoutubeRequest({ ...request, nonce: Date.now() });
        setYoutubeOpen(true);
    };

    const letCharacterSpeak = (hand: RaisedHand) => {
        primeSpeechPlayback();
        cancelSpeech();
        void ensureGroup().letSpeak(hand.id, hand.teaser).catch((error) => {
            if (!conversationAbortRef.current.signal.aborted) console.error("Could not give the floor:", error);
        });
    };

    const toggleMicrophone = async () => {
        // This runs synchronously inside the user's tap and unlocks delayed
        // playback on iPhone Safari.
        primeSpeechPlayback();
        if (!microphoneEnabled) continueLoaded();
        const signal = conversationAbortRef.current.signal;
        const group = ensureGroup();

        // The mic pauses while a video plays; pressing it means "pause and let me talk".
        if (videoPlaying && !talkAlong) {
            youtubeRef.current?.pause();
            if (microphoneEnabled) return;
        }

        if (microphoneEnabled) {
            group.setMicrophoneMuted(true);
            setMicrophoneEnabled(false);
            return;
        }

        if (group.withoutOpenAi) {
            setMicrophoneError(OPENAI_DOWN_MIC);
            return;
        }
        setMicrophoneConnecting(true);
        setMicrophoneError(null);
        warmUpBrain();
        try {
            await group.enableMicrophone();
            if (!signal.aborted) setMicrophoneEnabled(true);
        } catch (error) {
            if (signal.aborted) return;
            console.error("Could not enable the microphone:", error);
            setMicrophoneEnabled(false);
            setMicrophoneError(microphoneErrorMessage(error));
        } finally {
            if (!signal.aborted) setMicrophoneConnecting(false);
        }
    };

    const [realtimeMessages, setRealtimeMessages] = useState<Message[]>([]);
    realtimeMessagesRef.current = realtimeMessages;

    useEffect(() => {
        groupRef.current?.setVideoContext(video ? videoContext(video) : null, videoPosition);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [video]);

    // The browser cannot cancel the YouTube player's sound from the microphone,
    // so the mic pauses while a video plays; otherwise the group answers the video.
    // Watching along with the tab's sound is different: the video is heard from the tab, and what the microphone
    // picks up of it is told apart from the user (GroupConversation.handleWatchTalk).
    useEffect(() => {
        if (microphoneEnabled) groupRef.current?.setMicrophoneMuted(videoPlaying && !talkAlong);
    }, [videoPlaying, microphoneEnabled, talkAlong]);
    const watchTalk = useMemo(() => talkAlong ? { still: () => youtubeRef.current?.still() ?? null } : null, [talkAlong]);
    const watchTalkRef = useRef(watchTalk);
    watchTalkRef.current = watchTalk;
    useEffect(() => { groupRef.current?.setWatchTalk(watchTalk); }, [watchTalk]);

    const lastMessageCountRef = useRef(0);

    const updateRealtimeSession = (count?: number, topic?: string, rate?: number, language?: string) => {
        const languageToUse = language ?? speechLanguageRef.current;
        const spokenLanguage = SPEECH_LANGUAGES.find((item) => item.code === languageToUse);
        const sentenceCountToUse = conversationModeRef.current === "professional" ? 0 : count !== undefined ? count : sentenceCount;
        const topicToUse = topic !== undefined ? topic : selectedTopic;
        const speechRateToUse = rate !== undefined ? rate : speechRate;

        if (count !== undefined) {
            setSentenceCount(count);
            sentenceCountRef.current = count;
        }

        const topicGuidance = topicToUse === FREE_CONVERSATION_TOPIC_ID
            ? "The user chose free conversation mode. Follow their interests and let them change subjects naturally. Do not steer them toward any particular topic."
            : `TOPIC FOCUS: ${getTopicInstructions(topicToUse)}\nGently guide the conversation toward this topic. Ask relevant questions and use appropriate vocabulary.\nIf the user goes off-topic, acknowledge their response briefly and guide back to the topic naturally.`;
        const paceInstruction = speechRateToUse < 0.7
            ? "Speak very slowly and clearly. Pause briefly between phrases and pronounce every word distinctly."
            : speechRateToUse < 0.9
            ? "Speak slowly and clearly. Use a calm pace with small pauses between phrases."
            : speechAutoRef.current || speechRateToUse > 1.05
            ? "Talk briskly, the way friends talk, not like someone giving a speech: no dramatic pauses, few ellipses or dashes for effect; slow down only for a serious or emotional moment."
            : "Speak at a natural conversational pace while remaining clear.";

        settingsRef.current = `
${sentenceCountToUse > 0 ? `Always answer with no more than ${sentenceCountToUse} sentence${sentenceCountToUse === 1 ? "" : "s"}, unless you were given the floor to jump in.
Finish each sentence with normal sentence-ending punctuation. Do not use semicolons or run-on sentences to evade this limit.
That is a maximum, not a target: answer` : "Answer"} like a person in a spoken conversation and match the weight of what the user said:
the more the user brings, the more substance you give back.
Small talk ("How are you?", "Hi") gets a short, casual reply, often just a few words; then let the user lead.
Avoid empty filler such as "Great idea!" or "That sounds nice!" on its own.
${paceInstruction}
${spokenLanguage ? `The user speaks ${spokenLanguage.english} with you, so you always answer in ${spokenLanguage.english}, also to short or
ambiguous messages like "Hey" or "Haha". If a transcript of their speech looks like another language or gibberish, it is
almost certainly a mistranscription of ${spokenLanguage.english}. Switch languages only when the user asks for it or clearly
keeps talking in another language for whole sentences.` : "Reply in the language the user speaks."}

${topicGuidance}
        `.trim();
        groupRef.current?.updateSettings(settingsRef.current, speechRateToUse, transcriptionLanguage(languageToUse), speechAutoRef.current);
    };


    // What was said shortly before the page last closed is condensed into the memory now.
    useEffect(() => { void condense(); }, []);

    const changeSpeechLanguage = (code: string) => {
        setSpeechLanguage(code);
        speechLanguageRef.current = code;
        try {
            localStorage.setItem(SPEECH_LANGUAGE_KEY, code);
        } catch {
            // Only remembered for this visit then.
        }
        updateRealtimeSession(undefined, undefined, undefined, code);
    };

    const changeSpeechRate = (nextRate: number) => {
        setSpeechRate(nextRate);
        speechRateRef.current = nextRate;
        // Moving the slider picks a fixed speed.
        setSpeechAuto(false);
        speechAutoRef.current = false;
        writeStored(SPEECH_RATE_KEY, String(nextRate));
        writeStored(SPEECH_AUTO_KEY, "off");
        updateRealtimeSession(undefined, undefined, nextRate);
    };
    const changeSpeechAuto = (auto: boolean) => {
        setSpeechAuto(auto);
        speechAutoRef.current = auto;
        writeStored(SPEECH_AUTO_KEY, auto ? "on" : "off");
        updateRealtimeSession();
    };

    const handleTopicChange = (topic: string) => {
        onTopicChange?.(topic);
        updateRealtimeSession(undefined, topic);
        if (topic !== FREE_CONVERSATION_TOPIC_ID) {
            markTopicVisited(topic);
        }
    };

    useEffect(() => {
        updateRealtimeSession(undefined, selectedTopic);
        if (selectedTopic !== FREE_CONVERSATION_TOPIC_ID) {
            markTopicVisited(selectedTopic);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [selectedTopic]);

    //const [currentAnimation, setCurrentAnimation] =
    //    useState("Idle")

    /*12062026 const mypath1 = "None";//"/model/human11.vrm";//"/model/vrm1.glb";

    const [currentModel, setCurrentModel] =
        useState(mypath1)//"/model/boy1.glb")//useState("/model/Idle.fbx")
    void currentModel;*/

    //const [currentModel, setCurrentModel] =
    //    useState(mypath1)//"/model/boy1.glb")//useState("/model/Idle.fbx")

    //const gestures = [
    //    "Idle",
    //    "Jump"
    //]

    //const randomGesture =
    //    gestures[Math.floor(Math.random() * gestures.length)]

    //setCurrentAnimation(randomGesture)
    /*12062026
    const sendMessage = async () => {
        if (!input.trim()) return;

        const newUserMessage: Message = {
            role: "user",
            content: input,
        };

        const updatedMessages = [...messages, newUserMessage];
        setMessages(updatedMessages);
        setInput("");
        setLoading(true);

        try {
            const response = await fetch("/api/chat", {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                },
                body: JSON.stringify({ messages: updatedMessages }),
            });

            const data: ChatResponse = await response.json();

            const assistantMessage: Message = {
                role: "assistant",
                content: data.reply,
            };



            //setMessages((prev) => [...prev, assistantMessage]);
            speakText(
                data.reply,
                () => {
                    setLoading(false);
                    setMessages((prev) => [...prev, assistantMessage]);
                    setSpeakingText(data.reply);
                },
                () => {
                    setSpeakingText(null);
                }
            ).catch(console.error);
        } catch (error) {
            console.error("Chat error:", error);
        } finally {
            //setLoading(false);
        }
    };*/

    const {
        messages,
        setMessages,
        input,
        setInput,
        loading,
        speakingText,
    } = useChatLogic(null, selectedTopic);

    const shownLoadedTimeline = useMemo(() => archivedTimeline(loadedTimeline), [loadedTimeline]);
    // Shown below the newest node: a tool at work first, else what a thinking character is doing.
    const workingCharacter = toolActivity ? CHARACTER_BY_ID[toolActivity.id] : brainActivity ? CHARACTER_BY_ID[brainActivity.id] : null;
    const working: TreeWork | null = loadedMessages || !workingCharacter ? null : toolActivity
        ? { name: workingCharacter.name, color: workingCharacter.color, text: toolActivity.text, since: toolActivity.since }
        : {
            name: workingCharacter.name,
            color: workingCharacter.color,
            text: brainActivity!.search ? `is searching the web: “${brainActivity!.search}”` : brainActivity!.thought ? `is thinking: ${brainActivity!.thought}` : "is thinking…",
            since: brainActivity!.since,
        };
    const displayedMessages = (loadedMessages ?? [...messages, ...realtimeMessages])
        .filter((message) => !(message.role === "user" && message.content.trim() === "..."));
    shownMessagesRef.current = displayedMessages;

    // Saved conversations change rarely; reread them only when the history changes.
    const [historyVersion, setHistoryVersion] = useState(0);
    useEffect(() => {
        const refresh = () => setHistoryVersion((version) => version + 1);
        window.addEventListener("conversation-history-updated", refresh);
        return () => window.removeEventListener("conversation-history-updated", refresh);
    }, []);
    const storedConversations = useMemo(() => loadStoredConversations()
        .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0)),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [historyVersion]);

    const toSketch = (message: Message | ChatMessage, fallbackKey: string): SketchEntry => {
        // The user's own versions of a sketch.
        if (message.role === "user") return { key: message.id ?? fallbackKey, spec: message.diagram!, artistName: "You", artistColor: USER_SKETCH_COLOR };
        const artist = characterBySpeaker(message.speaker) ?? CHARACTER_BY_ID.jenny;
        return { key: message.id ?? fallbackKey, spec: message.diagram!, artistName: artist.name, artistColor: artist.color };
    };
    const currentSketches = displayedMessages.flatMap((message, index) => message.diagram ? [toSketch(message, `current-${index}`)] : []);
    const shownSketches = new Set(currentSketches.map((entry) => entry.key));
    const sketchLibrary: SketchLibrary = {
        current: currentSketches,
        earlier: storedConversations
            .filter((conversation) => conversation.id !== conversationNodeIdRef.current)
            .map((conversation) => ({
                id: conversation.id,
                title: conversation.title,
                sketches: conversation.messages.flatMap((message, index) => message.diagram && !shownSketches.has(message.id ?? "")
                    ? [toSketch(message, `${conversation.id}-${index}`)]
                    : []),
            }))
            .filter((group) => group.sketches.length > 0),
    };
    const sketchCount = sketchLibrary.current.length + sketchLibrary.earlier.reduce((sum, group) => sum + group.sketches.length, 0);

    /** The user changed the shared whiteboard in the tree: kept in place, and it is the board from now on. */
    const editBoard = (message: Message, spec: DiagramSpec) => {
        editShownMessages((list) => list.map((candidate) => (message.id ? candidate.id === message.id : candidate.diagram === message.diagram)
            ? { ...candidate, diagram: spec, content: `✏️ ${spec.title}` }
            : candidate));
        latestSketchRef.current = spec;
        if (message.id) boardKeyRef.current = message.id;
    };

    /** The whiteboard for the characters, when it changed since they last heard it (sent with the next message). */
    const boardContext = () => {
        const board = displayedMessages.find((message) => message.diagram && message.id && message.id === boardKeyRef.current)
            ?? [...displayedMessages].reverse().find((message) => message.diagram);
        if (!board?.diagram) return "";
        const described = describeSpec(board.diagram);
        if (described === boardToldRef.current) return "";
        boardToldRef.current = described;
        latestSketchRef.current = board.diagram;
        if (board.id) boardKeyRef.current = board.id;
        return "[The shared whiteboard in our conversation as it is now (everyone can change it; the user may have edited it, "
            + "and their changes are deliberate). Boxes, how they are grouped and which arrows connect them:\n"
            + `${described}\nTo change it, use draw_diagram with revise true: it starts from this version and keeps its layout.]`;
    };

    const openSketch = (entry: SketchEntry) => {
        latestSketchRef.current = entry.spec;
        setDiagram({ status: "ready", artistName: entry.artistName, artistColor: entry.artistColor, request: "", spec: entry.spec, key: entry.key });
    };
    /** Moves where the next question attaches: an earlier block starts a branch there. */
    const branchAt = (key: string) => {
        const target = displayedMessages.find((message) => message.id === key);
        if (!target) return;
        // Asking in a saved conversation continues it.
        if (continueLoaded()) ensureGroup();
        if (key === displayedMessages.at(-1)?.id) {
            cancelBranch();
            return;
        }
        setBranchFrom(key);
        const who = target.role === "user" ? "the user" : characterBySpeaker(target.speaker)?.name ?? "someone";
        // Told at once, so a spoken question is understood too.
        groupRef.current?.noteFocus(`[Conversation branch] The user went back to an earlier point of the conversation and `
            + `continues from there; what was said after that point belongs to another thread. Their next words are about this, `
            + `said by ${who}: "${target.content.slice(0, 700)}"`);
    };
    const cancelBranch = () => {
        if (!branchFromRef.current) return;
        setBranchFrom(null);
        groupRef.current?.noteFocus("[Conversation branch] The user continues from the latest point of the conversation again.");
    };

    /** Keeps the user's edited version: updates their own earlier version, or adds it next to the original. */
    /**
     * Changes the nodes of the conversation shown and keeps the change: in the saved conversation
     * when one is open, else in the live one. Nodes get their tree key as id first, so keys stay put.
     */
    const editShownMessages = (edit: (list: Message[]) => Message[]) => {
        const keyed = <T extends Message | ChatMessage>(list: T[], offset = 0): T[] => {
            let shown = offset;
            return list.map((message) => {
                const hidden = message.role === "user" && message.content.trim() === "...";
                const index = shown;
                if (!hidden) shown++;
                return message.id || hidden ? message : { ...message, id: messageKey(message, index) };
            });
        };
        if (loadedMessages) {
            onLoadedMessagesChange?.(edit(keyed(loadedMessages)) as ChatMessage[]);
            if (loadedConversationId) updateStoredMessages(loadedConversationId, (stored) => edit(keyed(stored)) as ChatMessage[]);
            return;
        }
        const offset = messages.filter((message) => !(message.role === "user" && message.content.trim() === "...")).length;
        const next = edit(keyed(realtimeMessages, offset));
        setRealtimeMessages(next);
        const live = [...messages, ...next].filter((message): message is ChatMessage =>
            (message.role === "user" || message.role === "assistant") && message.content.trim() !== "...");
        upsertConversationNode(conversationNodeIdRef.current, live, timelineRef.current);
        lastSavedMessageCountRef.current = live.length;
    };
    const nodeEdits: NodeEdits = {
        onMoveNode: (key, pos) => editShownMessages((list) => list.map((message) => message.id === key ? { ...message, pos } : message)),
        onDeleteNode: (key, children, parent) => {
            if (branchFromRef.current === key) cancelBranch();
            // The characters forget it too (a saved conversation that is only being read has no one listening yet).
            const deleted = displayedMessages.find((message, index) => messageKey(message, index) === key);
            if (deleted && !loadedMessages) groupRef.current?.forget(deleted.diagram ? `(sketch on the whiteboard: ${deleted.diagram.title})` : deleted.content);
            // Replies to the deleted node stay, hanging from the node above it.
            editShownMessages((list) => list
                .filter((message) => message.id !== key)
                .map((message) => message.id && children.includes(message.id)
                    ? { ...message, parentId: parent ?? undefined }
                    : message));
        },
        onAskAgain: (key) => {
            const question = displayedMessages.find((message, index) => messageKey(message, index) === key);
            if (!question || question.role !== "user") return;
            continueLoaded();
            cancelSpeech();
            primeSpeechPlayback();
            void ensureGroup().askAgain(question.content, question.attachments ?? [])
                .catch((error: unknown) => console.error("Could not ask again:", error));
        },
        onResizeNode: (key, width) => editShownMessages((list) => list.map((message) => {
            if (message.id !== key) return message;
            if (width) return { ...message, width };
            const { width: _width, ...rest } = message;
            return rest;
        })),
        onResetLayout: () => editShownMessages((list) => list.map((message) => {
            if (!message.pos) return message;
            const { pos: _pos, ...rest } = message;
            return rest;
        })),
    };

    const saveSketch = (spec: DiagramSpec) => {
        const key = diagram?.key;
        const own = key !== undefined && diagram?.artistName === "You";
        const id = own ? key! : crypto.randomUUID();
        const version: ChatMessage = { id, role: "user", content: `✏️ ${spec.title}`, diagram: spec };
        // The user's own version is updated in place; an edit of someone else's sketch is added as a new message.
        const place = <T extends Message | ChatMessage>(list: T[]): T[] => own && list.some((message) => message.id === id)
            ? list.map((message) => message.id === id ? { ...message, content: version.content, diagram: spec } : message)
            : [...list, version as T];
        // Saved right away, in the conversation the sketch belongs to, so a reload keeps it.
        const source = key === undefined ? undefined : storedConversations.find((conversation) =>
            conversation.messages.some((message, index) => message.id === key || `${conversation.id}-${index}` === key));
        if (key !== undefined && !currentSketches.some((entry) => entry.key === key) && source) {
            // From an earlier conversation: kept there.
            updateStoredMessages(source.id, place);
        } else if (loadedMessages) {
            onLoadedMessagesChange?.(place(loadedMessages));
            const target = loadedConversationId ?? source?.id;
            if (target) updateStoredMessages(target, place);
        } else {
            const next = place(realtimeMessages);
            setRealtimeMessages(next);
            const live = [...messages, ...next].filter((message): message is ChatMessage =>
                (message.role === "user" || message.role === "assistant") && message.content.trim() !== "...");
            upsertConversationNode(conversationNodeIdRef.current, live, timelineRef.current);
            lastSavedMessageCountRef.current = live.length;
        }
        latestSketchRef.current = spec;
        setDiagram({ status: "ready", artistName: "You", artistColor: USER_SKETCH_COLOR, request: "", spec, key: id });
    };

    /** Gives the user's version to the character they are talking to, with what should change. */
    const shareSketch = (spec: DiagramSpec, note: string, changed: boolean) => {
        // An unchanged sketch is only pointed at; a changed one is kept as the user's version first.
        const mine = changed || diagram?.artistName === "You";
        if (changed) saveSketch(spec);
        else latestSketchRef.current = spec;
        const shown = note || (mine ? "Here is my version of the sketch." : "Let's look at this sketch.");
        const text = mine
            ? `${shown}\n\n[I edited the whiteboard sketch; this is my version, now on the whiteboard:\n${describeSpec(spec)}\n`
                + "To change it, use draw_diagram with revise true: it starts from my version and keeps my layout.]"
            : `${shown}\n\n[I mean this sketch by ${diagram?.artistName ?? "the group"}, now on the whiteboard:\n${describeSpec(spec)}\n`
                + "To change it, use draw_diagram with revise true: it starts from this sketch and keeps its layout.]";
        void ensureGroup().sendText(text, shown).catch((error: unknown) => console.error("Could not share the sketch:", error));
    };

    // The group is set up once; these always point at the current helpers.
    const openSketchRef = useRef(openSketch);
    openSketchRef.current = openSketch;
    const toSketchRef = useRef(toSketch);
    toSketchRef.current = toSketch;

    const openLatestSketch = () => {
        const latest = sketchLibrary.current.at(-1) ?? sketchLibrary.earlier[0]?.sketches.at(-1);
        if (latest) openSketch(latest);
        else setDiagram({ status: "empty", artistName: "Group", artistColor: "#b9c9ff", request: "" });
    };

    useEffect(() => {
        if (conversationAbortRef.current.signal.aborted) conversationAbortRef.current = new AbortController();
        return () => {
            conversationAbortRef.current.abort();
            groupRef.current?.dispose();
            cancelSpeech();
        };
    }, []);

    const resetConversation = () => {
        const currentMessages = [...messages, ...realtimeMessages].filter(
            (message): message is ChatMessage =>
                (message.role === "user" || message.role === "assistant")
                && message.content.trim() !== "..."
        );
        if (currentMessages.length) {
            upsertConversationNode(conversationNodeIdRef.current, currentMessages, timelineRef.current);
        }
        setTimeline([]);
        // Stop old callbacks before clearing UI and assigning a fresh history ID.
        conversationAbortRef.current.abort();
        conversationAbortRef.current = new AbortController();
        cancelSpeech();
        groupRef.current?.dispose();
        groupRef.current = null;
        replyIdsRef.current.clear();
        setAddressee(START_CHARACTER);
        setSpeakingId(null);
        setHands([]);
        setDiagram(null);
        boardKeyRef.current = null;
        boardToldRef.current = null;
        setMicrophoneEnabled(false);
        setMicrophoneConnecting(false);
        setRealtimeSpeaking(false);
        setSpeechPreparing(false);
        setCurrentExpression("relaxed");
        gapWordsRequestRef.current += 1;
        lastGapTranscriptRef.current = "";
        setGapWords([]);
        setGapWordsLoading(false);
        setGapWordsError(false);
        setMessages([]);
        setRealtimeMessages([]);
        setBranchFrom(null);
        setInput("");
        conversationNodeIdRef.current = crypto.randomUUID();
        lastSavedMessageCountRef.current = 0;
        lastSavedAnsweredRef.current = 0;
        lastMessageCountRef.current = 0;
        setConversationVersion((version) => version + 1);
        requestAnimationFrame(() => document.querySelector<HTMLInputElement>(".uiOverlay input")?.focus());
    };
    useImperativeHandle(ref, () => ({ startNewConversation: resetConversation }));

    /**
     * A conversation opened from the map or the sidebar becomes the live one, so asking (typed,
     * spoken or at a block) continues it: the current one is saved, the group hears the old one.
     */
    const continueLoaded = () => {
        if (!loadedMessages) return false;
        const adopted: ChatMessage[] = loadedMessages.map((message) => message.id ? message : { ...message, id: crypto.randomUUID() });
        const id = loadedConversationId ?? crypto.randomUUID();
        const earlierTimeline = loadedTimeline ?? [];
        resetConversation();
        conversationNodeIdRef.current = id;
        setRealtimeMessages(adopted);
        setTimeline(earlierTimeline);
        lastSavedMessageCountRef.current = adopted.length;
        lastSavedAnsweredRef.current = earlierTimeline.filter((entry) => entry.doneAt).length;
        historySeedRef.current = adopted.map((message) => ({
            speaker: message.role === "user" ? "User" : characterBySpeaker(message.speaker)?.name ?? message.speakerName ?? "Assistant",
            text: message.diagram ? `(sketch on the whiteboard: ${message.diagram.title})` : message.content,
            files: message.attachments,
        }));
        onLoadedMessagesChange?.(null);
        return true;
    };

    /** Sends what the user typed (in the input line or at a block of the tree), with the files waiting. */
    const sendMessage = async (typed: string) => {
            const files = pendingFiles;
            const text = typed.trim() || (files.length ? "Here are some files." : "");
            if (!text || preparingFiles) return;
            continueLoaded();
            const signal = conversationAbortRef.current.signal;

            cancelSpeech();
            setInput("");
            clearPendingFiles(false);
            if (typed.trim()) void detectGapWords(text);
            // Kept in this browser, and sent to the server for the other computers.
            if (files.length) {
                void Promise.all(files.map((file) => storeAttachment(file)))
                    .then(() => uploadAttachments())
                    .catch((error) => console.error("Could not keep the attached files:", error));
            }

            /*setRealtimeMessages((prev) => [
                ...prev,
                {
                    role: "user",
                    content: text,
                },
            ]);*/

            try {
                primeSpeechPlayback();
                await ensureGroup().sendText(text, typed.trim(), files, boardContext());
            } catch (error) {
                if (signal.aborted) return;
                console.error("Could not send typed group message:", error);
                // Nothing is lost: the text and the files wait in the input again, to try once more.
                if (typed.trim()) setInput((current) => current || typed);
                if (files.length) setPendingFiles((list) => [...files, ...list.filter((file) => !files.includes(file))]);

                setRealtimeMessages((prev) => [
                    ...prev,
                    {
                        role: "assistant",
                        content:
                            "Sorry, I could not send your typed message. Please check the console.",
                    },
                ]);
            }
        };
    const sendTypedMessage = () => sendMessage(input);
    /*18062026
    useEffect(() => {
            const handleFirstClick = async () => {
                await startRealtimeIfNeeded(true);
                window.removeEventListener("click", handleFirstClick);
            };

            window.addEventListener("click", handleFirstClick);

            return () => {
                window.removeEventListener("click", handleFirstClick);
            };
        }, [realtimeDc]);*/

    useEffect(() => subscribeSpeechPlayback(setSpeechPlaybackState), []);

    /** The voice of the answer being spoken stops now; you can talk right away, the next answer speaks again. */
    const skipVoice = () => {
        groupRef.current?.skipVoice();
        cancelSpeech();
        setRealtimeSpeaking(false);
        setSpeechPreparing(false);
        setSpeechPlaybackState("idle");
    };

    const toggleSpeechPlayback = () => {
        const realtimeAudio = groupRef.current?.speakingAudio();
        // A realtime stream, or an expressive voice playing a file.
        if (realtimeAudio?.srcObject || realtimeAudio?.getAttribute("src")) {
            if (speechPlaybackState === "playing") {
                realtimeAudio.pause();
                setRealtimeSpeaking(false);
                setSpeechPlaybackState("paused");
            } else if (speechPlaybackState === "paused") {
                void realtimeAudio.play().then(() => {
                    setRealtimeSpeaking(true);
                    setSpeechPlaybackState("playing");
                }).catch((error) => console.error("Could not resume realtime speech:", error));
            }
            return;
        }

        if (speechPlaybackState === "playing") {
            pauseSpeech();
        } else if (speechPlaybackState === "paused") {
            void resumeSpeech().catch((error) => {
                console.error("Could not resume speech:", error);
            });
        }
    };

    useEffect(() => {
        const handleSpace = (event: KeyboardEvent) => {
            // Outside, Space jumps.
            if (event.code !== "Space" || event.repeat || speechPlaybackState === "idle" || outside) return;

            const target = event.target as HTMLElement | null;
            if (target?.matches("input, textarea, select, button") || target?.isContentEditable) return;

            event.preventDefault();
            toggleSpeechPlayback();
        };

        window.addEventListener("keydown", handleSpace);
        return () => window.removeEventListener("keydown", handleSpace);
    }, [speechPlaybackState, outside]);

    // Microphone activation is explicit even when browser permission is already
    // granted, so the invitation remains until activated or dismissed.

    useEffect(() => {
        if (loadedMessages) return;

        const currentMessages = [...messages, ...realtimeMessages]
            .filter(
                (message): message is ChatMessage =>
                    (message.role === "user" || message.role === "assistant") &&
                    !(message.role === "user" && message.content.trim() === "...")
            );

        if (currentMessages.length < 2) return;

        // Saved again when a message arrives or an answer finishes (its time on the bar).
        const answered = timeline.filter((entry) => entry.doneAt).length;
        if (currentMessages.length === lastSavedMessageCountRef.current && answered === lastSavedAnsweredRef.current) {
            return;
        }

        lastSavedMessageCountRef.current = currentMessages.length;
        lastSavedAnsweredRef.current = answered;

        upsertConversationNode(
            conversationNodeIdRef.current,
            currentMessages,
            timeline,
        );
    }, [messages, realtimeMessages, loadedMessages, timeline]);

    // Track topic progress based on conversation exchanges
    useEffect(() => {
        const allMessages = [...messages, ...realtimeMessages];
        const assistantMessageCount = allMessages.filter(
            (msg) => msg.role === "assistant"
        ).length;

        // Increment progress when a new assistant message appears
        if (assistantMessageCount > lastMessageCountRef.current) {
            const topic = TOPIC_TREE.find((t) => t.id === selectedTopic);
            if (topic) {
                incrementTopicConversation(selectedTopic, topic.conversationsNeeded);
            }
            lastMessageCountRef.current = assistantMessageCount;
        }
    }, [messages, realtimeMessages, selectedTopic, incrementTopicConversation]);

    return (
        <div style={{ maxWidth: 1800, margin: "0 auto", padding: 20}}>
            {sceneStarted && (
                <Suspense fallback={null}>
                    <LazySceneView
                        speakingId={speakingText !== null ? addressee : realtimeSpeaking ? speakingId : null}
                        thinkingId={thinkingId}
                        addresseeId={addressee}
                        expression={currentExpression}
                        onProgress={updateSceneLoadingProgress}
                        onNavigate={addressCharacter}
                        focusPcId={focusPc}
                        onFocusPc={focusOnPc}
                        onOpenYouTube={openYouTube}
                        outside={outside}
                        onOutsideChange={(value) => {
                            setFocusPc(null);
                            setOutside(value);
                        }}
                        practice={patientMode}
                    />
                </Suspense>
            )}

            {diagram && (
                <Suspense fallback={null}>
                    <LazyDiagramPanel diagram={diagram} library={sketchLibrary} onOpen={openSketch} onClose={() => setDiagram(null)}
                        onSave={saveSketch} onShare={shareSketch} shareTarget={CHARACTER_BY_ID[addressee].name} />
                </Suspense>
            )}

            {!focusPc && sceneStarted && (
                <button
                    type="button"
                    className="pcBackButton"
                    onClick={() => {
                        setFocusPc(null);
                        setOutside((value) => !value);
                    }}
                >
                    {outside ? "🏠 Back inside" : "🌲 Go outside"}
                </button>
            )}
            {outside && <OutdoorHelp />}

            {focusPc && !youtubeOpen && (
                <button type="button" className="pcBackButton" onClick={() => setFocusPc(null)}>
                    ← Back to {CHARACTER_BY_ID[focusPc].name}
                </button>
            )}

            <button
                className="youtubeButton"
                type="button"
                onClick={() => {
                    setYoutubeRequest(null);
                    setYoutubeOpen((open) => !open);
                }}
                aria-expanded={youtubeOpen}
                aria-label="Watch YouTube together"
                data-tooltip="Watch videos together with the group"
            >
                <svg className="youtubeLogo" viewBox="0 0 28 20" aria-hidden="true">
                    <path d="M27.4 3.1A3.5 3.5 0 0 0 25 .6C22.8 0 14 0 14 0S5.2 0 3 .6A3.5 3.5 0 0 0 .6 3.1C0 5.3 0 10 0 10s0 4.7.6 6.9A3.5 3.5 0 0 0 3 19.4c2.2.6 11 .6 11 .6s8.8 0 11-.6a3.5 3.5 0 0 0 2.4-2.5c.6-2.2.6-6.9.6-6.9s0-4.7-.6-6.9Z" fill="#FF0000" />
                    <path d="M11.2 14.3 18.5 10l-7.3-4.3v8.6Z" fill="#fff" />
                </svg>
            </button>

            <button
                className="pokemonButton"
                type="button"
                onClick={() => setPokemonOpen((open) => !open)}
                aria-expanded={pokemonOpen}
                aria-label="Pokémon on TOGGO"
                data-tooltip="Pokémon on TOGGO: where you left off"
            >
                <svg className="pokemonLogo" viewBox="0 0 20 20" aria-hidden="true">
                    <circle cx="10" cy="10" r="9" fill="#fff" stroke="#222" strokeWidth="1.6" />
                    <path d="M1 10a9 9 0 0 1 18 0Z" fill="#e3350d" stroke="#222" strokeWidth="1.6" />
                    <circle cx="10" cy="10" r="2.8" fill="#fff" stroke="#222" strokeWidth="1.6" />
                </svg>
            </button>

            {pokemonOpen && (
                <Suspense fallback={null}>
                    <LazyPokemonPanel onClose={() => setPokemonOpen(false)} />
                </Suspense>
            )}

            {youtubeOpen && (
                <Suspense fallback={null}>
                    <LazyYouTubePanel
                        ref={youtubeRef}
                        request={youtubeRequest}
                        duck={realtimeSpeaking}
                        micPaused={microphoneEnabled && videoPlaying && !talkAlong}
                        addressee={addressee}
                        onHeard={(line) => groupRef.current?.noteVideoHeard(line)}
                        onSeen={(line, notable) => groupRef.current?.noteVideoSeen(line, notable)}
                        onMoment={(who, about, frame, size) => void ensureGroup().commentOnVideo(who, about, frame, size).catch((error) => console.error("Video comment failed:", error))}
                        onClose={() => {
                            setYoutubeOpen(false);
                            setVideo(null);
                            setVideoPlaying(false);
                        }}
                        onVideoChange={setVideo}
                        onPlayingChange={setVideoPlaying}
                        onWatchingChange={setWatchMode}
                        recentTalk={() => groupRef.current?.recentCharacterLines() ?? []}
                    />
                </Suspense>
            )}

            <button
                className="sketchesButton"
                type="button"
                onClick={() => diagram ? setDiagram(null) : openLatestSketch()}
                aria-expanded={!!diagram}
                aria-label={`Sketches (${sketchCount})`}
                data-tooltip="Sketches"
            >
                <PencilLine size={20} aria-hidden="true" />
                {sketchCount > 0 && <span className="sketchesCount">{sketchCount}</span>}
            </button>

            <button
                className="computerButton"
                type="button"
                onClick={() => setComputerOpen((open) => !open)}
                aria-expanded={computerOpen}
                aria-label={computer.state.status === "connected" ? "Computer (connected)" : "Computer"}
                data-tooltip="Computer"
            >
                <Monitor size={20} aria-hidden="true" />
                {computer.state.status === "connected" && <span className="computerDot" />}
            </button>
            {computerOpen && <ComputerPanel bridge={computer} onClose={() => setComputerOpen(false)} />}
            <UsageButton open={usageOpen} onToggle={() => { setUsageOpen((open) => !open); setComputerOpen(false); }} />
            {usageOpen && <UsagePanel onClose={closeUsage} />}
            {approvals[0] && <ApprovalDialog call={approvals[0].call} summary={approvals[0].summary} onAnswer={answerApproval} />}

            <button
                className="calendarButton"
                type="button"
                onClick={() => {
                    setCalendarFocus(undefined);
                    setWorkOpen(false);
                    setCalendarOpen((open) => !open);
                }}
                aria-expanded={calendarOpen}
                aria-label="Calendar"
                data-tooltip="Calendar"
            >
                <CalendarDays size={20} aria-hidden="true" />
            </button>

            <button
                className="workButton"
                type="button"
                onClick={() => {
                    setWorkFocus(undefined);
                    setCalendarOpen(false);
                    setWorkOpen((open) => !open);
                }}
                aria-expanded={workOpen}
                aria-label="Work"
                data-tooltip="Work: TODOs"
            >
                <Briefcase size={20} aria-hidden="true" />
            </button>

            <button
                className={`patientButton${patientMode ? " isActive" : ""}`}
                type="button"
                onClick={togglePatientMode}
                aria-pressed={patientMode}
                aria-label="Patient mode"
                data-tooltip={patientMode ? "Leave patient mode" : "Patient mode: practise taking a history"}
            >
                <Stethoscope size={20} aria-hidden="true" />
            </button>

            {document.fullscreenEnabled && (
                <button
                    className={`fullscreenButton${fullscreen ? " isActive" : ""}`}
                    type="button"
                    onClick={toggleFullscreen}
                    aria-pressed={fullscreen}
                    aria-label={fullscreen ? "Leave full screen" : "Full screen"}
                    data-tooltip={fullscreen ? "Leave full screen (Esc)" : "Full screen: no tabs or browser bars"}
                >
                    {fullscreen ? <Shrink size={20} aria-hidden="true" /> : <Expand size={20} aria-hidden="true" />}
                </button>
            )}

            {/* The docked example takes the patient card's place. */}
            {patientMode && !(exampleOpen && exampleDocked) && (
                <PatientCard
                    id={addressee}
                    recorded={recordedCases[addressee] ?? null}
                    loadingCase={loadingCase}
                    revealed={revealedCase === addressee}
                    onReveal={() => setRevealedCase((revealed) => revealed === addressee ? null : addressee)}
                    onAddress={addressCharacter}
                    onNewCase={() => void newCase(addressee)}
                    onOwnCase={() => startCase(addressee, null)}
                    onExample={() => setExampleOpen(true)}
                    style={patientStyle}
                    onStyle={changePatientStyle}
                />
            )}

            {exampleOpen && (
                <Suspense fallback={null}>
                    <LazyExampleInterview
                        avoidId={recordedCases[addressee]?.id}
                        docked={exampleDocked}
                        onToggleDocked={() => setExampleDocked((d) => !d)}
                        onClose={() => setExampleOpen(false)}
                    />
                </Suspense>
            )}

            {calendarOpen && (
                <Suspense fallback={null}>
                    <LazyCalendarPanel onClose={closeCalendar} onOpenWork={openWork} focusEventId={calendarFocus} />
                </Suspense>
            )}

            {workOpen && (
                <Suspense fallback={null}>
                    <LazyWorkPanel onClose={closeWork} onOpenCalendar={openCalendarAt} focusId={workFocus} />
                </Suspense>
            )}

            <GroupBar
                addressee={addressee}
                speakingId={speakingId}
                hands={hands}
                onAddress={addressCharacter}
                onLetSpeak={letCharacterSpeak}
                onDismissHand={(id) => setHands((previous) => previous.filter((hand) => hand.id !== id))}
            />

            <div className={`audioControls${soundOff ? " isSoundOff" : ""}`} aria-label="Voice playback controls">
                <div className="audioButtons">
                <button
                className="speechPlaybackButton"
                type="button"
                onClick={toggleSpeechPlayback}
                disabled={soundOff || speechPreparing || speechPlaybackState === "idle"}
                aria-label={speechPreparing
                    ? "Preparing AI speech"
                    : speechPlaybackState === "playing" ? "Pause AI speech" : "Resume AI speech"}
                title={speechPreparing
                    ? "Preparing voice…"
                    : speechPlaybackState === "idle" ? "No AI speech to play" : "Pause or resume AI speech (Space)"}
            >
                    {speechPreparing ? (
                        <>
                            <LoaderCircle className="speechPreparingIcon" size={18} aria-hidden="true" />
                            <span className="speechPreparingBar" aria-hidden="true"><span /></span>
                        </>
                    ) : speechPlaybackState === "playing" ? (
                        <Pause size={19} fill="currentColor" />
                    ) : (
                        <Play size={19} fill="currentColor" />
                    )}
                </button>
                <button
                    className="speechPlaybackButton speechStopButton"
                    type="button"
                    onClick={skipVoice}
                    disabled={soundOff || (speechPlaybackState === "idle" && !speechPreparing && !thinkingId)}
                    aria-label="Stop talking: silence this answer"
                    title="Stop talking: this answer goes silent at once (its text is still written), the next one speaks again"
                >
                    <Square size={16} fill="currentColor" />
                </button>
                <button
                    className="speechPlaybackButton soundToggle"
                    type="button"
                    onClick={toggleSound}
                    aria-pressed={soundOff}
                    aria-label={soundOff ? "Turn sound on" : "Turn sound off"}
                    title={soundOff ? "Sound is off: replies come as text only. Click to turn it on." : "Turn sound off (text only)"}
                >
                    {soundOff ? <VolumeX size={19} /> : <Volume2 size={19} />}
                </button>
                </div>

                <div className="speechRateControl">
                    <span className="speechRateLabel">Speed{speechAuto ? "" : <> <strong>{Math.round(speechRate * 100)}%</strong></>}</span>
                    <input
                        type="range"
                        min="0.55"
                        max="2"
                        step="0.05"
                        value={speechRate}
                        onChange={(event) => changeSpeechRate(Number(event.target.value))}
                        disabled={soundOff}
                        aria-label="Voice speaking speed"
                        title="Slower ← Normal (100%) → 2×"
                    />
                    <label className="speechAutoToggle" title="Auto: brisk for banter and quick remarks, near normal for serious moments">
                        <input type="checkbox" checked={speechAuto} onChange={(event) => changeSpeechAuto(event.target.checked)} disabled={soundOff} />
                        Auto
                    </label>
                </div>
            </div>

            <Timeline
                entries={loadedMessages ? shownLoadedTimeline : timeline}
                archived={!!loadedMessages}
                expanded={transcriptExpanded}
                onNavigate={jumpToMessage}
            />

            <ChatTranscript key={`transcript-${conversationVersion}`}
                messages={displayedMessages}
                loading={loading}
                assistantName={CHARACTER_BY_ID[addressee].name}
                onOpenDiagram={(message) => {
                    const entry = sketchLibrary.current.find((candidate) => candidate.spec === message.diagram);
                    if (entry) openSketch(entry);
                }}
                onEditBoard={editBoard}
                wordHelp={wordHelp}
                onWordHelpOff={() => changeWordHelp(false)}
                expanded={transcriptExpanded}
                onToggleExpanded={toggleTranscriptExpanded}
                activity={brainActivity}
                view={transcriptView}
                onToggleView={toggleTranscriptView}
                canBranch
                branchFrom={loadedMessages ? null : branchFrom}
                onBranch={branchAt}
                onCancelBranch={cancelBranch}
                onAsk={(text) => void sendMessage(text)}
                filePreviews={pendingPreviews}
                nodeEdits={nodeEdits}
                openLatest={!loadedMessages}
                working={working}
            />

            {(gapWordsLoading || gapWordsError || gapWords.length > 0) && (
                <aside className="gapWordsPanel" aria-live="polite" aria-label="English word translations">
                    <div className="gapWordsHeader">
                        <div>
                            <small>WORDS YOU NEEDED</small>
                            <strong>English → target language</strong>
                        </div>
                        <button type="button" className="wordHelpOff" onClick={() => changeWordHelp(false)} title="Switch word help off (back on in the topic panel)">Turn off</button>
                        <button type="button" onClick={() => {
                            setGapWords([]);
                            setGapWordsError(false);
                        }} aria-label="Close word translations">×</button>
                    </div>
                    {gapWordsLoading && <span className="wordInfoLoading">Checking your vocabulary…</span>}
                    {gapWordsError && <span className="wordInfoError">Could not check this sentence.</span>}
                    {!gapWordsLoading && gapWords.map((word) => (
                        <div className="gapWordRow" key={`${word.original}-${word.translation}`}>
                            <span>{word.original}</span>
                            <strong>{word.translation}</strong>
                            <small>{word.pronunciation}</small>
                        </div>
                    ))}
                </aside>
            )}

            <button
                className="openPanelButton"
                type="button"
                onClick={() => setShowLanguagePanel((previous) => !previous)}
                aria-expanded={showLanguagePanel}
                aria-controls="language-panel"
                aria-label={`${selectedTopicLabel}. ${showLanguagePanel ? "Close" : "Open"} topic panel`}
                title={`${showLanguagePanel ? "Close" : "Open"} topic selection`}
            >
                <span>{selectedTopicLabel}</span>
                <span className="openPanelChevron" aria-hidden="true">
                    {showLanguagePanel ? "▴" : "▾"}
                </span>
            </button>

            <LanguagePanel
                open={showLanguagePanel}
                onClose={() => setShowLanguagePanel(false)}
                sentenceCount={sentenceCount}
                onSentenceCount={(count) => updateRealtimeSession(count)}
                speechLanguage={speechLanguage}
                onSpeechLanguage={changeSpeechLanguage}
                onForgetMemory={forgetEverything}
                selectedTopic={selectedTopic}
                onTopicChange={handleTopicChange}
                progress={progress}
                onResetProgress={resetProgress}
                wordHelp={wordHelp}
                onWordHelp={changeWordHelp}
            />

            <ChatInput key={`input-${conversationVersion}`}
                input={input}
                setInput={setInput}
                sendMessage={sendTypedMessage}
                microphoneEnabled={microphoneEnabled}
                microphoneConnecting={microphoneConnecting}
                microphoneError={microphoneError}
                onDismissMicrophoneError={() => setMicrophoneError(null)}
                toggleMicrophone={toggleMicrophone}
                onFocusInput={() => {
                    warmUpBrain();
                    void ensureGroup().connect(addressee).catch(() => {});
                }}
                smythModel={patientMode ? null : smythModel}
                onSmythModel={changeSmythModel}
                onPasteFiles={addFiles}
            />
            {openAiDown && !openAiNoteClosed && (
                <div className="openAiDownNote" role="status">
                    <span><strong>OpenAI is out of credit right now.</strong> Speaking and sketches are off for the moment; typed messages are answered by Claude.</span>
                    <button type="button" onClick={() => setOpenAiNoteClosed(true)} aria-label="Close this note">×</button>
                </div>
            )}
            {(pendingFiles.length > 0 || preparingFiles > 0) && (
                <div className="pendingAttachments">
                    <AttachmentChips attachments={pendingFiles.map((file) => file.meta)} previews={pendingPreviews} onRemove={removePendingFile} />
                    {preparingFiles > 0 && <div className="pendingAttachmentsBusy">Reading {preparingFiles} {preparingFiles === 1 ? "file" : "files"}…</div>}
                </div>
            )}
            {draggingFiles && (
                <div className="dropOverlay" aria-hidden="true"><div>Drop to attach to your next message</div></div>
            )}

        </div>
    );
}
