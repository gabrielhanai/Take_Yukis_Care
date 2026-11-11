const DIRECTIONS = ["south", "south-east", "east", "north-east", "north", "north-west", "west", "south-west"];
const WALK_KEYS = ["A", "S", "D", "W", "Q", "E", "R", "F", "J", "K", "L", "U", "I", "O", "P", "Z", "X", "C", "V", "B", "N", "M"];

const YUKI_SHORT_PHRASES = [
    "Ready when you are.",
    "The rug is clean and comfortable.",
    "Is it time for our 15-minute walk?",
    "Remember: three meals spaced through the day.",
    "Steady routines build real trust.",
    "Checking the clock keeps our streak safe.",
    "Let's keep the room tidy today.",
    "Paws ready for the sidewalk.",
    "Thanks for staying on schedule.",
    "One day at a time toward 100."
];

const WASTE_POSITIONS = {
    pee_10: { top: "68%", left: "24%" },
    poop_13: { top: "72%", left: "73%" },
    pee_15: { top: "38%", left: "26%" },
    pee_19: { top: "40%", left: "75%" }
};

let spriteMetadata = null;
let currentDirection = "south";
let isWalkingAnimation = false;
let currentFrameIndex = 0;

let speechHideTimeout = null;
let phraseIndex = 0;
let guideManuallyOpened = false;
let playerWelcomedState = false;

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
let walkSecondAccumulator = 0;
let totalWalkSecondsToday = 0;

const $ = (id) => document.getElementById(id);

const postJSON = async (url, body = {}) => {
    const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body)
    });
    return res.json();
};

function initThemeToggle() {
    document.documentElement.setAttribute("data-theme", "dark");

    const toggleBtn = $("btn-theme-toggle");
    const iconEl = $("theme-toggle-icon");
    const labelEl = $("theme-toggle-label");
    if (!toggleBtn) return;

    const updateButtonUI = (theme) => {
        const isDark = theme === "dark";
        if (iconEl) iconEl.textContent = isDark ? "☀️" : "🌙";
        if (labelEl) labelEl.textContent = isDark ? "LIGHT MODE" : "DARK MODE";
    };

    updateButtonUI("dark");

    toggleBtn.addEventListener("click", () => {
        const currentTheme = document.documentElement.getAttribute("data-theme");
        const nextTheme = currentTheme === "dark" ? "light" : "dark";

        if (nextTheme === "dark") {
            document.documentElement.setAttribute("data-theme", "dark");
        } else {
            document.documentElement.removeAttribute("data-theme");
        }

        updateButtonUI(nextTheme);
    });
}

function parseHMS(hmsString) {
    const parts = hmsString.split(":").map(Number);
    return parts.length === 3 ? parts[0] * 3600 + parts[1] * 60 + parts[2] : 0;
}

function formatSecondsHMS(totalSec) {
    const norm = ((totalSec % 86400) + 86400) % 86400;
    const hrs = Math.floor(norm / 3600);
    const mins = Math.floor((norm % 3600) / 60);
    const secs = Math.floor(norm % 60);
    return [hrs, mins, secs].map(v => String(v).padStart(2, "0")).join(":");
}

function formatSecondsMS(totalSec) {
    const mins = Math.floor(totalSec / 60);
    const secs = Math.floor(totalSec % 60);
    return `${String(mins).padStart(2, "0")}:${String(secs).padStart(2, "0")}`;
}

async function loadMetadata() {
    try {
        const res = await fetch("/assets/metadata.json");
        spriteMetadata = await res.json();
    } catch (err) {
        console.error("Could not load metadata.json:", err);
    }
}

function getRotationPath(dir) {
    const rot = spriteMetadata?.states?.[0]?.frames?.rotations?.[dir];
    return rot ? `/assets/${rot}` : `/assets/Idle/rotations/${dir}.png`;
}

function getWalkingFramePath(dir, frameIdx) {
    const anim = spriteMetadata?.states?.[0]?.frames?.animations?.Walking?.[dir]?.[frameIdx];
    if (anim) return `/assets/${anim}`;
    return `/assets/Idle/animations/Walking/${dir}/frame_${String(frameIdx).padStart(3, "0")}.png`;
}

