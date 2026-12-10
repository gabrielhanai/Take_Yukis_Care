// 1. CONSTANTS & CONFIGURATION
const DIRECTIONS = ["south", "south-east", "east", "north-east", "north", "north-west", "west", "south-west"];
const WALK_KEYS = "ASDWQERFJKLUIOPZXCVBNM".split("");
// Phones and tablets have no keyboard during the walk: there the bone is tapped instead.
const IS_TOUCH = window.matchMedia("(pointer: coarse)").matches;
// Texts in the chosen language come from the server (i18n.py) through window.I18N
const I18N = window.I18N || {};
const t = (key, vars = {}) => {
    const text = I18N[key] ?? key;
    return typeof text === "string" ? text.replace(/\{(\w+)\}/g, (m, k) => (k in vars ? vars[k] : m)) : text;
};
const YUKI_PHRASES = I18N.phrases || [];
const WASTE_POSITIONS = {
    pee_10: { top: "68%", left: "24%" }, poop_13: { top: "72%", left: "73%" },
    pee_15: { top: "38%", left: "26%" }, pee_19: { top: "40%", left: "75%" }
};

// 2. APPLICATION STATE
let spriteMetadata = null;
let currentDirection = "south";
let isWalkingAnimation = false;
let currentFrameIndex = 0;

let speechHideTimeout = null;
let phraseIndex = 0;
let guideManuallyOpened = false;
let playerWelcomedState = false;
let playerName = "";
let isDismissingAlert = false;

let serverClockSeconds = null;
let localCooldownSeconds = 0;
let localStarvationSeconds = null;
let localFeedCount = 0;
let localActiveWastes = [];
let localScheduleStatus = [];

let walkModeActive = false;
let walkPausedByFail = false;
let currentTargetKey = "W";
let keyTimeLeft = 5.0;
let keyTimerInterval = null;
let walkTickCount = 0;
let totalWalkSecondsToday = 0;
let unsavedWalkSeconds = 0;

// Sends the browser's time zone to the server, so pee/poop times follow the player's own clock.
try {
    const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
    if (tz) document.cookie = `yuki_tz=${tz}; path=/; max-age=31536000; samesite=lax`;
} catch (err) {
    console.warn("Could not read the browser time zone:", err);
}

// 3. DOM & TIME HELPERS
const $ = (id) => document.getElementById(id);

const postJSON = async (url, body = {}) => {
    try {
        const res = await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body)
        });
        const contentType = res.headers.get("content-type") || "";
        if (contentType.includes("application/json")) {
            return await res.json();
        }
        return { ok: res.ok, error: t("error_status", { status: res.status }) };
    } catch (err) {
        console.error(`Request failed for ${url}:`, err);
        return { ok: false, error: t("error_network") };
    }
};

const parseHMS = (str) => {
    if (!str || typeof str !== "string") return 0;
    const p = str.split(":").map(Number);
    return p.length === 3 && p.every(n => !Number.isNaN(n)) ? p[0] * 3600 + p[1] * 60 + p[2] : 0;
};

const formatSecondsHMS = (sec) => {
    const n = ((sec % 86400) + 86400) % 86400;
    return [Math.floor(n / 3600), Math.floor((n % 3600) / 60), Math.floor(n % 60)]
        .map(v => String(v).padStart(2, "0")).join(":");
};

const formatSecondsMS = (sec) =>
    `${String(Math.floor(sec / 60)).padStart(2, "0")}:${String(Math.floor(sec % 60)).padStart(2, "0")}`;

// 4. THEME, SPRITES & SPEECH
// The theme is remembered in localStorage (the <head> applies it before the page paints)
function initThemeToggle() {
    const toggleBtn = $("btn-theme-toggle");
    if (!toggleBtn) return;

    const isDark = () => document.documentElement.getAttribute("data-theme") === "dark";
    const updateUI = () => {
        $("theme-toggle-label").textContent = isDark() ? t("theme_light") : t("theme_dark");
    };
    updateUI();

    toggleBtn.addEventListener("click", () => {
        const nextDark = !isDark();
        nextDark ? document.documentElement.setAttribute("data-theme", "dark")
                 : document.documentElement.removeAttribute("data-theme");
        try { localStorage.setItem("yuki_theme", nextDark ? "dark" : "light"); } catch (err) { /* private mode */ }
        updateUI();
    });
}

