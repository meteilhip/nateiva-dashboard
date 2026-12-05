# R2 Backup and Archive Policy — Dec 4, 2026

Decided by the user, Dec 4, 2026. Purpose: back up all projects away from OVH in case
something happens to OVH, and keep school data retrievable for the years schools
actually ask about.

## Budget

- Total R2 spend must stay **under $10/month**. R2 standard storage is $0.015/GB-month
  with the first 10 GB free, so the ceiling is roughly 675 GB stored. Infrequent
  Access storage is $0.01/GB-month.

## Rolling backups (all projects, from OVH)

- **Daily** copies kept **14 days**
- **Weekly** copies kept **8 weeks**
- **Monthly** copies kept **12 months**

This ladder is deliberate: if backups ever stop flowing, copies age out one step at a
time instead of the last copy expiring on a single short timer.

## School data archive (the long memory)

Schools mainly ask for two things from old data: **report card access** and
**trend / data analysis over 5 years**. The archive is built around that.

- **Years 0–3 (current year plus the last 3 years): HOT.** Data stays in the live
  system and in the standard backups — immediately accessible to the school.
- **After 3 years: INfrequent Access.** When a school year falls out of the 3-year
  window, its archive copy (students, results, report cards, the full year) moves to
  the R2 Infrequent Access class. It stays retrievable for report cards and for
  5-year trend analysis; retrieval is rare and charged per GB only when read.
- **Retention in Infrequent Access: at least 5 years** of history must remain
  available for trend analysis.
- **Pressure valve:** if the server is getting too big, the hot window is cut from
  3 years to **2 years** — years 2 and older move to Infrequent Access instead.
  The 5-year analysis reach does not change; only the speed of access to the
  third year does.

## Setup state

- R2 is **not yet enabled** on the Cloudflare account (checked Dec 4, 2026, 21:11 EST —
  Cloudflare answers "Please enable R2 through the Cloudflare Dashboard"). Enabling is
  a one-time dashboard step by the account owner, with a payment method on file.
- Once enabled, to be created and verified via the API:
  - the backup bucket with the rolling ladder lifecycle rules above,
  - the archive area with the 3-year → Infrequent Access transition and 5-year
    retention,
  - one folder per project (Natsela, NateivaLearn, Tracker, NEMT, Services, Dasasc,
    School Add-On, and the rest as they come).
- The sending side (a daily job on each OVH server: database dump + uploads → R2)
  needs server access and is prepared as a script for the deploy route.
