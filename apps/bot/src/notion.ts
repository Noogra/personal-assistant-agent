// Notion — notes and free-form pages. Two jobs:
//   1. Notes: the agent writes ideas/notes into a database on demand.
//   2. Generic pages: the agent can search the workspace and create/read/
//      append free-form pages anywhere the integration was shared, including
//      sub-pages of user-made pages ("רעיונות לצ׳יקו" with one page per idea).
//
// Money lives in Google Sheets and nowhere else. Expenses and incomes used to
// be mirrored into two Notion databases as well; that mirror is gone —
// deliberately. A second copy of the ledger only ever disagreed with the
// first, and "which number is right" is not a question a money bot should
// make its user ask. Read and write finance through sheets.ts.
//
// The notes database is created automatically under NOTION_PARENT_PAGE_ID on
// first use; its id persists in the bot state file. Optional: without
// NOTION_API_KEY + NOTION_PARENT_PAGE_ID everything here is disabled.

import type { Env } from './env.js';
import type { Logger } from './log/logger.js';
import type { StateStore } from './state.js';

const API = 'https://api.notion.com/v1';
const NOTION_VERSION = '2022-06-28';
const FETCH_TIMEOUT_MS = 15_000;
const NOTES_LIST_CAP = 10;
const SEARCH_RESULTS_CAP = 10;
const PAGE_READ_BLOCK_CAP = 100;

export type NotionDbKind = 'notes';

export interface NotionNote {
  title: string;
  kind: string; // רעיון / פתק / ...
  createdIso: string;
  url: string;
}

export interface NotionSearchHit {
  id: string;
  object: 'page' | 'database';
  title: string;
  url: string;
}

export interface NotionPageContent {
  title: string;
  lines: string[];
  childPages: { id: string; title: string }[];
  truncated: boolean;
}

// ---- Pure helpers (unit-tested) ----

// Turns plain text into Notion blocks: "- "/"* " lines become bullets,
// "# ".."### " lines headings, everything else paragraphs.
export function contentToBlocks(content: string): unknown[] {
  return content
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean)
    .slice(0, 50)
    .map((line) => {
      if (line.startsWith('- ') || line.startsWith('* ')) {
        return {
          object: 'block',
          type: 'bulleted_list_item',
          bulleted_list_item: { rich_text: richText(line.slice(2)) },
        };
      }
      const heading = /^(#{1,3}) (.+)$/.exec(line);
      if (heading) {
        const type = `heading_${heading[1]!.length}`;
        return { object: 'block', type, [type]: { rich_text: richText(heading[2]!) } };
      }
      return { object: 'block', type: 'paragraph', paragraph: { rich_text: richText(line) } };
    });
}

// Renders one block as a plain-text line ('' for types we don't surface).
export function blockToLine(
  type: string,
  data: { rich_text?: { plain_text?: string }[]; title?: string; checked?: boolean } | undefined,
): string {
  const text = (data?.rich_text ?? []).map((t) => t.plain_text ?? '').join('');
  switch (type) {
    case 'paragraph':
      return text;
    case 'heading_1':
      return `# ${text}`;
    case 'heading_2':
      return `## ${text}`;
    case 'heading_3':
      return `### ${text}`;
    case 'bulleted_list_item':
    case 'numbered_list_item':
      return `- ${text}`;
    case 'to_do':
      return `[${data?.checked ? 'x' : ' '}] ${text}`;
    case 'quote':
      return `> ${text}`;
    case 'callout':
    case 'toggle':
    case 'code':
      return text;
    case 'child_database':
      return `[מסד נתונים] ${data?.title ?? ''}`;
    default:
      return '';
  }
}

// ---- Wire shapes (the subset we read back) ----

interface WirePage {
  id: string;
  url?: string;
  created_time?: string;
  properties?: Record<string, WireProperty>;
}

interface WireProperty {
  type?: string;
  title?: { plain_text?: string }[];
  rich_text?: { plain_text?: string }[];
  select?: { name?: string } | null;
}

interface WireBlock {
  id: string;
  type?: string;
  child_page?: { title?: string };
  [key: string]: unknown; // per-type payload keyed by `type`
}

function plainText(p: WireProperty | undefined): string {
  const parts = p?.title ?? p?.rich_text ?? [];
  return parts.map((t) => t.plain_text ?? '').join('');
}

// The title of a plain page lives in whichever property has type 'title'
// ("title" for free-form pages, the title column's name for database rows).
function pageTitle(p: WirePage): string {
  for (const prop of Object.values(p.properties ?? {})) {
    if (prop.type === 'title') return plainText(prop);
  }
  return '';
}

