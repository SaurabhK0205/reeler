import {
  getTimeInZone,
  zonedDateTimeToUtc,
  getTimeZoneAbbreviation,
  isValidTimeZone,
} from './timezone.ts';

export interface ParsedDuration {
  ms: number;
  seconds: number;
  label: string;
  targetDate: Date;
  formattedTarget: string;
}

const MONTH_MAP: Record<string, number> = {
  jan: 0,
  january: 0,
  feb: 1,
  february: 1,
  mar: 2,
  march: 2,
  apr: 3,
  april: 3,
  may: 4,
  jun: 5,
  june: 5,
  jul: 6,
  july: 6,
  aug: 7,
  august: 7,
  sep: 8,
  sept: 8,
  september: 8,
  oct: 9,
  october: 9,
  nov: 10,
  november: 10,
  dec: 11,
  december: 11,
};

const DAY_OF_WEEK_MAP: Record<string, number> = {
  sunday: 0,
  sun: 0,
  monday: 1,
  mon: 1,
  tuesday: 2,
  tue: 2,
  tues: 2,
  wednesday: 3,
  wed: 3,
  thursday: 4,
  thu: 4,
  thur: 4,
  thurs: 4,
  friday: 5,
  fri: 5,
  saturday: 6,
  sat: 6,
};

function getEffectiveTimeZone(explicitZone?: string): string {
  if (explicitZone && isValidTimeZone(explicitZone)) return explicitZone;
  if (process.env.APP_TIMEZONE && isValidTimeZone(process.env.APP_TIMEZONE))
    return process.env.APP_TIMEZONE;
  if (process.env.TZ && isValidTimeZone(process.env.TZ)) return process.env.TZ;
  return 'UTC';
}

export function formatTargetTime(target: Date, now: Date = new Date(), timeZone?: string): string {
  const safeZone = getEffectiveTimeZone(timeZone);
  const nowParts = getTimeInZone(now, safeZone);
  const targetParts = getTimeInZone(target, safeZone);

  const isSameDay =
    targetParts.year === nowParts.year &&
    targetParts.month === nowParts.month &&
    targetParts.day === nowParts.day;

  const nowDateInZone = new Date(Date.UTC(nowParts.year, nowParts.month, nowParts.day));
  const targetDateInZone = new Date(Date.UTC(targetParts.year, targetParts.month, targetParts.day));
  const dayDiff = Math.round(
    (targetDateInZone.getTime() - nowDateInZone.getTime()) / (1000 * 60 * 60 * 24),
  );
  const isTomorrow = dayDiff === 1;

  const tzAbbr = getTimeZoneAbbreviation(target, safeZone);
  const tzSuffix = tzAbbr ? ` ${tzAbbr}` : '';

  const timeStr = target.toLocaleTimeString('en-US', {
    hour: 'numeric',
    minute: '2-digit',
    hour12: true,
    timeZone: safeZone,
  });

  if (isSameDay) {
    const diffSec = Math.round((target.getTime() - now.getTime()) / 1000);
    if (diffSec < 60) {
      const secTimeStr = target.toLocaleTimeString('en-US', {
        hour: 'numeric',
        minute: '2-digit',
        second: '2-digit',
        hour12: true,
        timeZone: safeZone,
      });
      return `today at ${secTimeStr}${tzSuffix}`;
    }
    return `today at ${timeStr}${tzSuffix}`;
  }

  if (isTomorrow) {
    return `tomorrow at ${timeStr}${tzSuffix}`;
  }

  const monthName = target.toLocaleDateString('en-US', { month: 'short', timeZone: safeZone });
  const dayNum = targetParts.day;

  if (dayDiff <= 7 && dayDiff > 0) {
    const weekday = target.toLocaleDateString('en-US', { weekday: 'short', timeZone: safeZone });
    return `${weekday}, ${monthName} ${dayNum} at ${timeStr}${tzSuffix}`;
  }

  const yearStr = targetParts.year !== nowParts.year ? ` ${targetParts.year}` : '';
  return `${monthName} ${dayNum}${yearStr} at ${timeStr}${tzSuffix}`;
}

