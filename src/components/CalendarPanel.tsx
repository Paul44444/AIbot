import { useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { PointerEvent as ReactPointerEvent } from "react";
import { Briefcase, ChevronLeft, ChevronRight, MapPin, Plus, Repeat as RepeatIcon, Trash2, X } from "lucide-react";
import {
    CALENDARS, CALENDAR_COLOR, DAY, addDays, dateKey, deleteEvent, getEvents, newEventId, occurrences,
    parseLocal, saveEvent, startOfDay, subscribe, toLocal,
} from "../utils/calendar";
import type { CalendarEvent, CalendarId, Occurrence, Repeat } from "../utils/calendar";
import { syncNow } from "../data/conversationSync";
import { TODO_PREFIX, getTodos, subscribe as subscribeTodos, todoIdFor, type Todo } from "../utils/todos";
import SyncBadge from "./SyncBadge";

// A calendar in the style of Apple Calendar and Outlook: month, week and day
// views; drag in the week or day view to create an appointment, drag one to
// move it, drag its lower edge to change its length.

type View = "day" | "week" | "month";

const LOCALE = navigator.language || "en-GB";
const GERMAN = LOCALE.toLowerCase().startsWith("de");
const WEEK_START = /^en-(US|CA)$|^ja|^pt-BR$/i.test(LOCALE) ? 0 : 1;
const VIEW_KEY = "calendarView";
const ZOOM_KEY = "calendarZoom";
/** Height of an hour in the day and week views, in pixels; changed by zooming. */
const HOUR_DEFAULT = 48;
const HOUR_MIN = 18;
const HOUR_MAX = 360;
/** Finer steps when zoomed in, so a 5-minute entry can be dragged. */
const snapFor = (hour: number) => hour >= 150 ? 5 : hour >= 80 ? 10 : 15;

const TEXT = GERMAN ? {
    calendar: "Kalender", today: "Heute", day: "Tag", week: "Woche", month: "Monat", newEvent: "Neuer Termin",
    editEvent: "Termin bearbeiten", title: "Titel", allDay: "Ganztägig", starts: "Beginn", ends: "Ende",
    repeat: "Wiederholen", calendarLabel: "Kalender", location: "Ort", notes: "Beschreibung (steht im Block unter dem Titel)", delete: "Löschen",
    cancel: "Abbrechen", save: "Speichern", more: (count: number) => `+${count} weitere`, upcoming: "Demnächst",
    nothingUpcoming: "Keine Termine in den nächsten 7 Tagen.", close: "Kalender schließen", untitled: "Ohne Titel",
    previous: "Zurück", next: "Weiter", allDayRow: "ganztägig", series: "Änderungen gelten für die ganze Serie.",
    follows: (title: string, now: boolean) => `Schließt an „${title}“ an${now ? " und endet jetzt" : ""}.`,
    after: (title: string) => `nach „${title}“`,
    zoomHint: "Zoomen: Mausrad gedrückt halten und scrollen (oder Strg + Mausrad, am Trackpad zwei Finger spreizen)",
    nextDay: "Endet am nächsten Tag (über Mitternacht).",
    work: "Arbeit", toWork: "Im Arbeitspanel zeigen", todoHint: "Beginnt der Titel mit „TODO:“, steht der Termin auch im Arbeitspanel.",
    repeats: { none: "Nie", daily: "Täglich", weekly: "Wöchentlich", monthly: "Monatlich", yearly: "Jährlich" } as Record<Repeat, string>,
    calendars: { personal: "Privat", work: "Arbeit", family: "Familie", important: "Wichtig", other: "Sonstiges" } as Record<CalendarId, string>,
} : {
    calendar: "Calendar", today: "Today", day: "Day", week: "Week", month: "Month", newEvent: "New event",
    editEvent: "Edit event", title: "Title", allDay: "All day", starts: "Starts", ends: "Ends",
    repeat: "Repeat", calendarLabel: "Calendar", location: "Location", notes: "Description (shown in the block under the title)", delete: "Delete",
    cancel: "Cancel", save: "Save", more: (count: number) => `+${count} more`, upcoming: "Upcoming",
    nothingUpcoming: "Nothing in the next 7 days.", close: "Close calendar", untitled: "Untitled",
    previous: "Previous", next: "Next", allDayRow: "all-day", series: "Changes apply to the whole series.",
    follows: (title: string, now: boolean) => `Follows on from “${title}”${now ? " and ends now" : ""}.`,
    after: (title: string) => `after “${title}”`,
    zoomHint: "Zoom: hold the mouse wheel down and scroll (or Ctrl + wheel, or pinch on a trackpad)",
    nextDay: "Ends the next day (over midnight).",
    work: "Work", toWork: "Show in the work panel", todoHint: "A title starting with “TODO:” also puts the entry in the work panel.",
    repeats: { none: "Never", daily: "Every day", weekly: "Every week", monthly: "Every month", yearly: "Every year" } as Record<Repeat, string>,
    calendars: { personal: "Personal", work: "Work", family: "Family", important: "Important", other: "Other" } as Record<CalendarId, string>,
};

const timeFormat = new Intl.DateTimeFormat(LOCALE, { hour: "2-digit", minute: "2-digit" });
const weekdayShort = new Intl.DateTimeFormat(LOCALE, { weekday: "short" });
const monthTitle = new Intl.DateTimeFormat(LOCALE, { month: "long", year: "numeric" });
const dayTitle = new Intl.DateTimeFormat(LOCALE, { weekday: "long", day: "numeric", month: "long", year: "numeric" });
const rangeTitle = new Intl.DateTimeFormat(LOCALE, { day: "numeric", month: "short", year: "numeric" });
const upcomingDay = new Intl.DateTimeFormat(LOCALE, { weekday: "short", day: "numeric", month: "short" });

function startOfWeek(date: Date) {
    const day = startOfDay(date);
    return addDays(day, -((day.getDay() - WEEK_START + 7) % 7));
}

/** The 42 days shown for a month, starting on the first day of the week. */
function monthGrid(date: Date) {
    const first = startOfWeek(new Date(date.getFullYear(), date.getMonth(), 1));
    return Array.from({ length: 42 }, (_, index) => addDays(first, index));
}

function visibleDays(view: View, cursor: Date) {
    if (view === "day") return [startOfDay(cursor)];
    if (view === "week") return Array.from({ length: 7 }, (_, index) => addDays(startOfWeek(cursor), index));
    return monthGrid(cursor);
}

function step(view: View, cursor: Date, direction: number) {
    if (view === "day") return addDays(cursor, direction);
    if (view === "week") return addDays(cursor, direction * 7);
    return new Date(cursor.getFullYear(), cursor.getMonth() + direction, 1);
}

const sameDay = (a: Date, b: Date) => dateKey(a) === dateKey(b);
const minutesBetween = (from: Date, to: Date) => Math.round((to.getTime() - from.getTime()) / 60_000);
const addMinutes = (value: string, minutes: number) => toLocal(new Date(parseLocal(value).getTime() + minutes * 60_000));
/** Shown in the all-day row: all-day events and anything a day or longer. */
const spansDays = (occurrence: Occurrence) => occurrence.event.allDay || occurrence.end.getTime() - occurrence.start.getTime() >= DAY;

function timeRange(occurrence: Occurrence) {
    return `${timeFormat.format(occurrence.start)} – ${timeFormat.format(occurrence.end)}`;
}

/** The TODOs of TODO entries, by entry (set on each render of the panel). */
let todoByEvent = new Map<string, Todo>();
/** Opens the work panel at a TODO (set on each render of the panel). */
let openWorkAt: ((todoId: string) => void) | undefined;
const todoFor = (event: CalendarEvent) => TODO_PREFIX.test(event.title) ? todoByEvent.get(event.id) : undefined;
/** TODO entries carry their status from the work panel: ✓ done, ✗ declined; 🔥 urgent, ⛰ big project. */
const label = (event: CalendarEvent) => {
    const title = event.title || TEXT.untitled;
    const todo = todoFor(event);
    if (!todo) return title;
    const marks = `${todo.urgent ? "🔥 " : ""}${todo.big ? "⛰ " : ""}`;
    return `${todo.status === "done" ? "✓ " : todo.status === "declined" ? "✗ " : ""}${marks}${title}`;
};
const todoOf = (event: CalendarEvent) => TODO_PREFIX.test(event.title) ? todoByEvent.get(event.id)?.status ?? "open" : undefined;
const urgentOf = (event: CalendarEvent) => todoFor(event)?.urgent && todoFor(event)?.status === "open" ? "true" : undefined;

/** A small button on a TODO entry that shows its box in the work panel. */
function ToWork({ event }: { event: CalendarEvent }) {
    if (!openWorkAt || !todoFor(event)) return null;
    const open = (click: React.SyntheticEvent) => {
        click.stopPropagation();
        click.preventDefault();
        openWorkAt?.(todoIdFor(event.id));
    };
    return (
        <span
            className="calToWork"
            role="button"
            tabIndex={0}
            title={TEXT.toWork}
            aria-label={TEXT.toWork}
            draggable={false}
            onPointerDown={(pointer) => pointer.stopPropagation()}
            onPointerUp={(pointer) => pointer.stopPropagation()}
            onClick={open}
            onKeyDown={(key) => { if (key.key === "Enter" || key.key === " ") open(key); }}
        >
            <Briefcase size={12} aria-hidden="true" />
        </span>
    );
}

function blankEvent(start: Date, end: Date, allDay = false): CalendarEvent {
    return { id: newEventId(), title: "", start: toLocal(start), end: toLocal(end), allDay, calendar: "personal", repeat: "none" };
}

/** Side-by-side columns for overlapping appointments in one day. */
function layoutDay(items: { occurrence: Occurrence; top: number; bottom: number }[]) {
    const placed: { occurrence: Occurrence; top: number; bottom: number; column: number; columns: number }[] = [];
    let cluster: typeof placed = [];
    let clusterEnd = -1;
    const closeCluster = () => {
        const columns = Math.max(1, ...cluster.map((item) => item.column + 1));
        for (const item of cluster) item.columns = columns;
        cluster = [];
    };
    for (const item of [...items].sort((a, b) => a.top - b.top || b.bottom - a.bottom)) {
        if (item.top >= clusterEnd) closeCluster();
        const taken = new Set(cluster.filter((other) => other.bottom > item.top).map((other) => other.column));
        let column = 0;
        while (taken.has(column)) column += 1;
        const entry = { ...item, column, columns: 1 };
        cluster.push(entry);
        placed.push(entry);
        clusterEnd = Math.max(clusterEnd, item.bottom);
    }
    closeCluster();
    return placed;
}

type Drag =
    | { kind: "create"; day: number; anchor: number; current: number; y: number }
    | { kind: "move"; occurrence: Occurrence; offset: number; startAt: number; at: number }
    | { kind: "resize"; occurrence: Occurrence; offset: number; startAt: number; endAt: number; at: number };

export default function CalendarPanel({ onClose, onOpenWork, focusEventId }: {
    onClose: () => void;
    /** Opens the work panel, at the given TODO if there is one. */
    onOpenWork?: (todoId?: string) => void;
    /** An entry to show (from the work panel). */
    focusEventId?: string;
}) {
    const events = useSyncExternalStore(subscribe, getEvents);
    const todos = useSyncExternalStore(subscribeTodos, getTodos);
    todoByEvent = useMemo(() => new Map(todos.filter((todo) => todo.eventId).map((todo) => [todo.eventId!, todo])), [todos]);
    openWorkAt = onOpenWork;
    const focusEvent = focusEventId ? events.find((event) => event.id === focusEventId) : undefined;
    const [flashId, setFlashId] = useState(focusEvent?.id);
    const [view, setView] = useState<View>(() => {
        try {
            const saved = localStorage.getItem(VIEW_KEY);
            if (saved === "day" || saved === "week" || saved === "month") return saved;
        } catch {
            // Fall back to the week.
        }
        return "week";
    });
    const [cursor, setCursor] = useState(() => startOfDay(focusEvent ? parseLocal(focusEvent.start) : new Date()));

    // The entry asked for from the work panel: its day is shown and the entry lights up.
    useEffect(() => {
        const event = focusEventId ? getEvents().find((candidate) => candidate.id === focusEventId) : undefined;
        if (!event) return;
        setCursor(startOfDay(parseLocal(event.start)));
        setFlashId(event.id);
        const timer = window.setTimeout(() => setFlashId(undefined), 2400);
        return () => window.clearTimeout(timer);
    }, [focusEventId]);
    const [draft, setDraft] = useState<CalendarEvent | null>(null);
    const [now, setNow] = useState(() => new Date());
    const panelRef = useRef<HTMLDivElement>(null);
    const openNewRef = useRef<() => void>(() => {});

    useEffect(() => {
        const timer = window.setInterval(() => setNow(new Date()), 60_000);
        return () => window.clearInterval(timer);
    }, []);

    const changeView = (next: View) => {
        setView(next);
        try {
            localStorage.setItem(VIEW_KEY, next);
        } catch {
            // Only a convenience.
        }
    };

    // Keys typed here must not reach the scene (Space pauses speech, WASD walks outside).
    useEffect(() => {
        const panel = panelRef.current;
        if (!panel) return;
        const keydown = (event: KeyboardEvent) => {
            event.stopPropagation();
            // Ctrl + Enter saves from the description, where Enter makes a new line.
            if (event.key === "Enter" && (event.ctrlKey || event.metaKey) && event.target instanceof HTMLTextAreaElement) event.target.form?.requestSubmit();
            const typing = (event.target as HTMLElement).matches("input, textarea, select");
            if (event.key === "Escape") {
                if (draft) setDraft(null);
                else onClose();
            } else if (!draft && !typing) {
                if (event.key === "ArrowLeft") setCursor((value) => step(view, value, -1));
                if (event.key === "ArrowRight") setCursor((value) => step(view, value, 1));
                if (event.key === "t" || event.key === "T") setCursor(startOfDay(new Date()));
                if (event.key === "n" || event.key === "N") {
                    event.preventDefault();
                    openNewRef.current();
                }
            }
        };
        panel.addEventListener("keydown", keydown);
        return () => panel.removeEventListener("keydown", keydown);
    }, [draft, view, onClose]);

    useEffect(() => {
        panelRef.current?.focus();
        // What other computers entered meanwhile.
        void syncNow();
    }, []);

    const days = visibleDays(view, cursor);
    const rangeStart = days[0];
    const rangeEnd = addDays(days[days.length - 1], 1);
    const shown = useMemo(() => occurrences(rangeStart, rangeEnd, events), [events, rangeStart.getTime(), rangeEnd.getTime()]);

    const title = view === "month"
        ? monthTitle.format(cursor)
        : view === "day" ? dayTitle.format(cursor) : rangeTitle.formatRange(days[0], days[6]);

    /** The latest timed appointment today that is over by now: a new entry starts where it ended. */
    const lastToday = () => {
        const current = new Date();
        current.setSeconds(0, 0);
        const ended = occurrences(startOfDay(current), current, events)
            .filter((occurrence) => !occurrence.event.allDay && occurrence.end <= current && current.getTime() - occurrence.end.getTime() >= 60_000);
        return ended.sort((a, b) => a.end.getTime() - b.end.getTime()).at(-1);
    };

    const [follows, setFollows] = useState<{ title: string; now: boolean } | null>(null);

    const openNew = (start?: Date, end?: Date, allDay = false, after?: string) => {
        setFollows(after ? { title: after, now: !!end && Math.abs(end.getTime() - Date.now()) < 120_000 } : null);
        // Like a diary: from the end of the last entry until now.
        if (!start && visibleDays(view, cursor).some((day) => sameDay(day, new Date()))) {
            const last = lastToday();
            if (last) {
                const current = new Date();
                current.setSeconds(0, 0);
                setDraft(blankEvent(last.end, current));
                setFollows({ title: last.event.title || TEXT.untitled, now: true });
                return;
            }
        }
        const from = start ?? (() => {
            const base = startOfDay(cursor);
            const hour = sameDay(base, new Date()) ? Math.min(23, new Date().getHours() + 1) : 9;
            return new Date(base.getFullYear(), base.getMonth(), base.getDate(), hour);
        })();
        setDraft(blankEvent(from, end ?? new Date(from.getTime() + 3_600_000), allDay));
    };

    openNewRef.current = () => openNew();

    return (
        <div className="calendarPanel" ref={panelRef} tabIndex={-1} role="dialog" aria-label={TEXT.calendar}>
            <header className="calHeader">
                <button type="button" className="calPrimary" onClick={() => openNew()}>
                    <Plus size={16} aria-hidden="true" /> <span>{TEXT.newEvent}</span>
                </button>
                <button type="button" className="calButton" onClick={() => setCursor(startOfDay(new Date()))}>{TEXT.today}</button>
                <div className="calStep">
                    <button type="button" className="calIconButton" onClick={() => setCursor(step(view, cursor, -1))} aria-label={TEXT.previous}>
                        <ChevronLeft size={18} />
                    </button>
                    <button type="button" className="calIconButton" onClick={() => setCursor(step(view, cursor, 1))} aria-label={TEXT.next}>
                        <ChevronRight size={18} />
                    </button>
                </div>
                <h2 className="calTitle">{title}</h2>
                <SyncBadge compact />
                {onOpenWork && (
                    <button type="button" className="calButton workSwitch" onClick={() => onOpenWork()} title={TEXT.todoHint}>
                        <Briefcase size={16} aria-hidden="true" /> <span>{TEXT.work}</span>
                    </button>
                )}
                <div className="calViews" role="tablist">
                    {(["day", "week", "month"] as View[]).map((option) => (
                        <button key={option} type="button" role="tab" aria-selected={view === option} onClick={() => changeView(option)}>
                            {TEXT[option]}
                        </button>
                    ))}
                </div>
                <button type="button" className="calIconButton" onClick={onClose} aria-label={TEXT.close}>
                    <X size={18} />
                </button>
            </header>

            <div className="calBody">
                <aside className="calSidebar">
                    <MiniMonth cursor={cursor} view={view} events={events} onPick={setCursor} />
                    <Upcoming events={events} now={now} onOpen={(occurrence) => {
                        setCursor(startOfDay(occurrence.start));
                        setDraft(occurrence.event);
                    }} />
                    <ul className="calLegend">
                        {CALENDARS.map((calendar) => (
                            <li key={calendar.id}><span style={{ background: calendar.color }} />{TEXT.calendars[calendar.id]}</li>
                        ))}
                    </ul>
                </aside>

                {view === "month" ? (
                    <MonthView
                        days={days}
                        cursor={cursor}
                        now={now}
                        shown={shown}
                        flashId={flashId}
                        onOpenDay={(day) => {
                            setCursor(day);
                            changeView("day");
                        }}
                        onCreate={(day) => openNew(new Date(day.getFullYear(), day.getMonth(), day.getDate(), 9), undefined)}
                        onOpen={(occurrence) => setDraft(occurrence.event)}
                    />
                ) : (
                    <TimeGrid
                        key={view}
                        days={days}
                        now={now}
                        shown={shown}
                        flashId={flashId}
                        focusAt={focusEvent && !focusEvent.allDay ? parseLocal(focusEvent.start) : undefined}
                        onOpenDay={(day) => {
                            setCursor(day);
                            changeView("day");
                        }}
                        onCreate={openNew}
                        onOpen={(occurrence) => setDraft(occurrence.event)}
                    />
                )}
            </div>

            {draft && (
                <EventEditor
                    key={draft.id}
                    initial={draft}
                    isNew={!events.some((event) => event.id === draft.id)}
                    follows={follows}
                    previous={events}
                    onOpenWork={onOpenWork}
                    onCancel={() => setDraft(null)}
                    onSave={(event) => {
                        saveEvent(event);
                        setDraft(null);
                    }}
                    onDelete={() => {
                        deleteEvent(draft.id);
                        setDraft(null);
                    }}
                />
            )}
        </div>
    );
}

function MiniMonth({ cursor, view, events, onPick }: { cursor: Date; view: View; events: CalendarEvent[]; onPick: (day: Date) => void }) {
    const [month, setMonth] = useState(() => new Date(cursor.getFullYear(), cursor.getMonth(), 1));
    useEffect(() => setMonth(new Date(cursor.getFullYear(), cursor.getMonth(), 1)), [cursor.getFullYear(), cursor.getMonth()]);
    const days = monthGrid(month);
    const busy = useMemo(
        () => new Set(occurrences(days[0], addDays(days[41], 1), events).flatMap((occurrence) => {
            const keys: string[] = [];
            for (let day = startOfDay(occurrence.start); day < occurrence.end && keys.length < 62; day = addDays(day, 1)) keys.push(dateKey(day));
            return keys;
        })),
        [events, month.getTime()],
    );
    const selected = new Set(visibleDays(view === "month" ? "day" : view, cursor).map(dateKey));
    const today = dateKey(new Date());
    return (
        <div className="calMini">
            <div className="calMiniHeader">
                <strong>{monthTitle.format(month)}</strong>
                <button type="button" className="calIconButton" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() - 1, 1))} aria-label={TEXT.previous}>
                    <ChevronLeft size={15} />
                </button>
                <button type="button" className="calIconButton" onClick={() => setMonth(new Date(month.getFullYear(), month.getMonth() + 1, 1))} aria-label={TEXT.next}>
                    <ChevronRight size={15} />
                </button>
            </div>
            <div className="calMiniGrid">
                {days.slice(0, 7).map((day) => <span key={`h${day.getDay()}`} className="calMiniWeekday">{weekdayShort.format(day).slice(0, 2)}</span>)}
                {days.map((day) => (
                    <button
                        key={dateKey(day)}
                        type="button"
                        className="calMiniDay"
                        data-outside={day.getMonth() !== month.getMonth()}
                        data-today={dateKey(day) === today}
                        data-selected={selected.has(dateKey(day))}
                        onClick={() => onPick(day)}
                    >
                        {day.getDate()}
                        {busy.has(dateKey(day)) && <i aria-hidden="true" />}
                    </button>
                ))}
            </div>
        </div>
    );
}

