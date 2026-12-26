import { describe, expect, it } from 'vitest';
import { detectQuotaHit, parseResetTime, FALLBACK_WAIT_MS, SAFETY_MARGIN_MS } from '../src/activities/quota.js';

const now = new Date(2026, 11, 18, 14, 0, 0); // Fri 18 Dec 2026, 2:00pm local

describe('detectQuotaHit', () => {
  it('ignores normal output', () => {
    expect(detectQuotaHit('Implemented the change.', now)).toBeNull();
  });
  it('parses a session limit with a same-day reset', () => {
    const hit = detectQuotaHit("You've hit your session limit · resets 3:45pm", now)!;
    expect(hit.limit).toBe('session');
    expect(hit.parsed).toBe(true);
    expect(hit.resetAt.getTime()).toBe(new Date(2026, 11, 18, 15, 45).getTime() + SAFETY_MARGIN_MS);
  });
  it('rolls a past time over to tomorrow', () => {
    const hit = detectQuotaHit("You've hit your session limit · resets 9am", now)!;
    expect(hit.resetAt.getDate()).toBe(19);
  });
  it('parses a weekly limit with a weekday', () => {
    const hit = detectQuotaHit("You've hit your weekly limit · resets Mon 12:00am", now)!;
    expect(hit.limit).toBe('weekly');
    expect(hit.resetAt.getDay()).toBe(1);
    expect(hit.resetAt.getDate()).toBe(21);
  });
  it('parses the older epoch format', () => {
    const hit = detectQuotaHit('Claude AI usage limit reached|1766100000', now)!;
    expect(hit.resetAt.getTime()).toBe(1766100000 * 1000 + SAFETY_MARGIN_MS);
  });
  it('falls back to a fixed wait when the reset time is unreadable', () => {
    const hit = detectQuotaHit("You've reached your Opus limit", now)!;
    expect(hit.parsed).toBe(false);
    expect(hit.resetAt.getTime()).toBe(now.getTime() + FALLBACK_WAIT_MS);
  });
});

describe('parseResetTime', () => {
  it('handles 24h and 12am/12pm', () => {
    expect(parseResetTime('15:30', now)!.getHours()).toBe(15);
    expect(parseResetTime('12am', now)!.getHours()).toBe(0);
    expect(parseResetTime('12pm', now)!.getDate()).toBe(19);
  });
  it('rejects nonsense', () => {
    expect(parseResetTime('13pm', now)).toBeNull();
    expect(parseResetTime('soon', now)).toBeNull();
    expect(parseResetTime('Xyz 3pm', now)).toBeNull();
  });
});
