import { createHash, timingSafeEqual } from "node:crypto";
import Anthropic from "@anthropic-ai/sdk";
import type { VercelResponse } from "@vercel/node";

// What the Claude API has cost this month, from Anthropic's Usage and Cost Analytics API.
// It needs an Admin API key (ANTHROPIC_ADMIN_KEY). The site is public, so the report is
// only given out with the password set in USAGE_PASSWORD.

type DayCost = { date: string; usd: number };
export type UsageReport =
    | { configured: false; missing: string[] }
    | {
        configured: true;
        month: { start: string; days: DayCost[]; byModel: Record<string, number>; total: number };
        lastMonthTotal: number | null;
        /** Where complete data ends (it arrives with a delay of a few hours). */
        refreshedAt: string | null;
    };

let client: Anthropic | null = null;

export function samePassword(given: unknown, expected: string) {
    if (typeof given !== "string") return false;
    // Compare hashes, so the length of the password doesn't leak either.
    const hash = (value: string) => createHash("sha256").update(value).digest();
    return timingSafeEqual(hash(given), hash(expected));
}

function startOfMonth(date: Date, monthsBack = 0) {
    return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() - monthsBack, 1));
}

const dollars = (cents: string) => Number(cents) / 100;

export async function usageReport(body: { password?: unknown } | undefined, res: VercelResponse) {
    res.setHeader("Cache-Control", "no-store");
    const missing = ["ANTHROPIC_ADMIN_KEY", "USAGE_PASSWORD"].filter((name) => !process.env[name]);
    if (missing.length) return res.status(200).json({ configured: false, missing } satisfies UsageReport);
    if (!samePassword(body?.password, process.env.USAGE_PASSWORD!)) return res.status(401).json({ error: "Wrong password" });

    client ??= new Anthropic({ apiKey: process.env.ANTHROPIC_ADMIN_KEY });
    const now = new Date();
    const monthStart = startOfMonth(now);
    try {
        // Daily cost per model since the first of the month (today is still incomplete and left out).
        const days = new Map<string, number>();
        const byModel: Record<string, number> = {};
        let refreshedAt: string | null = null;
        if (now.getTime() - monthStart.getTime() >= 86_400_000) {
            const page = await client.beta.organization.analytics.cost.list({
                starting_at: monthStart.toISOString(),
                ending_at: now.toISOString(),
                time_bucket_width: "1d",
                group_by: ["model"],
                order_by: "time",
                order: "asc",
                limit: 1000,
            });
            // Iterating the first page fetches the following ones too.
            for await (const item of page) {
                const usd = dollars(item.cost.amount);
                const date = item.starting_at.slice(0, 10);
                days.set(date, (days.get(date) ?? 0) + usd);
                const model = item.group.model ?? "other";
                byModel[model] = (byModel[model] ?? 0) + usd;
            }
            refreshedAt = page.data_refreshed_at;
        }

        // Last month as one total, to compare the pace with.
        let lastMonthTotal: number | null = null;
        const lastStart = startOfMonth(now, 1);
        if (lastStart.getTime() >= Date.UTC(2026, 0, 1)) {
            lastMonthTotal = 0;
            for await (const item of client.beta.organization.analytics.cost.list({
                starting_at: lastStart.toISOString(),
                ending_at: monthStart.toISOString(),
                limit: 1000,
            })) {
                lastMonthTotal += dollars(item.cost.amount);
            }
        }

        const dayList = [...days].map(([date, usd]) => ({ date, usd }));
        const report: UsageReport = {
            configured: true,
            month: { start: monthStart.toISOString(), days: dayList, byModel, total: dayList.reduce((sum, day) => sum + day.usd, 0) },
            lastMonthTotal,
            refreshedAt,
        };
        return res.status(200).json(report);
    } catch (error) {
        if (error instanceof Anthropic.APIError) {
            console.error("Usage report failed", error.status, error.message.slice(0, 300));
            const reason = error.status === 401 || error.status === 403
                ? "Anthropic did not accept ANTHROPIC_ADMIN_KEY (it must be an Admin key, sk-ant-admin…)."
                : `Anthropic answered with an error (${error.status}).`;
            return res.status(502).json({ error: reason });
        }
        console.error("Usage report failed", error);
        return res.status(502).json({ error: "Could not reach Anthropic." });
    }
}