// Language menu: the choice is saved in a cookie and the page reloads in the new language
function initLanguagePicker() {
    const btn = $("btn-lang");
    const menu = $("lang-menu");
    if (!btn || !menu) return;

    const setOpen = (open) => {
        menu.classList.toggle("hidden", !open);
        btn.setAttribute("aria-expanded", String(open));
    };
    btn.addEventListener("click", (e) => {
        e.stopPropagation();
        setOpen(menu.classList.contains("hidden"));
    });
    document.addEventListener("click", (e) => {
        if (!menu.contains(e.target)) setOpen(false);
    });
    document.addEventListener("keydown", (e) => {
        if (e.key === "Escape") setOpen(false);
    });

    menu.querySelectorAll(".lang-option").forEach(option => {
        option.addEventListener("click", async () => {
            const lang = option.getAttribute("data-lang");
            setOpen(false);
            if (lang === window.LANG) return;
            await syncWalkProgress(); // keep the walk seconds before reloading
            document.cookie = `yuki_lang=${lang}; path=/; max-age=31536000; samesite=lax`;
            window.location.reload();
        });
    });
}

async function loadMetadata() {
    try {
        const res = await fetch("/assets/metadata.json");
        if (res.ok) spriteMetadata = await res.json();
    } catch (err) {
        console.error("Could not load metadata.json:", err);
    }
}

function startSpriteAndRoomLoops() {
    const spriteEl = $("yuki-sprite");
    const wrapper = $("yuki-wrapper");
    if (!spriteEl || !wrapper) return;

    setInterval(() => {
        if (isWalkingAnimation) {
            currentFrameIndex = (currentFrameIndex + 1) % 8;
            const anim = spriteMetadata?.states?.[0]?.frames?.animations?.Walking?.[currentDirection]?.[currentFrameIndex];
            spriteEl.src = anim ? `/assets/${anim}` : `/assets/Idle/animations/Walking/${currentDirection}/frame_${String(currentFrameIndex).padStart(3, "0")}.png`;
        } else {
            const rot = spriteMetadata?.states?.[0]?.frames?.rotations?.[currentDirection];
            spriteEl.src = rot ? `/assets/${rot}` : `/assets/Idle/rotations/${currentDirection}.png`;
        }
    }, 115);

    setInterval(() => {
        if (walkModeActive) return;
        if (Math.random() < 0.55) {
            currentDirection = DIRECTIONS[Math.floor(Math.random() * DIRECTIONS.length)];
            isWalkingAnimation = true;
            wrapper.style.top = `${42 + Math.floor(Math.random() * 30)}%`;
            wrapper.style.left = `${28 + Math.floor(Math.random() * 44)}%`;
            setTimeout(() => { if (!walkModeActive) isWalkingAnimation = false; }, 900);
        } else {
            isWalkingAnimation = false;
            currentDirection = "south";
        }
    }, 3000);
}

function getDirtyWarningMessage(wastes) {
    const pee = wastes.some(w => w.waste_type === "pee");
    const poop = wastes.some(w => w.waste_type === "poop");
    if (pee && poop) return t("dirty_both");
    return poop ? t("dirty_poop") : t("dirty_pee");
}

function setSpeech(text, isPersistentDirty = false) {
    const bubble = $("speech-bubble");
    if (!bubble) return;

    clearTimeout(speechHideTimeout);
    speechHideTimeout = null;

    if (localActiveWastes.length > 0 && !isPersistentDirty) {
        bubble.textContent = getDirtyWarningMessage(localActiveWastes);
        bubble.classList.remove("hidden");
        return;
    }

    bubble.textContent = text;
    bubble.classList.remove("hidden");
    if (!isPersistentDirty) {
        speechHideTimeout = setTimeout(() => {
            if (localActiveWastes.length === 0) bubble.classList.add("hidden");
        }, 15000);
    }
}

