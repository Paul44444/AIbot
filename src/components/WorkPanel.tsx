import { useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { Ban, CalendarDays, Check, Flame, Mountain, Plus, RotateCcw, Trash2, X } from "lucide-react";
import { addTodo, deleteTodo, getTodos, subscribe, updateTodo, type Todo, type TodoStatus } from "../utils/todos";
import { getEvents, parseLocal, subscribe as subscribeCalendar } from "../utils/calendar";
import { syncNow } from "../data/conversationSync";
import SyncBadge from "./SyncBadge";

// The work panel: TODOs as boxes, yellow while open, green when done, grey when declined.
// Calendar entries whose title starts with "TODO:" show up here by themselves.

type Filter = "all" | TodoStatus | "urgent" | "big";

const LOCALE = navigator.language || "en-GB";
const GERMAN = LOCALE.toLowerCase().startsWith("de");
const FILTER_KEY = "workFilter";

const TEXT = GERMAN ? {
    title: "Arbeit", newTodo: "Neues TODO … (Enter)", add: "Hinzufügen", close: "Arbeitspanel schließen",
    calendar: "Kalender", toCalendar: "Im Kalender zeigen", notes: "Notizen …", done: "Erledigt", declined: "Abgelehnt",
    reopen: "Wieder offen", delete: "Löschen", untitled: "Ohne Titel",
    filters: { all: "Alle", open: "Offen", done: "Erledigt", declined: "Abgelehnt", urgent: "Dringend", big: "Großprojekte" } as Record<Filter, string>,
    urgent: "Dringend", big: "Großprojekt", markUrgent: "Als dringend markieren (Klick nochmal: aufheben)", markBig: "Als Großprojekt markieren (Klick nochmal: aufheben)",
    status: { open: "Offen", done: "Erledigt", declined: "Abgelehnt" } as Record<TodoStatus, string>,
    empty: "Noch keine TODOs. Schreib oben eins hin, oder trag im Kalender einen Termin ein, der mit „TODO:“ beginnt.",
    emptyFilter: "Hier ist gerade nichts.",
    confirmDelete: (title: string) => `„${title}“ löschen?`,
    fromCalendar: "Aus dem Kalender. Ein Termin, der mit „TODO:“ beginnt, landet hier von selbst.",
} : {
    title: "Work", newTodo: "New TODO … (Enter)", add: "Add", close: "Close work panel",
    calendar: "Calendar", toCalendar: "Show in the calendar", notes: "Notes …", done: "Done", declined: "Declined",
    reopen: "Open again", delete: "Delete", untitled: "Untitled",
    filters: { all: "All", open: "Open", done: "Done", declined: "Declined", urgent: "Urgent", big: "Big projects" } as Record<Filter, string>,
    urgent: "Urgent", big: "Big project", markUrgent: "Mark as urgent (click again to unmark)", markBig: "Mark as big project (click again to unmark)",
    status: { open: "Open", done: "Done", declined: "Declined" } as Record<TodoStatus, string>,
    empty: "No TODOs yet. Write one above, or put an entry starting with “TODO:” in the calendar.",
    emptyFilter: "Nothing here right now.",
    confirmDelete: (title: string) => `Delete “${title}”?`,
    fromCalendar: "From the calendar. An entry starting with “TODO:” lands here by itself.",
};

const dueFormat = new Intl.DateTimeFormat(LOCALE, { weekday: "short", day: "numeric", month: "short" });
const timeFormat = new Intl.DateTimeFormat(LOCALE, { hour: "2-digit", minute: "2-digit" });

function dueLabel(todo: Todo) {
    if (!todo.due) return "";
    const date = parseLocal(todo.due);
    return todo.allDay ? dueFormat.format(date) : `${dueFormat.format(date)}, ${timeFormat.format(date)}`;
}

export default function WorkPanel({ onClose, onOpenCalendar, focusId }: {
    onClose: () => void;
    /** Opens the calendar, at the given entry if there is one. */
    onOpenCalendar: (eventId?: string) => void;
    /** A TODO to show first (from the calendar). */
    focusId?: string;
}) {
    const todos = useSyncExternalStore(subscribe, getTodos);
    const events = useSyncExternalStore(subscribeCalendar, getEvents);
    const [draft, setDraft] = useState("");
    const [filter, setFilter] = useState<Filter>(() => {
        const saved = localStorage.getItem(FILTER_KEY);
        return saved === "open" || saved === "done" || saved === "declined" || saved === "urgent" || saved === "big" ? saved : "all";
    });
    const [flash, setFlash] = useState(focusId);
    const panelRef = useRef<HTMLDivElement>(null);
    const inputRef = useRef<HTMLInputElement>(null);

    const changeFilter = (next: Filter) => {
        setFilter(next);
        try {
            localStorage.setItem(FILTER_KEY, next);
        } catch {
            // Only a convenience.
        }
    };

    useEffect(() => {
        void syncNow();
        if (!focusId) inputRef.current?.focus();
    }, []);

    // The TODO asked for: shown even if the filter would hide it, scrolled to and lit up.
    useEffect(() => {
        if (!focusId) return;
        const todo = getTodos().find((candidate) => candidate.id === focusId);
        if (todo && !matches(todo, filter)) setFilter("all");
        setFlash(focusId);
        const frame = requestAnimationFrame(() => {
            panelRef.current?.querySelector(`[data-id="${CSS.escape(focusId)}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
        });
        const timer = window.setTimeout(() => setFlash(undefined), 2400);
        return () => {
            cancelAnimationFrame(frame);
            window.clearTimeout(timer);
        };
    }, [focusId]);

    // Keys typed here must not reach the scene (Space pauses speech, WASD walks outside).
    useEffect(() => {
        const panel = panelRef.current;
        if (!panel) return;
        const keydown = (event: KeyboardEvent) => {
            event.stopPropagation();
            if (event.key !== "Escape") return;
            const target = event.target as HTMLElement;
            if (target.matches("textarea, input") && target !== inputRef.current) target.blur();
            else onClose();
        };
        panel.addEventListener("keydown", keydown);
        return () => panel.removeEventListener("keydown", keydown);
    }, [onClose]);

    const eventIds = useMemo(() => new Set(events.map((event) => event.id)), [events]);
    // Open urgent ones first, then open big projects, then the rest; newest first within each.
    const rank = (todo: Todo) => todo.status !== "open" ? 2 : todo.urgent ? 0 : todo.big ? 1 : 2;
    const sorted = useMemo(() => [...todos].sort((a, b) => rank(a) - rank(b) || b.createdAt - a.createdAt), [todos]);
    const counts = useMemo(() => {
        const result: Record<Filter, number> = { all: todos.length, open: 0, done: 0, declined: 0, urgent: 0, big: 0 };
        for (const todo of todos) {
            result[todo.status] += 1;
            if (todo.urgent) result.urgent += 1;
            if (todo.big) result.big += 1;
        }
        return result;
    }, [todos]);
    const shown = sorted.filter((todo) => matches(todo, filter));

    const submit = () => {
        if (!draft.trim()) return;
        addTodo(draft);
        setDraft("");
        if (filter !== "all" && filter !== "open") changeFilter("all");
    };

    return (
        <div className="calendarPanel workPanel" ref={panelRef} tabIndex={-1} role="dialog" aria-label={TEXT.title}>
            <header className="calHeader">
                <h2 className="calTitle workTitle">{TEXT.title}</h2>
                <form className="workNew" onSubmit={(event) => { event.preventDefault(); submit(); }}>
                    <input ref={inputRef} value={draft} placeholder={TEXT.newTodo} maxLength={500} onChange={(event) => setDraft(event.target.value)} />
                    <button type="submit" className="calPrimary" disabled={!draft.trim()} aria-label={TEXT.add}>
                        <Plus size={16} aria-hidden="true" /> <span>{TEXT.add}</span>
                    </button>
                </form>
                <div className="calViews" role="tablist">
                    {(["all", "open", "done", "declined", "urgent", "big"] as Filter[]).map((option) => (
                        <button key={option} type="button" role="tab" data-filter={option} aria-selected={filter === option} onClick={() => changeFilter(option)}>
                            {TEXT.filters[option]} <small>{counts[option]}</small>
                        </button>
                    ))}
                </div>
                <SyncBadge compact />
                <button type="button" className="calButton workSwitch" onClick={() => onOpenCalendar()} title={TEXT.calendar}>
                    <CalendarDays size={16} aria-hidden="true" /> <span>{TEXT.calendar}</span>
                </button>
                <button type="button" className="calIconButton" onClick={onClose} aria-label={TEXT.close}>
                    <X size={18} />
                </button>
            </header>

            <div className="workBody">
                {shown.length === 0 ? (
                    <p className="workEmpty">{todos.length ? TEXT.emptyFilter : TEXT.empty}</p>
                ) : (
                    <ul className="workGrid">
                        {shown.map((todo) => (
                            <TodoBox
                                key={todo.id}
                                todo={todo}
                                flash={flash === todo.id}
                                linked={!!todo.eventId && eventIds.has(todo.eventId)}
                                onOpenCalendar={() => onOpenCalendar(todo.eventId)}
                            />
                        ))}
                    </ul>
                )}
            </div>
        </div>
    );
}

function matches(todo: Todo, filter: Filter) {
    if (filter === "all") return true;
    if (filter === "urgent") return !!todo.urgent;
    if (filter === "big") return !!todo.big;
    return todo.status === filter;
}

function TodoBox({ todo, flash, linked, onOpenCalendar }: { todo: Todo; flash: boolean; linked: boolean; onOpenCalendar: () => void }) {
    // Edited here, saved when the field is left (so another computer's change doesn't fight the typing).
    const [title, setTitle] = useState(todo.title);
    const [notes, setNotes] = useState(todo.notes ?? "");
    useEffect(() => setTitle(todo.title), [todo.title]);
    useEffect(() => setNotes(todo.notes ?? ""), [todo.notes]);

    const toggle = (status: TodoStatus) => updateTodo(todo.id, { status: todo.status === status ? "open" : status });
    const commitTitle = (value: string) => {
        const next = value.replace(/\n/g, " ").trim();
        if (!next) return setTitle(todo.title);
        if (next !== todo.title) updateTodo(todo.id, { title: next });
    };
    const commitNotes = (value: string) => {
        const next = value.trim();
        if (next !== (todo.notes ?? "")) updateTodo(todo.id, { notes: next || undefined });
    };

    return (
        <li className="workBox" data-id={todo.id} data-status={todo.status} data-urgent={todo.urgent || undefined} data-big={todo.big || undefined} data-flash={flash || undefined}>
            <div className="workBoxTop">
                <span className="workStatus">{TEXT.status[todo.status]}</span>
                {todo.urgent && <span className="workTag workTagUrgent"><Flame size={12} aria-hidden="true" /> {TEXT.urgent}</span>}
                {todo.big && <span className="workTag workTagBig"><Mountain size={12} aria-hidden="true" /> {TEXT.big}</span>}
                {todo.due && (
                    linked ? (
                        <button type="button" className="workDue" onClick={onOpenCalendar} title={`${TEXT.toCalendar}\n${TEXT.fromCalendar}`}>
                            <CalendarDays size={13} aria-hidden="true" /> {dueLabel(todo)}
                        </button>
                    ) : (
                        <span className="workDue"><CalendarDays size={13} aria-hidden="true" /> {dueLabel(todo)}</span>
                    )
                )}
            </div>
            <textarea
                className="workBoxTitle"
                value={title}
                rows={1}
                maxLength={500}
                placeholder={TEXT.untitled}
                onChange={(event) => setTitle(event.target.value.replace(/\n/g, " "))}
                onKeyDown={(event) => {
                    if (event.key === "Enter") {
                        event.preventDefault();
                        event.currentTarget.blur();
                    }
                }}
                onBlur={(event) => commitTitle(event.currentTarget.value)}
            />
            <textarea
                className="workBoxNotes"
                value={notes}
                rows={2}
                placeholder={TEXT.notes}
                onChange={(event) => setNotes(event.target.value)}
                onBlur={(event) => commitNotes(event.currentTarget.value)}
            />
            <div className="workBoxActions">
                {todo.status === "open" ? (
                    <>
                        <button type="button" className="workDone" onClick={() => toggle("done")}><Check size={15} aria-hidden="true" /> {TEXT.done}</button>
                        <button type="button" className="workDecline" onClick={() => toggle("declined")}><Ban size={14} aria-hidden="true" /> {TEXT.declined}</button>
                    </>
                ) : (
                    <button type="button" className="workReopen" onClick={() => updateTodo(todo.id, { status: "open" })}><RotateCcw size={14} aria-hidden="true" /> {TEXT.reopen}</button>
                )}
                <span />
                <button type="button" className="workFlag workFlagUrgent" aria-pressed={!!todo.urgent} title={TEXT.markUrgent} aria-label={TEXT.urgent}
                    onClick={() => updateTodo(todo.id, { urgent: !todo.urgent || undefined })}>
                    <Flame size={15} aria-hidden="true" />
                </button>
                <button type="button" className="workFlag workFlagBig" aria-pressed={!!todo.big} title={TEXT.markBig} aria-label={TEXT.big}
                    onClick={() => updateTodo(todo.id, { big: !todo.big || undefined })}>
                    <Mountain size={15} aria-hidden="true" />
                </button>
                <button
                    type="button"
                    className="workDelete"
                    aria-label={TEXT.delete}
                    title={TEXT.delete}
                    onClick={() => { if (!todo.notes || window.confirm(TEXT.confirmDelete(todo.title || TEXT.untitled))) deleteTodo(todo.id); }}
                >
                    <Trash2 size={15} aria-hidden="true" />
                </button>
            </div>
        </li>
    );
}
