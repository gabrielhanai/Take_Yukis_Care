// 1. CONSTANTS & CONFIGURATION
const DIRECTIONS = ["south", "south-east", "east", "north-east", "north", "north-west", "west", "south-west"];
const WALK_KEYS = "ASDWQERFJKLUIOPZXCVBNM".split("");
// Phones and tablets have no keyboard during the walk: there the bone is tapped instead.
const IS_TOUCH = window.matchMedia("(pointer: coarse)").matches;
const YUKI_PHRASES = [
    "Ready when you are.", "The rug is clean and comfortable.", "Is it time for our 15-minute walk?",
    "Remember: three meals spaced through the day.", "Steady routines build real trust.",
    "Checking the clock keeps our streak safe.", "Let's keep the room tidy today.",
    "Paws ready for the sidewalk.", "Thanks for staying on schedule.", "One day at a time toward 100."
];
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
        return { ok: res.ok, error: `Server returned status ${res.status}` };
    } catch (err) {
        console.error(`Request failed for ${url}:`, err);
        return { ok: false, error: "Network error. Please try again." };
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
function initThemeToggle() {
    document.documentElement.setAttribute("data-theme", "dark");
    const toggleBtn = $("btn-theme-toggle");
    if (!toggleBtn) return;

    const updateUI = (isDark) => {
        if ($("theme-toggle-icon")) $("theme-toggle-icon").textContent = isDark ? "☀️" : "🌙";
        if ($("theme-toggle-label")) $("theme-toggle-label").textContent = isDark ? "LIGHT MODE" : "DARK MODE";
    };
    updateUI(true);

    toggleBtn.addEventListener("click", () => {
        const nextDark = document.documentElement.getAttribute("data-theme") !== "dark";
        nextDark ? document.documentElement.setAttribute("data-theme", "dark")
                 : document.documentElement.removeAttribute("data-theme");
        updateUI(nextDark);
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
    if (pee && poop) return "Pee and poop on the floor. Clean before time runs out.";
    return `${poop ? "Poop" : "Pee"} on the floor. Clean it within 30 minutes.`;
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
    setSpeech("Ready for today's routine.");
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
        : (localFeedCount >= 3 ? "Complete" : "Ready");

    $("starvation-timer").textContent = localFeedCount >= 3
        ? "Complete"
        : (localStarvationSeconds !== null ? formatSecondsHMS(localStarvationSeconds) : "08:00:00 (After 1st)");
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
    $("caretaker-name").textContent = data.player.child_name;
    playerWelcomedState = data.player.welcomed;

    const showWelcome = !playerWelcomedState || guideManuallyOpened;
    $("welcome-modal").classList.toggle("hidden", !showWelcome);
    if (showWelcome) {
        $("btn-close-guide").classList.toggle("hidden", !playerWelcomedState);
        $("btn-accept-mission").textContent = playerWelcomedState ? "SAVE NAME & CLOSE HANDBOOK" : "START 100-DAY COMMITMENT";
    }

    const brokenReason = (!isDismissingAlert && playerWelcomedState) ? data.player.streak_broken_reason : null;
    $("streak-alert-modal").classList.toggle("hidden", !brokenReason);
    if (brokenReason) $("streak-broken-text").textContent = brokenReason;

    const progressDays = data.player.certificate_unlocked ? 100 : Math.min(100, data.player.streak);
    $("streak-progress-fill").style.width = `${progressDays}%`;
    $("cert-btn").classList.toggle("hidden", !data.player.certificate_unlocked);
    $("cert-hint-text").innerHTML = data.player.certificate_unlocked
        ? "<strong>100 DAYS VERIFIED.</strong> Open your Certificate in the top bar to print for your parents."
        : `${Math.max(0, 100 - data.player.streak)} consecutive days remaining to unlock your Parent Verification Certificate.`;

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
        if (!walkModeActive) $("yuki-mood").textContent = "Status: Floor Needs Cleaning";
    } else if (!walkModeActive) {
        $("yuki-mood").textContent = "Status: Calm & Clean";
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
            <img src="/assets/${isPoop ? "dogpoop.png" : "dogpee.png"}" alt="${isPoop ? "Dog Poop" : "Dog Pee"}" class="waste-sprite-img">
            <span class="waste-timer-tag ${isExpired ? "expired-tag" : ""}">
                ${isExpired ? "EXPIRED (00:00)" : `CLEAN: ${formatSecondsMS(w.seconds_left || 0)}`}
            </span>`;
        item.title = "Click to clean";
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
        let status = "Scheduled";
        if (item.cleaned && item.failed) status = `<span class="status-too-late">Late</span>`;
        else if (item.cleaned) status = "Cleaned";
        else if (item.failed) status = `<span class="status-too-late">Missed</span>`;
        else if (item.is_spawned) status = `Active (${formatSecondsMS(item.seconds_left || 0)})`;

        const li = document.createElement("li");
        li.className = "schedule-item";
        li.innerHTML = `<span>${item.time_label} ${item.waste_type === "poop" ? "Poop" : "Pee"}</span><strong>${status}</strong>`;
        list.appendChild(li);
    });

    const totalGoal = schedule.length || 4;
    const anyFailed = schedule.some(i => i.failed);
    $("task-clean-badge").textContent = `${cleanedOnTime} / ${totalGoal} On Time`;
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
        setSpeech("Cleaned after 30 minutes. Today's streak cannot count this.", false);
        $("yuki-mood").textContent = "Status: Cleaned Late";
    } else if (localActiveWastes.length === 0) {
        setSpeech("Floor is clean. Right on schedule.", false);
        $("yuki-mood").textContent = "Status: Calm & Clean";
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

    $("location-title").textContent = "SIDEWALK ROUTE";
    $("yuki-mood").textContent = "Status: Walking";
    $("walk-overlay").classList.remove("hidden");
    $("walk-fail-box").classList.add("hidden");
    $("key-prompt-box").classList.remove("hidden");

    $("yuki-wrapper").style.top = "75%";
    $("yuki-wrapper").style.left = "45%";

    $("walk-instruction").textContent = IS_TOUCH
        ? "Tap the bone to keep pace"
        : "Click the bone or press its key";
    if (localActiveWastes.length === 0) setSpeech("Catch each bone within 5s to keep walking.", false);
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
                setSpeech("15-minute walk completed for today.", false);
            }
        }
    }

    if (keyTimeLeft <= 0) {
        walkPausedByFail = true;
        isWalkingAnimation = false;
        $("stage-area").classList.remove("walking-active");
        syncWalkProgress();
        if (localActiveWastes.length === 0) setSpeech("Paused. Press Resume Walk when you are ready.", false);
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
    if (localActiveWastes.length === 0) setSpeech("Back in motion. Watch for the next bone.", false);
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
    $("location-title").textContent = "YUKI'S ROOM";
    $("walk-overlay").classList.add("hidden");
    hideBone();

    if (localActiveWastes.length === 0) setSpeech("Back indoors.", false);
    await fetchGameState();
}

// 7. EVENT LISTENERS & BOOTSTRAP
function bindUIEvents() {
    initThemeToggle();

    $("btn-open-guide").addEventListener("click", () => {
        guideManuallyOpened = true;
        const currentName = $("caretaker-name").textContent;
        if (!$("child-name-input").value && currentName) $("child-name-input").value = currentName;
        $("welcome-modal").classList.remove("hidden");
        if (playerWelcomedState) {
            $("btn-close-guide").classList.remove("hidden");
            $("btn-accept-mission").textContent = "SAVE NAME & CLOSE HANDBOOK";
        }
    });

    $("btn-close-guide").addEventListener("click", () => {
        guideManuallyOpened = false;
        $("welcome-modal").classList.add("hidden");
    });

    $("btn-accept-mission").addEventListener("click", async () => {
        const fallback = $("caretaker-name").textContent || "Future Dog Owner";
        const child_name = $("child-name-input").value.trim() || fallback;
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
            setSpeech("Today no longer counts. Our new streak starts tomorrow!", false);
        } finally {
            isDismissingAlert = false;
            dismissBtn.disabled = false;
        }
    });

    $("btn-feed").addEventListener("click", async () => {
        const data = await postJSON("/api/feed");
        setSpeech(data.ok ? "Meal finished. Next meal in at least 4 hours." : (data.error || "Cannot feed right now."), false);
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