function startSpriteAnimator() {
    const spriteEl = $("yuki-sprite");
    setInterval(() => {
        if (isWalkingAnimation) {
            currentFrameIndex = (currentFrameIndex + 1) % 8;
            spriteEl.src = getWalkingFramePath(currentDirection, currentFrameIndex);
        } else {
            spriteEl.src = getRotationPath(currentDirection);
        }
    }, 115);
}

function startRoomWandering() {
    const wrapper = $("yuki-wrapper");
    setInterval(() => {
        if (walkModeActive) return;

        if (Math.random() < 0.55) {
            currentDirection = DIRECTIONS[Math.floor(Math.random() * DIRECTIONS.length)];
            isWalkingAnimation = true;
            wrapper.style.top = `${42 + Math.floor(Math.random() * 30)}%`;
            wrapper.style.left = `${28 + Math.floor(Math.random() * 44)}%`;

            setTimeout(() => {
                if (!walkModeActive) isWalkingAnimation = false;
            }, 900);
        } else {
            isWalkingAnimation = false;
            currentDirection = "south";
        }
    }, 3000);
}

function getDirtyWarningMessage(activeWastes) {
    const hasPee = activeWastes.some(w => w.waste_type === "pee");
    const hasPoop = activeWastes.some(w => w.waste_type === "poop");
    if (hasPee && hasPoop) return "Pee and poop on the floor. Clean before time runs out.";
    return hasPoop
        ? "Poop on the floor. Clean it within 30 minutes."
        : "Pee on the floor. Clean it within 30 minutes.";
}

function setSpeech(text, isPersistentDirty = false) {
    const bubble = $("speech-bubble");
    if (!bubble) return;

    if (localActiveWastes.length > 0 && !isPersistentDirty) {
        bubble.textContent = getDirtyWarningMessage(localActiveWastes);
        bubble.classList.remove("hidden");
        clearTimeout(speechHideTimeout);
        speechHideTimeout = null;
        return;
    }

    bubble.textContent = text;
    bubble.classList.remove("hidden");
    clearTimeout(speechHideTimeout);
    speechHideTimeout = null;

    if (!isPersistentDirty) {
        speechHideTimeout = setTimeout(() => {
            if (localActiveWastes.length === 0) bubble.classList.add("hidden");
        }, 15000);
    }
}

function startSpeechCycle() {
    setSpeech("Ready for today's routine.");
    setInterval(() => {
        if (localActiveWastes.length > 0) {
            setSpeech(getDirtyWarningMessage(localActiveWastes), true);
            return;
        }
        phraseIndex = (phraseIndex + 1) % YUKI_SHORT_PHRASES.length;
        setSpeech(YUKI_SHORT_PHRASES[phraseIndex], false);
    }, 45000);
}

function startLocalClockTicker() {
    setInterval(() => {
        if (serverClockSeconds !== null) {
            serverClockSeconds = (serverClockSeconds + 1) % 86400;
            $("game-clock").textContent = formatSecondsHMS(serverClockSeconds);
        }

        if (localCooldownSeconds > 0) localCooldownSeconds = Math.max(0, localCooldownSeconds - 1);
        if (localStarvationSeconds !== null && localStarvationSeconds > 0) {
            localStarvationSeconds = Math.max(0, localStarvationSeconds - 1);
        }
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
                    item.seconds_left = Math.max(0, item.seconds_left - 1);
                    if (item.seconds_left === 0) item.failed = true;
                }
            });
            renderWasteSchedule(localScheduleStatus);
        }
    }, 1000);
}

function renderFeedingTimers() {
    $("cooldown-timer").textContent = localCooldownSeconds > 0
        ? formatSecondsHMS(localCooldownSeconds)
        : (localFeedCount >= 3 ? "Complete" : "Ready");

    const starvEl = $("starvation-timer");
    if (localFeedCount >= 3) starvEl.textContent = "Complete";
    else if (localStarvationSeconds !== null) starvEl.textContent = formatSecondsHMS(localStarvationSeconds);
    else starvEl.textContent = "08:00:00 (After 1st)";
}

async function fetchGameState() {
    try {
        const res = await fetch("/api/state");
        renderState(await res.json());
    } catch (err) {
        console.error("Failed to fetch state:", err);
    }
}