function parseTimePart(text: string): { hour: number; minute: number } | null {
  if (/\bnoon\b/i.test(text)) return { hour: 12, minute: 0 };
  if (/\bmidnight\b/i.test(text)) return { hour: 0, minute: 0 };

  // Matches e.g. "5pm", "5:30pm", "5:30 pm", "17:00", "5 am", "at 5".
  // Avoids matching decimal numbers (e.g. "23.9999999") or duration quantities (e.g. "5 hours").
  const m = text.match(/(?:^|\s|at\s+)(\d{1,2})(?::(\d{2}))?\s*(am|pm)?(?=\s|$|[.,!?])/i);
  if (!m) return null;
  // Require either :mm, am/pm, or explicit "at <hour>" so bare numbers from durations don't match as hours.
  if (!m[2] && !m[3] && !/\bat\s+\d{1,2}\b/i.test(m[0])) return null;
  if (/\d\.\d/.test(text.slice(m.index ?? 0, (m.index ?? 0) + m[0].length + 2))) return null;

  let hour = parseInt(m[1], 10);
  const minute = m[2] ? parseInt(m[2], 10) : 0;
  const meridiem = m[3] ? m[3].toLowerCase() : null;

  if (meridiem === 'pm' && hour < 12) hour += 12;
  if (meridiem === 'am' && hour === 12) hour = 0;
  if (hour > 23 || minute > 59) return null;

  return { hour, minute };
}

function getDaysInMonth(year: number, month0: number): number {
  return new Date(Date.UTC(year, month0 + 1, 0)).getUTCDate();
}

function isValidCalendarDay(year: number, month0: number, day: number): boolean {
  if (!Number.isInteger(year) || !Number.isInteger(month0) || !Number.isInteger(day)) return false;
  if (month0 < 0 || month0 > 11 || day < 1) return false;
  return day <= getDaysInMonth(year, month0);
}

/**
 * Adds integer calendar months in wall-clock components, clamping end-of-month
 * deterministically (e.g. Jan 31 + 1 month -> Feb 28/29; Feb 29 + 1 year -> Feb 28).
 */
function addCalendarMonths(
  parts: { year: number; month: number; day: number; hour: number; minute: number; second: number },
  monthsToAdd: number,
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const totalMonths = parts.year * 12 + parts.month + monthsToAdd;
  const targetYear = Math.floor(totalMonths / 12);
  const targetMonth = ((totalMonths % 12) + 12) % 12;
  const maxDay = getDaysInMonth(targetYear, targetMonth);
  return {
    year: targetYear,
    month: targetMonth,
    day: Math.min(parts.day, maxDay),
    hour: parts.hour,
    minute: parts.minute,
    second: parts.second,
  };
}

/**
 * Detects ambiguous DD/MM vs MM/DD numeric dates (e.g. "12/01/2027" where both numbers are 1..12
 * and distinct). Explicit ISO YYYY-MM-DD and equal-part dates like "05/05/2027" are not ambiguous.
 */
export function isAmbiguousNumericDate(rawText: string): string | null {
  if (!rawText) return null;
  const textWithoutIso = rawText.trim().replace(/\b\d{4}[-/]\d{1,2}[-/]\d{1,2}\b/g, ' ');
  const m = textWithoutIso.match(/\b(\d{1,2})[-/](\d{1,2})(?:[-/](\d{4}))?\b/);
  if (!m) return null;
  const first = parseInt(m[1], 10);
  const second = parseInt(m[2], 10);
  if (first >= 1 && first <= 12 && second >= 1 && second <= 12 && first !== second) {
    return m[0];
  }
  return null;
}

const BARE_CALENDAR_DATE_TIME_REGEX =
  /^\s*(?:\d{4}[-/]\d{1,2}[-/]\d{1,2}|(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)\s+\d{1,2}(?:st|nd|rd|th)?(?:,?\s*\d{4})?|\d{1,2}(?:st|nd|rd|th)?\s+(?:jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|jun(?:e)?|jul(?:y)?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)(?:,?\s*\d{4})?)(?:\s+(?:at\s+)?(?:\d{1,2}:\d{2}(?:\s*(?:am|pm))?|\d{1,2}\s*(?:am|pm)))?\s*$/i;

/**
 * Returns true if the input is a standalone explicit calendar date (YYYY-MM-DD, YYYY/MM/DD,
 * or named month+day) with an optional time suffix, without a creator handle or relative unit.
 */
