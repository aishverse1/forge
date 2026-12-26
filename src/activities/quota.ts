/**
 * Detects Claude Code usage-limit messages and works out when the limit resets,
 * so the workflow can sleep on a durable timer and then resume the same session.
 *
 * Shapes handled (the text is not a stable API, so this is best-effort):
 *   "You've hit your session limit · resets 3:45pm"
 *   "You've hit your weekly limit · resets Mon 12:00am"
 *   "Claude AI usage limit reached|1765432100"   (older CLI: epoch seconds)
 * Anything that looks like a limit but has no readable reset time waits FALLBACK_WAIT_MS.
 */

const HIT_RE = /(?:hit|reached) your ([\w ]+?) limit\b(?:\s*[·•|-]\s*resets\s+([^\n(]+))?/i;
const EPOCH_RE = /usage limit reached\|(\d{10})/i;
const WEEKDAYS = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];

export const FALLBACK_WAIT_MS = 30 * 60_000;
export const SAFETY_MARGIN_MS = 60_000;

export interface QuotaHit {
  limit: string;
  resetAt: Date;
  /** false when the reset time could not be read and the fallback wait was used */
  parsed: boolean;
  message: string;
}

export function detectQuotaHit(text: string, now = new Date()): QuotaHit | null {
  const epoch = EPOCH_RE.exec(text);
  if (epoch) {
    return {
      limit: 'usage',
      resetAt: new Date(Number(epoch[1]) * 1000 + SAFETY_MARGIN_MS),
      parsed: true,
      message: epoch[0],
    };
  }
  const m = HIT_RE.exec(text);
  if (!m) return null;
  const reset = m[2] ? parseResetTime(m[2], now) : null;
  return {
    limit: m[1]!.trim(),
    resetAt: reset ? new Date(reset.getTime() + SAFETY_MARGIN_MS) : new Date(now.getTime() + FALLBACK_WAIT_MS),
    parsed: reset !== null,
    message: m[0].trim(),
  };
}

/** "3:45pm", "12am", "15:00", "Mon 12:00am" -> the next such local time after `now`. */
export function parseResetTime(text: string, now: Date): Date | null {
  const m = /^(?:([a-z]{3})[a-z]*\.?\s+)?(\d{1,2})(?::(\d{2}))?\s*(am|pm)?/i.exec(text.trim());
  if (!m) return null;
  const [, day, h, min, ampm] = m;
  let hour = Number(h);
  const minute = min ? Number(min) : 0;
  if (minute > 59) return null;
  if (ampm) {
    if (hour < 1 || hour > 12) return null;
    hour = (hour % 12) + (ampm.toLowerCase() === 'pm' ? 12 : 0);
  } else if (hour > 23) {
    return null;
  }
  const target = new Date(now);
  target.setHours(hour, minute, 0, 0);
  if (day) {
    const wd = WEEKDAYS.indexOf(day.toLowerCase());
    if (wd === -1) return null;
    let delta = (wd - now.getDay() + 7) % 7;
    if (delta === 0 && target <= now) delta = 7;
    target.setDate(target.getDate() + delta);
  } else if (target <= now) {
    target.setDate(target.getDate() + 1);
  }
  return target;
}