function renderState(data) {
    serverClockSeconds = parseHMS(data.server_time);
    $("game-clock").textContent = data.server_time;
    $("streak-count").textContent = data.player.streak;
    $("caretaker-name").textContent = data.player.child_name;
    playerWelcomedState = data.player.welcomed;

    const welcomeModal = $("welcome-modal");
    const closeGuideBtn = $("btn-close-guide");
    const acceptBtn = $("btn-accept-mission");

    if (!playerWelcomedState || guideManuallyOpened) {
        welcomeModal.classList.remove("hidden");
        closeGuideBtn.classList.toggle("hidden", !playerWelcomedState);
        acceptBtn.textContent = playerWelcomedState
            ? "SAVE NAME & CLOSE HANDBOOK"
            : "START 100-DAY COMMITMENT";
    } else {
        welcomeModal.classList.add("hidden");
    }

    const alertModal = $("streak-alert-modal");
    if (data.player.streak_broken_reason) {
        $("streak-broken-text").textContent = data.player.streak_broken_reason;
        alertModal.classList.remove("hidden");
    } else {
        alertModal.classList.add("hidden");
    }

    const certBtn = $("cert-btn");
    $("streak-progress-fill").style.width = `${Math.min(100, data.player.streak)}%`;

    if (data.player.certificate_unlocked) {
        certBtn.classList.remove("hidden");
        $("cert-hint-text").innerHTML =
            "<strong>100 DAYS VERIFIED.</strong> Open your Certificate in the top bar to print for your parents.";
    } else {
        certBtn.classList.add("hidden");
        $("cert-hint-text").textContent =
            `${100 - data.player.streak} consecutive days remaining to unlock your Parent Verification Certificate.`;
    }

    localFeedCount = data.daily.feed_count;
    localCooldownSeconds = data.daily.cooldown_seconds_left || 0;
    localStarvationSeconds = data.daily.starvation_seconds_left;

    $("feed-btn-count").textContent = `${localFeedCount}/3`;
    const feedBadge = $("task-feed-badge");
    feedBadge.textContent = `${localFeedCount} / 3`;
    feedBadge.className = `badge ${localFeedCount >= 3 ? "done" : "pending"}`;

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

    if (!walkModeActive || data.daily.walk_seconds === 0 || data.daily.walk_seconds >= 900) {
        totalWalkSecondsToday = data.daily.walk_seconds;
    }
    updateWalkBars(totalWalkSecondsToday);
}

function renderActiveWastesOnFloor(activeWastes) {
    const layer = $("waste-layer");
    layer.innerHTML = "";
    if (walkModeActive) return;

    activeWastes.forEach(w => {
        const item = document.createElement("div");
        item.className = "waste-item";
        const pos = WASTE_POSITIONS[w.waste_key] || { top: "60%", left: "50%" };
        item.style.top = pos.top;
        item.style.left = pos.left;

        const isPoop = w.waste_type === "poop";
        const isExpired = w.failed || (w.seconds_left !== null && w.seconds_left <= 0);
        const timeStr = formatSecondsMS(w.seconds_left || 0);

        item.innerHTML = `
            <img src="${isPoop ? "/assets/dogpoop.png" : "/assets/dogpee.png"}" alt="${isPoop ? "Dog Poop" : "Dog Pee"}" class="waste-sprite-img">
            <span class="waste-timer-tag ${isExpired ? "expired-tag" : ""}">
                ${isExpired ? "EXPIRED (00:00)" : `CLEAN: ${timeStr}`}
            </span>
        `;
        item.title = "Click to clean";
        item.addEventListener("click", () => cleanWaste(w.id));
        layer.appendChild(item);
    });
}

function renderWasteSchedule(schedule) {
    const list = $("waste-schedule-list");
    list.innerHTML = "";
    let cleanedOnTimeTotal = 0;

    schedule.forEach(item => {
        if (item.cleaned && !item.failed) cleanedOnTimeTotal++;

        const li = document.createElement("li");
        li.className = "schedule-item";
        const labelType = item.waste_type === "poop" ? "Poop" : "Pee";
        let statusHTML = "Scheduled";

        if (item.cleaned && item.failed) statusHTML = `<span class="status-too-late">Late</span>`;
        else if (item.cleaned) statusHTML = "Cleaned";
        else if (item.failed) statusHTML = `<span class="status-too-late">Missed</span>`;
        else if (item.is_spawned) statusHTML = `Active (${formatSecondsMS(item.seconds_left)})`;

        li.innerHTML = `<span>${item.time_label} ${labelType}</span><strong>${statusHTML}</strong>`;
        list.appendChild(li);
    });

    const cleanBadge = $("task-clean-badge");
    const totalGoal = schedule.length || 4;
    const anyFailed = schedule.some(item => item.failed);

    cleanBadge.textContent = `${cleanedOnTimeTotal} / ${totalGoal} On Time`;
    cleanBadge.className = `badge ${cleanedOnTimeTotal === totalGoal && !anyFailed ? "done" : (anyFailed ? "danger" : "pending")}`;
}