function startSpeechCycle() {
    setSpeech(t("say_ready"));
    setInterval(() => {
        if (localActiveWastes.length > 0) return setSpeech(getDirtyWarningMessage(localActiveWastes), true);
        phraseIndex = (phraseIndex + 1) % YUKI_PHRASES.length;
        setSpeech(YUKI_PHRASES[phraseIndex], false);
    }, 45000);
}

// 5. CLOCK, STATE SYNC & UI RENDERING
function renderFeedingTimers() {
    $("cooldown-timer").textContent = localCooldownSeconds > 0
        ? formatSecondsHMS(localCooldownSeconds)
        : (localFeedCount >= 3 ? t("timer_complete") : t("timer_ready"));

    $("starvation-timer").textContent = localFeedCount >= 3
        ? t("timer_complete")
        : (localStarvationSeconds !== null ? formatSecondsHMS(localStarvationSeconds) : t("timer_after_first"));
}

function startLocalClockTicker() {
    setInterval(() => {
        if (serverClockSeconds !== null) {
            serverClockSeconds = (serverClockSeconds + 1) % 86400;
            $("game-clock").textContent = formatSecondsHMS(serverClockSeconds);
        }
        if (localCooldownSeconds > 0) localCooldownSeconds = Math.max(0, localCooldownSeconds - 1);
        if (localStarvationSeconds > 0) localStarvationSeconds = Math.max(0, localStarvationSeconds - 1);
        renderFeedingTimers();

        if (localActiveWastes.length > 0) {
            localActiveWastes.forEach(w => {
                if (w.seconds_left > 0) w.seconds_left = Math.max(0, w.seconds_left - 1);
                if (w.seconds_left === 0) w.failed = true;
            });
            renderActiveWastesOnFloor(localActiveWastes);
        }
        if (localScheduleStatus.length > 0) {
            localScheduleStatus.forEach(item => {
                if (item.is_spawned && !item.cleaned && !item.failed && item.seconds_left > 0) {
                    if (--item.seconds_left === 0) item.failed = true;
                }
            });
            renderWasteSchedule(localScheduleStatus);
        }
    }, 1000);
}

async function fetchGameState() {
    try {
        const res = await fetch("/api/state");
        if (!res.ok) return;
        renderState(await res.json());
    } catch (err) {
        console.error("Failed to fetch state:", err);
    }
}

