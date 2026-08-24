// Google Tasks backend for the todo list. Unlike Calendar/Sheets, Tasks has no
// sharing mechanism, so the service account can't be used — the bot acts as
// the user via OAuth (client id + secret + a refresh token obtained once with
// scripts/get-google-refresh-token.ts).

import { UserRefreshClient } from 'google-auth-library';
import type { Env } from './env.js';

const API = 'https://tasks.googleapis.com/tasks/v1';
// The dedicated shopping list, kept apart from the default todo list. Found
// by title (so the user can also see/edit it in the Google Tasks app), created
// on first use.
const SHOPPING_LIST_TITLE = 'קניות';

export interface Task {
  id: string;
  title: string;
  // Due date as YYYY-MM-DD, or null. Google Tasks stores a due date as an
  // RFC3339 timestamp but ignores its time part entirely — so the date is the
  // only meaningful half, and we hand the rest of the app just that.
  due: string | null;
}

interface ApiTask {
  id?: string;
  title?: string;
  due?: string;
}

function toTask(t: ApiTask): Task {
  return { id: t.id!, title: t.title!, due: t.due ? t.due.slice(0, 10) : null };
}

// The API wants a full timestamp even though it only keeps the date.
function dueTimestamp(dueIso: string): string {
  return `${dueIso}T00:00:00.000Z`;
}

// A todo's deadline relative to today, as Hebrew suffix text. Empty for a
// task with no deadline, so callers can append it unconditionally.
export function dueSuffixHe(due: string | null, todayIso: string): string {
  if (!due) return '';
  const dm = `${due.slice(8, 10)}/${due.slice(5, 7)}`;
  if (due < todayIso) return ' · באיחור, היה עד ' + dm;
  if (due === todayIso) return ' · להיום';
  return ` · עד ${dm}`;
}

export class GoogleTasks {
  private readonly client: UserRefreshClient;

  constructor(opts: { clientId: string; clientSecret: string; refreshToken: string }) {
    this.client = new UserRefreshClient(opts.clientId, opts.clientSecret, opts.refreshToken);
  }

  // "@default" is the user's primary task list — the one the Google Tasks
  // app and the Calendar app's Tasks view show.
  async addTodo(title: string, dueIso?: string | null): Promise<Task> {
    const res = await this.client.request<ApiTask>({
      url: `${API}/lists/@default/tasks`,
      method: 'POST',
      data: { title, ...(dueIso ? { due: dueTimestamp(dueIso) } : {}) },
    });
    return toTask({ ...res.data, title: res.data.title ?? title });
  }

  // Sorted by due date, soonest first; undated tasks last. That ordering is
  // what makes a truncated list still show the urgent end of it.
  async listOpen(): Promise<Task[]> {
    const res = await this.client.request<{ items?: ApiTask[] }>({
      url: `${API}/lists/@default/tasks?showCompleted=false&maxResults=100`,
    });
    return (res.data.items ?? [])
      .filter((t) => t.id && t.title)
      .map(toTask)
      .sort((a, b) => (a.due ?? '9999').localeCompare(b.due ?? '9999'));
  }

  async complete(id: string): Promise<void> {
    await this.client.request({
      url: `${API}/lists/@default/tasks/${encodeURIComponent(id)}`,
      method: 'PATCH',
      data: { status: 'completed' },
    });
  }

  // Really gone, not marked done — for a task that should never have been on
  // the list (a mis-transcribed voice note, a duplicate).
  async deleteTodo(id: string): Promise<void> {
    await this.client.request({
      url: `${API}/lists/@default/tasks/${encodeURIComponent(id)}`,
      method: 'DELETE',
    });
  }

  // `due: null` in the patch clears the date; omitting the key leaves it be.
  async updateTodo(id: string, patch: { title?: string; due?: string | null }): Promise<Task> {
    const data: Record<string, unknown> = {};
    if (patch.title !== undefined) data.title = patch.title;
    if (patch.due !== undefined) data.due = patch.due === null ? null : dueTimestamp(patch.due);
    const res = await this.client.request<ApiTask>({
      url: `${API}/lists/@default/tasks/${encodeURIComponent(id)}`,
      method: 'PATCH',
      data,
    });
    return toTask(res.data);
  }

  // ---- Shopping list (separate task list) ----

  private shoppingListId: string | null = null;

  private async getShoppingListId(): Promise<string> {
    if (this.shoppingListId) return this.shoppingListId;
    const res = await this.client.request<{ items?: { id?: string; title?: string }[] }>({
      url: `${API}/users/@me/lists?maxResults=100`,
    });
    const existing = (res.data.items ?? []).find((l) => l.title?.trim() === SHOPPING_LIST_TITLE);
    if (existing?.id) {
      this.shoppingListId = existing.id;
      return existing.id;
    }
    const created = await this.client.request<{ id?: string }>({
      url: `${API}/users/@me/lists`,
      method: 'POST',
      data: { title: SHOPPING_LIST_TITLE },
    });
    if (!created.data.id) throw new Error('Google Tasks did not return a list id.');
    this.shoppingListId = created.data.id;
    return created.data.id;
  }

  async addShoppingItems(titles: string[]): Promise<void> {
    const listId = encodeURIComponent(await this.getShoppingListId());
    for (const title of titles) {
      await this.client.request({
        url: `${API}/lists/${listId}/tasks`,
        method: 'POST',
        data: { title },
      });
    }
  }

  async listShopping(): Promise<Task[]> {
    const listId = encodeURIComponent(await this.getShoppingListId());
    const res = await this.client.request<{ items?: ApiTask[] }>({
      url: `${API}/lists/${listId}/tasks?showCompleted=false&maxResults=100`,
    });
    return (res.data.items ?? []).filter((t) => t.id && t.title).map(toTask);
  }

  async completeShoppingItem(id: string): Promise<void> {
    const listId = encodeURIComponent(await this.getShoppingListId());
    await this.client.request({
      url: `${API}/lists/${listId}/tasks/${encodeURIComponent(id)}`,
      method: 'PATCH',
      data: { status: 'completed' },
    });
  }
}

// Null until the three OAuth env vars are configured — todos reply with a hint.
export function createGoogleTasks(env: Env): GoogleTasks | null {
  if (!env.GOOGLE_OAUTH_CLIENT_ID || !env.GOOGLE_OAUTH_CLIENT_SECRET || !env.GOOGLE_TASKS_REFRESH_TOKEN) {
    return null;
  }
  return new GoogleTasks({
    clientId: env.GOOGLE_OAUTH_CLIENT_ID,
    clientSecret: env.GOOGLE_OAUTH_CLIENT_SECRET,
    refreshToken: env.GOOGLE_TASKS_REFRESH_TOKEN,
  });
}
