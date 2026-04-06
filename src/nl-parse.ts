import { parse } from "chrono-node";

export type NaturalParseResult = {
  workItemId?: number;
  hours?: number;
  date?: Date;
  description: string;
  detected: {
    workItemSpan?: string;
    durationSpan?: string;
    dateSpan?: string;
  };
};

const WI_PATTERNS: Array<{ re: RegExp; group: number }> = [
  { re: /#(\d{1,10})\b/i, group: 1 },
  { re: /\bwi\s*#?\s*(\d{1,10})\b/i, group: 1 },
  { re: /\bwork\s*item\s*#?\s*(\d{1,10})\b/i, group: 1 },
  { re: /\btask\s*#?\s*(\d{1,10})\b/i, group: 1 },
  { re: /\b(?:ado|azdo|azure)\s*#?\s*(\d{1,10})\b/i, group: 1 },
];

/** Extract duration in hours; returns match span for removal. */
export function extractDurationHours(text: string): {
  hours?: number;
  span?: { start: number; end: number; text: string };
} {
  const hMatch = /\b(\d+(?:\.\d+)?)\s*h(?:ours?)?\b/i.exec(text);
  if (hMatch) {
    const hours = Number(hMatch[1]);
    if (hours > 0 && hours < 1000) {
      return {
        hours,
        span: { start: hMatch.index, end: hMatch.index + hMatch[0].length, text: hMatch[0] },
      };
    }
  }

  const mMatch = /\b(\d+)\s*m(?:in(?:utes?)?)?\b/i.exec(text);
  if (mMatch) {
    const minutes = Number(mMatch[1]);
    if (minutes > 0 && minutes < 24 * 60) {
      return {
        hours: minutes / 60,
        span: { start: mMatch.index, end: mMatch.index + mMatch[0].length, text: mMatch[0] },
      };
    }
  }

  const clock = /\b(\d{1,2}):(\d{2})\b/.exec(text);
  if (clock) {
    const hh = Number(clock[1]);
    const mm = Number(clock[2]);
    if (hh < 24 && mm < 60 && (hh > 0 || mm > 0)) {
      return {
        hours: hh + mm / 60,
        span: { start: clock.index, end: clock.index + clock[0].length, text: clock[0] },
      };
    }
  }

  return {};
}

function extractWorkItem(text: string): {
  id?: number;
  span?: { start: number; end: number; text: string };
} {
  let best: { id: number; start: number; end: number; text: string } | undefined;
  for (const { re, group } of WI_PATTERNS) {
    re.lastIndex = 0;
    const m = re.exec(text);
    if (m?.[group]) {
      const id = Number(m[group]);
      if (id > 0) {
        const span = { start: m.index, end: m.index + m[0].length, text: m[0] };
        if (!best || span.start < best.start) {
          best = { id, ...span };
        }
      }
    }
  }
  return best ? { id: best.id, span: best } : {};
}

function removeSpans(text: string, spans: Array<{ start: number; end: number }>): string {
  const sorted = [...spans].sort((a, b) => b.start - a.start);
  let s = text;
  for (const sp of sorted) {
    s = s.slice(0, sp.start) + " " + s.slice(sp.end);
  }
  return s.replace(/\s+/g, " ").replace(/^\s*[-–—,:.]+\s*/g, "").trim();
}

/**
 * Parse natural language for log_time_natural. Uses host local time as reference (chrono + WI/duration regex).
 */
export function parseNaturalTimeLog(
  input: string,
  referenceDate: Date = new Date()
): NaturalParseResult {
  const text = input.trim();
  const detected: NaturalParseResult["detected"] = {};

  const wi = extractWorkItem(text);
  if (wi.id !== undefined && wi.span) {
    detected.workItemSpan = wi.span.text;
  }

  const dur = extractDurationHours(text);
  if (dur.hours !== undefined && dur.span) {
    detected.durationSpan = dur.span.text;
  }

  const spans: Array<{ start: number; end: number }> = [];
  if (wi.span) spans.push(wi.span);
  if (dur.span) spans.push(dur.span);

  let forChrono = removeSpans(text, spans);

  const isoDate = /\b(\d{4}-\d{2}-\d{2})\b/.exec(forChrono);
  let date: Date | undefined;
  let dateSpan: string | undefined;

  if (isoDate) {
    const [y, mo, d] = isoDate[1].split("-").map(Number);
    date = new Date(y, mo - 1, d, 12, 0, 0, 0);
    if (!Number.isNaN(date.getTime())) {
      dateSpan = isoDate[1];
      const idx = isoDate.index ?? forChrono.indexOf(isoDate[1]);
      forChrono =
        forChrono.slice(0, idx) + " " + forChrono.slice(idx + isoDate[1].length);
    }
  }

  if (!date) {
    const results = parse(forChrono, referenceDate, { forwardDate: true });
    const first = results[0];
    if (first) {
      date = first.date();
      dateSpan = first.text;
      const idx = first.index;
      forChrono =
        forChrono.slice(0, idx) + " " + forChrono.slice(idx + first.text.length);
    }
  }

  if (dateSpan) {
    detected.dateSpan = dateSpan;
  }

  let description = forChrono.replace(/\s+/g, " ").replace(/^[-–—,:.\s]+/, "").trim();
  description = description.replace(/^(on|for)\s+/i, "").trim();

  return {
    workItemId: wi.id,
    hours: dur.hours,
    date,
    description,
    detected,
  };
}

export function validateNaturalParse(p: NaturalParseResult): string[] {
  const missing: string[] = [];
  if (p.workItemId === undefined && !p.description.trim()) {
    missing.push("workItemId (e.g. #12345) and/or a text description (7pace requires one of them)");
  }
  if (p.hours === undefined) missing.push("duration (e.g. 2h, 90m, 1:30)");
  if (p.date === undefined || Number.isNaN(p.date.getTime())) {
    missing.push("date (e.g. yesterday, YYYY-MM-DD, last Monday)");
  }
  return missing;
}
