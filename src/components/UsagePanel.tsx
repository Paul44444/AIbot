import { useCallback, useEffect, useMemo, useState } from "react";
import { Gauge, RefreshCw, X } from "lucide-react";
import {
    USAGE_UPDATED_EVENT,
    dayTotal,
    formatUsd,
    loadBudget,
    loadUsageLog,
    localDate,
    saveBudget,
} from "../utils/claudeUsage";
import "./UsagePanel.css";

// What Claude costs: a live tally of this browser's answers (estimate, instant) and
// Anthropic's official cost report for the month (exact, a few hours behind).

type Report =
    | { configured: false; missing: string[] }
    | {
        configured: true;
        month: { start: string; days: { date: string; usd: number }[]; byModel: Record<string, number>; total: number };
        lastMonthTotal: number | null;
        refreshedAt: string | null;
    };

const PASSWORD_KEY = "usageReportPassword";
const MODEL_NAMES: Record<string, string> = { "claude-opus-5-5": "Opus 5.5", "claude-sonnet-5-5": "Sonnet 5.5" };
const modelName = (id: string) => MODEL_NAMES[id] ?? id.replace(/^claude-/, "");

/** The live tally, kept current as answers come in. */
export function useUsageLog() {
    const [log, setLog] = useState(loadUsageLog);
    useEffect(() => {
        const refresh = () => setLog(loadUsageLog());
        window.addEventListener(USAGE_UPDATED_EVENT, refresh);
        window.addEventListener("storage", refresh);
        return () => {
            window.removeEventListener(USAGE_UPDATED_EVENT, refresh);
            window.removeEventListener("storage", refresh);
        };
    }, []);
    return log;
}

export function UsageButton({ open, onToggle }: { open: boolean; onToggle: () => void }) {
    const log = useUsageLog();
    const today = dayTotal(log, localDate());
    return (
        <button type="button" className="usageButton" onClick={onToggle} aria-expanded={open}
            aria-label={`Claude usage, today about ${formatUsd(today)}`} data-tooltip="Claude usage">
            <Gauge size={18} aria-hidden="true" />
            <span className="usageButtonAmount">{formatUsd(today)}</span>
        </button>
    );
}

function Bars({ days, max }: { days: { label: string; usd: number; live?: boolean }[]; max: number }) {
    return (
        <div className="usageBars" role="img" aria-label="Cost per day">
            {days.map((day) => (
                <div key={day.label} className={`usageBar${day.live ? " isLive" : ""}`} title={`${day.label}: ${formatUsd(day.usd)}${day.live ? " (live estimate)" : ""}`}>
                    <span style={{ height: `${max > 0 ? Math.max(2, (day.usd / max) * 100) : 2}%` }} />
                </div>
            ))}
        </div>
    );
}

