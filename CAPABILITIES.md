# צ׳יקו — What He Can Do

A cheat sheet of everything the bot understands, with example phrases. Talk to him naturally in Hebrew (or English) — text, **voice note**, or **photo** — in the bound WhatsApp group or your DM.

---

## 📅 Calendar

| What | Say for example |
|---|---|
| Create an event | "קבע רופא שיניים מחר ב-10" |
| Create a recurring event | "חוג כדורסל כל יום שלישי ב-18:00" |
| Birthdays (auto-repeat yearly) | "יום הולדת לסמי ב-20 בנובמבר" |
| What's on the schedule | "מה יש לי היום / מחר / השבוע?" |
| Find an event by name (no date needed) | "מתי יום ההולדת של סמי?", "מתי התור לרופא?" |
| Move / rename / relocate | "תזיז את הפגישה לחמישי ב-12" |
| Cancel an event | "תבטל את התור לרופא" |
| Find free time | "מתי אני פנוי ביום רביעי?", "תמצא לי שעה לספורט השבוע" |
| Invite people to an event | "תקבע פגישה עם יניב מחר ב-11 ותשלח לו הזמנה" |
| Undo the last calendar action | "בטל את מה שעשית", "טעות, תחזיר" |

Replies always include the day of week ("יום שישי · 20/11 · 10:00"), and he warns about conflicts when booking.

## ⏰ Reminders

- "תזכיר לי ב-16:00 לאכול תפוח" — one-time ping at a specific moment
- "תזכיר לי כל יום ב-8 לקחת כדור" — daily / weekly / monthly recurrence
- "אילו תזכורות יש לי?" · "בטל את התזכורת על הכדור"
- "תזיז את התזכורת לשמונה" — changes the time without losing the recurrence
- Reply "כבר שתיתי" or "עוד שעה" straight after a reminder fires and he knows what you mean — his own proactive messages are part of the conversation now

Rule of thumb: something you *attend* goes on the calendar; a *ping to do something* is a reminder.

## ✅ Todos

- "תוסיף משימה לקנות מתנה לאמא" — tasks with no date/time
- "צריך לשלם ארנונה עד ראשון" — a task with a deadline
- "מה המשימות שלי?" · "מה דחוף?" · "מה באיחור?"
- "סיימתי עם המתנה" — marks done · "תמחק את המשימה" — removes it entirely
- "תעביר את זה למחר" · "תוריד את התאריך" — moves or clears a deadline

Backed by Google Tasks — you'll see the same list in the Google Tasks app. The
morning digest leads with whatever is overdue or due today.

## 🛒 Shopping List

- "תוסיף חלב וביצים לקניות"
- "מה חסר?" / "מה ברשימת קניות?"
- "קניתי את החלב" — removes one item · "קניתי הכל" — clears the list

Separate "קניות" list in Google Tasks, kept apart from todos.

## 💸 Money

### Recording
- "קניתי דלק ב-250" — records an expense (category auto-matched to your existing ones)
- **Send a photo of a receipt** — he reads it and records the total, business and category
- "קיבלתי 350 מוולט" / "נכנסה משכורת 9200" — records income
- "טעיתי, זה היה 40 ולא 400" · "תמחק את ההוצאה האחרונה" — fix or delete an expense
- "תשנה את קנאביס רפואי לקנאביס" — renames the category and moves every past expense with it
- "כל מה שרשמת באחר החודש זה דלק" — moves a whole batch between categories
- "תמחק את ההכנסה הכפולה" · "זה היה 350 ולא 250" — fix or delete an income, the same way
- Say the same amount twice by mistake and he stops to ask instead of recording it twice

### Budgets & plan
- "שים תקציב 2500 לאוכל" — monthly budget per category
- "המשכורת שלי 9000" / "רוצה לחסוך 900 בחודש" — the monthly plan
- "עשיתי מנוי לנטפליקס ב-30" / "ביטלתי את הפריים" — recurring costs
- "קניתי מחשב ב-24 תשלומים של 601" — installments (auto-expire at the last payment)

### Asking
- "כמה הוצאתי החודש?" / "כמה על דלק?" / "כמה הוצאתי על נאפיס?" — by category or by free text
- "כמה נשאר לי בתקציב?" / "איפה אני עומד החודש?"
- "כמה מותר לי להוציא היום?" — safe-to-spend based on the plan
- "מה הקבועות שלי?" — itemized fixed costs
- "איך אני יכול לחסוך?" — concrete suggestions from your actual numbers

The financial month follows your credit-card billing cycle (starts on the 10th), not the calendar month. He alerts once when a budget hits 80% / 100%, and flags unusually large expenses.

Everything money lives in one Google Sheet — the `Expenses`, `Incomes`, `Budgets`, `Plan` and `Recurring` tabs — and nowhere else. Every number he quotes is read from there when you ask, never remembered from earlier in the conversation.

## 📧 Email

| What | Say for example |
|---|---|
| Check the inbox | "יש מיילים חשובים היום?", "הגיע משהו מהבנק?" |
| Read / summarize one | "מה כתוב במייל מחברת החשמל?" |
| Reply or send | "תענה לה שזה מאושר", "שלח מייל ל..." — he shows the draft and sends **only after you confirm** |
| Move to a folder | "תעביר את המייל מאמזון לתיקיית קניות" |
| Auto-sort future mail | "שכל המיילים מאמזון ילכו לתיקיית קניות" — creates a Gmail filter |
| Mark as read / archive | "תסמן הכל כנקרא", "תעשה סדר בתיבה" |

