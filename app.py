import os
import sqlite3
from datetime import datetime, date, time, timedelta
from flask import Flask, render_template, jsonify, request, send_from_directory, redirect, url_for

# ==========================================
# 1. CONFIGURATION & CONSTANTS
# ==========================================
app = Flask(__name__)
BASE_DIR = os.path.dirname(__file__)
DB_PATH = os.path.join(BASE_DIR, "yukicare.db")
ASSETS_DIR = os.path.join(BASE_DIR, "assets")

SCHEDULED_WASTES = [
    ("pee_10", "pee", 10, 0, "10:00 AM Pee"),
    ("poop_13", "poop", 13, 0, "01:00 PM Poop"),
    ("pee_15", "pee", 15, 0, "03:00 PM Pee"),
    ("pee_19", "pee", 19, 0, "07:00 PM Pee"),
]


# ==========================================
# 2. DATABASE & SIMULATED CLOCK HELPERS
# ==========================================
def get_db():
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    return conn


def init_db():
    with get_db() as conn:
        cur = conn.cursor()
        cur.execute("""
            CREATE TABLE IF NOT EXISTS player (
                id INTEGER PRIMARY KEY CHECK (id = 1),
                child_name TEXT DEFAULT 'Future Dog Owner',
                welcomed INTEGER DEFAULT 0,
                streak INTEGER DEFAULT 0,
                best_streak INTEGER DEFAULT 0,
                current_date TEXT,
                streak_broken_reason TEXT DEFAULT NULL,
                simulated_minutes_offset INTEGER DEFAULT 0,
                simulated_seconds_offset INTEGER DEFAULT 0
            )
        """)

        cur.execute("PRAGMA table_info(player)")
        if "simulated_seconds_offset" not in {row["name"] for row in cur.fetchall()}:
            cur.execute("ALTER TABLE player ADD COLUMN simulated_seconds_offset INTEGER DEFAULT 0")
            cur.execute("UPDATE player SET simulated_seconds_offset = COALESCE(simulated_minutes_offset, 0) * 60 WHERE id = 1")

        cur.execute("""
            CREATE TABLE IF NOT EXISTS daily_progress (
                day_date TEXT PRIMARY KEY,
                feed_count INTEGER DEFAULT 0,
                last_feed_ts TEXT DEFAULT NULL,
                walk_seconds INTEGER DEFAULT 0,
                day_completed INTEGER DEFAULT 0
            )
        """)

        cur.execute("""
            CREATE TABLE IF NOT EXISTS waste_events (
                id INTEGER PRIMARY KEY AUTOINCREMENT,
                day_date TEXT,
                waste_key TEXT,
                waste_type TEXT,
                spawn_time TEXT,
                cleaned INTEGER DEFAULT 0,
                cleaned_at TEXT DEFAULT NULL,
                failed INTEGER DEFAULT 0,
                UNIQUE(day_date, waste_key)
            )
        """)

        cur.execute("SELECT id FROM player WHERE id = 1")
        if not cur.fetchone():
            cur.execute("""
                INSERT INTO player (
                    id, child_name, welcomed, streak, best_streak,
                    current_date, streak_broken_reason, simulated_minutes_offset, simulated_seconds_offset
                ) VALUES (1, 'Future Dog Owner', 0, 0, 0, ?, NULL, 0, 0)
            """, (date.today().isoformat(),))
        conn.commit()


def get_now(conn):
    row = conn.execute("SELECT simulated_seconds_offset, simulated_minutes_offset FROM player WHERE id = 1").fetchone()
    if not row:
        return datetime.now()
    sec_offset = row["simulated_seconds_offset"]
    if sec_offset is None:
        sec_offset = (row["simulated_minutes_offset"] or 0) * 60
    return datetime.now() + timedelta(seconds=int(sec_offset))


