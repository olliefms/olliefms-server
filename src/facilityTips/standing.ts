import { TIP_TOPICS, type TipAnswer, type TipTopic, type TipVerdict } from "../db/schema/index.js";

// How far a tip can be trusted, worked out from what people said of it since
// it was written (docs/design/stop-tips.md). Pure: no database, no clock.

export type TipStatus = "current" | "disputed" | "outdated";
export type TipDoubt = "reported" | "conflicting" | "moved";

export type Opinion = { person: string; verdict: TipVerdict; at: Date };
export type Judged = {
  id: string;
  topic: TipTopic;
  answer: TipAnswer | null;
  // Who left it: a driver, else an account.
  author: string;
  basisAt: Date;
  checkedAt: Date | null;
  hiddenAt: Date | null;
  // Oldest first; a person's last one counts.
  opinions: Opinion[];
};
export type Standing = {
  status: TipStatus;
  doubts: TipDoubt[];
  // People other than the author who vouch for it now.
  confirmations: number;
  // People who say it is out of date now, the author too.
  reports: number;
  lastConfirmedAt: Date;
};

// How many people it takes to call a tip out of date, or to settle that it is not.
const ENOUGH = 2;

type Alone = Standing & { reported: "no" | "disputed" | "outdated" };

function alone(tip: Judged): Alone {
  const last = new Map<string, Opinion>();
  for (const o of tip.opinions) if (o.at >= tip.basisAt) last.set(o.person, o);
  const said = (verdict: TipVerdict) => [...last.values()].filter((o) => o.verdict === verdict);
  const confirms = said("confirm");
  const reports = said("outdated");
  const latest = (list: Opinion[], or: Date) => list.reduce((at, o) => (o.at > at ? o.at : at), or);
  const lastConfirmedAt = latest(confirms, tip.basisAt);
  const base = {
    confirmations: confirms.filter((o) => o.person !== tip.author).length,
    reports: reports.length,
    lastConfirmedAt,
  };
  const judge = (reported: Alone["reported"]): Alone => ({
    ...base,
    reported,
    status: reported === "no" ? "current" : reported,
    doubts: reported === "no" ? [] : ["reported"],
  });
  if (!reports.length) return judge("no");
  // Settled once as many others as it takes confirmed it after the last report.
  const lastReport = latest(reports, tip.basisAt);
  const since = confirms.filter((o) => o.person !== tip.author && o.at > lastReport).length;
  if (since >= Math.min(reports.length, ENOUGH)) return judge("no");
  // A warning is never taken back by drivers alone: that is for the office.
  if (tip.topic === "hazard") return judge("disputed");
  // The author takes back only what nobody else stands behind.
  const withdrawn =
    base.confirmations === 0 && !tip.checkedAt && reports.some((o) => o.person === tip.author);
  const unanswered = reports.filter((o) => o.at >= lastConfirmedAt).length;
  return judge(withdrawn || unanswered >= ENOUGH ? "outdated" : "disputed");
}

// The standing of every tip of one facility, by id. movedAt: when its address
// last changed.
export function standingsOf(tips: Judged[], movedAt: Date | null): Map<string, Standing> {
  const judged = new Map(tips.map((t) => [t.id, alone(t)]));
  const out = new Map<string, Standing>();
  for (const tip of tips) {
    const own = judged.get(tip.id) as Alone;
    const doubts = [...own.doubts];
    const conflicting =
      tip.answer !== null &&
      TIP_TOPICS[tip.topic].exclusive &&
      tips.some((other) => {
        const theirs = judged.get(other.id) as Alone;
        return (
          other.topic === tip.topic &&
          other.answer !== null &&
          other.answer !== tip.answer &&
          other.hiddenAt === null &&
          theirs.reported !== "outdated" &&
          // The office looked at this one after anyone last vouched for the other.
          !(tip.checkedAt && tip.checkedAt > theirs.lastConfirmedAt)
        );
      });
    if (conflicting) doubts.push("conflicting");
    if (movedAt && movedAt > own.lastConfirmedAt) doubts.push("moved");
    out.set(tip.id, {
      status: own.status === "current" && doubts.length ? "disputed" : own.status,
      doubts,
      confirmations: own.confirmations,
      reports: own.reports,
      lastConfirmedAt: own.lastConfirmedAt,
    });
  }
  return out;
}