export function isBareCalendarDateTimeInput(rawText: string): boolean {
  if (!rawText) return false;
  return BARE_CALENDAR_DATE_TIME_REGEX.test(rawText);
}

interface ParsedRelativeUnit {
  ms?: number;
  calendarMonths?: number;
  label: string;
}

function parseRelativeUnit(rawUnitExpr: string): ParsedRelativeUnit | null {
  const relMatch = rawUnitExpr
    .trim()
    .match(
      /^(\d+(?:\.\d*)?)\s*(s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|yr|yrs|year|years)?$/i,
    );
  if (!relMatch) return null;

  const val = parseFloat(relMatch[1]);
  if (isNaN(val) || val <= 0) return null;

  const unit = (relMatch[2] || 'm').toLowerCase();
  if (['s', 'sec', 'secs', 'second', 'seconds'].includes(unit)) {
    const ms = Math.round(val * 1000);
    return ms > 0 ? { ms, label: `${val} second${val === 1 ? '' : 's'}` } : null;
  }
  if (['m', 'min', 'mins', 'minute', 'minutes'].includes(unit)) {
    const ms = Math.round(val * 60 * 1000);
    return ms > 0 ? { ms, label: `${val} minute${val === 1 ? '' : 's'}` } : null;
  }
  if (['h', 'hr', 'hrs', 'hour', 'hours'].includes(unit)) {
    const ms = Math.round(val * 60 * 60 * 1000);
    return ms > 0 ? { ms, label: `${val} hour${val === 1 ? '' : 's'}` } : null;
  }
  if (['d', 'day', 'days'].includes(unit)) {
    const ms = Math.round(val * 24 * 60 * 60 * 1000);
    return ms > 0 ? { ms, label: `${val} day${val === 1 ? '' : 's'}` } : null;
  }
  if (['w', 'week', 'weeks'].includes(unit)) {
    const ms = Math.round(val * 7 * 24 * 60 * 60 * 1000);
    return ms > 0 ? { ms, label: `${val} week${val === 1 ? '' : 's'}` } : null;
  }
  if (['mo', 'month', 'months'].includes(unit) && Number.isInteger(val)) {
    return { calendarMonths: val, label: `${val} month${val === 1 ? '' : 's'}` };
  }
  if (['y', 'yr', 'yrs', 'year', 'years'].includes(unit) && Number.isInteger(val)) {
    return { calendarMonths: val * 12, label: `${val} year${val === 1 ? '' : 's'}` };
  }
  return null;
}

/**
 * Parses time expressions:
 * - Relative: '5s', '30s', '45 sec', '5m', '10 mins', '2h', '5 days', 'in 15m', 'remind me in 5 days'
 * - Natural: 'tomorrow', 'tomorrow at 5pm', 'tonight', 'friday at 6pm'
 * - Dates: '12 nov', 'nov 12 at 3pm', '15th november', '12/11', '2026-11-12'
 */
const TWENTY_FOUR_HOURS_MS = 24 * 60 * 60 * 1000;
const CLAMPED_24H_MS = TWENTY_FOUR_HOURS_MS - 2 * 60 * 1000; // 23h 58m

/**
 * Clamps any final resolved duration in (23h 58m, 24h 00m] down to 23h 58m so 1-minute
 * Cron Trigger jitter never pushes within-24h reminders past Meta's 24-hour DM window.
 * Targets strictly greater than 24h remain untouched for Universal Calendar Export.
 */
function clampTwentyFourHourBoundary(
  parsed: ParsedDuration | null,
  now: Date,
  safeZone: string,
): ParsedDuration | null {
  if (!parsed) return null;
  if (parsed.ms > CLAMPED_24H_MS && parsed.ms <= TWENTY_FOUR_HOURS_MS) {
    const targetDate = new Date(now.getTime() + CLAMPED_24H_MS);
    const formattedTarget = formatTargetTime(targetDate, now, safeZone);
    return {
      ms: CLAMPED_24H_MS,
      seconds: Math.round(CLAMPED_24H_MS / 1000),
      label: parsed.label === parsed.formattedTarget ? formattedTarget : parsed.label,
      targetDate,
      formattedTarget,
    };
  }
  return parsed;
}