function renderState(data) {
    if (!data || !data.player || !data.daily) return;

    serverClockSeconds = parseHMS(data.server_time);
    $("game-clock").textContent = data.server_time;
    $("streak-count").textContent = data.player.streak;
    playerName = data.player.is_default_name ? "" : data.player.child_name;
    $("caretaker-name").textContent = playerName || t("default_name");
    playerWelcomedState = data.player.welcomed;

    const showWelcome = !playerWelcomedState || guideManuallyOpened;
    $("welcome-modal").classList.toggle("hidden", !showWelcome);
    if (showWelcome) {
        $("btn-close-guide").classList.toggle("hidden", !playerWelcomedState);
        $("btn-accept-mission").textContent = playerWelcomedState ? t("btn_save") : t("btn_start");
    }

    const brokenReason = (!isDismissingAlert && playerWelcomedState) ? data.player.streak_broken_reason : null;
    $("streak-alert-modal").classList.toggle("hidden", !brokenReason);
    if (brokenReason) $("streak-broken-text").textContent = brokenReason;

    const progressDays = data.player.certificate_unlocked ? 100 : Math.min(100, data.player.streak);
    $("streak-progress-fill").style.width = `${progressDays}%`;
    $("cert-btn").classList.toggle("hidden", !data.player.certificate_unlocked);
    $("cert-hint-text").innerHTML = data.player.certificate_unlocked
        ? t("cert_hint_done")
        : t("cert_hint_remaining", { n: Math.max(0, 100 - data.player.streak) });

    localFeedCount = data.daily.feed_count;
    localCooldownSeconds = data.daily.cooldown_seconds_left || 0;
    localStarvationSeconds = data.daily.starvation_seconds_left;

    $("feed-btn-count").textContent = `${localFeedCount}/3`;
    $("task-feed-badge").textContent = `${localFeedCount} / 3`;
    $("task-feed-badge").className = `badge ${localFeedCount >= 3 ? "done" : "pending"}`;
    $("feed-status-text").textContent = data.daily.feed_status_msg;
    $("btn-feed").disabled = !data.daily.can_feed;
    renderFeedingTimers();

    localActiveWastes = data.active_wastes || [];
    localScheduleStatus = data.schedule_status || [];
    $("clean-btn-count").textContent = localActiveWastes.length;
    $("btn-clean").disabled = localActiveWastes.length === 0;
    renderActiveWastesOnFloor(localActiveWastes);
    renderWasteSchedule(localScheduleStatus);

    if (localActiveWastes.length > 0) {
        setSpeech(getDirtyWarningMessage(localActiveWastes), true);
        if (!walkModeActive) $("yuki-mood").textContent = t("status_dirty");
    } else if (!walkModeActive) {
        $("yuki-mood").textContent = t("status_calm");
    }

    if (walkModeActive) {
        totalWalkSecondsToday = Math.max(totalWalkSecondsToday, data.daily.walk_seconds);
    } else {
        totalWalkSecondsToday = data.daily.walk_seconds;
    }
    updateWalkBars(totalWalkSecondsToday);
}

function renderActiveWastesOnFloor(wastes) {
    const layer = $("waste-layer");
    layer.innerHTML = "";
    if (walkModeActive) return;

    wastes.forEach(w => {
        const item = document.createElement("div");
        item.className = "waste-item";
        const pos = WASTE_POSITIONS[w.waste_key] || { top: "60%", left: "50%" };
        item.style.top = pos.top;
        item.style.left = pos.left;

        const isPoop = w.waste_type === "poop";
        const isExpired = w.failed || (w.seconds_left !== null && w.seconds_left <= 0);
        item.innerHTML = `
            <img src="/assets/${isPoop ? "dogpoop.png" : "dogpee.png"}" alt="${isPoop ? t("poop") : t("pee")}" class="waste-sprite-img">
            <span class="waste-timer-tag ${isExpired ? "expired-tag" : ""}">
                ${isExpired ? t("expired_tag") : t("clean_tag", { time: formatSecondsMS(w.seconds_left || 0) })}
            </span>`;
        item.title = t("click_to_clean");
        item.addEventListener("click", () => cleanWaste(w.id));
        layer.appendChild(item);
    });
}

function renderWasteSchedule(schedule) {
    const list = $("waste-schedule-list");
    list.innerHTML = "";
    let cleanedOnTime = 0;

    schedule.forEach(item => {
        if (item.cleaned && !item.failed) cleanedOnTime++;
        let status = t("scheduled");
        if (item.cleaned && item.failed) status = `<span class="status-too-late">${t("late")}</span>`;
        else if (item.cleaned) status = t("cleaned");
        else if (item.failed) status = `<span class="status-too-late">${t("missed")}</span>`;
        else if (item.is_spawned) status = t("active", { time: formatSecondsMS(item.seconds_left || 0) });

        const li = document.createElement("li");
        li.className = "schedule-item";
        li.innerHTML = `<span class="sched-label"><span class="sched-time">${item.time_label}</span> ${item.waste_type === "poop" ? t("poop") : t("pee")}</span><strong>${status}</strong>`;
        list.appendChild(li);
    });

    const totalGoal = schedule.length || 4;
    const anyFailed = schedule.some(i => i.failed);
    $("task-clean-badge").textContent = t("on_time", { n: cleanedOnTime, total: totalGoal });
    $("task-clean-badge").className = `badge ${cleanedOnTime === totalGoal && !anyFailed ? "done" : (anyFailed ? "danger" : "pending")}`;
}