export default function UsagePanel({ onClose }: { onClose: () => void }) {
    const log = useUsageLog();
    const [report, setReport] = useState<Report | null>(null);
    const [reportError, setReportError] = useState<string | null>(null);
    const [loading, setLoading] = useState(false);
    const [askPassword, setAskPassword] = useState(false);
    const [password, setPassword] = useState(() => localStorage.getItem(PASSWORD_KEY) ?? "");
    const [passwordInput, setPasswordInput] = useState("");
    const [budget, setBudget] = useState(loadBudget);
    const [budgetInput, setBudgetInput] = useState(() => (loadBudget() ?? "").toString());

    const fetchReport = useCallback(async (secret: string) => {
        setLoading(true);
        setReportError(null);
        try {
            const response = await fetch("/api/brain", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ task: "usage", password: secret }),
            });
            const data = await response.json().catch(() => ({})) as Report & { error?: string };
            if (response.status === 401) {
                // Set up, but this browser doesn't have the password yet (or a wrong one).
                localStorage.removeItem(PASSWORD_KEY);
                setAskPassword(true);
                if (secret) setReportError("Wrong password.");
                return;
            }
            setAskPassword(false);
            if (!response.ok) {
                setReportError(data.error ?? `The cost report failed (${response.status}).`);
                return;
            }
            setReport(data);
        } catch {
            setReportError("Could not load the cost report.");
        } finally {
            setLoading(false);
        }
    }, []);

    // First ask without a password: that tells whether the report is set up at all.
    // eslint-disable-next-line react-hooks/exhaustive-deps -- only on opening; a new password fetches itself
    useEffect(() => { void fetchReport(password); }, [fetchReport]);

    useEffect(() => {
        const onKey = (event: KeyboardEvent) => { if (event.key === "Escape") onClose(); };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [onClose]);

    const today = localDate();
    const todayModels = Object.entries(log[today] ?? {});
    const todayUsd = dayTotal(log, today);
    const todayRequests = todayModels.reduce((sum, [, tally]) => sum + tally.requests, 0);
    const todayTokens = todayModels.reduce((sum, [, tally]) => sum + tally.input + tally.output + tally.cacheRead + tally.cacheWrite, 0);

    const live14 = useMemo(() => Array.from({ length: 14 }, (_, index) => {
        const day = localDate(Date.now() - (13 - index) * 86_400_000);
        return { label: day, usd: dayTotal(log, day), live: true };
    }), [log]);

    const official = report?.configured ? report : null;
    const now = new Date();
    const daysInMonth = new Date(now.getFullYear(), now.getMonth() + 1, 0).getDate();
    const dayOfMonth = now.getDate();
    // Official figures cover full days up to yesterday; today comes from the live tally.
    const monthSoFar = official ? official.month.total + todayUsd : null;
    const fullDays = Math.max(1, dayOfMonth - 1);
    const perDay = official ? (dayOfMonth > 1 ? official.month.total / fullDays : todayUsd) : null;
    const projected = official && perDay !== null ? official.month.total + perDay * (daysInMonth - fullDays) : null;
    const remaining = budget && monthSoFar !== null ? budget - monthSoFar : null;
    const runsOut = remaining !== null && perDay && perDay > 0 && remaining > 0
        ? new Date(Date.now() + (remaining / perDay) * 86_400_000)
        : null;

    const officialDays = official
        ? [...official.month.days.map((day) => ({ label: day.date, usd: day.usd })), { label: `${today} (today)`, usd: todayUsd, live: true }]
        : [];

    const submitPassword = (event: React.FormEvent) => {
        event.preventDefault();
        const value = passwordInput.trim();
        if (!value) return;
        localStorage.setItem(PASSWORD_KEY, value);
        setPassword(value);
        setPasswordInput("");
        void fetchReport(value);
    };

    const submitBudget = (event: React.FormEvent) => {
        event.preventDefault();
        const value = Number(budgetInput.replace(",", "."));
        const next = value > 0 ? value : null;
        saveBudget(next);
        setBudget(next);
    };

    return (
        <aside className="usagePanel" aria-label="Claude usage">
            <header className="usageHead">
                <h2><Gauge size={18} aria-hidden="true" /> Claude usage</h2>
                <button type="button" className="usageIcon" onClick={onClose} aria-label="Close"><X size={18} /></button>
            </header>

            <section className="usageSection">
                <h3>Today <small>live estimate from this browser</small></h3>
                <p className="usageBig">{formatUsd(todayUsd)}</p>
                <p className="usageMeta">
                    {todayRequests} {todayRequests === 1 ? "answer" : "answers"} · {(todayTokens / 1000).toFixed(todayTokens < 10_000 ? 1 : 0)}k tokens
                </p>
                {todayModels.length > 0 && (
                    <ul className="usageModels">
                        {todayModels.map(([model, tally]) => (
                            <li key={model}><span>{modelName(model)}</span><span>{formatUsd(tally.usd)}</span></li>
                        ))}
                    </ul>
                )}
                {!official && <Bars days={live14} max={Math.max(...live14.map((day) => day.usd))} />}
            </section>

            <section className="usageSection">
                <h3>This month <small>Anthropic's cost report</small></h3>
                {report && !report.configured && (
                    <div className="usageSetup">
                        <p>Not set up yet. Two settings in Vercel (Project → Settings → Environment Variables, Production):</p>
                        <ol>
                            <li><code>ANTHROPIC_ADMIN_KEY</code>: an Admin key from the Claude Console (Settings → Admin keys, starts with <code>sk-ant-admin</code>).</li>
                            <li><code>USAGE_PASSWORD</code>: a password of your choice; this panel asks for it once.</li>
                        </ol>
                        <p>Then redeploy. Missing now: {report.missing.join(", ")}.</p>
                    </div>
                )}
                {askPassword && (
                    <form className="usageForm" onSubmit={submitPassword}>
                        <input type="password" placeholder="Usage password" value={passwordInput}
                            onChange={(event) => setPasswordInput(event.target.value)} aria-label="Usage password" />
                        <button type="submit">Show</button>
                    </form>
                )}
                {reportError && <p className="usageError">{reportError}</p>}
                {loading && !official && <p className="usageMeta">Loading…</p>}
                {official && (
                    <>
                        <p className="usageBig">{formatUsd(monthSoFar!)}</p>
                        <p className="usageMeta">
                            so far, of which today ≈ {formatUsd(todayUsd)} · ≈ {formatUsd(perDay!)} per day
                        </p>
                        <dl className="usageFacts">
                            <div><dt>At this pace, by month end</dt><dd>{formatUsd(projected!)}</dd></div>
                            {official.lastMonthTotal !== null && <div><dt>Last month</dt><dd>{formatUsd(official.lastMonthTotal)}</dd></div>}
                        </dl>
                        <Bars days={officialDays} max={Math.max(...officialDays.map((day) => day.usd))} />
                        {Object.keys(official.month.byModel).length > 0 && (
                            <ul className="usageModels">
                                {Object.entries(official.month.byModel).sort((a, b) => b[1] - a[1]).map(([model, usd]) => (
                                    <li key={model}><span>{modelName(model)}</span><span>{formatUsd(usd)}</span></li>
                                ))}
                            </ul>
                        )}
                        <p className="usageNote">
                            Anthropic's figures arrive a few hours late{official.refreshedAt ? ` (complete up to ${new Date(official.refreshedAt).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" })})` : ""}; today comes from the live tally.
                            <button type="button" className="usageIcon" onClick={() => void fetchReport(password)} aria-label="Reload" title="Reload"><RefreshCw size={14} /></button>
                        </p>
                    </>
                )}
            </section>

            <section className="usageSection">
                <h3>Budget <small>per month, set by you</small></h3>
                <form className="usageForm" onSubmit={submitBudget}>
                    <span>$</span>
                    <input inputMode="decimal" placeholder="e.g. 50" value={budgetInput}
                        onChange={(event) => setBudgetInput(event.target.value)} aria-label="Monthly budget in dollars" />
                    <button type="submit">Save</button>
                </form>
                {budget && remaining !== null && (
                    <>
                        <div className="usageMeter" role="meter" aria-valuemin={0} aria-valuemax={budget} aria-valuenow={monthSoFar!}>
                            <span className={remaining < 0 ? "isOver" : remaining < budget * 0.2 ? "isLow" : ""}
                                style={{ width: `${Math.min(100, (monthSoFar! / budget) * 100)}%` }} />
                        </div>
                        <p className="usageMeta">
                            {remaining >= 0 ? `${formatUsd(remaining)} left of ${formatUsd(budget)}` : `${formatUsd(-remaining)} over the budget`}
                            {runsOut && runsOut.getMonth() === now.getMonth() && ` · at this pace used up around ${runsOut.toLocaleDateString(undefined, { day: "numeric", month: "short" })}`}
                            {runsOut && runsOut.getMonth() !== now.getMonth() && " · lasts the month at this pace"}
                        </p>
                    </>
                )}
                {budget && remaining === null && <p className="usageMeta">Shown once the cost report is set up.</p>}
            </section>
        </aside>
    );
}