function updateWalkBars(seconds) {
    const formatted = `${formatSecondsMS(seconds)} / 15:00`;
    $("walk-progress-text").textContent = formatted;

    const walkBadge = $("task-walk-badge");
    walkBadge.textContent = formatted;
    walkBadge.className = `badge ${seconds >= 900 ? "done" : "pending"}`;
    $("walk-progress-fill").style.width = `${Math.min(100, (seconds / 900) * 100)}%`;
}

async function cleanWaste(wasteId = null) {
    const data = await postJSON("/api/clean", { waste_id: wasteId });
    if (data.ok) {
        await fetchGameState();
        if (data.cleaned_late) {
            setSpeech("Cleaned after 30 minutes. Today's streak cannot count this.", false);
            $("yuki-mood").textContent = "Status: Cleaned Late";
        } else if (localActiveWastes.length === 0) {
            setSpeech("Floor is clean. Right on schedule.", false);
            $("yuki-mood").textContent = "Status: Calm & Clean";
        }
    } else if (data.error) {
        setSpeech(data.error, false);
    }
}

function startWalkMinigame() {
    walkModeActive = true;
    walkPausedByFail = false;
    walkSecondAccumulator = 0;

    $("stage-area").classList.add("park-mode", "walking-active");
    $("room-rug").classList.add("hidden");
    $("food-bowl").classList.add("hidden");
    $("waste-layer").innerHTML = "";

    $("location-title").textContent = "SIDEWALK ROUTE";
    $("yuki-mood").textContent = "Status: Walking";
    $("walk-overlay").classList.remove("hidden");
    $("walk-fail-box").classList.add("hidden");
    $("key-prompt-box").classList.remove("hidden");

    const wrapper = $("yuki-wrapper");
    wrapper.style.top = "75%";
    wrapper.style.left = "45%";

    currentDirection = "east";
    isWalkingAnimation = true;
    if (localActiveWastes.length === 0) setSpeech("Keep pace by pressing each key within 5s.", false);
    pickNewWalkKey();

    clearInterval(keyTimerInterval);
    keyTimerInterval = setInterval(tickWalkMinigame, 100);
}

function pickNewWalkKey() {
    let nextKey = WALK_KEYS[Math.floor(Math.random() * WALK_KEYS.length)];
    if (nextKey === currentTargetKey) {
        nextKey = WALK_KEYS[(WALK_KEYS.indexOf(nextKey) + 1) % WALK_KEYS.length];
    }
    currentTargetKey = nextKey;
    keyTimeLeft = 5.0;
    currentDirection = "east";
    isWalkingAnimation = true;

    $("target-key").textContent = currentTargetKey;
    updateReactionBar();
}

function updateReactionBar() {
    $("reaction-bar-fill").style.width = `${Math.max(0, (keyTimeLeft / 5.0) * 100)}%`;
    $("key-time-left").textContent = keyTimeLeft.toFixed(1);
}

function tickWalkMinigame() {
    if (!walkModeActive || walkPausedByFail) return;

    keyTimeLeft = Math.max(0, keyTimeLeft - 0.1);
    updateReactionBar();

    walkSecondAccumulator += 0.1;
    if (walkSecondAccumulator >= 1.0) {
        walkSecondAccumulator -= 1.0;
        if (totalWalkSecondsToday < 900) {
            totalWalkSecondsToday += 1;
            updateWalkBars(totalWalkSecondsToday);
            if (totalWalkSecondsToday % 5 === 0 || totalWalkSecondsToday >= 900) {
                postJSON("/api/walk_progress", { seconds: 5 });
            }
        }
    }

    if (totalWalkSecondsToday >= 900 && localActiveWastes.length === 0) {
        setSpeech("15-minute walk completed for today.", false);
    }

    if (keyTimeLeft <= 0) triggerWalkTooSlow();
}