function updateWalkBars(seconds) {
    const formatted = `${formatSecondsMS(seconds)} / 15:00`;
    $("walk-progress-text").textContent = formatted;
    $("task-walk-badge").textContent = formatted;
    $("task-walk-badge").className = `badge ${seconds >= 900 ? "done" : "pending"}`;
    $("walk-progress-fill").style.width = `${Math.min(100, (seconds / 900) * 100)}%`;
}

async function cleanWaste(wasteId = null) {
    const data = await postJSON("/api/clean", { waste_id: wasteId });
    if (!data.ok) return data.error && setSpeech(data.error, false);
    await fetchGameState();
    if (data.cleaned_late) {
        setSpeech(t("say_cleaned_late"), false);
        $("yuki-mood").textContent = t("status_late");
    } else if (localActiveWastes.length === 0) {
        setSpeech(t("say_floor_clean"), false);
        $("yuki-mood").textContent = t("status_calm");
    }
}

// 6. WALK MINIGAME ENGINE
async function syncWalkProgress() {
    if (unsavedWalkSeconds <= 0) return;
    const toSave = unsavedWalkSeconds;
    unsavedWalkSeconds = 0;
    const res = await postJSON("/api/walk_progress", { seconds: toSave });
    if (!res.ok) {
        unsavedWalkSeconds += toSave;
    }
}

function startWalkMinigame() {
    walkModeActive = true;
    walkPausedByFail = false;
    walkTickCount = 0;

    $("stage-area").classList.add("park-mode", "walking-active");
    $("room-rug").classList.add("hidden");
    $("food-bowl").classList.add("hidden");
    $("waste-layer").innerHTML = "";

    $("location-title").textContent = t("sidewalk_title");
    $("yuki-mood").textContent = t("status_walking");
    $("walk-overlay").classList.remove("hidden");
    $("walk-fail-box").classList.add("hidden");
    $("key-prompt-box").classList.remove("hidden");

    $("yuki-wrapper").style.top = "75%";
    $("yuki-wrapper").style.left = "45%";

    $("walk-instruction").textContent = IS_TOUCH ? t("walk_instr_touch") : t("walk_instr_desktop");
    if (localActiveWastes.length === 0) setSpeech(t("say_walk_start"), false);
    pickNewWalkKey();

    clearInterval(keyTimerInterval);
    keyTimerInterval = setInterval(tickWalkMinigame, 100);
}

function pickNewWalkKey() {
    let next = WALK_KEYS[Math.floor(Math.random() * WALK_KEYS.length)];
    if (next === currentTargetKey) next = WALK_KEYS[(WALK_KEYS.indexOf(next) + 1) % WALK_KEYS.length];
    currentTargetKey = next;
    keyTimeLeft = 5.0;
    currentDirection = "east";
    isWalkingAnimation = true;
    $("target-key").textContent = currentTargetKey;
    $("walk-bone-key").textContent = currentTargetKey;
    placeBone();
    updateReactionBar();
}

// Puts the bone somewhere random on the sidewalk, below the walk panel so it is never covered.
function placeBone() {
    const bone = $("walk-bone");
    const stage = $("stage-area").getBoundingClientRect();
    const hud = document.querySelector(".walk-hud").getBoundingClientRect();
    bone.classList.remove("hidden", "bone-pop");
    const bw = bone.offsetWidth, bh = bone.offsetHeight, pad = 8;
    const minTop = Math.min(hud.bottom - stage.top + pad, stage.height - bh - pad);
    const maxTop = Math.max(minTop, stage.height - bh - pad);
    const maxLeft = Math.max(pad, stage.width - bw - pad);
    bone.style.top = `${minTop + Math.random() * (maxTop - minTop)}px`;
    bone.style.left = `${pad + Math.random() * (maxLeft - pad)}px`;
    void bone.offsetWidth; // restart the pop-in animation
    bone.classList.add("bone-pop");
}

