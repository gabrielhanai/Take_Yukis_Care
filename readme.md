# Take Yuki's Care

**A real-time pet commitment simulator.** Want a dog? Prove it: take care of Yuki, a white Pomeranian, every single day for 100 days in a row.

Take Yuki's Care runs on the real clock. Meals, cleaning and walks happen at real times of day, just like with a real dog. Keep it up for 100 consecutive days and you unlock a printable certificate to show your parents that you are ready for a pet of your own.

## Trailer

[![Watch the trailer](docs/trailer-poster.png)](https://take-yukis-care.vercel.app/trailer.mp4)

*Click the image to watch the 20-second trailer in your browser (made with [Remotion](https://www.remotion.dev)).*

## How to play

Every day, complete the three daily protocols:

| Protocol | Rule |
|---|---|
| **Three meals** | Feed Yuki 3 times. Wait at least 4 hours between meals and never more than 8 hours after the first one. |
| **Cleaning** | Yuki pees at 10:00, 15:00 and 19:00 and poops at 13:00. Clean the floor within 30 minutes. |
| **15-minute walk** | A bone pops up on the sidewalk. Tap or click it (or press its letter on a keyboard) within 5 seconds to keep Yuki walking. |

Miss something and the streak resets to 0. That day no longer counts, and your new streak starts the next day. Times follow your own device's clock and time zone.

There is no login: your game is saved in your browser (one game per browser).

The game is available in **English** (default), **Brazilian Portuguese** and **Spanish**, and has a light and a dark theme. Both choices are remembered in your browser.

## Tech stack

- **Backend:** Python + Flask (`app.py`)
- **Database:** PostgreSQL ([Neon](https://neon.com)) in production, SQLite locally
- **Frontend:** plain HTML, CSS and JavaScript (`templates/`, `public/static/`)
- **Hosting:** [Vercel](https://vercel.com) (Flask as a serverless function, static files from `public/`)
- **Translations:** `i18n.py` (one place for every text in the three languages)

## Run it locally

```bash
python -m venv .venv
# Windows: .venv\Scripts\activate   |   macOS/Linux: source .venv/bin/activate
pip install -r requirements.txt
python app.py
```

Open http://localhost:5000. Locally the game uses a SQLite file (`yukicare_local.db`). To use Postgres instead, set `DATABASE_URL`.

## Testing controls

Waiting real hours to test a feature is no fun, so the game has archived testing controls: jump to the next pee/poop, skip the meal cooldown, finish the walk, set a 100-day streak and reset the game.

They are **off by default** and only turn on in local development:

- `python app.py` turns them on automatically;
- `YUKI_TEST_CONTROLS=1` turns them on anywhere, `YUKI_TEST_CONTROLS=0` forces them off.

In production (Vercel) the app is imported instead of run, so the controls and their `/api/demo` route do not exist.

## Deploy

The project is ready for Vercel: connect the repository, add a Neon Postgres database from the Vercel Marketplace (it sets `DATABASE_URL`) and deploy. The tables are created automatically on the first request.

## Origin

Take Yuki's Care started as a final project idea for Harvard's CS50x and grew into a standalone game.

## Credits

- Sprites (Yuki and the room items) and the sidewalk image: made by me with [PixelLab](https://www.pixellab.ai)
- Theme and language icons: [Lucide](https://lucide.dev) (ISC license)

## License

[PolyForm Noncommercial 1.0.0](LICENSE).

- **Noncommercial use is free:** you can use, change and share this project for study, hobby projects, teaching and other noncommercial purposes. Keep the license and the `Required Notice` line from the `LICENSE` file.
- **Commercial use needs a separate license:** if you want to use this project, or work based on it, to make money, contact me first through [my GitHub profile](https://github.com/gabrielhanai). A commercial license includes a share of the revenue, agreed in writing.

Versions published before this change (up to commit `e221414`) were released under the MIT license.
