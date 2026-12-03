// A running tally of what Claude costs, kept in this browser. Every Claude answer
// reports its token counts (see api/_claude.ts); the prices below turn them into dollars.
// It is an estimate: Anthropic's own figures (the cost report) arrive hours later.

export type UsageEvent = {
    model?: string;
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    searches?: number;
};

type Tally = { input: number; output: number; cacheRead: number; cacheWrite: number; searches: number; requests: number; usd: number };
/** Per day (local date, YYYY-MM-DD), per model. */
type Log = Record<string, Record<string, Tally>>;

const LOG_KEY = "claudeUsageLog";
const BUDGET_KEY = "claudeMonthlyBudget";
const KEEP_DAYS = 70;
export const USAGE_UPDATED_EVENT = "claude-usage-updated";

/** Dollars per million tokens: input, output, cache read, cache write (5-minute cache). */
const PRICES: Record<string, [number, number, number, number]> = {
    "claude-opus-5-5": [4, 20, 0.2, 5],
    "claude-sonnet-5-5": [2, 10, 0.1, 2.5],
    "claude-opus-5": [5, 25, 0.5, 6.25],
    "claude-opus-4-8": [5, 25, 0.5, 6.25],
    "claude-sonnet-5": [2, 10, 0.2, 2.5],
};
const SEARCH_USD = 10 / 1000;

export function priceOf(model: string, usage: UsageEvent) {
    const [input, output, cacheRead, cacheWrite] = PRICES[model] ?? PRICES["claude-opus-5-5"];
    return ((usage.input ?? 0) * input + (usage.output ?? 0) * output
        + (usage.cacheRead ?? 0) * cacheRead + (usage.cacheWrite ?? 0) * cacheWrite) / 1_000_000
        + (usage.searches ?? 0) * SEARCH_USD;
}

export function localDate(time = Date.now()) {
    const date = new Date(time);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}-${String(date.getDate()).padStart(2, "0")}`;
}

export function loadUsageLog(): Log {
    try {
        return JSON.parse(localStorage.getItem(LOG_KEY) ?? "{}") as Log;
    } catch {
        return {};
    }
}

export function recordUsage(event: UsageEvent) {
    const model = event.model ?? "unknown";
    const log = loadUsageLog();
    const day = localDate();
    const tally = (log[day] ??= {})[model] ??= { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, searches: 0, requests: 0, usd: 0 };
    tally.input += event.input ?? 0;
    tally.output += event.output ?? 0;
    tally.cacheRead += event.cacheRead ?? 0;
    tally.cacheWrite += event.cacheWrite ?? 0;
    tally.searches += event.searches ?? 0;
    tally.requests += 1;
    tally.usd += priceOf(model, event);
    const oldest = localDate(Date.now() - KEEP_DAYS * 86_400_000);
    for (const key of Object.keys(log)) if (key < oldest) delete log[key];
    try {
        localStorage.setItem(LOG_KEY, JSON.stringify(log));
    } catch {
        // Storage full: this answer just isn't counted.
    }
    window.dispatchEvent(new Event(USAGE_UPDATED_EVENT));
}

export function dayTotal(log: Log, day: string) {
    return Object.values(log[day] ?? {}).reduce((sum, tally) => sum + tally.usd, 0);
}

export function loadBudget(): number | null {
    const value = Number(localStorage.getItem(BUDGET_KEY));
    return value > 0 ? value : null;
}

export function saveBudget(value: number | null) {
    if (value && value > 0) localStorage.setItem(BUDGET_KEY, String(value));
    else localStorage.removeItem(BUDGET_KEY);
}

export function formatUsd(value: number) {
    return value < 10 ? `$${value.toFixed(2)}` : `$${value.toFixed(value < 100 ? 1 : 0)}`;
}