function triggerWalkTooSlow() {
    walkPausedByFail = true;
    isWalkingAnimation = false;
    currentDirection = "east";
    $("stage-area").classList.remove("walking-active");

    if (localActiveWastes.length === 0) {
        setSpeech("Paused. Press Resume Walk when you are ready.", false);
    }
    $("key-prompt-box").classList.add("hidden");
    $("walk-fail-box").classList.remove("hidden");
}

function resumeWalkAfterFail() {
    walkPausedByFail = false;
    $("stage-area").classList.add("walking-active");
    $("walk-fail-box").classList.add("hidden");
    $("key-prompt-box").classList.remove("hidden");

    if (localActiveWastes.length === 0) {
        setSpeech("Back in motion. Watch the next key.", false);
    }
    pickNewWalkKey();
}

async function stopWalkMinigame() {
    walkModeActive = false;
    walkPausedByFail = false;
    isWalkingAnimation = false;
    currentDirection = "south";
    walkSecondAccumulator = 0;

    clearInterval(keyTimerInterval);
    keyTimerInterval = null;

    $("stage-area").classList.remove("park-mode", "walking-active");
    $("room-rug").classList.remove("hidden");
    $("food-bowl").classList.remove("hidden");

    const wrapper = $("yuki-wrapper");
    wrapper.style.top = "56%";
    wrapper.style.left = "50%";

    $("location-title").textContent = "YUKI'S ROOM";
    $("walk-overlay").classList.add("hidden");
    if (localActiveWastes.length === 0) setSpeech("Back indoors.", false);
    await fetchGameState();
}

function bindUIEvents() {
    initThemeToggle();

    $("btn-open-guide").addEventListener("click", () => {
        guideManuallyOpened = true;
        const currentName = $("caretaker-name").textContent;
        const nameInput = $("child-name-input");
        if (!nameInput.value && currentName) nameInput.value = currentName;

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
        const fallbackName = $("caretaker-name").textContent || "Future Dog Owner";
        const nameInput = $("child-name-input").value.trim() || fallbackName;
        guideManuallyOpened = false;
        await postJSON("/api/welcome", { child_name: nameInput });
        await fetchGameState();
    });

    $("btn-dismiss-alert").addEventListener("click", async () => {
        await postJSON("/api/dismiss_alert");
        await fetchGameState();
    });

    $("btn-feed").addEventListener("click", async () => {
        const data = await postJSON("/api/feed");
        if (data.ok) {
            setSpeech("Meal finished. Next meal in at least 4 hours.", false);
            await fetchGameState();
        } else {
            setSpeech(data.error || "Cannot feed right now.", false);
        }
    });

    $("btn-clean").addEventListener("click", () => cleanWaste(null));
    $("btn-start-walk").addEventListener("click", startWalkMinigame);
    $("btn-stop-walk").addEventListener("click", stopWalkMinigame);
    $("btn-walk-again").addEventListener("click", resumeWalkAfterFail);
    $("btn-walk-back").addEventListener("click", stopWalkMinigame);

    window.addEventListener("keydown", (e) => {
        if (!walkModeActive || walkPausedByFail) return;
        if (e.key.toUpperCase() === currentTargetKey) pickNewWalkKey();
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
                const confirmed = window.confirm(
                    "Reset the entire account? This erases streak history, caretaker name, and today's progress."
                );
                if (!confirmed) return;
                if (walkModeActive) await stopWalkMinigame();
                $("child-name-input").value = "";
            } else if (action === "reset_time" && walkModeActive) {
                await stopWalkMinigame();
            }

            await postJSON("/api/demo", { action });

            if (action === "reset_time" || action === "hard_reset_account") {
                walkSecondAccumulator = 0;
                totalWalkSecondsToday = 0;
            } else if (action === "finish_walk") {
                totalWalkSecondsToday = 900;
            }

            await fetchGameState();
            if (demoMessages[action]) setSpeech(demoMessages[action], false);
        });
    });
}

document.addEventListener("DOMContentLoaded", async () => {
    await loadMetadata();
    startSpriteAnimator();
    startRoomWandering();
    bindUIEvents();
    startSpeechCycle();
    await fetchGameState();
    startLocalClockTicker();
    setInterval(fetchGameState, 3000);
});