export function parseDuration(
  rawText: string,
  now: Date = new Date(),
  timeZone?: string,
): ParsedDuration | null {
  if (!rawText) return null;
  const safeZone = getEffectiveTimeZone(timeZone);
  return clampTwentyFourHourBoundary(parseDurationRaw(rawText, now, safeZone), now, safeZone);
}

/**
 * Returns true when an input represents a pure relative duration offset (e.g. "30s",
 * "30 seconds", "1m", "5m", "2h", "1 day") without an explicit wall-clock or calendar anchor.
 * Used to avoid consuming short countdowns while resolving external media metadata.
 */
export function isRelativeDurationExpression(rawText: string): boolean {
  if (!rawText) return false;
  const normalized = rawText
    .toLowerCase()
    .trim()
    .replace(
      /^(?:remind\s+(?:me\s+)?(?:in\s+|at\s+|on\s+)?|snooze\s+(?:for\s+|in\s+)?|reschedule\s+(?:for\s+|in\s+|to\s+)?|set\s+reminder\s+(?:for\s+)?|in\s+|on\s+|at\s+)/i,
      '',
    )
    .replace(/^(?:a|an)\s+(?=(?:hour|day|week|month|year)\b)/i, '1 ')
    .trim();

  if (!normalized || isAmbiguousNumericDate(normalized)) {
    return false;
  }
  return parseRelativeUnit(normalized) !== null;
}

