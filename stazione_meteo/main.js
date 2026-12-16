"use strict";

const CONFIG = {
    SERVER: "localhost:3000",   // default address (same as before)
    POLL_MS: 5000,              // how often the page asks the server for new data
    TIMEOUT_MS: 4000,           // abort a request that takes longer than this
    MAX_POINTS: 200,            // max points drawn per chart (latest ones)
    T_MIN: 5,                  // temperature mapped to green (as in the original)
    T_MAX: 30,                  // temperature mapped to red (as in the original)
    LOCAL_FILE: "./Measures/measures.json"
};

const $ = (s) => document.querySelector(s);
const el = {
    page: $("#page"), labs: $("#lab-selection"), stations: $("#workstations-list"),
    addr: $("#ip-address"), fetchBtn: $("#getData"), hider: $("#sidebar-hider"),
    status: $("#fetch-result"), result: $("#result"), progress: $("#poll-progress"),
    scope: $("#scope-label"), canvas: $("#heatmap-canvas")
};
const reduceMotion = matchMedia("(prefers-reduced-motion: reduce)").matches;
const METRICS = ["temperature", "humidity", "luminosity"];

const store = new Map();          // lab -> { samples: [], keys: Set }
const labButtons = new Map();     // lab -> button
const stationButtons = new Map(); // station -> button (current lab only)
let selectedLab = null, selectedStation = null;
let timer = null, address = "", hasData = false;

/* ---------------- Data layer ---------------- */

// Adds only samples not seen before. Returns Map(lab -> Set(changed stations)).
function ingest(list) {
    const changed = new Map();
    for (const s of list) {
        if (!s || typeof s.position !== "string" || !s.position.includes("-")) continue;
        const lab = s.position.split("-")[0];
        let L = store.get(lab);
        if (!L) store.set(lab, (L = { samples: [], keys: new Set() }));
        const key = `${s.position}|${s.id}|${s.timestamp}`;
        if (L.keys.has(key)) continue;
        L.keys.add(key);
        L.samples.push(s);
        if (!changed.has(lab)) changed.set(lab, new Set());
        changed.get(lab).add(s.position);
    }
    return changed;
}

const byTime = (a, b) => a.timestamp.localeCompare(b.timestamp);
const stationNum = (p) => parseInt(p.split("-")[1], 10);

function latestByStation(lab) {
    const latest = new Map();
    for (const s of store.get(lab)?.samples ?? []) {
        const cur = latest.get(s.position);
        if (!cur || s.timestamp >= cur.timestamp) latest.set(s.position, s);
    }
    return latest;
}

// Rows shown in the charts: one station, or the lab mean per timestamp.
function viewRows() {
    const L = store.get(selectedLab);
    if (!L) return [];
    if (selectedStation) return L.samples.filter((s) => s.position === selectedStation).sort(byTime);
    const groups = new Map();
    for (const s of L.samples) {
        let g = groups.get(s.timestamp);
        if (!g) groups.set(s.timestamp, (g = { timestamp: s.timestamp, n: 0, temperature: 0, humidity: 0, luminosity: 0 }));
        g.n++;
        for (const m of METRICS) g[m] += s[m];
    }
    return [...groups.values()].sort(byTime).map((g) => {
        for (const m of METRICS) g[m] /= g.n;
        return g;
    });
}

/* ---------------- Polling ---------------- */

