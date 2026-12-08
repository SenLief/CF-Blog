const dateFormatters = new Map<string, Intl.DateTimeFormat>();
const dateTimeFormatters = new Map<string, Intl.DateTimeFormat>();

function getDateFormatter(locale: string): Intl.DateTimeFormat {
  let formatter = dateFormatters.get(locale);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale, {
      year: "numeric",
      month: "long",
      day: "numeric"
    });
    dateFormatters.set(locale, formatter);
  }
  return formatter;
}

function getDateTimeFormatter(
  locale: string,
  timeZone?: string
): Intl.DateTimeFormat {
  const key = `${locale}\u0000${timeZone ?? ""}`;
  let formatter = dateTimeFormatters.get(key);
  if (!formatter) {
    const options: Intl.DateTimeFormatOptions = {
      year: "numeric",
      month: "long",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit"
    };
    try {
      formatter = new Intl.DateTimeFormat(
        locale,
        timeZone ? { ...options, timeZone } : options
      );
    } catch {
      formatter = new Intl.DateTimeFormat(locale, options);
    }
    dateTimeFormatters.set(key, formatter);
  }
  return formatter;
}

export function formatDate(value: string | null, locale = "zh-CN"): string {
  if (!value) return "";
  return getDateFormatter(locale).format(new Date(value));
}

export function formatDateTime(
  value: string | null,
  locale = "zh-CN",
  timeZone?: string
): string {
  if (!value) return "";
  return getDateTimeFormatter(locale, timeZone).format(new Date(value));
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}
