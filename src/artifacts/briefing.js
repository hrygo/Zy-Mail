import { assertContract } from "../contracts/index.js";

export function validateBriefing(briefing) {
  return assertContract("briefing-v2", briefing);
}

export function briefingCounts(briefing) {
  validateBriefing(briefing);
  return briefing.emails.reduce((counts, email) => {
    counts[email.level.toLowerCase()] += 1;
    counts.total += 1;
    return counts;
  }, { total: 0, p0: 0, p1: 0, p2: 0 });
}

export function briefingEmailMap(briefing) {
  validateBriefing(briefing);
  return new Map(briefing.emails.map((email) => [email.message_id, email]));
}