def set_simulated_datetime(conn, target_dt, update_current_date=True):
    offset_seconds = int(round((target_dt - datetime.now()).total_seconds()))
    offset_minutes = int(round(offset_seconds / 60.0))

    if update_current_date:
        conn.execute("""
            UPDATE player
            SET simulated_seconds_offset = ?, simulated_minutes_offset = ?, current_date = ?
            WHERE id = 1
        """, (offset_seconds, offset_minutes, target_dt.date().isoformat()))
    else:
        conn.execute("""
            UPDATE player
            SET simulated_seconds_offset = ?, simulated_minutes_offset = ?
            WHERE id = 1
        """, (offset_seconds, offset_minutes))


# ==========================================
# 3. GAME RULES & STATE EVALUATION ENGINE
# ==========================================
def ensure_daily_records(conn, day_str, grace_for_past_events=False):
    conn.execute("INSERT OR IGNORE INTO daily_progress (day_date) VALUES (?)", (day_str,))
    conn.execute("DELETE FROM waste_events WHERE waste_key IN ('demo_pee', 'demo_poop')")

    now = get_now(conn)
    for w_key, w_type, hr, mn, _ in SCHEDULED_WASTES:
        spawn_dt = datetime.combine(date.fromisoformat(day_str), time(hr, mn))
        if grace_for_past_events and now > spawn_dt + timedelta(minutes=25):
            conn.execute("""
                INSERT OR IGNORE INTO waste_events (day_date, waste_key, waste_type, spawn_time, cleaned, cleaned_at, failed)
                VALUES (?, ?, ?, ?, 1, ?, 0)
            """, (day_str, w_key, w_type, spawn_dt.isoformat(), now.isoformat()))
        else:
            conn.execute("""
                INSERT OR IGNORE INTO waste_events (day_date, waste_key, waste_type, spawn_time)
                VALUES (?, ?, ?, ?)
            """, (day_str, w_key, w_type, spawn_dt.isoformat()))
    conn.commit()


def reset_streak(conn, reason):
    conn.execute("UPDATE player SET streak = 0, streak_broken_reason = ? WHERE id = 1", (reason,))
    conn.commit()


def check_and_award_day_completion(conn, day_str):
    prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (day_str,)).fetchone()
    if not prog or prog["day_completed"] == 1:
        return

    wastes = conn.execute("SELECT * FROM waste_events WHERE day_date = ?", (day_str,)).fetchall()
    if not wastes:
        return

    scheduled_keys = {w[0] for w in SCHEDULED_WASTES}
    scheduled_wastes = [w for w in wastes if w["waste_key"] in scheduled_keys]
    all_cleaned_on_time = (
        len(scheduled_wastes) == 4
        and all(w["cleaned"] == 1 and w["failed"] == 0 for w in scheduled_wastes)
    )

    if prog["feed_count"] >= 3 and prog["walk_seconds"] >= 900 and all_cleaned_on_time:
        conn.execute("UPDATE daily_progress SET day_completed = 1 WHERE day_date = ?", (day_str,))
        conn.execute("""
            UPDATE player
            SET streak = streak + 1, best_streak = MAX(best_streak, streak + 1)
            WHERE id = 1
        """)
        conn.commit()