function hideBone() {
    $("walk-bone").classList.add("hidden");
}

function catchBone() {
    if (!walkModeActive || walkPausedByFail) return;
    pickNewWalkKey();
}

function updateReactionBar() {
    $("reaction-bar-fill").style.width = `${Math.max(0, (keyTimeLeft / 5.0) * 100)}%`;
    $("key-time-left").textContent = keyTimeLeft.toFixed(1);
}

function tickWalkMinigame() {
    if (!walkModeActive || walkPausedByFail) return;

    // Pause reaction countdown if a modal popped up over the screen
    const modalOpen = !$("welcome-modal").classList.contains("hidden") || !$("streak-alert-modal").classList.contains("hidden");
    if (modalOpen) return;

    keyTimeLeft = Math.max(0, keyTimeLeft - 0.1);
    updateReactionBar();

    walkTickCount += 1;
    if (walkTickCount >= 10) {
        walkTickCount = 0;
        if (totalWalkSecondsToday < 900) {
            totalWalkSecondsToday += 1;
            unsavedWalkSeconds += 1;
            updateWalkBars(totalWalkSecondsToday);

            if (unsavedWalkSeconds >= 2 || totalWalkSecondsToday >= 900) {
                syncWalkProgress();
            }
            if (totalWalkSecondsToday === 900 && localActiveWastes.length === 0) {
                setSpeech(t("say_walk_done"), false);
            }
        }
    }

    if (keyTimeLeft <= 0) {
        walkPausedByFail = true;
        isWalkingAnimation = false;
        $("stage-area").classList.remove("walking-active");
        syncWalkProgress();
        if (localActiveWastes.length === 0) setSpeech(t("say_walk_paused"), false);
        $("key-prompt-box").classList.add("hidden");
        $("walk-fail-box").classList.remove("hidden");
        hideBone();
    }
}

function resumeWalkAfterFail() {
    walkPausedByFail = false;
    $("stage-area").classList.add("walking-active");
    $("walk-fail-box").classList.add("hidden");
    $("key-prompt-box").classList.remove("hidden");
    if (localActiveWastes.length === 0) setSpeech(t("say_walk_resume"), false);
    pickNewWalkKey();
}

async function stopWalkMinigame() {
    clearInterval(keyTimerInterval);
    keyTimerInterval = null;
    await syncWalkProgress();

    walkModeActive = false;
    walkPausedByFail = false;
    isWalkingAnimation = false;
    currentDirection = "south";
    walkTickCount = 0;

    $("stage-area").classList.remove("park-mode", "walking-active");
    $("room-rug").classList.remove("hidden");
    $("food-bowl").classList.remove("hidden");
    $("yuki-wrapper").style.top = "56%";
    $("yuki-wrapper").style.left = "50%";
    $("location-title").textContent = t("room_title");
    $("walk-overlay").classList.add("hidden");
    hideBone();

    if (localActiveWastes.length === 0) setSpeech(t("say_back_indoors"), false);
    await fetchGameState();
}

