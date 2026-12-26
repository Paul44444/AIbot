// The user's work plan: TODOs shown as boxes in the work panel, kept in this browser
// and in step with the user's other computers (see conversationSync), like the calendar.
// A calendar entry whose title starts with "TODO:" brings a TODO along by itself
// (id "cal-<event id>"); its title and date follow the calendar entry.

import { getEvents, saveEvent, subscribe as subscribeCalendar, type CalendarEvent } from "./calendar";

const TODOS_KEY = "workTodos";
const DELETED_KEY = "workTodosDeleted";

export type TodoStatus = "open" | "done" | "declined";

export type Todo = {
    id: string;
    title: string;
    notes?: string;
    status: TodoStatus;
    createdAt: number;
    /** Last change (ms). */
    updatedAt: number;
    /** The calendar entry it came from. */
    eventId?: string;
    /** That entry's start, "YYYY-MM-DDTHH:mm" local time. */
    due?: string;
    allDay?: boolean;
    /** Shown first and in red. */
    urgent?: boolean;
    /** A big project: a wider box. */
    big?: boolean;
    /** When it was marked done (ms); only while done. */
    doneAt?: number;
};

/** When a done TODO was finished; for ones done before this was recorded, their last change. */
export const doneTime = (todo: Todo) => todo.doneAt ?? todo.updatedAt;

export type TodoEntry = Todo | { id: string; deleted: true; updatedAt: number };

/** "TODO:" (any case, also with a full-width colon) at the start of a calendar title. */
export const TODO_PREFIX = /^\s*todo\s*[:：]\s*/i;
export const isTodoEvent = (event: CalendarEvent) => TODO_PREFIX.test(event.title);
export const todoIdFor = (eventId: string) => `cal-${eventId}`;

function load<T>(key: string, fallback: T): T {
    try {
        const raw = localStorage.getItem(key);
        return raw ? JSON.parse(raw) as T : fallback;
    } catch {
        return fallback;
    }
}

let todos = load<Todo[]>(TODOS_KEY, []);
let deleted = load<Record<string, number>>(DELETED_KEY, {});
let stored = true;
const listeners = new Set<() => void>();
const localListeners = new Set<() => void>();
const notify = () => { for (const listener of listeners) listener(); };

function refresh() {
    if (!stored) return;
    todos = load<Todo[]>(TODOS_KEY, []);
    deleted = load<Record<string, number>>(DELETED_KEY, {});
}

window.addEventListener("storage", (event) => {
    if (event.key !== TODOS_KEY && event.key !== DELETED_KEY && event.key !== null) return;
    refresh();
    notify();
});

function save(next: Todo[], local: boolean) {
    todos = next;
    try {
        localStorage.setItem(DELETED_KEY, JSON.stringify(deleted));
        localStorage.setItem(TODOS_KEY, JSON.stringify(todos));
        stored = true;
    } catch {
        stored = false;
    }
    notify();
    if (local) for (const listener of localListeners) listener();
}

const nextChange = (id: string) =>
    Math.max(Date.now(), (todos.find((todo) => todo.id === id)?.updatedAt ?? 0) + 1, (deleted[id] ?? 0) + 1);

export const getTodos = () => todos;

export function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => listeners.delete(listener);
}

/** Called after each change made here (not for changes that came from another computer). */
export function onLocalTodosChange(listener: () => void) {
    localListeners.add(listener);
    return () => localListeners.delete(listener);
}

export const newTodoId = () => crypto.randomUUID?.() ?? `${Date.now()}-${Math.random().toString(36).slice(2)}`;

export function addTodo(title: string) {
    refresh();
    const now = Date.now();
    const todo: Todo = { id: newTodoId(), title: title.trim(), status: "open", createdAt: now, updatedAt: now };
    save([...todos, todo], true);
    return todo;
}

export function updateTodo(id: string, change: Partial<Pick<Todo, "title" | "notes" | "status" | "urgent" | "big">>) {
    refresh();
    const current = todos.find((todo) => todo.id === id);
    if (!current) return;
    const next: Todo = { ...current, ...change, updatedAt: nextChange(id) };
    if (change.status !== undefined) {
        if (change.status !== "done") delete next.doneAt;
        else if (current.status !== "done") next.doneAt = Date.now();
    }
    save(todos.map((todo) => todo.id === id ? next : todo), true);
    // A new title goes to the calendar entry too, which keeps its "TODO:".
    if (change.title !== undefined && current.eventId) {
        const event = getEvents().find((candidate) => candidate.id === current.eventId);
        const prefix = event?.title.match(TODO_PREFIX)?.[0];
        if (event && prefix && event.title.slice(prefix.length).trim() !== next.title) saveEvent({ ...event, title: `${prefix}${next.title}` });
    }
}

