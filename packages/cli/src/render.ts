import type { Outcome, Sheet } from "./client.ts";

const WIDTH = 60;

/** Draws the approval sheet as plain text. */
export function renderSheet(sheet: Sheet, color = false): string {
  const bold = (text: string) => (color ? `\x1b[1m${text}\x1b[0m` : text);
  const rule = "─".repeat(WIDTH);
  const row = (left: string, right: string) => `${left}${" ".repeat(Math.max(2, WIDTH - left.length - right.length))}${right}`;
  const out = [rule, bold(sheet.issuerName), sheet.domainConfirmed ? `${sheet.domain} · Domain confirmed` : "An ordinary web page. Nobody has signed it."];
  if (sheet.firstTime) out.push(`! First time with this business. It chose the name above itself: only ${sheet.domain} is confirmed.`);
  out.push("", bold(sheet.title));
  if (sheet.summary) out.push(sheet.summary);
  if (sheet.place) out.push(`At: ${sheet.place}`);
  if (sheet.matchCode) out.push(`The screen in front of you should show: ${bold(sheet.matchCode)}`);
  if (sheet.notice) out.push(`! ${sheet.notice}`);
  const label = (item: { label: string; custom?: boolean }) => (item.custom ? `Their question: "${item.label}"` : item.label);
  if (sheet.shares.length) out.push("", "Shares");
  for (const item of sheet.shares) out.push(`  ${label(item)}: ${item.value}`, `    ${item.reason}`);
  if (sheet.optional.length) out.push("", "Not shared unless you choose to");
  for (const item of sheet.optional) out.push(`  ${label(item)}: ${item.value ?? "(asked only if you share it)"}`, `    ${item.reason}`);
  if (sheet.notShared.length) out.push("", `NOT shared: ${sheet.notShared.join(", ")}`);
  if (sheet.lines.length) out.push("", ...sheet.lines.map((line) => row(`  ${line.label}`, line.amount)));
  if (sheet.price) {
    out.push("", bold(row(sheet.price.upTo ? "UP TO" : "Total", sheet.price.text)), `Paid with: ${sheet.price.paidWith}`);
  }
  if (sheet.free) out.push("", bold(row("Total", "No charge")));
  if (sheet.opensPage) {
    if (sheet.opensPage.why) out.push("", sheet.opensPage.why);
    out.push("", `Approving only opens ${sheet.opensPage.url}`, "It shares none of your details.");
  }
  if (sheet.placesOrder) out.push("Approving places this order and pays for it.");
  if (sheet.finishesOn) out.push(`You pay on ${sheet.finishesOn}. Approving here doesn't charge you.`);
  out.push(rule);
  return out.join("\n");
}

export function renderOutcome(outcome: Outcome): string {
  const titles = { done: "Done", failed: "Didn't work", cancelled: "Cancelled", handed_off: "Continue on the web", unknown: "Not sure it worked" };
  const out = [titles[outcome.status], outcome.message];
  for (const { label, value } of outcome.details ?? []) out.push(`  ${label}: ${value}`);
  if (outcome.reference) out.push(`  Reference: ${outcome.reference}`);
  if (outcome.url) out.push(`  ${outcome.url}`);
  return out.join("\n");
}
