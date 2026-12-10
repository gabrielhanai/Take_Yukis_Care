import os
import json
import math
import re
import sqlite3
import uuid
from datetime import datetime, date, time, timedelta, timezone
from urllib.parse import unquote
from zoneinfo import ZoneInfo
from flask import Flask, g, render_template, jsonify, request, send_from_directory, redirect, url_for

import i18n

# 1. CONFIGURATION & CONSTANTS
app = Flask(__name__, static_folder="public/static", static_url_path="/static")
BASE_DIR = os.path.dirname(os.path.abspath(__file__))
ASSETS_DIR = os.path.join(BASE_DIR, "public", "assets")

# Production (Vercel) uses Postgres (Neon) through DATABASE_URL; local runs fall back to SQLite.
DATABASE_URL = os.environ.get("DATABASE_URL") or os.environ.get("POSTGRES_URL")
SQLITE_PATH = os.path.join(BASE_DIR, "yukicare_local.db")

# Each browser gets its own game through this cookie (no login).
PLAYER_COOKIE = "yuki_pid"
TZ_COOKIE = "yuki_tz"
LANG_COOKIE = "yuki_lang"  # en (default), pt-BR or es; set by the language menu
COOKIE_MAX_AGE = 60 * 60 * 24 * 365 * 2
UUID_RE = re.compile(r"^[0-9a-f]{32}$")

# Testing controls (time jumps, 100-day streak, resets) are archived and OFF by default.
# They turn on only for local development: running `python app.py`, or YUKI_TEST_CONTROLS=1.
# YUKI_TEST_CONTROLS=0 forces them off. On Vercel the app is imported, so they stay off.
_tc_env = os.environ.get("YUKI_TEST_CONTROLS", "")
TEST_CONTROLS = _tc_env == "1" or (_tc_env == "" and __name__ == "__main__")

SCHEDULED_WASTES = [
    ("pee_10", "pee", 10, 0, "10:00 AM Pee"),
    ("poop_13", "poop", 13, 0, "01:00 PM Poop"),
    ("pee_15", "pee", 15, 0, "03:00 PM Pee"),
    ("pee_19", "pee", 19, 0, "07:00 PM Pee"),
]
SCHEDULED_KEYS = {w[0] for w in SCHEDULED_WASTES}
CANONICAL_TIMES = {k: f"{h:02d}:{m:02d}" for k, _, h, m, _ in SCHEDULED_WASTES}


# 2. DATABASE, PLAYER & SIMULATED CLOCK
class DB:
    """Thin wrapper so the same SQL (with ? placeholders) runs on SQLite and Postgres."""

    def __init__(self):
        self.pg = bool(DATABASE_URL)
        if self.pg:
            import psycopg
            from psycopg.rows import dict_row
            self.conn = psycopg.connect(DATABASE_URL, row_factory=dict_row)
        else:
            # timeout=15 prevents "database is locked" errors during concurrent 3s polling + button clicks
            self.conn = sqlite3.connect(SQLITE_PATH, timeout=15.0)
            self.conn.row_factory = sqlite3.Row
            self.conn.execute("PRAGMA journal_mode=WAL;")
            self.conn.execute("PRAGMA busy_timeout=15000;")

    def execute(self, sql, params=()):
        if self.pg:
            sql = sql.replace("?", "%s")
        return self.conn.execute(sql, params)

    def commit(self):
        self.conn.commit()

    def __enter__(self):
        return self

    def __exit__(self, exc_type, exc, tb):
        if exc_type is None:
            self.conn.commit()
        else:
            self.conn.rollback()
        self.conn.close()


def get_db():
    return DB()


_schema_ready = False