A bill or receipt he finds in email — he offers to record it as an expense (only after you say yes). He can never permanently delete mail.

## 👥 Contacts

- "תשלח מייל לאמא" · "מה המספר של יניב" — looks the person up in your Google Contacts instead of asking you for the address every time
- Covers saved contacts and people you've corresponded with. Read-only — he never edits your contacts.

Setup: `GOOGLE_CONTACTS_REFRESH_TOKEN` (scope `contacts.readonly`).

## 🌐 Web Search

- "מה קורה עם המחאות היום?" · "כמה עולה אייפון 17?" · "האם המסעדה הזאת כשרה?" · "מתי המשחק של מכבי?"
- He searches the internet on his own when the answer needs fresh or external information — news, prices, opening hours, facts newer than his training
- Answers stay short and in his voice, with the source mentioned when it matters

Built into the Claude API — no extra setup or key needed.

## 📈 Investing

- "מה עם המניה של אפל?" · "כמה עומד ביטקוין?" — live prices, daily change, company info
- "מה קורה בשוק?" · "תמליץ על מניה" — market snapshot: indexes, crypto, biggest movers, headlines, and 2-3 tickers worth researching (ideas, not financial advice)
- "איך בכלל קונים מניה?" — walks you through opening a brokerage account, order types, and Israeli tax basics

Powered by Finnhub (quotes + news) and Financial Modeling Prep (movers, indexes, crypto); requires `FINNHUB_API_KEY` + `FMP_API_KEY` (both free).

## 📓 Notion

- **Ideas & notes**: "יש לי רעיון — תרשום לך..." — saved as a page in a "פתקים ורעיונות" database, with a title, type and tags. "מה הרעיונות שרשמתי?" lists them back.
- **Pages**: "תוסיף לדף רעיונות לצ׳יקו", "מה כתוב בדף של הטיול?" — searches your workspace, reads pages, creates sub-pages and appends to existing ones. Only content shared with the integration is visible.
- **Not money**: expenses and incomes live in the Google Sheet and nowhere else. Every number the bot quotes is read from that sheet at the moment you ask.

Setup: a Notion integration token + one shared parent page (`NOTION_API_KEY`, `NOTION_PARENT_PAGE_ID`) — the bot creates its notes database there by itself.

## 🧠 Memory

- "תזכור שההורים שלי גרים בחיפה" — saves stable personal facts, used naturally later
- Corrections update the memory ("הם עברו לתל אביב")
- **Time-boxed rules retire themselves**: "כל הוצאה בחופשה שנגמרת ב-31.8 תיכנס לחופשה לרודוס" is saved with an end date and drops itself on 1.9 — so a rule can't quietly fire a year later. Facts with no end date are permanent, as before.

## 🎤 Voice & 📷 Photos

- **Voice notes** — transcribed (Hebrew-aware) and handled like text; he echoes "שמעתי: ..." so you can catch mishearings. Up to 3 minutes.
- **Photos** — receipts become expenses; anything else (event flyer, note) he reads and responds to.

---

## 🔔 Messages He Sends On His Own

| When | What |
|---|---|
| Every morning 07:30 | **Morning digest** — today's agenda, open todos, and "safe to spend today", in one message (written in his own words) |
| Sunday 07:30 | **The same digest, extended** — week ahead + last week's spending folded in. No separate weekly-review message |
| 1 hour before events | **Event reminder** |
| A few days before a birthday | **Gift nudge** — "יום הולדת לסמי בעוד 3 ימים. יש מתנה?" |
| Every evening 21:00 | **Evening preview** — tomorrow at a glance (except Saturday) |
| Saturday 20:00 | **Weekly expense summary** — vs. the week before, with monthly pace, plus tomorrow's preview in the same message |
| The 10th, 09:00 | **Monthly summary** — the billing cycle that just closed vs. budgets |
| After notable events | **Follow-up** — "רופא שיניים — נו, איך היה?" (doctor, interview, test…) |
| Up to 2×/day, 08:00–22:00 | **Urgent-email alert** — only mail that loses value if it waits: something arriving today, a deadline within 24h, a failed payment. Newsletters and promos are never pinged |
| Folded into the digest/preview | **Everything else from the inbox** — bills, appointments and the rest ride along with a message he was sending anyway, never on their own |

Markets are on demand only — ask and he answers; he no longer sends a daily brief.

Times are configurable via env vars (`DIGEST_TIME`, `EVENING_PREVIEW_TIME`, …).

---

## ⚙️ Admin & Under the Hood

- `/bind` in a group (owner only) — binds the bot to that group; otherwise he answers your DM
- Only you (and the bound group) are ever answered; strangers are ignored
- Every conversation turn is logged to `transcripts.jsonl` on the server for debugging:
  `fly ssh console -C "tail -20 /data/wa-auth/transcripts.jsonl"`
- Stack: WhatsApp (Baileys) · Claude Sonnet agent with ~46 tools · Google Calendar / Sheets / Tasks / Gmail / Contacts · Finnhub + FMP market data · Gemini for voice transcription · Fly.io