def evaluate_game_rules(conn):
    now = get_now(conn)
    today_str = now.date().isoformat()
    player = conn.execute("SELECT * FROM player WHERE id = 1").fetchone()
    stored_date = player["current_date"]

    # 1. Midnight Day Rollover Check
    if stored_date != today_str:
        conn.execute("UPDATE waste_events SET failed = 1 WHERE day_date = ? AND cleaned = 0", (stored_date,))
        conn.commit()
        check_and_award_day_completion(conn, stored_date)

        prev_prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (stored_date,)).fetchone()
        if prev_prog and prev_prog["day_completed"] == 0:
            missing = []
            if prev_prog["feed_count"] < 3:
                missing.append(f"meals ({prev_prog['feed_count']}/3)")
            if prev_prog["walk_seconds"] < 900:
                missing.append(f"walk ({prev_prog['walk_seconds'] // 60}/15 min)")

            prev_wastes = conn.execute("SELECT * FROM waste_events WHERE day_date = ?", (stored_date,)).fetchall()
            cleaned_on_time = sum(1 for w in prev_wastes if w["cleaned"] == 1 and w["failed"] == 0)
            if cleaned_on_time < 4:
                missing.append(f"cleanings on time ({cleaned_on_time}/4)")

            missing_str = ", ".join(missing) if missing else "all daily tasks"
            reset_streak(
                conn,
                f"Day {stored_date} ended at 00:00 without completing: {missing_str}. Your streak has been reset to 0!"
            )

        conn.execute("UPDATE player SET current_date = ? WHERE id = 1", (today_str,))
        conn.execute("""
            INSERT INTO daily_progress (day_date, feed_count, last_feed_ts, walk_seconds, day_completed)
            VALUES (?, 0, NULL, 0, 0)
            ON CONFLICT(day_date) DO UPDATE SET
                feed_count = 0, last_feed_ts = NULL, walk_seconds = 0, day_completed = 0
        """, (today_str,))
        conn.execute("DELETE FROM waste_events WHERE day_date = ?", (today_str,))
        conn.commit()

    ensure_daily_records(conn, today_str)
    prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (today_str,)).fetchone()
    wastes = conn.execute("SELECT * FROM waste_events WHERE day_date = ? ORDER BY spawn_time ASC", (today_str,)).fetchall()

    # 2. Waste 30-Minute Expiration Rule
    for w in wastes:
        spawn_dt = datetime.fromisoformat(w["spawn_time"])
        if now >= spawn_dt and w["cleaned"] == 0 and w["failed"] == 0:
            if (now - spawn_dt).total_seconds() > 1800:
                conn.execute("UPDATE waste_events SET failed = 1 WHERE id = ?", (w["id"],))
                conn.commit()
                reset_streak(
                    conn,
                    f"Yuki's room stayed dirty with {w['waste_type']} (from {spawn_dt.strftime('%H:%M')}) for over 30 minutes!"
                )

    # 3. Feeding 8-Hour Starvation Rule
    if 0 < prog["feed_count"] < 3 and prog["last_feed_ts"]:
        elapsed_feed = (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds()
        if elapsed_feed > 8 * 3600:
            reset_streak(conn, "More than 8 hours passed between Yuki's meals! Dogs need regular feeding schedules.")
            conn.execute("UPDATE daily_progress SET last_feed_ts = ? WHERE day_date = ?", (now.isoformat(), today_str))
            conn.commit()

    # 4. Daily Goal Completion Check
    check_and_award_day_completion(conn, today_str)


def reset_day_state_to_real_clock(conn, reset_account=False):
    real_now = datetime.now()
    real_today_str = real_now.date().isoformat()

    if reset_account:
        conn.execute("DELETE FROM daily_progress")
        conn.execute("DELETE FROM waste_events")
        conn.execute("""
            UPDATE player
            SET child_name = 'Future Dog Owner', welcomed = 0, streak = 0, best_streak = 0,
                current_date = ?, streak_broken_reason = NULL,
                simulated_minutes_offset = 0, simulated_seconds_offset = 0
            WHERE id = 1
        """, (real_today_str,))
    else:
        conn.execute("""
            UPDATE player
            SET simulated_minutes_offset = 0, simulated_seconds_offset = 0,
                streak_broken_reason = NULL, current_date = ?
            WHERE id = 1
        """, (real_today_str,))
        conn.execute("DELETE FROM daily_progress WHERE day_date != ?", (real_today_str,))
        conn.execute("DELETE FROM waste_events WHERE day_date != ? OR waste_key IN ('demo_pee', 'demo_poop')", (real_today_str,))

    conn.commit()
    ensure_daily_records(conn, real_today_str, grace_for_past_events=True)
    conn.execute("""
        UPDATE daily_progress
        SET feed_count = 0, last_feed_ts = NULL, walk_seconds = 0, day_completed = 0
        WHERE day_date = ?
    """, (real_today_str,))

    for w_key, _, hr, mn, _ in SCHEDULED_WASTES:
        canonical_dt = datetime.combine(real_now.date(), time(hr, mn))
        if real_now > canonical_dt + timedelta(minutes=25):
            conn.execute("""
                UPDATE waste_events
                SET spawn_time = ?, cleaned = 1, cleaned_at = ?, failed = 0
                WHERE day_date = ? AND waste_key = ?
            """, (canonical_dt.isoformat(), real_now.isoformat(), real_today_str, w_key))
        else:
            conn.execute("""
                UPDATE waste_events
                SET spawn_time = ?, cleaned = 0, cleaned_at = NULL, failed = 0
                WHERE day_date = ? AND waste_key = ?
            """, (canonical_dt.isoformat(), real_today_str, w_key))
    conn.commit()


# ==========================================
# 4. FLASK ROUTES & API ENDPOINTS
# ==========================================
@app.route("/assets/<path:filename>")
def serve_assets(filename):
    return send_from_directory(ASSETS_DIR, filename)


@app.route("/")
def index():
    init_db()
    return render_template("index.html")


@app.route("/certificate")
def certificate():
    init_db()
    with get_db() as conn:
        player = conn.execute("SELECT * FROM player WHERE id = 1").fetchone()
    if not player or player["streak"] < 100:
        return redirect(url_for("index"))
    return render_template("certificate.html", player=player, issue_date=date.today().strftime("%B %d, %Y"))


@app.route("/api/state", methods=["GET"])
def api_state():
    init_db()
    conn = get_db()
    evaluate_game_rules(conn)

    now = get_now(conn)
    today_str = now.date().isoformat()
    player = conn.execute("SELECT * FROM player WHERE id = 1").fetchone()
    prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (today_str,)).fetchone()
    wastes_rows = conn.execute("SELECT * FROM waste_events WHERE day_date = ? ORDER BY spawn_time ASC", (today_str,)).fetchall()

    scheduled_keys = {w[0] for w in SCHEDULED_WASTES}
    canonical_times = {skey: f"{shr:02d}:{smn:02d}" for skey, _, shr, smn, _ in SCHEDULED_WASTES}
    active_wastes, schedule_status = [], []

    for w in wastes_rows:
        if w["waste_key"] not in scheduled_keys:
            continue

        spawn_dt = datetime.fromisoformat(w["spawn_time"])
        is_spawned = now >= spawn_dt
        seconds_left = max(0, int((spawn_dt + timedelta(minutes=30) - now).total_seconds())) if is_spawned else None

        if is_spawned and w["cleaned"] == 0:
            active_wastes.append({
                "id": w["id"],
                "waste_key": w["waste_key"],
                "waste_type": w["waste_type"],
                "spawn_time": spawn_dt.strftime("%H:%M"),
                "seconds_left": seconds_left,
                "failed": bool(w["failed"]) or (seconds_left == 0)
            })

        schedule_status.append({
            "waste_key": w["waste_key"],
            "waste_type": w["waste_type"],
            "time_label": canonical_times.get(w["waste_key"], spawn_dt.strftime("%H:%M")),
            "cleaned": bool(w["cleaned"]),
            "failed": bool(w["failed"]),
            "is_spawned": is_spawned,
            "seconds_left": seconds_left
        })

    # Feeding Timers Calculation
    can_feed, cooldown_seconds_left, starvation_seconds_left = False, 0, None
    if prog["feed_count"] >= 3:
        feed_status_msg = "Yuki is full! All 3 meals completed today."
    elif prog["feed_count"] == 0 or not prog["last_feed_ts"]:
        can_feed = True
        feed_status_msg = "Ready for 1st meal of the day!"
    else:
        elapsed_sec = max(0.0, (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds())
        starvation_seconds_left = max(0, int(8 * 3600 - elapsed_sec))
        if elapsed_sec < 4 * 3600:
            cooldown_seconds_left = int(4 * 3600 - elapsed_sec)
            feed_status_msg = "Yuki is still digesting (4h minimum cooldown)."
        else:
            can_feed = True
            feed_status_msg = f"Ready for meal #{prog['feed_count'] + 1}!"

    conn.close()
    return jsonify({
        "server_time": now.strftime("%H:%M:%S"),
        "server_date": today_str,
        "player": {
            "child_name": player["child_name"],
            "welcomed": bool(player["welcomed"]),
            "streak": player["streak"],
            "best_streak": player["best_streak"],
            "streak_broken_reason": player["streak_broken_reason"],
            "certificate_unlocked": player["streak"] >= 100
        },
        "daily": {
            "feed_count": prog["feed_count"],
            "can_feed": can_feed,
            "feed_status_msg": feed_status_msg,
            "cooldown_seconds_left": cooldown_seconds_left,
            "starvation_seconds_left": starvation_seconds_left,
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
    child_name = (data.get("child_name") or "Future Dog Owner").strip()[:40]
    with get_db() as conn:
        conn.execute("UPDATE player SET welcomed = 1, child_name = ? WHERE id = 1", (child_name,))
        conn.commit()
    return jsonify({"ok": True})


@app.route("/api/dismiss_alert", methods=["POST"])
def api_dismiss_alert():
    with get_db() as conn:
        conn.execute("UPDATE player SET streak_broken_reason = NULL WHERE id = 1")
        conn.commit()
    return jsonify({"ok": True})


@app.route("/api/feed", methods=["POST"])
def api_feed():
    conn = get_db()
    evaluate_game_rules(conn)
    now = get_now(conn)
    today_str = now.date().isoformat()
    prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (today_str,)).fetchone()

    if prog["feed_count"] >= 3:
        conn.close()
        return jsonify({"ok": False, "error": "Yuki has already been fed 3 times today!"}), 400

    if prog["feed_count"] > 0 and prog["last_feed_ts"]:
        elapsed_sec = max(0.0, (now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds())
        if elapsed_sec < 4 * 3600:
            rem_min = int((4 * 3600 - elapsed_sec) // 60)
            conn.close()
            return jsonify({"ok": False, "error": f"Cooldown active! Wait {rem_min} more minutes before feeding Yuki again."}), 400

    conn.execute("""
        UPDATE daily_progress
        SET feed_count = feed_count + 1, last_feed_ts = ?
        WHERE day_date = ?
    """, (now.isoformat(), today_str))
    conn.commit()

    evaluate_game_rules(conn)
    conn.close()
    return jsonify({"ok": True, "message": "Yum! Yuki ate happily!"})


@app.route("/api/clean", methods=["POST"])
def api_clean():
    data = request.get_json(silent=True) or {}
    waste_id = data.get("waste_id")
    conn = get_db()
    evaluate_game_rules(conn)
    now = get_now(conn)
    today_str = now.date().isoformat()

    if waste_id:
        rows = conn.execute("SELECT * FROM waste_events WHERE id = ?", (waste_id,)).fetchall()
    else:
        rows = conn.execute("SELECT * FROM waste_events WHERE day_date = ? AND cleaned = 0", (today_str,)).fetchall()

    cleaned_count, cleaned_late_count = 0, 0
    for w in rows:
        spawn_dt = datetime.fromisoformat(w["spawn_time"])
        if now >= spawn_dt and w["cleaned"] == 0:
            is_late = (w["failed"] == 1) or ((now - spawn_dt).total_seconds() > 1800)
            conn.execute("""
                UPDATE waste_events
                SET cleaned = 1, failed = ?, cleaned_at = ?
                WHERE id = ?
            """, (1 if is_late else 0, now.isoformat(), w["id"]))
            cleaned_count += 1
            if is_late:
                cleaned_late_count += 1

    conn.commit()
    evaluate_game_rules(conn)
    conn.close()

    if cleaned_count == 0:
        return jsonify({"ok": False, "error": "There is no pee or poop on the floor right now!"}), 400

    return jsonify({"ok": True, "cleaned": cleaned_count, "cleaned_late": cleaned_late_count > 0})


@app.route("/api/walk_progress", methods=["POST"])
def api_walk_progress():
    data = request.get_json(silent=True) or {}
    add_seconds = max(0, min(int(data.get("seconds", 0)), 30))

    conn = get_db()
    evaluate_game_rules(conn)
    today_str = get_now(conn).date().isoformat()

    conn.execute("UPDATE daily_progress SET walk_seconds = MIN(900, walk_seconds + ?) WHERE day_date = ?", (add_seconds, today_str))
    conn.commit()
    evaluate_game_rules(conn)
    conn.close()
    return jsonify({"ok": True})


@app.route("/api/demo", methods=["POST"])
def api_demo():
    init_db()
    action = (request.get_json(silent=True) or {}).get("action")
    conn = get_db()
    now = get_now(conn)
    today_str = now.date().isoformat()
    ensure_daily_records(conn, today_str)

    if action == "skip_next_waste":
        base_date = now.date()
        next_target_dt = next(
            (datetime.combine(base_date, time(shr, smn)) for _, _, shr, smn, _ in SCHEDULED_WASTES if datetime.combine(base_date, time(shr, smn)) > now),
            None
        )

        if next_target_dt is not None:
            set_simulated_datetime(conn, next_target_dt, update_current_date=True)
            new_now = get_now(conn)
            prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (today_str,)).fetchone()
            if prog and 0 < prog["feed_count"] < 3 and prog["last_feed_ts"]:
                elapsed = (new_now - datetime.fromisoformat(prog["last_feed_ts"])).total_seconds()
                if elapsed > 7.5 * 3600 or elapsed < 0:
                    safe_last_dt = new_now - timedelta(hours=4, minutes=1)
                    conn.execute("UPDATE daily_progress SET last_feed_ts = ? WHERE day_date = ?", (safe_last_dt.isoformat(), today_str))
            conn.commit()
        else:
            next_day_date = base_date + timedelta(days=1)
            next_target_dt = datetime.combine(next_day_date, time(SCHEDULED_WASTES[0][2], SCHEDULED_WASTES[0][3]))
            set_simulated_datetime(conn, next_target_dt, update_current_date=False)
            conn.commit()

    elif action == "ready_next_meal":
        prog = conn.execute("SELECT * FROM daily_progress WHERE day_date = ?", (today_str,)).fetchone()
        if prog:
            if prog["feed_count"] >= 3:
                conn.execute("UPDATE daily_progress SET feed_count = 0, last_feed_ts = NULL, day_completed = 0 WHERE day_date = ?", (today_str,))
            elif prog["feed_count"] > 0:
                ready_last_dt = now - timedelta(hours=4, minutes=1)
                conn.execute("UPDATE daily_progress SET last_feed_ts = ? WHERE day_date = ?", (ready_last_dt.isoformat(), today_str))
            conn.execute("UPDATE player SET streak_broken_reason = NULL WHERE id = 1")
            conn.commit()

    elif action == "finish_walk":
        conn.execute("UPDATE daily_progress SET walk_seconds = 900 WHERE day_date = ?", (today_str,))
        conn.commit()

    elif action == "set_streak_100":
        conn.execute("UPDATE player SET streak = 100, best_streak = MAX(best_streak, 100), streak_broken_reason = NULL WHERE id = 1")
        conn.commit()

    elif action == "reset_time":
        reset_day_state_to_real_clock(conn, reset_account=False)

    elif action == "hard_reset_account":
        reset_day_state_to_real_clock(conn, reset_account=True)

    evaluate_game_rules(conn)
    conn.close()
    return jsonify({"ok": True})


if __name__ == "__main__":
    init_db()
    app.run(debug=True, port=5000)