def init_db():
    """Creates the tables once per process (cheap no-op afterwards)."""
    global _schema_ready
    if _schema_ready:
        return
    with get_db() as conn:
        serial = "BIGSERIAL PRIMARY KEY" if conn.pg else "INTEGER PRIMARY KEY AUTOINCREMENT"
        conn.execute("""
            CREATE TABLE IF NOT EXISTS player (
                id TEXT PRIMARY KEY,
                child_name TEXT DEFAULT 'Future Dog Owner',
                welcomed INTEGER DEFAULT 0,
                streak INTEGER DEFAULT 0,
                best_streak INTEGER DEFAULT 0,
                game_date TEXT,
                tz TEXT DEFAULT 'UTC',
                streak_broken_reason TEXT DEFAULT NULL,
                simulated_seconds_offset INTEGER DEFAULT 0,
                created_at TEXT
            )
        """)
        conn.execute("""
            CREATE TABLE IF NOT EXISTS daily_progress (
                player_id TEXT NOT NULL,
                day_date TEXT NOT NULL,
                feed_count INTEGER DEFAULT 0,
                last_feed_ts TEXT DEFAULT NULL,
                walk_seconds INTEGER DEFAULT 0,
                day_completed INTEGER DEFAULT 0,
                day_failed INTEGER DEFAULT 0,
                PRIMARY KEY (player_id, day_date)
            )
        """)
        conn.execute(f"""
            CREATE TABLE IF NOT EXISTS waste_events (
                id {serial},
                player_id TEXT NOT NULL,
                day_date TEXT,
                waste_key TEXT,
                waste_type TEXT,
                spawn_time TEXT,
                cleaned INTEGER DEFAULT 0,
                cleaned_at TEXT DEFAULT NULL,
                failed INTEGER DEFAULT 0,
                UNIQUE (player_id, day_date, waste_key)
            )
        """)
        # Older local databases were created before day_failed existed
        if conn.pg:
            conn.execute("ALTER TABLE daily_progress ADD COLUMN IF NOT EXISTS day_failed INTEGER DEFAULT 0")
        else:
            cols = {r["name"] for r in conn.execute("PRAGMA table_info(daily_progress)").fetchall()}
            if "day_failed" not in cols:
                conn.execute("ALTER TABLE daily_progress ADD COLUMN day_failed INTEGER DEFAULT 0")
    _schema_ready = True


def zone(name):
    """ZoneInfo for a valid IANA name; plain UTC otherwise (works even without tzdata)."""
    try:
        return ZoneInfo(name)
    except Exception:
        return timezone.utc


def valid_tz(name):
    try:
        ZoneInfo(name)
        return True
    except Exception:
        return False


@app.before_request
def identify_player():
    pid = request.cookies.get(PLAYER_COOKIE, "")
    g.new_player_cookie = not UUID_RE.match(pid)
    g.pid = uuid.uuid4().hex if g.new_player_cookie else pid
    tz = unquote(request.cookies.get(TZ_COOKIE, ""))
    g.browser_tz = tz if tz and valid_tz(tz) else None
    g.tz = g.browser_tz or "UTC"
    g.lang = i18n.normalize_lang(request.cookies.get(LANG_COOKIE, ""))


def tr(key, **params):
    """Translates a message into the language chosen in this browser."""
    return i18n.t(g.lang, key, **params)


def reason_json(key, **params):
    """Streak-loss reasons are stored as a key + parameters, so they show in the current language."""
    return json.dumps({"key": key, "params": params})


def reason_text(raw):
    if not raw:
        return None
    try:
        data = json.loads(raw)
        params = dict(data.get("params", {}))
    except (ValueError, AttributeError):
        return raw  # reasons saved before translations existed
    if "missing" in params:
        items = [tr(k, **p) for k, p in params["missing"]]
        params["missing"] = ", ".join(items) or tr("srv.missing_all")
    if "waste" in params:
        params["waste"] = tr(f"srv.waste_{params['waste']}")
    if "date" in params:
        try:
            params["date"] = i18n.format_date(g.lang, date.fromisoformat(params["date"]))
        except ValueError:
            pass
    return tr(data["key"], **params)


@app.after_request
def store_player_cookie(response):
    if getattr(g, "new_player_cookie", False):
        response.set_cookie(
            PLAYER_COOKIE, g.pid, max_age=COOKIE_MAX_AGE, httponly=True,
            samesite="Lax", secure=bool(os.environ.get("VERCEL"))
        )
    return response


def ensure_player(conn):
    """Creates this browser's player on first use and keeps its time zone in sync with the browser."""
    tz = g.browser_tz or "UTC"
    today = datetime.now(zone(tz)).date().isoformat()
    conn.execute(
        "INSERT INTO player (id, game_date, tz, created_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING",
        (g.pid, today, tz, datetime.now(timezone.utc).isoformat())
    )
    row = conn.execute("SELECT tz FROM player WHERE id = ?", (g.pid,)).fetchone()
    if g.browser_tz and row["tz"] != g.browser_tz:
        conn.execute("UPDATE player SET tz = ? WHERE id = ?", (g.browser_tz, g.pid))
    elif not g.browser_tz and row["tz"] and valid_tz(row["tz"]):
        g.tz = row["tz"]
    conn.commit()


