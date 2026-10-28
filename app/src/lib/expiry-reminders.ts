/**
 * Client-safe registry of every expiry date the app tracks, plus the reminder
 * rules shared by the forms and the document-expiry-reminders cron job.
 * Server-side reads/writes live in @/lib/expiry-reminders-server.
 */

export type ExpiryEntityType = "truck" | "trailer" | "driver";

export interface ExpiryFieldDefinition {
  field: string;
  label: string;
}

export const EXPIRY_FIELDS: Record<ExpiryEntityType, ExpiryFieldDefinition[]> = {
  truck: [
    { field: "crossBorderInsuranceExpiration", label: "Cross-Border Insurance" },
    { field: "crossBorderPermitExpiration", label: "Cross-Border Permit" },
    { field: "vehicleLicenseExpiration", label: "Vehicle Licence" },
    { field: "certificateOfFitnessExpiration", label: "Certificate of Fitness" },
  ],
  trailer: [{ field: "licenseExpiration", label: "Trailer License" }],
  driver: [
    { field: "licenseExpiration", label: "Driver's License" },
    { field: "passportExpiration", label: "Passport" },
    { field: "defenseCertificateExpiration", label: "Defense Certificate" },
    { field: "internationalDrivingPermitExpiration", label: "International Driving Permit (AA)" },
  ],
};

/** Used for any document that has no custom reminders configured. */
export const DEFAULT_REMINDER_DAYS = [30, 14, 7, 3, 1];

export const MAX_REMINDER_DAYS = 365;

/** Reminder days keyed by expiry field name, e.g. { vehicleLicenseExpiration: [30, 7] }. */
export type ReminderDays = Record<string, number[]>;

export function isValidReminderDay(day: number): boolean {
  return Number.isInteger(day) && day >= 1 && day <= MAX_REMINDER_DAYS;
}

/**
 * Whether a reminder is due today. Advance reminders follow the entity's own
 * configured days, or the default schedule when none are set; the expiry day
 * itself and every 7th day after lapsing always fire.
 */
export function shouldSendExpiryReminder(daysUntilExpiry: number, configuredDays: number[]): boolean {
  if (daysUntilExpiry === 0) return true;
  if (daysUntilExpiry < 0) return Math.abs(daysUntilExpiry) % 7 === 0;
  const schedule = configuredDays.length > 0 ? configuredDays : DEFAULT_REMINDER_DAYS;
  return schedule.includes(daysUntilExpiry);
}

/**
 * The furthest-out day this document would ever have been reminded about —
 * the start of the window in which it counts as outstanding.
 */
export function reminderWindowDays(configuredDays: number[]): number {
  const schedule = configuredDays.length > 0 ? configuredDays : DEFAULT_REMINDER_DAYS;
  return Math.max(...schedule);
}

/**
 * Whether this document is overdue a reminder nobody ever sent.
 *
 * The schedule above only fires on exact days — 30, 14, 7, 3, 1, the expiry
 * day, then weekly. That is fine while the job runs daily, and useless the
 * first time it runs at all: a licence that expired three days ago, or one
 * twenty days out, matches nothing and stays silent until it happens to land
 * on a scheduled day. On this deployment the job had never run, so every
 * expired and expiring document in the fleet was in exactly that state.
 *
 * So a document that is already expired, or inside its reminder window, and
 * which has had no reminder at all in the window's length, gets one now
 * whatever the day. It is self-limiting: sending it records the reminder,
 * and the ordinary schedule takes over from there.
 */
export function isUnreportedExpiry(
  daysUntilExpiry: number,
  configuredDays: number[],
  daysSinceLastReminder: number | null,
): boolean {
  const window = reminderWindowDays(configuredDays);
  if (daysUntilExpiry > window) return false;
  if (daysSinceLastReminder === null) return true;
  return daysSinceLastReminder >= window;
}

/** De-duplicates, drops invalid values and sorts furthest-out first. */
export function normalizeReminderDays(days: number[]): number[] {
  return [...new Set(days.filter(isValidReminderDay))].sort((a, b) => b - a);
}