function Upcoming({ events, now, onOpen }: { events: CalendarEvent[]; now: Date; onOpen: (occurrence: Occurrence) => void }) {
    const list = occurrences(now, addDays(startOfDay(now), 8), events).slice(0, 12);
    return (
        <div className="calUpcoming">
            <h3>{TEXT.upcoming}</h3>
            {list.length === 0 && <p>{TEXT.nothingUpcoming}</p>}
            {list.map((occurrence) => (
                <button key={occurrence.key} type="button" data-todo={todoOf(occurrence.event)} data-urgent={urgentOf(occurrence.event)} onClick={() => onOpen(occurrence)} style={{ "--event-color": CALENDAR_COLOR[occurrence.event.calendar] } as React.CSSProperties}>
                    <small>{sameDay(occurrence.start, now) ? TEXT.today : upcomingDay.format(occurrence.start)}{occurrence.event.allDay ? "" : ` · ${timeFormat.format(occurrence.start)}`}</small>
                    <span>{label(occurrence.event)}</span>
                    <ToWork event={occurrence.event} />
                </button>
            ))}
        </div>
    );
}

function eventStyle(occurrence: Occurrence) {
    return { "--event-color": CALENDAR_COLOR[occurrence.event.calendar] } as React.CSSProperties;
}

function MonthView({ days, cursor, now, shown, flashId, onOpenDay, onCreate, onOpen }: {
    days: Date[];
    cursor: Date;
    now: Date;
    shown: Occurrence[];
    flashId?: string;
    onOpenDay: (day: Date) => void;
    onCreate: (day: Date) => void;
    onOpen: (occurrence: Occurrence) => void;
}) {
    const [dropTarget, setDropTarget] = useState<string | null>(null);
    const byDay = new Map<string, Occurrence[]>();
    for (const occurrence of shown) {
        const last = occurrence.end.getTime() === startOfDay(occurrence.end).getTime() ? addDays(occurrence.end, -1) : occurrence.end;
        for (let day = startOfDay(occurrence.start); day <= last; day = addDays(day, 1)) {
            const key = dateKey(day);
            byDay.set(key, [...(byDay.get(key) ?? []), occurrence]);
        }
    }
    const moveTo = (key: string, day: Date) => {
        const occurrence = shown.find((candidate) => candidate.key === key);
        if (!occurrence) return;
        const delta = Math.round((day.getTime() - startOfDay(occurrence.start).getTime()) / DAY);
        if (!delta) return;
        const event = occurrence.event;
        saveEvent({ ...event, start: toLocal(addDays(parseLocal(event.start), delta)), end: toLocal(addDays(parseLocal(event.end), delta)) });
    };
    return (
        <div className="calMonth">
            {days.slice(0, 7).map((day) => <div key={`h${day.getDay()}`} className="calMonthWeekday">{weekdayShort.format(day)}</div>)}
            {days.map((day) => {
                const key = dateKey(day);
                const items = byDay.get(key) ?? [];
                return (
                    <div
                        key={key}
                        className="calMonthCell"
                        data-outside={day.getMonth() !== cursor.getMonth()}
                        data-drop={dropTarget === key}
                        onClick={(event) => { if (event.target === event.currentTarget) onCreate(day); }}
                        onDragOver={(event) => {
                            event.preventDefault();
                            setDropTarget(key);
                        }}
                        onDragLeave={() => setDropTarget((value) => value === key ? null : value)}
                        onDrop={(event) => {
                            event.preventDefault();
                            setDropTarget(null);
                            moveTo(event.dataTransfer.getData("text/plain"), day);
                        }}
                    >
                        <button type="button" className="calMonthDate" data-today={sameDay(day, now)} onClick={() => onOpenDay(day)}>
                            {day.getDate()}
                        </button>
                        {items.slice(0, 3).map((occurrence) => (
                            <button
                                key={occurrence.key}
                                type="button"
                                className="calChip"
                                data-all-day={spansDays(occurrence)}
                                data-todo={todoOf(occurrence.event)}
                                data-urgent={urgentOf(occurrence.event)}
                                data-flash={flashId === occurrence.event.id || undefined}
                                style={eventStyle(occurrence)}
                                draggable
                                onDragStart={(event) => event.dataTransfer.setData("text/plain", occurrence.key)}
                                onClick={() => onOpen(occurrence)}
                            >
                                {!spansDays(occurrence) && <small>{timeFormat.format(occurrence.start)}</small>}
                                <span>{label(occurrence.event)}</span>
                                <ToWork event={occurrence.event} />
                            </button>
                        ))}
                        {items.length > 3 && (
                            <button type="button" className="calMore" onClick={() => onOpenDay(day)}>{TEXT.more(items.length - 3)}</button>
                        )}
                    </div>
                );
            })}
        </div>
    );
}