function richText(content: string) {
  return [{ type: 'text', text: { content: content.slice(0, 2000) } }];
}

export class NotionApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    public readonly body: string,
  ) {
    super(message);
    this.name = 'NotionApiError';
  }
}

// "The database/page this id points at is gone." Notion answers 404 with
// code "object_not_found" for a deleted, archived or un-shared object.
export function isMissingObject(err: unknown): boolean {
  return (
    err instanceof NotionApiError && err.status === 404 && err.body.includes('object_not_found')
  );
}

export class NotionClient {
  constructor(
    private readonly apiKey: string,
    private readonly parentPageId: string,
    private readonly log: Logger,
  ) {}

  private async request<T>(method: string, path: string, body?: unknown): Promise<T> {
    const res = await fetch(`${API}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${this.apiKey}`,
        'Notion-Version': NOTION_VERSION,
        'Content-Type': 'application/json',
      },
      body: body === undefined ? null : JSON.stringify(body),
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => '');
      throw new NotionApiError(
        `Notion API ${method} ${path} responded ${res.status}: ${text.slice(0, 300)}`,
        res.status,
        text,
      );
    }
    return (await res.json()) as T;
  }

  // ---- Databases ----

  private async createDatabase(
    title: string,
    properties: Record<string, unknown>,
  ): Promise<string> {
    const db = await this.request<{ id: string }>('POST', '/databases', {
      parent: { type: 'page_id', page_id: this.parentPageId },
      title: [{ type: 'text', text: { content: title } }],
      properties,
    });
    this.log.info({ title, id: db.id }, 'Notion database created.');
    return db.id;
  }

  // A database with our exact title already under the parent page — so a
  // fresh state file (new machine, local backfill script) adopts existing
  // databases instead of creating duplicates.
  private async findDatabaseByTitle(title: string): Promise<string | null> {
    const res = await this.request<{
      results: {
        id: string;
        title?: { plain_text?: string }[];
        parent?: { type?: string; page_id?: string };
      }[];
    }>('POST', '/search', {
      query: title,
      filter: { property: 'object', value: 'database' },
      page_size: 20,
    });
    const norm = (s: string) => s.replaceAll('-', '');
    const hit = res.results.find(
      (r) =>
        (r.title ?? []).map((t) => t.plain_text ?? '').join('') === title &&
        r.parent?.type === 'page_id' &&
        norm(r.parent.page_id ?? '') === norm(this.parentPageId),
    );
    return hit?.id ?? null;
  }

  // Returns the database id for `kind` — from the state file, else by
  // adopting an existing database under the parent page, else by creating it.
  async ensureDatabase(kind: NotionDbKind, state: StateStore, forceResolve = false): Promise<string> {
    const existing = forceResolve ? null : state.notionDbId(kind);
    if (existing) return existing;
    const [title, properties] = DB_DEFS[kind];
    const id = (await this.findDatabaseByTitle(title)) ?? (await this.createDatabase(title, properties));
    state.setNotionDbId(kind, id);
    return id;
  }

  // Run `op` against the cached database id, and if Notion says that
  // database no longer exists, forget the id, resolve it again (adopt by
  // title or recreate) and retry once.
  //
  // Without this a database deleted or moved in Notion poisons the state
  // file permanently: the stale id is cached forever and every write 404s
  // until someone edits the file by hand. Retry once only — a second
  // object_not_found means the problem is the page or the token, not the id.
  async withDatabase<T>(
    kind: NotionDbKind,
    state: StateStore,
    op: (databaseId: string) => Promise<T>,
  ): Promise<T> {
    try {
      return await op(await this.ensureDatabase(kind, state));
    } catch (err) {
      if (!isMissingObject(err)) throw err;
      this.log.warn({ kind }, 'Notion database id is stale — re-resolving and retrying once.');
      state.clearNotionDbId(kind);
      return op(await this.ensureDatabase(kind, state, true));
    }
  }

  private async createPage(
    databaseId: string,
    properties: Record<string, unknown>,
    children?: unknown[],
  ): Promise<{ id: string; url: string }> {
    const body: Record<string, unknown> = { parent: { database_id: databaseId }, properties };
    if (children && children.length > 0) body.children = children;
    return this.request<{ id: string; url: string }>('POST', '/pages', body);
  }

  // ---- Notes ----

  async addNote(
    state: StateStore,
    note: { title: string; content: string; kind: string; tags: string[] },
  ): Promise<{ url: string }> {
    const paragraphs = contentToBlocks(note.content);
    const page = await this.withDatabase('notes', state, (db) =>
      this.createPage(
        db,
        {
          'כותרת': { title: richText(note.title) },
          'סוג': { select: { name: note.kind.replaceAll(',', ' ') } },
          ...(note.tags.length > 0
            ? { 'תגיות': { multi_select: note.tags.slice(0, 10).map((t) => ({ name: t.replaceAll(',', ' ') })) } }
            : {}),
        },
        paragraphs,
      ),
    );
    return { url: page.url };
  }

  async listNotes(
    state: StateStore,
    opts: { titleMatch?: string | undefined; limit?: number | undefined },
  ): Promise<NotionNote[]> {
    const body: Record<string, unknown> = {
      page_size: Math.min(opts.limit ?? NOTES_LIST_CAP, NOTES_LIST_CAP),
      sorts: [{ timestamp: 'created_time', direction: 'descending' }],
    };
    if (opts.titleMatch) {
      body.filter = { property: 'כותרת', title: { contains: opts.titleMatch } };
    }
    const res = await this.withDatabase('notes', state, (db) =>
      this.request<{ results: WirePage[] }>('POST', `/databases/${db}/query`, body),
    );
    return res.results.map((p) => ({
      title: plainText(p.properties?.['כותרת']) || '(ללא כותרת)',
      kind: p.properties?.['סוג']?.select?.name ?? 'פתק',
      createdIso: p.created_time ?? '',
      url: p.url ?? '',
    }));
  }

  // ---- Generic pages (free-form workspace access for the agent) ----

  // Title search over everything shared with the integration — pages and
  // databases alike. Notion's search is fuzzy; results come back by relevance.
  async search(query: string): Promise<NotionSearchHit[]> {
    const res = await this.request<{
      results: (WirePage & { object?: string; title?: { plain_text?: string }[] })[];
    }>('POST', '/search', { query, page_size: SEARCH_RESULTS_CAP });
    return res.results.map((r) => ({
      id: r.id,
      object: r.object === 'database' ? 'database' : 'page',
      title:
        r.object === 'database'
          ? (r.title ?? []).map((t) => t.plain_text ?? '').join('')
          : pageTitle(r),
      url: r.url ?? '',
    }));
  }

  // A free-form page under any parent page (default: the bot's root page).
  async createSubPage(opts: {
    parentPageId: string | null;
    title: string;
    content: string;
  }): Promise<{ id: string; url: string }> {
    const children = contentToBlocks(opts.content);
    return this.request<{ id: string; url: string }>('POST', '/pages', {
      parent: { type: 'page_id', page_id: opts.parentPageId ?? this.parentPageId },
      properties: { title: { title: richText(opts.title) } },
      ...(children.length > 0 ? { children } : {}),
    });
  }

  async readPage(pageId: string): Promise<NotionPageContent> {
    const [page, blocks] = await Promise.all([
      this.request<WirePage>('GET', `/pages/${pageId}`),
      this.request<{ results: WireBlock[]; has_more: boolean }>(
        'GET',
        `/blocks/${pageId}/children?page_size=${PAGE_READ_BLOCK_CAP}`,
      ),
    ]);
    const lines: string[] = [];
    const childPages: { id: string; title: string }[] = [];
    for (const b of blocks.results) {
      const type = b.type ?? '';
      if (type === 'child_page') {
        childPages.push({ id: b.id, title: b.child_page?.title ?? '' });
        continue;
      }
      const line = blockToLine(
        type,
        b[type] as { rich_text?: { plain_text?: string }[]; title?: string; checked?: boolean } | undefined,
      );
      if (line) lines.push(line);
    }
    return { title: pageTitle(page), lines, childPages, truncated: blocks.has_more };
  }

  async appendToPage(pageId: string, content: string): Promise<void> {
    const children = contentToBlocks(content);
    if (children.length === 0) return;
    await this.request('PATCH', `/blocks/${pageId}/children`, { children });
  }
}

// Title and schema of the notes database, created under the parent page.
const DB_DEFS: Record<NotionDbKind, [string, Record<string, unknown>]> = {
  notes: [
    'פתקים ורעיונות · צ׳יקו',
    {
      'כותרת': { title: {} },
      'סוג': { select: {} },
      'תגיות': { multi_select: {} },
    },
  ],
};

export function createNotion(env: Env, log: Logger): NotionClient | null {
  if (!env.NOTION_API_KEY || !env.NOTION_PARENT_PAGE_ID) return null;
  return new NotionClient(env.NOTION_API_KEY, env.NOTION_PARENT_PAGE_ID, log.child({ module: 'notion' }));
}
