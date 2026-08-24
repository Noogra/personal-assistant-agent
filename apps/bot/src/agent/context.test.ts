import { describe, expect, it } from 'vitest';
import { renderAgentContext, type AgentContext } from './context.js';

function ctx(over: Partial<AgentContext> = {}): AgentContext {
  return {
    currentIsoJerusalem: '2026-08-20T16:05:00+03:00',
    message: 'כבר שתיתי',
    memoryFacts: [],
    knownEvents: [],
    openTodos: [],
    expenseCategories: [],
    recurringCosts: [],
    recentTurns: [],
    ...over,
  };
}

describe('renderAgentContext', () => {
  it('renders a bot-initiated turn without inventing a user line', () => {
    const out = renderAgentContext(
      ctx({
        recentTurns: [
          { user: null, bot: 'תשתה מים.' },
          { user: 'מה יש לי מחר', bot: 'שום דבר.' },
        ],
      }),
    );
    const conversation = out.slice(out.indexOf('Recent conversation'));
    expect(conversation).toContain('Bot:  תשתה מים.');
    expect(conversation).toContain('User: מה יש לי מחר');
    // The reminder had no user half — nothing may be fabricated for it.
    expect(conversation).not.toContain('User: null');
    expect(conversation.match(/User:/g)).toHaveLength(1);
  });

  it('lists reminders that just fired, with how long ago and whether they repeat', () => {
    const out = renderAgentContext(
      ctx({
        recentReminderFires: [
          { text: 'לשתות מים', recurrence: 'none', minutesAgo: 2 },
          { text: 'לקחת כדור', recurrence: 'daily', minutesAgo: 40 },
        ],
      }),
    );
    expect(out).toContain('2 minutes ago: לשתות מים (one-off, already removed)');
    expect(out).toContain('40 minutes ago: לקחת כדור (repeats daily)');
  });

  it('says nothing about reminders when none fired', () => {
    expect(renderAgentContext(ctx())).not.toContain('just went off');
    expect(renderAgentContext(ctx({ recentReminderFires: [] }))).not.toContain('just went off');
  });

  it('always ends with the user message, after the context', () => {
    const out = renderAgentContext(
      ctx({ recentReminderFires: [{ text: 'לשתות מים', recurrence: 'none', minutesAgo: 2 }] }),
    );
    expect(out.trimEnd().endsWith('User message (Hebrew):\nכבר שתיתי')).toBe(true);
  });
});
