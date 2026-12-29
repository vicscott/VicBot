import { professionalPluginInstalled } from './install';
import { formatClock, parseClock } from './conference';

/**
 * The schedule arithmetic behind a Talk attachment hint.
 *
 * Whether the person is asking to read a conference timetable is a semantic decision made by
 * `src/answer/talk-semantic.ts#decideTalkRequestSemantics`; this function only receives that
 * verified decision. It then applies fixed protocol: one supplied timetable, at least two sessions,
 * explicit walk times between named rooms, and a same-day cutoff. No keyword, no synonym and no
 * model call here: a wrong boolean produces no advice rather than a guessed schedule.
 */
export function attachmentAdvice(
  excerpts: readonly { mime: string; excerpt: string }[],
  conferenceSchedule: boolean,
): string {
  if (!conferenceSchedule || !professionalPluginInstalled('conference')) return '';
  const images = excerpts.filter((x) => x.mime.startsWith('image/'));
  if (images.length !== 1) return '';
  const text = images[0]!.excerpt.normalize('NFKC');
  const sessions = [...text.matchAll(/^\s*([01]?\d:[0-5]\d|2[0-3]:[0-5]\d)\s*[-–—~至]\s*([01]?\d:[0-5]\d|2[0-3]:[0-5]\d)\s+([A-Z])(?:会场|厅)?\s+/gmu)];
  if (sessions.length < 2 || sessions.length > 32) return '';
  const notes = new Set<string>();
  for (const [, from, to, minutes] of text.matchAll(/(?:walk(?:ing)? time\s+)?([A-Z])(?:会场|厅)?\s*(?:to|→|到|至)\s*([A-Z])(?:会场|厅)?\s*:?\s*(?:步行)?\s*(\d{1,2})\s*(?:min(?:ute)?s?|分钟)/giu)) {
    if (!Number(minutes)) continue;
    for (const [, start, end, room] of sessions) {
      if (room !== to) continue;
      const arrival = parseClock(start!);
      const depart = arrival - Number(minutes);
      if (depart < 0 || parseClock(end!) <= arrival) continue;
      if (sessions.some(([, a, b, r]) => r === from && parseClock(a!) < depart && parseClock(b!) > depart)) {
        notes.add(`For ${room} at ${start}, leave ${from} by ${formatClock(depart)} (${minutes} min walk). Offer the earlier session until this cutoff as an optional partial visit if both are on the same day.`);
      }
    }
  }
  return [...notes].slice(0, 8).join('\n');
}