function TimeGrid({ days, now, shown, flashId, focusAt, onOpenDay, onCreate, onOpen }: {
    days: Date[];
    now: Date;
    shown: Occurrence[];
    flashId?: string;
    /** Scrolled to at the start instead of now. */
    focusAt?: Date;
    onOpenDay: (day: Date) => void;
    onCreate: (start: Date, end: Date, allDay?: boolean, after?: string) => void;
    onOpen: (occurrence: Occurrence) => void;
}) {
    const scrollRef = useRef<HTMLDivElement>(null);
    const columnsRef = useRef<HTMLDivElement>(null);
    const [drag, setDrag] = useState<Drag | null>(null);
    const first = days[0];
    const [HOUR, setHour] = useState(() => {
        const saved = Number(localStorage.getItem(ZOOM_KEY));
        return saved >= HOUR_MIN && saved <= HOUR_MAX ? saved : HOUR_DEFAULT;
    });
    const SNAP = snapFor(HOUR);
    const hourRef = useRef(HOUR);
    /** The time under the pointer while zooming, kept where it is. */
    const zoomAnchor = useRef<{ minute: number; offset: number } | null>(null);

    // Start at the working day, or just before now.
    useLayoutEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        const hour = focusAt && days.some((day) => sameDay(day, focusAt)) ? Math.max(0, focusAt.getHours() + focusAt.getMinutes() / 60 - 1.5)
            : days.some((day) => sameDay(day, new Date())) ? Math.max(0, new Date().getHours() - 1.5) : 7;
        scroller.scrollTop = Math.min(hour, 24 - scroller.clientHeight / HOUR) * HOUR;
    }, []);

    useLayoutEffect(() => {
        hourRef.current = HOUR;
        const anchor = zoomAnchor.current;
        const scroller = scrollRef.current;
        if (anchor && scroller) scroller.scrollTop = anchor.minute / 60 * HOUR - anchor.offset;
        zoomAnchor.current = null;
        const timer = window.setTimeout(() => {
            try {
                localStorage.setItem(ZOOM_KEY, String(Math.round(HOUR)));
            } catch {
                // Only a convenience.
            }
        }, 300);
        return () => window.clearTimeout(timer);
    }, [HOUR]);

    // Zoom the time scale: wheel with the wheel button held down, Ctrl + wheel, or a pinch on a trackpad.
    useEffect(() => {
        const scroller = scrollRef.current;
        if (!scroller) return;
        let middleHeld = false;
        const down = (event: MouseEvent) => {
            if (event.button !== 1) return;
            middleHeld = true;
            event.preventDefault(); // No auto-scroll or paste.
        };
        const up = (event: MouseEvent) => {
            if (event.button === 1) middleHeld = false;
        };
        const wheel = (event: WheelEvent) => {
            if (!event.ctrlKey && !middleHeld && !(event.buttons & 4)) return;
            event.preventDefault();
            const delta = event.deltaY * (event.deltaMode === 1 ? 33 : event.deltaMode === 2 ? 400 : 1);
            const current = hourRef.current;
            const next = Math.min(HOUR_MAX, Math.max(HOUR_MIN, current * Math.exp(-delta * 0.0025)));
            if (next === current) return;
            const rect = scroller.getBoundingClientRect();
            const offset = event.clientY - rect.top;
            zoomAnchor.current = { minute: (scroller.scrollTop + offset) / current * 60, offset };
            hourRef.current = next;
            setHour(next);
        };
        const auxclick = (event: MouseEvent) => {
            if (event.button === 1) event.preventDefault();
        };
        scroller.addEventListener("mousedown", down);
        scroller.addEventListener("auxclick", auxclick);
        window.addEventListener("mouseup", up);
        const blur = () => { middleHeld = false; };
        window.addEventListener("blur", blur);
        scroller.addEventListener("wheel", wheel, { passive: false });
        return () => {
            scroller.removeEventListener("mousedown", down);
            scroller.removeEventListener("auxclick", auxclick);
            window.removeEventListener("mouseup", up);
            window.removeEventListener("blur", blur);
            scroller.removeEventListener("wheel", wheel);
        };
    }, []);
    const labelStep = HOUR >= 200 ? 15 : HOUR >= 100 ? 30 : HOUR >= 30 ? 60 : 120;

    /** Minutes since the first shown day at the pointer, snapped. */
    const pointerAt = (event: { clientX: number; clientY: number }, round = Math.round) => {
        const rect = columnsRef.current!.getBoundingClientRect();
        const day = Math.min(days.length - 1, Math.max(0, Math.floor((event.clientX - rect.left) / (rect.width / days.length))));
        const minutes = Math.min(24 * 60, Math.max(0, round((event.clientY - rect.top) / HOUR * 60 / SNAP) * SNAP));
        return day * 24 * 60 + minutes;
    };
    const dateAt = (at: number) => new Date(first.getFullYear(), first.getMonth(), first.getDate(), 0, at);

    /**
     * A click shortly after an entry on the same day: the new one starts where that
     * one ended and runs until now (today, before now), else for an hour, never into the next entry.
     */
    const gapAt = (clicked: Date) => {
        const day = startOfDay(clicked);
        const timed = shown.filter((occurrence) => !spansDays(occurrence) && occurrence.end > day && occurrence.start < addDays(day, 1));
        const before = timed.filter((occurrence) => occurrence.end <= clicked).sort((a, b) => a.end.getTime() - b.end.getTime()).at(-1);
        if (!before || clicked.getTime() - before.end.getTime() > 3 * 3_600_000) return null;
        const next = timed.filter((occurrence) => occurrence.start >= clicked).sort((a, b) => a.start.getTime() - b.start.getTime())[0];
        const current = new Date();
        current.setSeconds(0, 0);
        let end = sameDay(clicked, current) && clicked <= current ? current : new Date(before.end.getTime() + 3_600_000);
        if (end < clicked) end = new Date(clicked.getTime() + 3_600_000);
        if (next && next.start < end) end = next.start;
        if (end.getTime() - before.end.getTime() < 60_000) return null;
        return { start: before.end, end, after: before.event.title || TEXT.untitled };
    };

    /** What a click at `at` (minutes since the first shown day) would create. */
    const proposalAt = (at: number): { day: number; start: Date; end: Date; after?: string } => {
        const day = Math.floor(at / 1440);
        const gap = gapAt(dateAt(at));
        if (gap) return { day, ...gap };
        const start = Math.min(Math.floor(at / 30) * 30, day * 1440 + 1440 - 30);
        return { day, start: dateAt(start), end: dateAt(start + 60) };
    };

    // A dashed preview of what a click would create, following the pointer.
    const [hover, setHover] = useState<{ day: number; start: Date; end: Date; after?: string } | null>(null);
    const showHover = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.pointerType === "touch" || (event.target as HTMLElement).closest("[data-key]")) return setHover(null);
        const next = proposalAt(pointerAt(event, Math.floor));
        setHover((current) => current && current.day === next.day && current.start.getTime() === next.start.getTime()
            && current.end.getTime() === next.end.getTime() ? current : next);
    };

    const pointerDown = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (event.button !== 0) return;
        const target = (event.target as HTMLElement).closest<HTMLElement>("[data-key]");
        const occurrence = target && shown.find((candidate) => candidate.key === target.dataset.key);
        event.currentTarget.setPointerCapture(event.pointerId);
        const at = pointerAt(event);
        if (occurrence) {
            const startAt = minutesBetween(first, occurrence.start);
            if ((event.target as HTMLElement).closest("[data-resize]")) {
                const endAt = minutesBetween(first, occurrence.end);
                setDrag({ kind: "resize", occurrence, offset: at - endAt, startAt, endAt, at: endAt });
            } else {
                setDrag({ kind: "move", occurrence, offset: at - startAt, startAt, at: startAt });
            }
        } else {
            const anchor = pointerAt(event, Math.floor);
            setDrag({ kind: "create", day: Math.floor(anchor / 1440), anchor, current: anchor, y: event.clientY });
        }
    };

    /** The drag with the pointer at `at`. */
    const advance = (current: Drag, at: number): Drag => {
        if (current.kind === "create") {
            // A new appointment starts on the day it was begun on and may run over midnight into the next (23:30 – 00:30).
            const dayStart = current.day * 1440;
            return { ...current, current: Math.min(dayStart + 2 * 1440, days.length * 1440, Math.max(dayStart, at)) };
        }
        if (current.kind === "move") return { ...current, at: at - current.offset };
        return { ...current, at: Math.max(current.startAt + SNAP, at - current.offset) };
    };

    const pointerMove = (event: ReactPointerEvent<HTMLDivElement>) => {
        if (drag) setDrag(advance(drag, pointerAt(event)));
        else showHover(event);
    };

    const pointerUp = (pointer: ReactPointerEvent<HTMLDivElement>) => {
        setHover(null);
        if (!drag) return;
        setDrag(null);
        // From the release itself: the last move may not have rendered yet.
        const ended = advance(drag, pointerAt(pointer));
        if (ended.kind === "create") {
            const from = Math.min(ended.anchor, ended.current);
            const to = Math.max(ended.anchor, ended.current);
            // A click makes an hour from the half hour clicked, or fills the gap after an entry.
            if (to - from < SNAP || Math.abs(pointer.clientY - ended.y) < 6) {
                const proposal = proposalAt(ended.anchor);
                onCreate(proposal.start, proposal.end, false, proposal.after);
            } else {
                onCreate(dateAt(from), dateAt(to));
            }
            return;
        }
        const event = ended.occurrence.event;
        if (ended.kind === "move") {
            if (ended.at === ended.startAt) return onOpen(ended.occurrence);
            const delta = ended.at - ended.startAt;
            saveEvent({ ...event, start: addMinutes(event.start, delta), end: addMinutes(event.end, delta) });
        } else {
            if (ended.at === ended.endAt) return onOpen(ended.occurrence);
            saveEvent({ ...event, end: addMinutes(event.end, ended.at - ended.endAt) });
        }
    };

    // The dragged appointment is drawn where it would land.
    const timed = shown.filter((occurrence) => !spansDays(occurrence)).map((occurrence) => {
        if (!drag || drag.kind === "create" || drag.occurrence.key !== occurrence.key) return occurrence;
        if (drag.kind === "move") {
            const length = occurrence.end.getTime() - occurrence.start.getTime();
            return { ...occurrence, start: dateAt(drag.at), end: new Date(dateAt(drag.at).getTime() + length) };
        }
        return { ...occurrence, end: dateAt(drag.at) };
    });
    const allDay = shown.filter(spansDays);

    return (
        <div className="calGrid" style={{ "--days": days.length, "--hour": `${HOUR}px` } as React.CSSProperties}>
            <div className="calGridHead">
                <div className="calGutter" />
                {days.map((day) => (
                    <button key={dateKey(day)} type="button" className="calGridDay" data-today={sameDay(day, now)} onClick={() => onOpenDay(day)}>
                        <span>{weekdayShort.format(day)}</span>
                        <strong>{day.getDate()}</strong>
                    </button>
                ))}
            </div>
            <div className="calAllDay">
                <div className="calGutter">{TEXT.allDayRow}</div>
                {days.map((day) => {
                    const end = addDays(day, 1);
                    const items = allDay.filter((occurrence) => occurrence.start < end && occurrence.end > day);
                    return (
                        <div
                            key={dateKey(day)}
                            className="calAllDayCell"
                            onClick={(event) => { if (event.target === event.currentTarget) onCreate(day, day, true); }}
                        >
                            {items.map((occurrence) => (
                                <button key={occurrence.key} type="button" className="calChip" data-all-day="true" data-todo={todoOf(occurrence.event)} data-urgent={urgentOf(occurrence.event)} data-flash={flashId === occurrence.event.id || undefined} style={eventStyle(occurrence)} onClick={() => onOpen(occurrence)}>
                                    <span>{label(occurrence.event)}</span>
                                    <ToWork event={occurrence.event} />
                                </button>
                            ))}
                        </div>
                    );
                })}
            </div>
            <div className="calScroll" ref={scrollRef}>
                <div className="calHours" title={TEXT.zoomHint}>
                    {Array.from({ length: 24 * 60 / labelStep }, (_, index) => index * labelStep).map((minute) => (
                        <span key={minute} style={{ top: minute / 60 * HOUR }} data-minor={minute % 60 ? "true" : undefined}>
                            {minute ? timeFormat.format(new Date(2000, 0, 1, 0, minute)) : ""}
                        </span>
                    ))}
                </div>
                <div
                    className="calColumns"
                    ref={columnsRef}
                    onPointerDown={pointerDown}
                    onPointerMove={pointerMove}
                    onPointerUp={pointerUp}
                    onPointerCancel={() => setDrag(null)}
                    onPointerLeave={() => setHover(null)}
                    data-dragging={drag?.kind ?? undefined}
                >
                    {days.map((day, index) => {
                        const dayEnd = addDays(day, 1);
                        const items = layoutDay(timed
                            .filter((occurrence) => occurrence.start < dayEnd && occurrence.end > day)
                            .map((occurrence) => ({
                                occurrence,
                                top: Math.max(0, minutesBetween(day, occurrence.start)),
                                bottom: Math.min(1440, minutesBetween(day, occurrence.end)),
                            })));
                        return (
                            <div key={dateKey(day)} className="calColumn">
                                {items.map(({ occurrence, top, bottom, column, columns }) => {
                                    // Room for one line only (depends on the zoom).
                                    const short = (bottom - top) / 60 * HOUR < 36;
                                    return (
                                        <div
                                            key={occurrence.key}
                                            data-key={occurrence.key}
                                            title={`${occurrence.event.title || TEXT.untitled} · ${timeRange(occurrence)}${occurrence.event.notes ? `\n${occurrence.event.notes}` : ""}`}
                                            className="calEvent"
                                            data-short={short}
                                            data-todo={todoOf(occurrence.event)}
                                            data-urgent={urgentOf(occurrence.event)}
                                            data-flash={flashId === occurrence.event.id || undefined}
                                            data-dragged={drag && drag.kind !== "create" && drag.occurrence.key === occurrence.key}
                                            style={{
                                                ...eventStyle(occurrence),
                                                top: top / 60 * HOUR,
                                                // Readable even for a quarter of an hour.
                                                height: Math.max(19, (bottom - top) / 60 * HOUR - 2),
                                                left: `calc(${column / columns * 100}% + 1px)`,
                                                width: `calc(${100 / columns}% - 3px)`,
                                            }}
                                        >
                                            <strong>{label(occurrence.event)}</strong>
                                            {short ? <small> {timeFormat.format(occurrence.start)}</small> : <small>{timeRange(occurrence)}</small>}
                                            {!short && occurrence.event.location && <small className="calEventLocation">{occurrence.event.location}</small>}
                                            {!short && occurrence.event.notes && <span className="calEventNotes">{occurrence.event.notes}</span>}
                                            <ToWork event={occurrence.event} />
                                            <span className="calResize" data-resize="true" aria-hidden="true" />
                                        </div>
                                    );
                                })}
                                {drag?.kind === "create" && drag.current !== drag.anchor && (() => {
                                    // The part of the new appointment in this day (it may go on in the next one).
                                    const from = Math.min(drag.anchor, drag.current);
                                    const to = Math.max(drag.anchor, drag.current);
                                    const top = Math.max(from, index * 1440);
                                    const bottom = Math.min(to, (index + 1) * 1440);
                                    if (bottom <= top) return null;
                                    return (
                                        <div
                                            className="calEvent calGhost"
                                            style={{ top: (top - index * 1440) / 60 * HOUR, height: (bottom - top) / 60 * HOUR, left: 1, width: "calc(100% - 3px)" }}
                                        >
                                            {top === from && <small>{timeFormat.format(dateAt(from))} – {timeFormat.format(dateAt(to))}</small>}
                                        </div>
                                    );
                                })()}
                                {!drag && hover?.day === index && (() => {
                                    const top = Math.max(0, minutesBetween(day, hover.start));
                                    const bottom = Math.min(1440, minutesBetween(day, hover.end));
                                    return (
                                        <div
                                            className="calEvent calHoverGhost"
                                            data-short={bottom - top < 45}
                                            style={{ top: top / 60 * HOUR, height: Math.max(19, (bottom - top) / 60 * HOUR - 2), left: 1, width: "calc(100% - 3px)" }}
                                        >
                                            <small>{timeFormat.format(hover.start)} – {timeFormat.format(hover.end)}{hover.after ? ` · ${TEXT.after(hover.after)}` : ""}</small>
                                        </div>
                                    );
                                })()}
                                {sameDay(day, now) && (
                                    <div className="calNow" style={{ top: (now.getHours() * 60 + now.getMinutes()) / 60 * HOUR }} />
                                )}
                            </div>
                        );
                    })}
                </div>
            </div>
        </div>
    );
}

