const MONTHS: readonly string[] = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const SECONDS_TEXT: RegExp = /^\d+(?:\.\d+)?$/;
// The three forms RFC 9110 section 5.6.7 has a client accept: today's, RFC 850's and C's asctime.
const IMF_DATE: RegExp = /^[A-Z][a-z]{2}, (\d{2}) ([A-Z][a-z]{2}) (\d{4}) (\d{2}):(\d{2}):(\d{2}) (?:GMT|UTC)$/;
const RFC_850_DATE: RegExp = /^[A-Z][a-z]{5,8}, (\d{2})-([A-Z][a-z]{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2}) GMT$/;
const ASCTIME_DATE: RegExp = /^[A-Z][a-z]{2} ([A-Z][a-z]{2}) ([ \d]\d) (\d{2}):(\d{2}):(\d{2}) (\d{4})$/;

type DateFields = {
  readonly year: number;
  readonly month: string | undefined;
  readonly day: string | undefined;
  readonly time: readonly (string | undefined)[];
};

function dateFieldsIn(text: string): DateFields | undefined {
  const imf: RegExpExecArray | null = IMF_DATE.exec(text);
  if (imf !== null) {
    return { year: Number(imf[3]), month: imf[2], day: imf[1], time: imf.slice(4, 7) };
  }
  const rfc850: RegExpExecArray | null = RFC_850_DATE.exec(text);
  if (rfc850 !== null) {
    const twoDigitYear: number = Number(rfc850[3]);
    const year: number = twoDigitYear + (twoDigitYear < 69 ? 2000 : 1900);
    return { year, month: rfc850[2], day: rfc850[1], time: rfc850.slice(4, 7) };
  }
  const asctime: RegExpExecArray | null = ASCTIME_DATE.exec(text);
  if (asctime !== null) {
    return { year: Number(asctime[6]), month: asctime[1], day: asctime[2], time: asctime.slice(3, 6) };
  }
  return undefined;
}

/** The epoch milliseconds of an HTTP date, which is always in GMT, or undefined. */
function httpDateMs(text: string): number | undefined {
  // Date.parse would do for the first form only. It reads "-5" as a year and an asctime date in the machine's zone.
  const fields: DateFields | undefined = dateFieldsIn(text);
  if (fields === undefined) {
    return undefined;
  }
  const month: number = MONTHS.indexOf(fields.month ?? "");
  const day: number = Number(fields.day);
  const [hour, minute, second]: readonly number[] = fields.time.map((part: string | undefined): number => Number(part));
  if (month === -1 || hour === undefined || minute === undefined || second === undefined) {
    return undefined;
  }
  const isRealTime: boolean = hour <= 23 && minute <= 59 && second <= 59;
  const isRealDay: boolean = new Date(Date.UTC(fields.year, month, day)).getUTCDate() === day;
  return isRealTime && isRealDay ? Date.UTC(fields.year, month, day, hour, minute, second) : undefined;
}

/**
 * The milliseconds a `Retry-After` header asks for, or null when it is missing or says nothing usable. Takes a
 * number of seconds (`"120"`, `"1.5"`) or an HTTP date; a date in the past gives 0.
 */
export function retryAfterMs(value: string | null | undefined, now: number = Date.now()): number | null {
  const text: string = (value ?? "").trim();
  if (SECONDS_TEXT.test(text)) {
    const ms: number = Math.ceil(Number(text) * 1000);
    return Number.isFinite(ms) ? ms : null;
  }
  const at: number | undefined = httpDateMs(text);
  return at === undefined ? null : Math.max(0, at - now);
}