export function deleteTodo(id: string) {
    refresh();
    deleted = { ...deleted, [id]: nextChange(id) };
    save(todos.filter((todo) => todo.id !== id), true);
}

/**
 * Every calendar entry starting with "TODO:" has its TODO, with the entry's title and date.
 * A TODO deleted here stays deleted until its calendar entry is changed again.
 * A TODO is never removed because its entry is missing: that entry may simply not have arrived yet.
 */
function linkCalendarTodos() {
    refresh();
    let next = todos;
    let changed = false;
    for (const event of getEvents()) {
        if (!isTodoEvent(event)) continue;
        const id = todoIdFor(event.id);
        const title = event.title.replace(TODO_PREFIX, "").trim();
        const existing = next.find((todo) => todo.id === id);
        if (!existing) {
            if ((deleted[id] ?? -1) >= (event.updatedAt ?? 0)) continue;
            const now = Date.now();
            const { [id]: _restored, ...rest } = deleted;
            deleted = rest;
            next = [...next, { id, title, status: "open", createdAt: event.updatedAt ?? now, updatedAt: nextChange(id), eventId: event.id, due: event.start, allDay: event.allDay }];
            changed = true;
        } else if (existing.title !== title || existing.due !== event.start || Boolean(existing.allDay) !== event.allDay) {
            next = next.map((todo) => todo.id === id ? { ...todo, title, due: event.start, allDay: event.allDay, updatedAt: nextChange(id) } : todo);
            changed = true;
        }
    }
    if (changed) save(next, true);
}

linkCalendarTodos();
subscribeCalendar(linkCalendarTodos);

/** Everything here that the server doesn't have yet, or has an older version of. */
export function todoChanges(remote: TodoEntry[]): TodoEntry[] {
    refresh();
    const there = new Map(remote.map((entry) => [entry.id, entry.updatedAt ?? 0]));
    const here: TodoEntry[] = [
        ...todos,
        ...Object.entries(deleted).map(([id, updatedAt]) => ({ id, deleted: true as const, updatedAt })),
    ];
    return here.filter((entry) => !there.has(entry.id) || entry.updatedAt > there.get(entry.id)!);
}

/** Takes over what is newer on the server; per TODO, the last change wins. */
export function mergeTodos(remote: TodoEntry[]) {
    refresh();
    const merged = new Map(todos.map((todo) => [todo.id, todo]));
    const gone = { ...deleted };
    let changed = false;
    for (const entry of remote) {
        const at = entry.updatedAt ?? 0;
        const known = merged.get(entry.id);
        if ((known && known.updatedAt >= at) || (gone[entry.id] ?? -1) >= at) continue;
        changed = true;
        if ("deleted" in entry) {
            merged.delete(entry.id);
            gone[entry.id] = at;
        } else {
            merged.set(entry.id, entry);
            delete gone[entry.id];
        }
    }
    if (!changed) return;
    deleted = gone;
    save([...merged.values()], false);
}

/** What the characters know about the user's work plan, for their instructions. */
export function todoContext() {
    const open = todos.filter((todo) => todo.status === "open");
    const today = new Date().toDateString();
    const doneToday = todos.filter((todo) => todo.status === "done" && new Date(doneTime(todo)).toDateString() === today);
    const finished = doneToday.length
        ? `\nDone today (${doneToday.length}; you may acknowledge it warmly, once):\n${doneToday.slice(-15).map((todo) => `- ${todo.title || "(untitled)"}`).join("\n")}`
        : "";
    const list = open.slice(-25).map((todo) => `- ${todo.urgent ? "[URGENT] " : ""}${todo.big ? "[big project] " : ""}${todo.title || "(untitled)"}${todo.due ? ` (in the calendar: ${todo.due.replace("T", " ")})` : ""}`);
    return `[Work plan] Open TODOs in the user's work panel (the briefcase button at the top):\n${list.join("\n") || "(none)"}${finished}`;
}
