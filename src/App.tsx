import { useEffect, useRef, useState } from "react";
import { startConversationSync } from "./data/conversationSync";
import Chat, { type ChatHandle } from "./components/Chat";
import TopicGraph from "./components/TopicGraph";
import ConversationGraph from "./components/ConversationGraph";
import ConversationSidebar from "./components/ConversationSidebar";
import type { ChatMessage } from "./data/exampleConversations";
import type { TimelineEntry } from "./components/Timeline";
import { FREE_CONVERSATION_TOPIC_ID } from "./data/topicTree";
import { House, MessagesSquare, Network } from "lucide-react";

function App() {
    const chatRef = useRef<ChatHandle>(null);
    const [showTopicGraph, setShowTopicGraph] = useState(false);
    const [showConversationGraph, setShowConversationGraph] = useState(false);
    const [selectedTopic, setSelectedTopic] = useState(FREE_CONVERSATION_TOPIC_ID);
    const [loadedMessages, setLoadedMessages] = useState<ChatMessage[] | null>(null);
    // Conversations from every computer (see conversationSync).
    useEffect(() => startConversationSync(), []);
    const [loadedTimeline, setLoadedTimeline] = useState<TimelineEntry[] | undefined>();
    /** Which saved conversation is open (none for imported Claude conversations). */
    const [loadedId, setLoadedId] = useState<string | undefined>();

    return (
        <>
            <Chat
                ref={chatRef}
                loadedMessages={loadedMessages}
                loadedTimeline={loadedTimeline}
                loadedConversationId={loadedId}
                onLoadedMessagesChange={setLoadedMessages}
                selectedTopic={selectedTopic}
                onTopicChange={setSelectedTopic}
                pauseSceneStartup={showConversationGraph || showTopicGraph}
            />

            <ConversationSidebar
                onNewConversation={() => {
                    chatRef.current?.startNewConversation();
                    setLoadedMessages(null);
                    setSelectedTopic(FREE_CONVERSATION_TOPIC_ID);
                }}
                onOpenConversation={(messages, timeline, id) => {
                    setShowConversationGraph(false);
                    setShowTopicGraph(false);
                    setLoadedMessages(messages);
                    setLoadedTimeline(timeline);
                    setLoadedId(id);
                }}
            />

            <button
                className="conversationGraphButton"
                type="button"
                onClick={() => {
                    setShowTopicGraph(false);
                    setShowConversationGraph((previous) => !previous);
                }}
                aria-expanded={showConversationGraph}
                aria-controls="conversation-graph"
                aria-label="Open conversation map"
                data-tooltip="Conversation map"
            >
                <MessagesSquare size={22} aria-hidden="true" />
            </button>

            <button
                className="topicGraphButton"
                type="button"
                onClick={() => {
                    setShowConversationGraph(false);
                    setShowTopicGraph((previous) => !previous);
                }}
                aria-expanded={showTopicGraph}
                aria-controls="topic-graph"
                aria-label="Open learning tree"
                data-tooltip="Learning tree"
            >
                <Network size={22} aria-hidden="true" />
            </button>

            <a className="homeLink" href="https://home.aicloudmanufacturing.de/" target="_blank" rel="noopener" title="home.aicloudmanufacturing.de: personal website (opens in a new tab)" aria-label="home.aicloudmanufacturing.de">
                <House size={14} aria-hidden="true" /> <span className="homeLinkText">home.aicloudmanufacturing.de</span>
            </a>

            {showTopicGraph && (
                <TopicGraph
                    selectedTopic={selectedTopic}
                    onClose={() => setShowTopicGraph(false)}
                    onSelectTopic={setSelectedTopic}
                />
            )}

            {showConversationGraph && (
                <ConversationGraph
                    onNewConversation={() => {
                        chatRef.current?.startNewConversation();
                        setLoadedMessages(null);
                        setSelectedTopic(FREE_CONVERSATION_TOPIC_ID);
                        setShowConversationGraph(false);
                        setShowTopicGraph(false);
                    }}
                    onClose={() => setShowConversationGraph(false)}
                    onOpenConversation={(messages, timeline, id) => {
                        setLoadedMessages(messages);
                        setLoadedTimeline(timeline);
                        setLoadedId(id);
                        setShowConversationGraph(false);
                    }}
                />
            )}
        </>
    );
}

export default App;