function parseDurationRaw(
  rawText: string,
  now: Date,
  safeZone: string,
  options?: { allowSameInstantAnchor?: boolean },
): ParsedDuration | null {
  const text = rawText
    .toLowerCase()
    .trim()
    .replace(
      /^(?:remind\s+(?:me\s+)?(?:in\s+|at\s+|on\s+)?|snooze\s+(?:for\s+|in\s+)?|reschedule\s+(?:for\s+|in\s+|to\s+)?|set\s+reminder\s+(?:for\s+)?|in\s+|on\s+|at\s+)/i,
      '',
    )
    .replace(/^(?:a|an)\s+(?=(?:hour|day|week|month|year)\b)/i, '1 ')
    .trim();

  if (isAmbiguousNumericDate(text)) {
    return null;
  }

  const nowParts = getTimeInZone(now, safeZone);

  const resolveRelativeTarget = (
    unitExpr: string,
    baseDate: Date,
    explicitTimeText?: string,
  ): ParsedDuration | null => {
    const parsedUnit = parseRelativeUnit(unitExpr);
    if (!parsedUnit) return null;

    let targetDate: Date;
    let effectiveMs: number;
    if (parsedUnit.calendarMonths !== undefined) {
      if (parsedUnit.calendarMonths > 1200) return null;
      const baseParts = getTimeInZone(baseDate, safeZone);
      const nextParts = addCalendarMonths(baseParts, parsedUnit.calendarMonths);
      if (nextParts.year < 1970 || nextParts.year > 9999) return null;
      if (explicitTimeText) {
        const t = parseTimePart(explicitTimeText);
        if (!t) return null;
        nextParts.hour = t.hour;
        nextParts.minute = t.minute;
        nextParts.second = 0;
      }
      targetDate = zonedDateTimeToUtc(nextParts, safeZone);
      if (Number.isNaN(targetDate.getTime())) return null;
      effectiveMs = targetDate.getTime() - now.getTime();
      if (effectiveMs <= 0) return null;
    } else {
      const baseMs = parsedUnit.ms!;
      if (baseMs > 100 * 365 * TWENTY_FOUR_HOURS_MS) return null;
      if (explicitTimeText) {
        const t = parseTimePart(explicitTimeText);
        if (!t) return null;
        const shiftedParts = getTimeInZone(new Date(baseDate.getTime() + baseMs), safeZone);
        if (shiftedParts.year < 1970 || shiftedParts.year > 9999) return null;
        targetDate = zonedDateTimeToUtc(
          { ...shiftedParts, hour: t.hour, minute: t.minute, second: 0 },
          safeZone,
        );
        if (Number.isNaN(targetDate.getTime())) return null;
        effectiveMs = targetDate.getTime() - now.getTime();
        if (effectiveMs <= 0) return null;
      } else {
        targetDate = new Date(baseDate.getTime() + baseMs);
        if (Number.isNaN(targetDate.getTime())) return null;
        effectiveMs = targetDate.getTime() - now.getTime();
        if (effectiveMs <= 0) return null;
      }
    }

    return {
      ms: effectiveMs,
      seconds: Math.round(effectiveMs / 1000),
      label: parsedUnit.label,
      targetDate,
      formattedTarget: formatTargetTime(targetDate, now, safeZone),
    };
  };

  // 0. Compound relative offset from an anchor (e.g. "23.9999999 hours from tomorrow noon")
  const compoundMatch = text.match(
    /^(\d+(?:\.\d*)?\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|yr|yrs|year|years))\s+(?:from|after)\s+(.+)$/i,
  );
  if (compoundMatch && compoundMatch[2].trim() !== 'now') {
    const anchor = parseDurationRaw(compoundMatch[2].trim(), now, safeZone, {
      allowSameInstantAnchor: true,
    });
    if (anchor?.targetDate) {
      const shifted = resolveRelativeTarget(compoundMatch[1], anchor.targetDate);
      if (shifted) {
        return {
          ...shifted,
          label: shifted.formattedTarget,
        };
      }
      return null;
    }
  }

  // 1. Relative units with optional "at <time>" (e.g. "5s", "37 days", "1 month", "2 weeks at 8:30pm")
  const relWithTimeMatch = text.match(
    /^(\d+(?:\.\d*)?\s*(?:s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours|d|day|days|w|week|weeks|mo|month|months|y|yr|yrs|year|years))\s+(?:at\s+(.+))$/i,
  );
  if (relWithTimeMatch) {
    const resolved = resolveRelativeTarget(relWithTimeMatch[1], now, relWithTimeMatch[2]);
    if (resolved) return resolved;
  }

  const relResolved = resolveRelativeTarget(text, now);
  if (relResolved) return relResolved;

  // 2. Tomorrow / Tonight / Today
  if (text.includes('tomorrow') || text.includes('tonight') || text.includes('today')) {
    const parsedTime = parseTimePart(text);
    const targetParts: {
      year: number;
      month: number;
      day: number;
      hour: number;
      minute: number;
      second: number;
    } = {
      year: nowParts.year,
      month: nowParts.month,
      day: nowParts.day,
      hour: nowParts.hour,
      minute: nowParts.minute,
      second: nowParts.second,
    };

    if (text.includes('tomorrow')) {
      targetParts.day = nowParts.day + 1;
      if (parsedTime) {
        targetParts.hour = parsedTime.hour;
        targetParts.minute = parsedTime.minute;
        targetParts.second = 0;
      } else if (text.includes('morning')) {
        targetParts.hour = 9;
        targetParts.minute = 0;
        targetParts.second = 0;
      } else if (text.includes('afternoon')) {
        targetParts.hour = 14;
        targetParts.minute = 0;
        targetParts.second = 0;
      } else if (text.includes('evening')) {
        targetParts.hour = 18;
        targetParts.minute = 0;
        targetParts.second = 0;
      } else if (text.includes('night')) {
        targetParts.hour = 21;
        targetParts.minute = 0;
        targetParts.second = 0;
      }
    } else if (text.includes('tonight')) {
      targetParts.hour = 21;
      targetParts.minute = 0;
      targetParts.second = 0;
    } else if (text.includes('today')) {
      if (parsedTime) {
        targetParts.hour = parsedTime.hour;
        targetParts.minute = parsedTime.minute;
        targetParts.second = 0;
      }
    }

    let target = zonedDateTimeToUtc(targetParts, safeZone);

    if (text.includes('tonight') && target.getTime() <= now.getTime()) {
      target = new Date(now.getTime() + 3 * 3600 * 1000); // 3 hours from now if already past 9pm
    } else if (text.includes('today') && target.getTime() <= now.getTime()) {
      targetParts.day += 1;
      target = zonedDateTimeToUtc(targetParts, safeZone);
    }

    const ms = target.getTime() - now.getTime();
    if (ms > 0) {
      return {
        ms,
        seconds: Math.round(ms / 1000),
        label: text.includes('tomorrow') ? 'Tomorrow' : 'Tonight',
        targetDate: target,
        formattedTarget: formatTargetTime(target, now, safeZone),
      };
    }
  }

  // 3. Day of week (e.g. "friday at 6pm", "next monday")
  for (const [dayName, dayIndex] of Object.entries(DAY_OF_WEEK_MAP)) {
    const dayRegex = new RegExp(`\\b${dayName}\\b`, 'i');
    if (dayRegex.test(text)) {
      const nowDayOfWeek = new Date(
        Date.UTC(nowParts.year, nowParts.month, nowParts.day),
      ).getUTCDay();
      let diff = (dayIndex - nowDayOfWeek + 7) % 7;
      if (diff === 0) diff = 7; // next week if same day

      const parsedTime = parseTimePart(text);
      const targetParts = {
        year: nowParts.year,
        month: nowParts.month,
        day: nowParts.day + diff,
        hour: parsedTime ? parsedTime.hour : nowParts.hour,
        minute: parsedTime ? parsedTime.minute : nowParts.minute,
        second: parsedTime ? 0 : nowParts.second,
      };

      const target = zonedDateTimeToUtc(targetParts, safeZone);
      const ms = target.getTime() - now.getTime();
      if (ms > 0) {
        return {
          ms,
          seconds: Math.round(ms / 1000),
          label: `${dayName.charAt(0).toUpperCase() + dayName.slice(1)}`,
          targetDate: target,
          formattedTarget: formatTargetTime(target, now, safeZone),
        };
      }
    }
  }

  // 4. Particular dates (e.g. "12 nov", "nov 12", "January 12, 2027", "12 January 2027", "2027-01-12", "on the 12th")
  const ordinalDayMatch = text.match(
    /^(?:the\s+)?(\d{1,2})(?:st|nd|rd|th)(?:\s+(?:at\s+)?(.+))?$/i,
  );
  if (ordinalDayMatch) {
    const day = parseInt(ordinalDayMatch[1], 10);
    if (day >= 1 && day <= 31) {
      const parsedTime = ordinalDayMatch[2] ? parseTimePart(ordinalDayMatch[2]) : null;
      if (!ordinalDayMatch[2] || parsedTime) {
        let candidateYear = nowParts.year;
        let candidateMonth = nowParts.month;
        for (let i = 0; i < 12; i++) {
          if (day <= getDaysInMonth(candidateYear, candidateMonth)) {
            const target = zonedDateTimeToUtc(
              {
                year: candidateYear,
                month: candidateMonth,
                day,
                hour: parsedTime ? parsedTime.hour : nowParts.hour,
                minute: parsedTime ? parsedTime.minute : nowParts.minute,
                second: parsedTime ? 0 : nowParts.second,
              },
              safeZone,
            );
            const ms = target.getTime() - now.getTime();
            if (ms > 0) {
              return {
                ms,
                seconds: Math.round(ms / 1000),
                label: formatTargetTime(target, now, safeZone),
                targetDate: target,
                formattedTarget: formatTargetTime(target, now, safeZone),
              };
            }
          }
          candidateMonth += 1;
          if (candidateMonth > 11) {
            candidateMonth = 0;
            candidateYear += 1;
          }
        }
      }
    }
  }

  const numDateMatch = text.match(
    /\b(?:(\d{4})[-/](\d{1,2})[-/](\d{1,2})|(\d{1,2})[-/](\d{1,2})(?:[-/](\d{4}))?)\b/,
  );
  if (numDateMatch) {
    let year = nowParts.year;
    let month: number;
    let day: number;

    if (numDateMatch[1]) {
      year = parseInt(numDateMatch[1], 10);
      month = parseInt(numDateMatch[2], 10) - 1;
      day = parseInt(numDateMatch[3], 10);
    } else {
      day = parseInt(numDateMatch[4], 10);
      month = parseInt(numDateMatch[5], 10) - 1;
      if (numDateMatch[6]) year = parseInt(numDateMatch[6], 10);
    }

    if (!isValidCalendarDay(year, month, day)) {
      return null;
    }

    const parsedTime = parseTimePart(text.replace(numDateMatch[0], ''));
    let target = zonedDateTimeToUtc(
      {
        year,
        month,
        day,
        hour: parsedTime ? parsedTime.hour : nowParts.hour,
        minute: parsedTime ? parsedTime.minute : nowParts.minute,
        second: parsedTime ? 0 : nowParts.second,
      },
      safeZone,
    );

    if (target.getTime() < now.getTime() && !numDateMatch[1] && !numDateMatch[6]) {
      if (!isValidCalendarDay(year + 1, month, day)) {
        return null;
      }
      target = zonedDateTimeToUtc(
        {
          year: year + 1,
          month,
          day,
          hour: parsedTime ? parsedTime.hour : nowParts.hour,
          minute: parsedTime ? parsedTime.minute : nowParts.minute,
          second: parsedTime ? 0 : nowParts.second,
        },
        safeZone,
      );
    }

    const ms = target.getTime() - now.getTime();
    const canUseSameInstantAnchor =
      Boolean(options?.allowSameInstantAnchor) &&
      !parsedTime &&
      target.getTime() === zonedDateTimeToUtc(nowParts, safeZone).getTime();
    if (ms > 0 || canUseSameInstantAnchor) {
      return {
        ms: Math.max(0, ms),
        seconds: Math.max(0, Math.round(ms / 1000)),
        label: formatTargetTime(target, now, safeZone),
        targetDate: target,
        formattedTarget: formatTargetTime(target, now, safeZone),
      };
    }
    return null;
  }

  // Match textual dates like "12th nov", "12 november", "nov 12", "January 12, 2027", "12 January 2027"
  const datePattern =
    /(?:(\d{1,2})(?:st|nd|rd|th)?\s+([a-z]{3,9})|([a-z]{3,9})\s+(\d{1,2})(?:st|nd|rd|th)?)(?:\s*,?\s*(\d{4}))?/i;
  const dateMatch = text.match(datePattern);
  if (dateMatch) {
    const rawDay = dateMatch[1] || dateMatch[4];
    const rawMonth = (dateMatch[2] || dateMatch[3]).toLowerCase();
    const rawYear = dateMatch[5];

    if (rawDay && rawMonth && MONTH_MAP[rawMonth] !== undefined) {
      const day = parseInt(rawDay, 10);
      const month = MONTH_MAP[rawMonth];
      const year = rawYear ? parseInt(rawYear, 10) : nowParts.year;

      if (!isValidCalendarDay(year, month, day)) {
        return null;
      }

      const parsedTime = parseTimePart(text.replace(dateMatch[0], ''));
      let target = zonedDateTimeToUtc(
        {
          year,
          month,
          day,
          hour: parsedTime ? parsedTime.hour : nowParts.hour,
          minute: parsedTime ? parsedTime.minute : nowParts.minute,
          second: parsedTime ? 0 : nowParts.second,
        },
        safeZone,
      );

      if (!rawYear && target.getTime() < now.getTime()) {
        if (!isValidCalendarDay(year + 1, month, day)) {
          return null;
        }
        target = zonedDateTimeToUtc(
          {
            year: year + 1,
            month,
            day,
            hour: parsedTime ? parsedTime.hour : nowParts.hour,
            minute: parsedTime ? parsedTime.minute : nowParts.minute,
            second: parsedTime ? 0 : nowParts.second,
          },
          safeZone,
        );
      }

      const ms = target.getTime() - now.getTime();
      const canUseSameInstantAnchor =
        Boolean(options?.allowSameInstantAnchor) &&
        !parsedTime &&
        target.getTime() === zonedDateTimeToUtc(nowParts, safeZone).getTime();
      if (ms > 0 || canUseSameInstantAnchor) {
        return {
          ms: Math.max(0, ms),
          seconds: Math.max(0, Math.round(ms / 1000)),
          label: `${rawDay} ${rawMonth.charAt(0).toUpperCase() + rawMonth.slice(1)}`,
          targetDate: target,
          formattedTarget: formatTargetTime(target, now, safeZone),
        };
      }
      return null;
    }
  }

  // 5. Standalone time today (e.g. "at 5pm", "5:30pm", "17:00", "at noon")
  const standaloneTime = parseTimePart(text);
  if (
    standaloneTime &&
    (text.includes('pm') ||
      text.includes('am') ||
      text.includes(':') ||
      text.startsWith('at ') ||
      /\b(?:noon|midnight)\b/i.test(text))
  ) {
    let target = zonedDateTimeToUtc(
      {
        year: nowParts.year,
        month: nowParts.month,
        day: nowParts.day,
        hour: standaloneTime.hour,
        minute: standaloneTime.minute,
        second: 0,
      },
      safeZone,
    );

    if (target.getTime() <= now.getTime()) {
      target = zonedDateTimeToUtc(
        {
          year: nowParts.year,
          month: nowParts.month,
          day: nowParts.day + 1,
          hour: standaloneTime.hour,
          minute: standaloneTime.minute,
          second: 0,
        },
        safeZone,
      );
    }

    const ms = target.getTime() - now.getTime();
    if (ms > 0) {
      return {
        ms,
        seconds: Math.round(ms / 1000),
        label: formatTargetTime(target, now, safeZone),
        targetDate: target,
        formattedTarget: formatTargetTime(target, now, safeZone),
      };
    }
  }

  return null;
}