const readAddress = () => el.addr.value.trim().replace(/^https?:\/\//, "").replace(/\/+$/, "") || CONFIG.SERVER;

async function fetchJson(url) {
    const res = await fetch(url, { cache: "no-store", signal: AbortSignal.timeout(CONFIG.TIMEOUT_MS) });
    if (!res.ok) throw new Error(`Request error: ${res.status}`);
    const json = await res.json();
    const list = json.data ?? json;
    if (!Array.isArray(list)) throw new Error("Unexpected JSON format");
    return list;
}

async function poll() {
    clearTimeout(timer);
    const addr = readAddress();
    if (addr !== address) {            // server changed: start from a clean state
        if (address) resetAll();
        address = addr;
        el.addr.value = addr;
    }
    try {
        applyUpdate(ingest(await fetchJson(`http://${address}/data`)));
        hasData = true;
        setStatus("live", `Live · ${new Date().toLocaleTimeString()}`);
    } catch (err) {
        console.warn("Fetch failed:", err);
        if (hasData) {
            setStatus("retry", "Server unreachable, showing last data");
        } else {
            try {                       // first load only: fall back to the local file
                applyUpdate(ingest(await fetchJson(CONFIG.LOCAL_FILE)));
                hasData = true;
                setStatus("local", "Local file (server unreachable)");
            } catch (e2) {
                console.error(e2);
                setStatus("none", "No valid data found");
            }
        }
    }
    restartProgress();
    timer = setTimeout(poll, CONFIG.POLL_MS);
}

function setStatus(state, text) {
    el.status.dataset.state = state;
    el.result.textContent = text;
}

function restartProgress() {
    el.progress.style.setProperty("--poll", CONFIG.POLL_MS + "ms");
    el.progress.classList.remove("run");
    void el.progress.offsetWidth;       // restart the CSS animation
    el.progress.classList.add("run");
}

function resetAll() {
    store.clear(); labButtons.clear(); stationButtons.clear();
    el.labs.replaceChildren(); el.stations.replaceChildren();
    selectedLab = selectedStation = null;
    hasData = false; desks = [];
    renderCharts(); kick();
}

/* ---------------- UI updates (only what changed) ---------------- */

function applyUpdate(changed) {
    syncLabs(changed);
    if (!selectedLab && store.size) {
        return selectLab([...labButtons.keys()][0]);
    }
    const set = changed.get(selectedLab);
    if (set) {
        syncStations(set);
        renderCharts();
        updateDesks(set);
    }
}

function syncLabs(changed) {
    let added = false;
    for (const lab of store.keys()) {
        if (!labButtons.has(lab)) {
            const b = document.createElement("button");
            b.type = "button";
            b.className = "lab-button";
            b.textContent = lab;
            b.addEventListener("click", () => selectLab(lab));
            labButtons.set(lab, b);
            added = true;
        }
        if (changed.has(lab) && lab !== selectedLab) labButtons.get(lab).classList.add("has-new");
    }
    if (added) {
        const sorted = [...labButtons.keys()].sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
        for (const lab of sorted) el.labs.appendChild(labButtons.get(lab));
    }
}

function selectLab(lab) {
    selectedLab = lab;
    selectedStation = null;
    for (const [l, b] of labButtons) {
        b.classList.toggle("selected", l === lab);
        if (l === lab) b.classList.remove("has-new");
    }
    stationButtons.clear();
    el.stations.replaceChildren();
    syncStations();
    renderCharts();
    resetDesks();
}

function selectStation(name) {
    selectedStation = selectedStation === name ? null : name;   // click again = back to lab mean
    for (const [n, b] of stationButtons) b.classList.toggle("active-station", n === selectedStation);
    renderCharts();
}

function syncStations(changedSet = new Set()) {
    const latest = latestByStation(selectedLab);
    const names = [...latest.keys()].sort((a, b) => stationNum(a) - stationNum(b));
    let added = false;
    for (const name of names) {
        let b = stationButtons.get(name);
        if (!b) {
            b = document.createElement("button");
            b.type = "button";
            b.className = "station-button";
            const label = document.createElement("span");
            label.textContent = name;
            const temp = document.createElement("span");
            temp.className = "st-temp";
            b.append(label, temp);
            b.addEventListener("click", () => selectStation(name));
            stationButtons.set(name, b);
            added = true;
        }
        b.lastChild.textContent = latest.get(name).temperature.toFixed(1) + " °C";
        if (changedSet.has(name) && !reduceMotion) {
            b.classList.remove("flash");
            void b.offsetWidth;
            b.classList.add("flash");
        }
    }
    if (added) for (const n of names) el.stations.appendChild(stationButtons.get(n));
}

/* ---------------- Charts ---------------- */

const CHARTS = [
    { id: "tempChart", key: "temperature", color: "#ef4444", unit: " °C", value: "#tempValue" },
    { id: "humChart", key: "humidity", color: "#3b82f6", unit: " %", value: "#humValue" },
    { id: "lumChart", key: "luminosity", color: "#f59e0b", unit: "", value: "#lumValue" }
];

for (const c of CHARTS) {
    c.node = $(c.value);
    if (typeof Chart === "undefined") continue;   // Chart.js CDN not reachable
    c.chart = new Chart(document.getElementById(c.id).getContext("2d"), {
        type: "line",
        data: { labels: [], datasets: [{ data: [], borderColor: c.color, backgroundColor: c.color + "22", fill: true, borderWidth: 2, tension: 0.35, pointRadius: 0, pointHoverRadius: 6 }] },
        options: {
            responsive: true,
            maintainAspectRatio: false,
            animation: { duration: reduceMotion ? 0 : 600, easing: "easeOutQuart" },
            interaction: { mode: "index", intersect: false },
            plugins: { legend: { display: false } },
            scales: { x: { ticks: { maxTicksLimit: 8 } }, y: { beginAtZero: false } }
        }
    });
}

function renderCharts() {
    const rows = viewRows().slice(-CONFIG.MAX_POINTS);
    el.scope.textContent = !selectedLab ? "Select a lab"
        : selectedStation ? `Station ${selectedStation}` : `Lab mean · ${selectedLab}`;
    const labels = rows.map((r) => r.timestamp.split(" ")[1] || r.timestamp);
    const last = rows[rows.length - 1];
    for (const c of CHARTS) {
        if (c.chart) {
            c.chart.data.labels = labels;
            c.chart.data.datasets[0].data = rows.map((r) => r[c.key]);
            c.chart.update();
        }
        tween(c.node, last?.[c.key], c.key === "luminosity" ? 0 : 1, c.unit);
    }
}

function tween(node, to, dec, unit) {
    cancelAnimationFrame(node._raf);
    if (to === undefined) { node.textContent = "–"; node._v = undefined; return; }
    const from = node._v ?? to;
    node._v = to;
    if (reduceMotion || from === to) { node.textContent = to.toFixed(dec) + unit; return; }
    const t0 = performance.now();
    const step = (now) => {
        const p = Math.min(1, (now - t0) / 450);
        node.textContent = (from + (to - from) * (1 - Math.pow(1 - p, 3))).toFixed(dec) + unit;
        if (p < 1) node._raf = requestAnimationFrame(step);
    };
    node._raf = requestAnimationFrame(step);
}

/* ---------------- Heatmap (canvas, animated) ---------------- */

const W = 600, H = 400, COLS = 6;
const dpr = Math.min(window.devicePixelRatio || 1, 2);
const ctx = el.canvas.getContext("2d");
el.canvas.width = W * dpr;
el.canvas.height = H * dpr;

let desks = [], raf = 0, last = 0;   // desks[id] = { target, shown, t0 (appear start), pulseAt }
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const ease = (p) => 1 - Math.pow(1 - p, 3);

function deskGeom(id) {
    if (id === 0) return { x: W / 2, y: 48, w: 64, h: 34 };               // teacher desk
    const i = id - 1;                                                      // 5 rows x 6 columns, ids 1..30
    return { x: 100 + (i % COLS) * 80, y: 128 + Math.floor(i / COLS) * 58, w: 46, h: 30 };
}

function tempColor(t, alpha = 0.8) {
    const k = clamp((t - CONFIG.T_MIN) / (CONFIG.T_MAX - CONFIG.T_MIN), 0, 1);
    return `hsla(${(1 - k) * 120}, 100%, 50%, ${alpha})`;
}

// Called when a lab is selected: staggered "wake-up" of all desks.
function resetDesks() {
    const now = performance.now();
    const latest = latestByStation(selectedLab);
    desks = Array.from({ length: 31 }, (_, id) => {
        const t = latest.get(`${selectedLab}-${id}`)?.temperature;
        return { target: t, shown: t, t0: reduceMotion ? 0 : now + id * 30, pulseAt: -1 };
    });
    kick();
}

// Called on every poll that brought new samples for the selected lab.
function updateDesks(changedSet) {
    const now = performance.now();
    const latest = latestByStation(selectedLab);
    for (const pos of changedSet) {
        const id = stationNum(pos);
        const d = desks[id];
        if (!d) continue;                                  // ids above 30 have no desk in the grid
        const hadValue = d.target !== undefined;
        d.target = latest.get(pos).temperature;
        if (!hadValue || reduceMotion) d.shown = d.target;
        if (!reduceMotion) d.pulseAt = now;
    }
    kick();
}

function kick() {
    if (raf) return;
    last = performance.now();
    raf = requestAnimationFrame(frame);
}

function frame(now) {
    raf = 0;
    const dt = Math.min((now - last) / 1000, 0.1);
    last = now;
    const k = 1 - Math.pow(0.01, dt);                      // frame-rate independent easing
    let busy = false;
    for (const d of desks) {
        if (d.target !== undefined && d.shown !== d.target) {
            d.shown += (d.target - d.shown) * k;
            if (Math.abs(d.target - d.shown) < 0.005) d.shown = d.target; else busy = true;
        }
        if (now < d.t0 + 450 || now < d.pulseAt + 900) busy = true;
    }
    draw(now);
    if (busy) raf = requestAnimationFrame(frame);
}

function draw(now) {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    desks.forEach((d, id) => {
        const p = ease(clamp((now - d.t0) / 450, 0, 1));
        if (p <= 0) return;
        const { x, y, w, h } = deskGeom(id);
        ctx.save();
        ctx.translate(x, y);
        ctx.scale(0.85 + 0.15 * p, 0.85 + 0.15 * p);
        ctx.globalAlpha = p;

        const q = (now - d.pulseAt) / 900;                 // pulse ring on fresh data
        if (q >= 0 && q < 1) {
            const g = ease(q) * 14;
            ctx.beginPath();
            ctx.roundRect(-w / 2 - g, -h / 2 - g, w + 2 * g, h + 2 * g, 6 + g);
            ctx.strokeStyle = tempColor(d.shown, (1 - q) * 0.8);
            ctx.lineWidth = 2;
            ctx.stroke();
        }

        ctx.beginPath();
        ctx.roundRect(-w / 2, -h / 2, w, h, 6);
        if (d.shown !== undefined) {
            ctx.fillStyle = tempColor(d.shown);
            ctx.fill();
            ctx.fillStyle = "#111";
            ctx.font = "bold 12px 'Segoe UI', Arial, sans-serif";
            ctx.fillText(d.shown.toFixed(1), 0, 1);
        } else {                                            // desk without data yet
            ctx.setLineDash([4, 3]);
            ctx.strokeStyle = "#555";
            ctx.lineWidth = 1;
            ctx.stroke();
        }
        ctx.fillStyle = "gainsboro";
        ctx.font = "11px 'Segoe UI', Arial, sans-serif";
        ctx.fillText(id === 0 ? "Teacher" : id, 0, -h / 2 - 9);
        ctx.restore();
    });
}

/* ---------------- Events & start ---------------- */

el.fetchBtn.addEventListener("click", poll);
el.addr.addEventListener("keydown", (e) => { if (e.key === "Enter") poll(); });
el.hider.addEventListener("click", () => el.page.classList.toggle("collapsed"));
document.addEventListener("visibilitychange", () => { if (!document.hidden) poll(); });

el.addr.value = CONFIG.SERVER;
poll();
