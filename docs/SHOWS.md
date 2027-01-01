# Daily podcast and news

`.github/workflows/daily-shows.yml` runs `scripts/daily-shows.mjs` at 01:30 UTC each day, and by hand from the Actions tab.

1. Read the publisher feeds. A model picks a story by its number, so the title and link stay as published.
2. Open the article and write a script from it: two hosts for the podcast, one presenter for news.
3. Check the script against the article. A script with an unsupported claim is written again.
4. Record each line, draw one picture for each segment, and join the recording with ffmpeg.
5. Send it to `POST /api/shows`. The site stores the files in Cloudinary and adds a row to `shows`.

A day that already has an episode is skipped. If a run fails, the site keeps the last episode.

## Setup

- Apply migration `0011_shows.sql`.
- Set `CLOUDINARY_*` and `CRON_SECRET` on the Worker.
- Add two GitHub Actions secrets: `POLLINATIONS_API_KEY`, and `CRON_SECRET` with the same value.

## By hand

```bash
npm run shows -- news --dry        # files in tmp/shows, nothing sent
npm run shows -- podcast           # make and publish today's episode
npm run shows -- podcast --replace # make it again
```