function EventEditor({ initial, isNew, follows, previous, onOpenWork, onCancel, onSave, onDelete }: {
    initial: CalendarEvent;
    onOpenWork?: (todoId?: string) => void;
    isNew: boolean;
    follows: { title: string; now: boolean } | null;
    previous: CalendarEvent[];
    onCancel: () => void;
    onSave: (event: CalendarEvent) => void;
    onDelete: () => void;
}) {
    const [event, setEvent] = useState(initial);
    // Earlier titles to pick from, most recent first; picking one brings its calendar and place along.
    const known = useMemo(() => {
        const byTitle = new Map<string, CalendarEvent>();
        for (const candidate of [...previous].sort((a, b) => b.start.localeCompare(a.start))) {
            const key = candidate.title.trim();
            if (key && !byTitle.has(key.toLowerCase())) byTitle.set(key.toLowerCase(), candidate);
        }
        return byTitle;
    }, [previous]);
    const changeTitle = (title: string) => {
        const match = isNew ? known.get(title.trim().toLowerCase()) : undefined;
        setEvent(match
            ? { ...event, title, calendar: match.calendar, location: event.location || match.location }
            : { ...event, title });
    };
    const [startDate, startTime = "09:00"] = event.start.split("T");
    const [endDate, endTime = "10:00"] = event.end.split("T");

    const nextDay = (date: string) => dateKey(addDays(parseLocal(date), 1));
    /** The end time on the start's day, or on the day after when it isn't later than the start (23:30 – 00:30). */
    const endAfter = (start: string, time: string) => {
        const [day, startClock] = start.split("T");
        return `${time > startClock ? day : nextDay(day)}T${time}`;
    };
    /** Ends on the day after the start, at an earlier time: runs over midnight. */
    const overnight = (start: string, end: string) => !event.allDay && end.split("T")[0] === nextDay(start.split("T")[0]) && end.split("T")[1] <= start.split("T")[1];

    /**
     * A new start time leaves the end alone (only if the end would come first does it move to the next day).
     * A new start date takes the end along to the new day.
     */
    const changeStart = (date: string, time: string) => {
        const start = `${date}T${time}`;
        let end = event.end;
        if (date !== startDate) {
            const days = Math.round((parseLocal(date).getTime() - parseLocal(startDate).getTime()) / DAY);
            end = toLocal(addDays(parseLocal(event.end), days));
        }
        if (!event.allDay && parseLocal(end) <= parseLocal(start)) end = endAfter(start, end.split("T")[1]);
        setEvent({ ...event, start, end });
    };

    /** An end time earlier than the start means the next day; an overnight end set later again comes back to the start day. */
    const changeEndTime = (time: string) => {
        const onStartDay = endDate === startDate;
        const end = onStartDay || overnight(event.start, event.end) ? endAfter(event.start, time) : `${endDate}T${time}`;
        setEvent({ ...event, end });
    };

    const toggleAllDay = (allDay: boolean) => {
        if (allDay) {
            // The all-day end is the last day; a timed end at midnight belongs to the day before.
            const last = new Date(parseLocal(event.end).getTime() - 60_000);
            const end = last < parseLocal(event.start) ? event.start : toLocal(last);
            setEvent({ ...event, allDay, end: `${end.split("T")[0]}T${endTime}` });
        } else {
            const start = parseLocal(event.start);
            const end = parseLocal(event.end);
            setEvent({ ...event, allDay, end: end <= start ? toLocal(new Date(start.getTime() + 3_600_000)) : event.end });
        }
    };

    const save = () => {
        let { start, end } = event;
        if (event.allDay) {
            if (end.split("T")[0] < start.split("T")[0]) end = start;
        } else if (parseLocal(end) <= parseLocal(start)) {
            // 23:30 to 00:30 on the same date: over midnight.
            const overMidnight = endAfter(start, end.split("T")[1]);
            end = parseLocal(overMidnight) > parseLocal(start) ? overMidnight : addMinutes(start, 60);
        }
        onSave({
            ...event,
            title: event.title.trim(),
            start,
            end,
            location: event.location?.trim() || undefined,
            notes: event.notes?.trim() || undefined,
        });
    };

    return (
        <div className="calEditorBackdrop" onPointerDown={(pointer) => { if (pointer.target === pointer.currentTarget) onCancel(); }}>
            <form
                className="calEditor"
                style={{ "--event-color": CALENDAR_COLOR[event.calendar] } as React.CSSProperties}
                onSubmit={(submit) => {
                    submit.preventDefault();
                    save();
                }}
            >
                <h3>{isNew ? TEXT.newEvent : TEXT.editEvent}</h3>
                <input
                    className="calEditorTitle"
                    autoFocus
                    placeholder={TEXT.title}
                    value={event.title}
                    list="calTitles"
                    onChange={(change) => changeTitle(change.target.value)}
                />
                <datalist id="calTitles">
                    {[...known.values()].slice(0, 60).map((candidate) => <option key={candidate.id} value={candidate.title.trim()} />)}
                </datalist>
                <textarea placeholder={TEXT.notes} rows={3} value={event.notes ?? ""} onChange={(change) => setEvent({ ...event, notes: change.target.value })} />
                {follows && isNew && <p className="calEditorHint">{TEXT.follows(follows.title, follows.now)}</p>}
                {TODO_PREFIX.test(event.title) && (
                    <p className="calEditorHint calTodoHint">
                        {TEXT.todoHint}
                        {!isNew && onOpenWork && (
                            <button type="button" className="calButton" onClick={() => onOpenWork(todoIdFor(initial.id))}>
                                <Briefcase size={14} aria-hidden="true" /> {TEXT.toWork}
                            </button>
                        )}
                    </p>
                )}
                <label className="calToggle">
                    <input type="checkbox" checked={event.allDay} onChange={(change) => toggleAllDay(change.target.checked)} />
                    {TEXT.allDay}
                </label>
                <div className="calEditorRow">
                    <span>{TEXT.starts}</span>
                    <input type="date" required value={startDate} onChange={(change) => change.target.value && changeStart(change.target.value, startTime)} />
                    {!event.allDay && <input type="time" required value={startTime} onChange={(change) => change.target.value && changeStart(startDate, change.target.value)} />}
                </div>
                <div className="calEditorRow">
                    <span>{TEXT.ends}</span>
                    <input type="date" required value={endDate} onChange={(change) => change.target.value && setEvent({ ...event, end: `${change.target.value}T${endTime}` })} />
                    {!event.allDay && <input type="time" required value={endTime} onChange={(change) => change.target.value && changeEndTime(change.target.value)} />}
                </div>
                {!event.allDay && endDate === nextDay(startDate) && <p className="calEditorHint calNextDay">{TEXT.nextDay}</p>}
                <div className="calEditorRow">
                    <span><RepeatIcon size={14} aria-hidden="true" /> {TEXT.repeat}</span>
                    <select value={event.repeat} onChange={(change) => setEvent({ ...event, repeat: change.target.value as Repeat })}>
                        {(Object.keys(TEXT.repeats) as Repeat[]).map((repeat) => <option key={repeat} value={repeat}>{TEXT.repeats[repeat]}</option>)}
                    </select>
                </div>
                <div className="calEditorRow">
                    <span>{TEXT.calendarLabel}</span>
                    <div className="calSwatches" role="radiogroup" aria-label={TEXT.calendarLabel}>
                        {CALENDARS.map((calendar) => (
                            <button
                                key={calendar.id}
                                type="button"
                                role="radio"
                                aria-checked={event.calendar === calendar.id}
                                title={TEXT.calendars[calendar.id]}
                                style={{ background: calendar.color }}
                                onClick={() => setEvent({ ...event, calendar: calendar.id })}
                            />
                        ))}
                        <small>{TEXT.calendars[event.calendar]}</small>
                    </div>
                </div>
                <label className="calEditorField">
                    <MapPin size={14} aria-hidden="true" />
                    <input placeholder={TEXT.location} value={event.location ?? ""} onChange={(change) => setEvent({ ...event, location: change.target.value })} />
                </label>
                {event.repeat !== "none" && !isNew && <p className="calEditorHint">{TEXT.series}</p>}
                <div className="calEditorActions">
                    {!isNew && (
                        <button type="button" className="calDanger" onClick={onDelete}>
                            <Trash2 size={15} aria-hidden="true" /> {TEXT.delete}
                        </button>
                    )}
                    {!isNew && onOpenWork && TODO_PREFIX.test(initial.title) && (
                        <button type="button" className="calButton calEditorToWork" onClick={() => onOpenWork(todoIdFor(initial.id))}>
                            <Briefcase size={14} aria-hidden="true" /> {TEXT.work}
                        </button>
                    )}
                    <span />
                    <button type="button" className="calButton" onClick={onCancel}>{TEXT.cancel}</button>
                    <button type="submit" className="calPrimary">{TEXT.save}</button>
                </div>
            </form>
        </div>
    );
}