// 7. EVENT LISTENERS & BOOTSTRAP
function bindUIEvents() {
    initThemeToggle();
    initLanguagePicker();

    $("btn-open-guide").addEventListener("click", () => {
        guideManuallyOpened = true;
        if (!$("child-name-input").value && playerName) $("child-name-input").value = playerName;
        $("welcome-modal").classList.remove("hidden");
        if (playerWelcomedState) {
            $("btn-close-guide").classList.remove("hidden");
            $("btn-accept-mission").textContent = t("btn_save");
        }
    });

    $("btn-close-guide").addEventListener("click", () => {
        guideManuallyOpened = false;
        $("welcome-modal").classList.add("hidden");
    });

    $("btn-accept-mission").addEventListener("click", async () => {
        // An empty name keeps the current one (or the default, which the server stores)
        const child_name = $("child-name-input").value.trim() || playerName;
        guideManuallyOpened = false;
        $("welcome-modal").classList.add("hidden");
        await postJSON("/api/welcome", { child_name });
        await fetchGameState();
    });

    $("btn-dismiss-alert").addEventListener("click", async () => {
        if (isDismissingAlert) return;
        isDismissingAlert = true;
        const dismissBtn = $("btn-dismiss-alert");
        dismissBtn.disabled = true;

        // Optimistically hide modal immediately so user is never stuck
        $("streak-alert-modal").classList.add("hidden");

        try {
            if (walkModeActive) await stopWalkMinigame();
            await postJSON("/api/dismiss_alert");
            await fetchGameState();
            setSpeech(t("say_restart"), false);
        } finally {
            isDismissingAlert = false;
            dismissBtn.disabled = false;
        }
    });

    $("btn-feed").addEventListener("click", async () => {
        const data = await postJSON("/api/feed");
        setSpeech(data.ok ? t("say_meal_done") : (data.error || t("say_cannot_feed")), false);
        if (data.ok) await fetchGameState();
    });

    $("btn-clean").addEventListener("click", () => cleanWaste(null));
    $("btn-start-walk").addEventListener("click", startWalkMinigame);
    $("btn-stop-walk").addEventListener("click", stopWalkMinigame);
    $("btn-walk-again").addEventListener("click", resumeWalkAfterFail);
    $("btn-walk-back").addEventListener("click", stopWalkMinigame);

    window.addEventListener("keydown", (e) => {
        const tag = document.activeElement?.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA") return;
        if (!$("welcome-modal").classList.contains("hidden") || !$("streak-alert-modal").classList.contains("hidden")) return;

        if (walkModeActive && !walkPausedByFail && e.key.toUpperCase() === currentTargetKey) {
            catchBone();
        }
    });

    // pointerdown reacts on the first touch (no tap delay) and works for mouse clicks too
    $("walk-bone").addEventListener("pointerdown", (e) => {
        e.preventDefault();
        catchBone();
    });

    window.addEventListener("resize", () => {
        if (walkModeActive && !walkPausedByFail) placeBone();
    });

    const demoMessages = {
        hard_reset_account: "Account wiped and restored to initial state.",
        reset_time: "Clock and tasks synced to real local time.",
        ready_next_meal: "4-hour digestion cooldown skipped.",
        finish_walk: "15-minute daily walk marked complete.",
        set_streak_100: "Streak set to 100 days. Certificate unlocked."
    };

    document.querySelectorAll(".demo-btn").forEach(btn => {
        btn.addEventListener("click", async () => {
            const action = btn.getAttribute("data-demo");
            if (action === "hard_reset_account") {
                if (!window.confirm("Reset the entire account? This erases streak history, caretaker name, and today's progress.")) return;
                if (walkModeActive) await stopWalkMinigame();
                $("child-name-input").value = "";
            } else if (action === "reset_time" && walkModeActive) {
                await stopWalkMinigame();
            }

            await postJSON("/api/demo", { action });
            if (action === "reset_time" || action === "hard_reset_account") {
                walkTickCount = 0;
                unsavedWalkSeconds = 0;
                totalWalkSecondsToday = 0;
            } else if (action === "finish_walk") {
                unsavedWalkSeconds = 0;
                totalWalkSecondsToday = 900;
            }

            await fetchGameState();
            if (demoMessages[action]) setSpeech(demoMessages[action], false);
        });
    });
}

document.addEventListener("DOMContentLoaded", async () => {
    await loadMetadata();
    startSpriteAndRoomLoops();
    bindUIEvents();
    startSpeechCycle();
    await fetchGameState();
    startLocalClockTicker();
    // The clock and timers tick locally, so the server is only re-synced every 15s,
    // and not at all while the tab is hidden (keeps the free hosting quota low).
    setInterval(() => {
        if (!document.hidden) fetchGameState();
    }, 15000);
    document.addEventListener("visibilitychange", () => {
        if (!document.hidden) fetchGameState();
    });
});
