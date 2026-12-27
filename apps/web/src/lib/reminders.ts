import { useEffect, useMemo, useRef, useState } from 'react';
import { useContacts, useEvents } from './api';
import { birthdayEvents, dueReminders, reminderWhen, type DueReminder } from './calendar';
import { chime, desktopPermission } from './notify';
import { getPrefs } from './prefs';

const SHOWN_KEY = 'dakiya.calendar.reminded';
const DAY = 86_400_000;

/** The reminders this browser has already shown, so a reload does not show them again. */
function loadShown(): Map<string, number> {
  try {
    const raw = JSON.parse(localStorage.getItem(SHOWN_KEY) ?? '[]') as [string, number][];
    // Anything older than a few days can no longer come due, so it is forgotten.
    return new Map(raw.filter(([, at]) => Date.now() - at < 3 * DAY));
  } catch {
    return new Map();
  }
}

function saveShown(shown: Map<string, number>): void {
  try {
    localStorage.setItem(SHOWN_KEY, JSON.stringify([...shown]));
  } catch {
    // It may be shown again after a reload; that is better than not at all.
  }
}

export interface ActiveReminder {
  key: string;
  title: string;
  when: string;
  color?: string;
}

/**
 * Watches the calendar while Dakiya is open and hands back the reminders
 * that have come due and not been dismissed. Each also plays the sound and
 * shows a desktop notification, where those are switched on.
 */
export function useEventReminders(): { reminders: ActiveReminder[]; dismiss: (key: string) => void } {
  // A fixed span from when the app opened, refreshed often enough that new and changed events are picked up.
  const span = useMemo(() => ({ from: new Date(Date.now() - 2 * DAY), to: new Date(Date.now() + 30 * DAY) }), []);
  const stored = useEvents(span.from, span.to, 5 * 60_000).data;
  // Contacts' birthdays remind in the same way, at 9:00 on the day.
  const contacts = useContacts().data;
  const events = useMemo(() => (stored ? [...stored, ...birthdayEvents(contacts ?? [])] : undefined), [stored, contacts]);
  const shown = useRef<Map<string, number>>(undefined);
  shown.current ??= loadShown();
  const [active, setActive] = useState<ActiveReminder[]>([]);

  useEffect(() => {
    if (!events) return;
    const check = () => {
      const now = new Date();
      const seen = shown.current!;
      const due: DueReminder[] = dueReminders(events, now, new Set(seen.keys()));
      if (due.length === 0) return;
      for (const reminder of due) seen.set(reminder.key, now.getTime());
      saveShown(seen);
      const fresh = due.map((reminder) => ({ key: reminder.key, title: reminder.occurrence.event.title, when: reminderWhen(reminder.occurrence, now) }));
      setActive((current) => [...current, ...fresh]);

      if (getPrefs().notifySound) chime();
      if (desktopPermission() === 'granted') {
        for (const reminder of fresh) {
          try {
            new Notification(reminder.title, { body: reminder.when[0]!.toUpperCase() + reminder.when.slice(1), tag: reminder.key });
          } catch {
            // The reminder still shows inside Dakiya.
          }
        }
      }
    };
    check();
    const timer = setInterval(check, 20_000);
    return () => clearInterval(timer);
  }, [events]);

  return { reminders: active, dismiss: (key) => setActive((current) => current.filter((r) => r.key !== key)) };
}