def real_now():
    """Wall-clock time in the player's own time zone (naive, like the rest of the game)."""
    return datetime.now(zone(g.tz)).replace(tzinfo=None)


def get_now(conn):
    row = conn.execute("SELECT simulated_seconds_offset FROM player WHERE id = ?", (g.pid,)).fetchone()
    sec = (row["simulated_seconds_offset"] or 0) if row else 0
    return real_now() + timedelta(seconds=int(sec))


def set_simulated_datetime(conn, target_dt, update_current_date=True):
    # ceil so the jump never lands a fraction of a second BEFORE the target (the waste would not spawn yet)
    sec = math.ceil((target_dt - real_now()).total_seconds())
    if update_current_date:
        conn.execute(
            "UPDATE player SET simulated_seconds_offset=?, game_date=? WHERE id=?",
            (sec, target_dt.date().isoformat(), g.pid)
        )
    else:
        conn.execute("UPDATE player SET simulated_seconds_offset=? WHERE id=?", (sec, g.pid))


# 3. GAME RULES & EVALUATION ENGINE
# Every query is scoped to the current browser's player (g.pid).
def get_player(conn):
    return conn.execute("SELECT * FROM player WHERE id = ?", (g.pid,)).fetchone()


def get_progress(conn, day_str):
    return conn.execute(
        "SELECT * FROM daily_progress WHERE player_id = ? AND day_date = ?", (g.pid, day_str)
    ).fetchone()


def ensure_daily_records(conn, day_str, grace_for_past_events=False):
    conn.execute(
        "INSERT INTO daily_progress (player_id, day_date) VALUES (?, ?) ON CONFLICT DO NOTHING",
        (g.pid, day_str)
    )
    conn.execute(
        "DELETE FROM waste_events WHERE player_id = ? AND waste_key IN ('demo_pee', 'demo_poop')", (g.pid,)
    )
    now = get_now(conn)

    for w_key, w_type, hr, mn, _ in SCHEDULED_WASTES:
        spawn_dt = datetime.combine(date.fromisoformat(day_str), time(hr, mn))
        if grace_for_past_events and now > spawn_dt + timedelta(minutes=25):
            conn.execute("""
                INSERT INTO waste_events (player_id, day_date, waste_key, waste_type, spawn_time, cleaned, cleaned_at, failed)
                VALUES (?, ?, ?, ?, ?, 1, ?, 0) ON CONFLICT DO NOTHING
            """, (g.pid, day_str, w_key, w_type, spawn_dt.isoformat(), now.isoformat()))
        else:
            conn.execute("""
                INSERT INTO waste_events (player_id, day_date, waste_key, waste_type, spawn_time)
                VALUES (?, ?, ?, ?, ?) ON CONFLICT DO NOTHING
            """, (g.pid, day_str, w_key, w_type, spawn_dt.isoformat()))
    conn.commit()


