// Persistent one-off / recurring reminders, fired by the scheduler as
// WhatsApp messages at their exact time. Stored as JSON on the same
// persistent dir as the WhatsApp auth (Fly volume in production), so
// restarts and deploys don't lose them.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

export type Recurrence = 'none' | 'daily' | 'weekly' | 'monthly';

export interface Reminder {
  id: string;
  text: string;
  fireAtIso: string;
  recurrence: Recurrence;
  createdAtIso: string;
}

const FILE_NAME = 'reminders.json';

export class RemindersStore {
  private readonly path: string;
  private reminders: Reminder[];

  constructor(authDir: string) {
    mkdirSync(authDir, { recursive: true });
    this.path = join(authDir, FILE_NAME);
    this.reminders = load(this.path);
  }

  list(): Reminder[] {
    return [...this.reminders].sort((a, b) => a.fireAtIso.localeCompare(b.fireAtIso));
  }

  due(now: Date): Reminder[] {
    return this.reminders.filter((r) => new Date(r.fireAtIso).getTime() <= now.getTime());
  }

  add(r: { text: string; fireAtIso: string; recurrence: Recurrence }): Reminder {
    const reminder: Reminder = {
      id: randomUUID(),
      text: r.text,
      fireAtIso: r.fireAtIso,
      recurrence: r.recurrence,
      createdAtIso: new Date().toISOString(),
    };
    this.reminders.push(reminder);
    this.save();
    return reminder;
  }

  // Change a reminder in place. Cancel + re-add loses whichever fields the
  // caller didn't restate — the recurrence in particular — so "תזיז את
  // התזכורת לשמונה" has to be an edit, not a rewrite.
  update(
    id: string,
    patch: { text?: string; fireAtIso?: string; recurrence?: Recurrence },
  ): Reminder | null {
    const r = this.reminders.find((x) => x.id === id);
    if (!r) return null;
    if (patch.text !== undefined) r.text = patch.text;
    if (patch.fireAtIso !== undefined) r.fireAtIso = patch.fireAtIso;
    if (patch.recurrence !== undefined) r.recurrence = patch.recurrence;
    this.save();
    return r;
  }

  remove(ids: string[]): void {
    const drop = new Set(ids);
    this.reminders = this.reminders.filter((r) => !drop.has(r.id));
    this.save();
  }

  // After a recurring reminder fires: move it to its next occurrence after `now`.
  reschedule(id: string, now: Date): void {
    const r = this.reminders.find((x) => x.id === id);
    if (!r || r.recurrence === 'none') return;
    const d = new Date(r.fireAtIso);
    while (d.getTime() <= now.getTime()) {
      if (r.recurrence === 'daily') d.setDate(d.getDate() + 1);
      else if (r.recurrence === 'weekly') d.setDate(d.getDate() + 7);
      else d.setMonth(d.getMonth() + 1);
    }
    r.fireAtIso = d.toISOString();
    this.save();
  }

  private save(): void {
    writeFileSync(this.path, JSON.stringify(this.reminders, null, 2));
  }
}

function load(path: string): Reminder[] {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8'));
    if (!Array.isArray(parsed)) return [];
    return parsed.filter(
      (r): r is Reminder =>
        typeof r?.id === 'string' && typeof r?.text === 'string' && typeof r?.fireAtIso === 'string',
    );
  } catch {
    return [];
  }
}
