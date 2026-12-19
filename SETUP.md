# Cellar Ledger: setup

A standalone version of Cellar Ledger. The page is hosted on GitHub Pages, sign-ins and data live in Supabase,
and a small Supabase server function calls Claude with your Anthropic API key, which never reaches anyone's phone.

## What's in here

| File | What it is |
|---|---|
| `index.html` | The app |
| `backend.js` | Sign-in screen, saving to Supabase, label photos, calls to the server function |
| `config.js` | Your Supabase project URL and publishable key (both public by design) |
| `supabase/schema.sql` | Database tables, privacy rules, photo storage, invite list, daily limit |
| `supabase/functions/claude/index.ts` | The server function that talks to Claude |
| `vendor/` | Supabase and barcode-scanner libraries, served from here instead of a CDN |

## One-time setup

1. **Supabase project.** Create a free project at supabase.com.
2. **Database.** SQL Editor > New query. Paste `supabase/schema.sql`, change `YOUR-EMAIL@example.com` on the last line to your email, and click Run.
3. **Email sign-in.** Authentication > Sign In / Providers > Email. Turn off **Confirm email** and save. (Supabase's free email service only sends a few emails an hour, so the app doesn't rely on email.)
4. **Server function.** Edge Functions > Deploy a new function > Via Editor. Name it `claude`, replace the sample code with `supabase/functions/claude/index.ts`, and click Deploy.
5. **API key.** Edge Functions > Secrets. Add `ANTHROPIC_API_KEY` with your key from platform.claude.com.
6. **Config.** Put your Project URL and publishable key in `config.js`.
7. **Hosting.** Make the GitHub repository public, then Settings > Pages > Deploy from branch `main`, folder `/ (root)`.
8. **Reset links.** Supabase > Authentication > URL Configuration. Set Site URL to the GitHub Pages address.

## Inviting a friend

In Supabase, SQL Editor:

```sql
insert into public.allowed_emails (email) values (lower('friend@example.com'));
```

Then send them the app's address. They choose **Create an account** with that email. Each person's cellar is private to them.
To remove someone: `delete from public.allowed_emails where email = 'friend@example.com';`

## Costs and limits

- Each person can make 150 Claude requests a day. Change the number in `claim_call` in `schema.sql` and run that function again.
- See usage per person per day: `select * from usage_summary;`
- Models: label reading and web lookups use `claude-sonnet-5-5`; the bottle chat and exchange rates use `claude-haiku-5-5`.
  To change them, add `MODEL_DEFAULT` or `MODEL_QUICK` under Edge Functions > Secrets (for example `claude-opus-5-5`).
- Set a monthly spend limit on your API key at platform.claude.com so costs can't run away.

## Moving data

Use **Backup** in the app's footer to download everything, label photos included, as one file.
If the last backup is more than 14 days old, a reminder bar at the top offers **Back up now** (on phones it opens the share sheet, so you can save straight to Files or iCloud Drive).
Change `BK_DAYS` in `index.html` to adjust the interval.
**Import backup** loads such a file into whoever is signed in.