def restart_current_day_cleanly(conn, forgive_missed):
    """
    Clears streak_broken_reason so the player is not re-trapped in the streak-reset modal.

    forgive_missed=True (first welcome only): wastes that happened before the player
    started are counted as done, so joining at 4 PM still allows completing today.
    forgive_missed=False (after a streak was lost): missed wastes stay missed and the
    day stays failed, so it cannot be completed and the new streak starts tomorrow.
    """
    now = get_now(conn)
    today_str = now.date().isoformat()

    conn.execute(
        "UPDATE player SET streak_broken_reason = NULL, game_date = ? WHERE id = ?",
        (today_str, g.pid)
    )
    conn.execute("""
        INSERT INTO daily_progress (player_id, day_date, feed_count, last_feed_ts, walk_seconds, day_completed)
        VALUES (?, ?, 0, NULL, 0, 0)
        ON CONFLICT (player_id, day_date) DO NOTHING
    """, (g.pid, today_str))
    if forgive_missed:
        conn.execute(
            "UPDATE daily_progress SET day_completed = 0, day_failed = 0 WHERE player_id = ? AND day_date = ?",
            (g.pid, today_str)
        )

    # If fasting window was what broke the streak, reset last_feed_ts safely so it doesn't re-trigger
    prog = get_progress(conn, today_str)
    if prog and 0 < prog["feed_count"] < 3 and prog["last_feed_ts"]:
        elapsed = (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds()
        if elapsed > 8 * 3600 or elapsed < 0:
            conn.execute(
                "UPDATE daily_progress SET last_feed_ts = ? WHERE player_id = ? AND day_date = ?",
                ((now - timedelta(hours=4, minutes=1)).isoformat(), g.pid, today_str)
            )

    ensure_daily_records(conn, today_str, grace_for_past_events=forgive_missed)
    if not forgive_missed:
        conn.commit()
        return

    # Forgive waste events from before the player started, so the first day is still winnable
    for w_key, _, hr, mn, _ in SCHEDULED_WASTES:
        dt = datetime.combine(now.date(), time(hr, mn))
        if now > dt + timedelta(minutes=25):
            conn.execute("""
                UPDATE waste_events
                SET spawn_time = ?, cleaned = 1, cleaned_at = COALESCE(cleaned_at, ?), failed = 0
                WHERE player_id = ? AND day_date = ? AND waste_key = ? AND (failed = 1 OR cleaned = 0)
            """, (dt.isoformat(), now.isoformat(), g.pid, today_str, w_key))
        else:
            conn.execute("""
                UPDATE waste_events
                SET spawn_time = ?, failed = 0
                WHERE player_id = ? AND day_date = ? AND waste_key = ? AND failed = 1
            """, (dt.isoformat(), g.pid, today_str, w_key))

    conn.commit()


def reset_streak(conn, reason, day_str):
    """Breaks the streak and marks that day as failed: it can no longer count toward a new streak."""
    conn.execute("UPDATE player SET streak = 0, streak_broken_reason = ? WHERE id = ?", (reason, g.pid))
    conn.execute(
        "UPDATE daily_progress SET day_failed = 1 WHERE player_id = ? AND day_date = ?", (g.pid, day_str)
    )
    conn.commit()


def check_and_award_day_completion(conn, day_str):
    prog = get_progress(conn, day_str)
    if not prog or prog["day_completed"] == 1 or prog["day_failed"] == 1:
        return

    wastes = [
        w for w in conn.execute(
            "SELECT * FROM waste_events WHERE player_id = ? AND day_date = ?", (g.pid, day_str)
        ).fetchall()
        if w["waste_key"] in SCHEDULED_KEYS
    ]
    all_cleaned = len(wastes) == 4 and all(w["cleaned"] == 1 and w["failed"] == 0 for w in wastes)

    if prog["feed_count"] >= 3 and prog["walk_seconds"] >= 900 and all_cleaned:
        conn.execute(
            "UPDATE daily_progress SET day_completed = 1 WHERE player_id = ? AND day_date = ?", (g.pid, day_str)
        )
        conn.execute("""
            UPDATE player SET streak = streak + 1,
            best_streak = CASE WHEN best_streak > streak + 1 THEN best_streak ELSE streak + 1 END
            WHERE id = ?
        """, (g.pid,))
        conn.commit()


def evaluate_game_rules(conn):
    now = get_now(conn)
    today_str = now.date().isoformat()
    player = get_player(conn)
    if not player:
        return

    # Do not penalize players who haven't even completed the initial welcome screen yet
    if not bool(player["welcomed"]):
        conn.execute(
            "UPDATE player SET game_date = ?, streak_broken_reason = NULL WHERE id = ?", (today_str, g.pid)
        )
        ensure_daily_records(conn, today_str, grace_for_past_events=True)
        for w_key, _, hr, mn, _ in SCHEDULED_WASTES:
            dt = datetime.combine(now.date(), time(hr, mn))
            if now > dt + timedelta(minutes=25):
                conn.execute("""
                    UPDATE waste_events SET cleaned = 1, cleaned_at = ?, failed = 0
                    WHERE player_id = ? AND day_date = ? AND waste_key = ?
                """, (now.isoformat(), g.pid, today_str, w_key))
        conn.commit()
        return

    stored_date = player["game_date"]

    if stored_date != today_str:
        conn.execute(
            "UPDATE waste_events SET failed = 1 WHERE player_id = ? AND day_date = ? AND cleaned = 0",
            (g.pid, stored_date)
        )
        conn.commit()
        check_and_award_day_completion(conn, stored_date)

        prev = get_progress(conn, stored_date)
        if prev and prev["day_completed"] == 0:
            prev_wastes = conn.execute(
                "SELECT * FROM waste_events WHERE player_id = ? AND day_date = ?", (g.pid, stored_date)
            ).fetchall()
            cleaned_ok = sum(1 for w in prev_wastes if w["cleaned"] == 1 and w["failed"] == 0 and w["waste_key"] in SCHEDULED_KEYS)
            missing = []
            if prev["feed_count"] < 3:
                missing.append(["srv.missing_meals", {"n": prev["feed_count"]}])
            if prev["walk_seconds"] < 900:
                missing.append(["srv.missing_walk", {"n": prev["walk_seconds"] // 60}])
            if cleaned_ok < 4:
                missing.append(["srv.missing_clean", {"n": cleaned_ok}])
            reset_streak(
                conn,
                reason_json("srv.reason_day_end", date=stored_date, missing=missing),
                stored_date
            )

        conn.execute("UPDATE player SET game_date = ? WHERE id = ?", (today_str, g.pid))
        conn.execute("""
            INSERT INTO daily_progress (player_id, day_date, feed_count, last_feed_ts, walk_seconds, day_completed)
            VALUES (?, ?, 0, NULL, 0, 0)
            ON CONFLICT (player_id, day_date) DO UPDATE SET feed_count=0, last_feed_ts=NULL, walk_seconds=0, day_completed=0, day_failed=0
        """, (g.pid, today_str))
        conn.execute("DELETE FROM waste_events WHERE player_id = ? AND day_date = ?", (g.pid, today_str))
        conn.commit()

    ensure_daily_records(conn, today_str)
    prog = get_progress(conn, today_str)
    wastes = conn.execute(
        "SELECT * FROM waste_events WHERE player_id = ? AND day_date = ? ORDER BY spawn_time ASC",
        (g.pid, today_str)
    ).fetchall()

    for w in wastes:
        spawn_dt = datetime.fromisoformat(w["spawn_time"])
        if now >= spawn_dt and w["cleaned"] == 0 and w["failed"] == 0 and (now - spawn_dt).total_seconds() > 1800:
            conn.execute("UPDATE waste_events SET failed = 1 WHERE id = ?", (w["id"],))
            conn.commit()
            reset_streak(
                conn,
                reason_json("srv.reason_dirty", waste=w["waste_type"], time=spawn_dt.strftime("%H:%M")),
                today_str
            )

    if 0 < prog["feed_count"] < 3 and prog["last_feed_ts"]:
        if (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds() > 8 * 3600:
            reset_streak(
                conn,
                reason_json("srv.reason_starved"),
                today_str
            )
            conn.execute(
                "UPDATE daily_progress SET last_feed_ts = ? WHERE player_id = ? AND day_date = ?",
                (now.isoformat(), g.pid, today_str)
            )
            conn.commit()

    check_and_award_day_completion(conn, today_str)


def reset_day_state_to_real_clock(conn, reset_account=False):
    now_real = real_now()
    today_str = now_real.date().isoformat()

    if reset_account:
        conn.execute("DELETE FROM daily_progress WHERE player_id = ?", (g.pid,))
        conn.execute("DELETE FROM waste_events WHERE player_id = ?", (g.pid,))
        conn.execute("""
            UPDATE player SET child_name='Future Dog Owner', welcomed=0, streak=0, best_streak=0,
            game_date=?, streak_broken_reason=NULL, simulated_seconds_offset=0 WHERE id=?
        """, (today_str, g.pid))
    else:
        conn.execute("""
            UPDATE player SET simulated_seconds_offset=0, streak_broken_reason=NULL, game_date=? WHERE id=?
        """, (today_str, g.pid))
        conn.execute("DELETE FROM daily_progress WHERE player_id = ? AND day_date != ?", (g.pid, today_str))
        conn.execute(
            "DELETE FROM waste_events WHERE player_id = ? AND (day_date != ? OR waste_key IN ('demo_pee', 'demo_poop'))",
            (g.pid, today_str)
        )

    conn.commit()
    ensure_daily_records(conn, today_str, grace_for_past_events=True)
    conn.execute(
        "UPDATE daily_progress SET feed_count=0, last_feed_ts=NULL, walk_seconds=0, day_completed=0, day_failed=0 WHERE player_id=? AND day_date=?",
        (g.pid, today_str)
    )

    for w_key, _, hr, mn, _ in SCHEDULED_WASTES:
        dt = datetime.combine(now_real.date(), time(hr, mn))
        past_grace = now_real > dt + timedelta(minutes=25)
        conn.execute("""
            UPDATE waste_events SET spawn_time=?, cleaned=?, cleaned_at=?, failed=0
            WHERE player_id=? AND day_date=? AND waste_key=?
        """, (dt.isoformat(), 1 if past_grace else 0, now_real.isoformat() if past_grace else None, g.pid, today_str, w_key))
    conn.commit()


def open_game():
    """Opens a connection with the schema and this browser's player ready."""
    init_db()
    conn = get_db()
    ensure_player(conn)
    return conn


# 4. ROUTES & API ENDPOINTS
@app.route("/assets/<path:filename>")
def serve_assets(filename):
    return send_from_directory(ASSETS_DIR, filename)


@app.route("/")
def index():
    return render_template("index.html")


@app.route("/certificate")
def certificate():
    with open_game() as conn:
        player = get_player(conn)
        sim_now = get_now(conn)
    if not player or max(player["streak"], player["best_streak"]) < 100:
        return redirect(url_for("index"))

    cert_player = dict(player)
    cert_player["streak"] = max(player["streak"], player["best_streak"])
    if cert_player["child_name"] == i18n.DEFAULT_NAME:
        cert_player["child_name"] = tr("js.default_name")
    return render_template(
        "certificate.html",
        player=cert_player,
        issue_date=i18n.format_date(g.lang, sim_now.date())
    )


@app.route("/api/state", methods=["GET"])
def api_state():
    with open_game() as conn:
        evaluate_game_rules(conn)
        now = get_now(conn)
        today_str = now.date().isoformat()
        player = get_player(conn)
        prog = get_progress(conn, today_str)
        wastes_rows = conn.execute(
            "SELECT * FROM waste_events WHERE player_id = ? AND day_date = ? ORDER BY spawn_time ASC",
            (g.pid, today_str)
        ).fetchall()

    active_wastes, schedule_status = [], []
    for w in wastes_rows:
        if w["waste_key"] not in SCHEDULED_KEYS:
            continue
        spawn_dt = datetime.fromisoformat(w["spawn_time"])
        is_spawned = now >= spawn_dt
        sec_left = max(0, int((spawn_dt + timedelta(minutes=30) - now).total_seconds())) if is_spawned else None

        if is_spawned and w["cleaned"] == 0:
            active_wastes.append({
                "id": w["id"],
                "waste_key": w["waste_key"],
                "waste_type": w["waste_type"],
                "spawn_time": spawn_dt.strftime("%H:%M"),
                "seconds_left": sec_left,
                "failed": bool(w["failed"]) or (sec_left == 0)
            })
        schedule_status.append({
            "waste_key": w["waste_key"],
            "waste_type": w["waste_type"],
            "time_label": CANONICAL_TIMES.get(w["waste_key"], spawn_dt.strftime("%H:%M")),
            "cleaned": bool(w["cleaned"]),
            "failed": bool(w["failed"]),
            "is_spawned": is_spawned,
            "seconds_left": sec_left
        })

    can_feed, cooldown_left, starv_left = False, 0, None
    if prog["feed_count"] >= 3:
        feed_msg = tr("srv.feed_full")
    elif prog["feed_count"] == 0 or not prog["last_feed_ts"]:
        can_feed, feed_msg = True, tr("srv.feed_first")
    else:
        elapsed = max(0.0, (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds())
        starv_left = max(0, int(8 * 3600 - elapsed))
        if elapsed < 4 * 3600:
            cooldown_left = int(4 * 3600 - elapsed)
            feed_msg = tr("srv.feed_digesting")
        else:
            can_feed, feed_msg = True, tr("srv.feed_ready_n", n=prog["feed_count"] + 1)

    cert_unlocked = max(player["streak"], player["best_streak"]) >= 100

    return jsonify({
        "server_time": now.strftime("%H:%M:%S"),
        "server_date": today_str,
        "player": {
            "child_name": player["child_name"],
            "welcomed": bool(player["welcomed"]),
            "streak": player["streak"],
            "best_streak": player["best_streak"],
            "streak_broken_reason": reason_text(player["streak_broken_reason"]) if player["welcomed"] else None,
            "is_default_name": player["child_name"] == i18n.DEFAULT_NAME,
            "certificate_unlocked": cert_unlocked
        },
        "daily": {
            "feed_count": prog["feed_count"],
            "can_feed": can_feed,
            "feed_status_msg": feed_msg,
            "cooldown_seconds_left": cooldown_left,
            "starvation_seconds_left": starv_left,
            "walk_seconds": prog["walk_seconds"],
            "walk_goal_seconds": 900,
            "day_completed": bool(prog["day_completed"])
        },
        "active_wastes": active_wastes,
        "schedule_status": schedule_status
    })


@app.route("/api/welcome", methods=["POST"])
def api_welcome():
    data = request.get_json(silent=True) or {}
    name = (data.get("child_name") or i18n.DEFAULT_NAME).strip()[:35] or i18n.DEFAULT_NAME
    with open_game() as conn:
        was_welcomed = bool(get_player(conn)["welcomed"])
        conn.execute("UPDATE player SET welcomed = 1, child_name = ? WHERE id = ?", (name, g.pid))
        if not was_welcomed:
            restart_current_day_cleanly(conn, forgive_missed=True)
        conn.commit()
    return jsonify({"ok": True})


@app.route("/api/dismiss_alert", methods=["POST"])
def api_dismiss_alert():
    with open_game() as conn:
        # Cleanly acknowledge and reset overdue/failed blockers for today so the modal never re-locks
        restart_current_day_cleanly(conn, forgive_missed=False)
        evaluate_game_rules(conn)
    return jsonify({"ok": True})


@app.route("/api/feed", methods=["POST"])
def api_feed():
    with open_game() as conn:
        evaluate_game_rules(conn)
        now = get_now(conn)
        today_str = now.date().isoformat()
        prog = get_progress(conn, today_str)

        if prog["feed_count"] >= 3:
            return jsonify({"ok": False, "error": tr("srv.err_fed_3")}), 400
        if prog["feed_count"] > 0 and prog["last_feed_ts"]:
            elapsed = max(0.0, (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds())
            if elapsed < 4 * 3600:
                wait_mins = max(1, int((4 * 3600 - elapsed + 59) // 60))
                return jsonify({
                    "ok": False,
                    "error": tr("srv.err_cooldown", mins=wait_mins)
                }), 400

        conn.execute(
            "UPDATE daily_progress SET feed_count = feed_count + 1, last_feed_ts = ? WHERE player_id = ? AND day_date = ?",
            (now.isoformat(), g.pid, today_str)
        )
        conn.commit()
        evaluate_game_rules(conn)
    return jsonify({"ok": True, "message": tr("srv.fed_ok")})


@app.route("/api/clean", methods=["POST"])
def api_clean():
    raw_id = (request.get_json(silent=True) or {}).get("waste_id")
    try:
        waste_id = int(raw_id) if raw_id is not None else None
    except (TypeError, ValueError):
        waste_id = None
    with open_game() as conn:
        evaluate_game_rules(conn)
        now = get_now(conn)
        today_str = now.date().isoformat()
        rows = (
            conn.execute(
                "SELECT * FROM waste_events WHERE id = ? AND player_id = ? AND day_date = ?",
                (waste_id, g.pid, today_str)
            ).fetchall()
            if waste_id
            else conn.execute(
                "SELECT * FROM waste_events WHERE player_id = ? AND day_date = ? AND cleaned = 0",
                (g.pid, today_str)
            ).fetchall()
        )

        cleaned, late = 0, 0
        for w in rows:
            spawn_dt = datetime.fromisoformat(w["spawn_time"])
            if now >= spawn_dt and w["cleaned"] == 0:
                is_late = (w["failed"] == 1) or ((now - spawn_dt).total_seconds() > 1800)
                conn.execute(
                    "UPDATE waste_events SET cleaned=1, failed=?, cleaned_at=? WHERE id=? AND player_id=?",
                    (1 if is_late else 0, now.isoformat(), w["id"], g.pid)
                )
                cleaned += 1
                late += int(is_late)

        conn.commit()
        evaluate_game_rules(conn)

    if cleaned == 0:
        return jsonify({"ok": False, "error": tr("srv.err_no_waste")}), 400
    return jsonify({"ok": True, "cleaned": cleaned, "cleaned_late": late > 0})


@app.route("/api/walk_progress", methods=["POST"])
def api_walk_progress():
    raw_sec = (request.get_json(silent=True) or {}).get("seconds", 0)
    try:
        add_sec = max(0, min(int(raw_sec), 30))
    except (TypeError, ValueError):
        add_sec = 0

    with open_game() as conn:
        evaluate_game_rules(conn)
        today_str = get_now(conn).date().isoformat()
        conn.execute("""
            UPDATE daily_progress
            SET walk_seconds = CASE WHEN walk_seconds + ? > 900 THEN 900 ELSE walk_seconds + ? END
            WHERE player_id = ? AND day_date = ?
        """, (add_sec, add_sec, g.pid, today_str))
        conn.commit()
        evaluate_game_rules(conn)
    return jsonify({"ok": True})


@app.context_processor
def inject_template_helpers():
    lang = getattr(g, "lang", i18n.DEFAULT_LANG)
    return {
        "test_controls": TEST_CONTROLS,
        "lang": lang,
        "langs": i18n.LANGS,
        "lang_codes": i18n.LANG_CODES,
        "t": lambda key, **p: i18n.t(lang, key, **p),
        "th": lambda key, **p: i18n.t_html(lang, key, **p),
        "js_i18n": i18n.js_strings(lang),
    }


# 5. ARCHIVED TESTING CONTROLS
# Only registered when TEST_CONTROLS is on (see the top of the file); each action
# touches nothing but the caller's own game.
def api_demo():
    action = (request.get_json(silent=True) or {}).get("action")
    with open_game() as conn:
        now = get_now(conn)
        today_str = now.date().isoformat()
        ensure_daily_records(conn, today_str)

        if action == "skip_next_waste":
            next_dt = next(
                (datetime.combine(now.date(), time(h, m)) for _, _, h, m, _ in SCHEDULED_WASTES
                 if datetime.combine(now.date(), time(h, m)) > now),
                None
            )
            if next_dt:
                set_simulated_datetime(conn, next_dt, update_current_date=True)
                new_now = get_now(conn)
                prog = get_progress(conn, today_str)
                if prog and 0 < prog["feed_count"] < 3 and prog["last_feed_ts"]:
                    elapsed = (new_now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds()
                    if elapsed > 7.5 * 3600 or elapsed < 0:
                        conn.execute(
                            "UPDATE daily_progress SET last_feed_ts = ? WHERE player_id = ? AND day_date = ?",
                            ((new_now - timedelta(hours=4, minutes=1)).isoformat(), g.pid, today_str)
                        )
            else:
                tmrw = datetime.combine(
                    now.date() + timedelta(days=1),
                    time(SCHEDULED_WASTES[0][2], SCHEDULED_WASTES[0][3])
                )
                set_simulated_datetime(conn, tmrw, update_current_date=False)

        elif action == "ready_next_meal":
            prog = get_progress(conn, today_str)
            if prog:
                if prog["feed_count"] >= 3:
                    conn.execute(
                        "UPDATE daily_progress SET feed_count=0, last_feed_ts=NULL, day_completed=0 WHERE player_id=? AND day_date=?",
                        (g.pid, today_str)
                    )
                elif prog["feed_count"] > 0:
                    conn.execute(
                        "UPDATE daily_progress SET last_feed_ts=? WHERE player_id=? AND day_date=?",
                        ((now - timedelta(hours=4, minutes=1)).isoformat(), g.pid, today_str)
                    )
                conn.execute("UPDATE player SET streak_broken_reason = NULL WHERE id = ?", (g.pid,))

        elif action == "finish_walk":
            conn.execute(
                "UPDATE daily_progress SET walk_seconds = 900 WHERE player_id = ? AND day_date = ?", (g.pid, today_str)
            )
        elif action == "set_streak_100":
            conn.execute("""
                UPDATE player SET streak = 100,
                best_streak = CASE WHEN best_streak > 100 THEN best_streak ELSE 100 END,
                streak_broken_reason = NULL WHERE id = ?
            """, (g.pid,))
        elif action == "reset_time":
            reset_day_state_to_real_clock(conn, reset_account=False)
        elif action == "hard_reset_account":
            reset_day_state_to_real_clock(conn, reset_account=True)

        conn.commit()
        evaluate_game_rules(conn)
    return jsonify({"ok": True})


if TEST_CONTROLS:
    app.add_url_rule("/api/demo", "api_demo", api_demo, methods=["POST"])


if __name__ == "__main__":
    app.run(debug=True, port=5000)