export function formatTimeRemaining(ms: number): string {
  if (ms <= 0) return 'now';
  const sec = Math.round(ms / 1000);
  if (sec < 60) return `${sec}s`;
  const min = Math.round(sec / 60);
  if (min < 60) return `${min}m`;
  const hrs = Math.round(min / 60);
  if (hrs < 24) return `${hrs}h`;
  const days = Math.round(hrs / 24);
  return `${days}d`;
}

/**
 * Validates and parses an ISO date or calendar date string.
 * Strictly verifies calendar components to reject impossible rollover dates (e.g. February 30, April 31,
 * or expanded-year variants like +002026-02-30) that standard JavaScript Date.parse silently shifts to subsequent months.
 * Rejects unsupported or malformed representations before native Date construction.
 * Returns the parsed Date object, or null if invalid or malformed.
 */
export function parseDurationOrDateInput(input: unknown): Date | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > 64) return null;

  // Strict ISO pattern supporting 4-digit years or 6-digit expanded years (e.g. +002026)
  const isoMatch = trimmed.match(
    /^(?:([+-]\d{6})|(\d{4}))-(\d{2})-(\d{2})(?:[T\s](\d{2}):(\d{2})(?::(\d{2}(?:\.\d+)?))?(Z|([+-])(\d{2}):?(\d{2})?)?)?$/i,
  );
  if (!isoMatch) {
    return null; // Reject unsupported or malformed representations
  }

  const rawYear = isoMatch[1] !== undefined ? isoMatch[1] : isoMatch[2];
  const year = Number(rawYear);
  const month = Number(isoMatch[3]);
  const day = Number(isoMatch[4]);

  if (month < 1 || month > 12 || day < 1 || day > 31) return null;

  // Determine exact maximum valid days for the given month and year using proleptic Gregorian rules
  // (avoiding Date.UTC's legacy 0-99 year remapping to 1900-1999)
  let daysInMonth = 31;
  if (month === 2) {
    const isLeap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0;
    daysInMonth = isLeap ? 29 : 28;
  } else if (month === 4 || month === 6 || month === 9 || month === 11) {
    daysInMonth = 30;
  }
  if (day > daysInMonth) return null;

  if (isoMatch[5] !== undefined) {
    const hour = Number(isoMatch[5]);
    const minute = Number(isoMatch[6]);
    const second = isoMatch[7] !== undefined ? Math.floor(Number(isoMatch[7])) : 0;
    if (hour < 0 || hour > 23 || minute < 0 || minute > 59 || second < 0 || second > 59)
      return null;
  }

  const timestamp = Date.parse(trimmed);
  if (Number.isNaN(timestamp)) return null;

  return new Date(timestamp);
}

/**
 * Compares two ISO date/time strings by parsed millisecond instant rather than exact string equality,
 * safely handling timezone offsets, sub-second precision, and null/undefined values.
 */
export function isSameInstant(a: string | null | undefined, b: string | null | undefined): boolean {
  const normA = a ?? null;
  const normB = b ?? null;
  if (normA === null || normB === null) return normA === normB;
  const timeA = new Date(normA).getTime();
  const timeB = new Date(normB).getTime();
  return !Number.isNaN(timeA) && !Number.isNaN(timeB) && timeA === timeB;
}
