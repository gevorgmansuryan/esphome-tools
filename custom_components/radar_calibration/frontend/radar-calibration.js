// LD2410 calibration panel for the manual-calibration.yaml package.
const UPDATE_INTERVAL_MS = 1000;
const channels = Array.from({ length: 18 }, (_, i) => "g" + (i % 9) + (i < 9 ? "_move" : "_still"));
const formatTime = (n) => {
  const parts = [Math.floor(n / 60) % 60, n % 60];
  if (n >= 3600) parts.unshift(Math.floor(n / 3600));
  return parts.map((v) => String(v).padStart(2, "0")).join(":");
};
const ALL_ZONES = (1 << 9) - 1;
function zoneLabel(i, step) {
  if (i < 0 || i > 8) return "Range unknown";
  if (i === 0) return "0: 0m";
  if (step !== 20 && step !== 75) return i + ": ?";
  return i + ": " + ((i - 1) * step) / 100 + "-" + (i * step) / 100 + "m";
}
const labels = {
  idle: "Ready",
  running: "Collecting",
  stopped: "Stopped",
  ready: "Done",
  empty: "No samples",
  applying: "Applying",
  applied: "Applied",
  mismatch: "Check thresholds",
};
function session(raw) {
  const [phase, ...fields] = (raw || "").split(",");
  const a = fields.map(Number);
  if (!Object.hasOwn(labels, phase) || a.length !== 57 || fields.includes("") || !a.every(Number.isInteger))
    return null;
  const [elapsed, duration, samples] = a;
  if (
    elapsed < 0 ||
    duration < 0 ||
    (duration > 0 && elapsed > duration) ||
    samples < 0 ||
    a.slice(3).some((n, i) => n > 100 || n < (i < 36 ? 0 : -1))
  )
    return null;
  return { phase, elapsed, samples, max: a.slice(21, 39), fixed: a.slice(39) };
}

// Events come from one radar report, including its distance step at the time.
function detection(raw) {
  if (!/^\d+,[MS],\d+,\d+,\d+,-?\d+,-?\d+,-?\d+$/.test(raw)) return null;
  const [time, kind, cm, energy, step, zone, gate, saved] = raw.split(",");
  const type = kind === "M" ? "Move" : "Still";
  const estimate = +zone >= 0 && +zone <= 8 ? "≈ " + zoneLabel(+zone, +step) : "Range unknown";
  const distance = +cm ? cm + " cm" : "No distance";
  const info = [step > 0 ? step + " cm step" : "Step unknown"];
  if (+gate >= 0) info.push("Gate energy " + gate);
  if (+saved >= 0) info.push("Saved " + saved);
  return { time: +time, type, estimate, distance, energy, info: info.join(" · ") };
}

class RadarCalibrationBoard extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.pending = new Map();
  }
  configure(board, picker) {
    this.board = board;
    this.observed = Object.values(board.ids);
    this.previous = [];
    this.build();
    this.picker = picker;
    this.el("picker").append(picker);
  }
  connectedCallback() {
    if (this.groups) this.resize.observe(this.groups[0].plot);
    if (this._ha) this.update();
  }
  disconnectedCallback() {
    this.resize?.disconnect();
    clearTimeout(this.tick);
    cancelAnimationFrame(this.frame);
    this.frame = null;
  }
  set hass(ha) {
    this._ha = ha;
    if (this.frame) return;
    if (
      this.previous.length &&
      ha.connected === this.previous[0] &&
      ha.themes?.darkMode === this.previous[1] &&
      this.observed.every((k, i) => ha.states[k] === this.previous[i + 2])
    )
      return;
    this.frame = requestAnimationFrame(() => {
      this.frame = null;
      this.previous = [
        this._ha.connected,
        this._ha.themes?.darkMode,
        ...this.observed.map((k) => this._ha.states[k]),
      ];
      this.update();
    });
  }
  id(domain, key) {
    return this.board.ids[domain + "." + key];
  }
  state(domain, key) {
    return this._ha.states[this.id(domain, key)]?.state;
  }
  number(key, domain = "number") {
    const raw = this.state(domain, key);
    return raw && Number.isFinite(+raw) ? +raw : null;
  }
  el(id) {
    return this.shadowRoot.getElementById(id);
  }
  message(text) {
    this.el("message").textContent = text;
  }
  async send(domain, service, key, data = {}) {
    const id = this.id(domain, key);
    // While a number write is in flight, keep the latest edit for the next write.
    const saving = this.pending.has(id);
    if (saving && domain !== "number") return;
    this.pending.set(id, data);
    this.update();
    if (saving) return;
    try {
      do {
        data = this.pending.get(id);
        if (
          !this.isConnected ||
          !id ||
          !this._ha.connected ||
          !this._ha.states[id] ||
          this._ha.entities[id]?.device_id !== this.board.id
        )
          throw Error("Board connection changed. Check the selected radar.");
        await this._ha.callService(domain, service, { entity_id: id, ...data });
        if (domain !== "number") return;
        for (
          let i = 0;
          this.isConnected && i < 40 && this.pending.get(id) === data && this.number(key) !== data.value;
          i++
        )
          await new Promise((r) => setTimeout(r, 100));
        if (!this.isConnected) return;
        if (this.pending.get(id) === data && this.number(key) !== data.value)
          throw Error("No acknowledgement for " + key);
      } while (this.pending.get(id) !== data);
    } finally {
      this.pending.delete(id);
      this.update();
    }
  }
  async toggleSampling() {
    if (this.toggling) return;
    const stop = this.live;
    this.toggling = stop ? "stop" : "start";
    const retry = !stop && this.request?.target === "on";
    this.request = null;
    this.resetDelayed = false;
    try {
      if (!stop && !retry) {
        // Do not erase an unconfirmed run if the user retries Start.
        await this.send("button", "press", "reset_peaks");
        const deadline = performance.now() + 20000;
        while (true) {
          if (!this.isConnected || !this._ha.connected) return;
          const d = session(this.state("sensor", "calibration_session"));
          if (
            !d ||
            this.state("switch", "engineering_mode") !== "off" ||
            this.state("binary_sensor", "auto_calibration_running") === "on"
          )
            return;
          if (d.phase === "idle" && !d.samples && !d.elapsed) break;
          if (performance.now() >= deadline) {
            this.resetDelayed = true;
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }
      // The switch confirms the command. The session report may arrive much later.
      this.request = { target: stop ? "off" : "on", at: performance.now() };
      await this.send("button", "press", stop ? "stop_calibration" : "start_calibration");
    } catch (err) {
      this.request = null;
      throw err;
    } finally {
      this.toggling = false;
      this.update();
    }
  }

  updateTimer(active, d, prev) {
    clearTimeout(this.tick);
    const el = this.el("elapsed");
    el.hidden = !active;
    if (!active) {
      this.clockOrigin = null;
      if (el.textContent !== "00:00") el.textContent = "00:00";
      if (this.isConnected && (this.running || this.request))
        this.tick = setTimeout(() => this.update(), UPDATE_INTERVAL_MS);
      return;
    }
    // Advance between reports without inventing samples. Late packets must not
    // rewind the display. A real reset clears both counters on the controller.
    const now = performance.now();
    const running = d.phase === "running";
    const reset =
      running && prev?.phase === "running" && (d.samples < prev.samples || d.elapsed < prev.elapsed);
    const origin = now - (running ? d.elapsed * 1000 : 0);
    this.clockOrigin = reset ? origin : Math.min(this.clockOrigin ?? now, origin);
    const elapsed = now - this.clockOrigin;
    const text = formatTime(Math.floor(elapsed / 1000));
    if (el.textContent !== text) el.textContent = text;
    if (this.isConnected) this.tick = setTimeout(() => this.update(), Math.ceil(1000 - (elapsed % 1000)));
  }
  async act(target) {
    const action = target.dataset.action;
    this.message("");
    if (action === "sample") {
      await this.toggleSampling();
    } else if (action === "options") {
      const panel = this.el("settings");
      panel.hidden = !panel.hidden;
      target.setAttribute("aria-expanded", String(!panel.hidden));
    } else if (action === "zone") {
      const section = target.closest(".zone");
      const open = section.classList.toggle("editing");
      section.querySelector(".name").setAttribute("aria-expanded", String(open));
    } else if (action === "reset") {
      if (!confirm("Reset individual margins to shared values and restore fixed defaults?")) return;
      this.resetting = true;
      try {
        for (const key of channels)
          if (this.number(key + "_margin") >= 0)
            await this.send("number", "set_value", key + "_margin", { value: -1 });
      } finally {
        this.resetting = false;
      }
    } else if (action === "set") {
      this.dispatchEvent(
        new CustomEvent("hass-more-info", {
          bubbles: true,
          composed: true,
          detail: { entityId: this.id("number", target.dataset.key) },
        }),
      );
    } else {
      if (action === "apply_config") {
        if (
          !this.changes ||
          !confirm(
            "Write " +
              this.changes +
              (this.changes === 1 ? " changed threshold" : " changed thresholds") +
              " for " +
              (this.changedZones.length === 1 ? "zone " : "zones ") +
              this.changedZones.join(", ") +
              " from " +
              this.data.samples +
              " samples to " +
              this.board.name +
              "?",
          )
        )
          return;
      }
      await this.send("button", "press", action);
    }
  }
  async edit(input) {
    this.message("");
    if (input.disabled || !this.editable) throw Error("Margin unavailable. Try again when connected.");
    let value = input.valueAsNumber;
    if (input.type === "range") {
      value = Math.max(0, value - this.data.max[Number(input.dataset.index)]);
    } else if (input.value === "" && input.min === "-1" && !input.validity.badInput) value = -1;
    else if (input.value === "" || !input.checkValidity()) {
      throw Error("Enter a whole number from " + input.min + " to " + input.max + ".");
    }
    const key = input.dataset.key;
    const desired = this.pending.get(this.id("number", key))?.value ?? this.number(key);
    if (desired !== value) await this.send("number", "set_value", key, { value });
  }
  build() {
    const channel = (i) => {
      const kind = i < 9 ? "Move" : "Still",
        name = "Zone " + (i % 9) + " " + kind.toLowerCase(),
        key = channels[i];
      return `<td class="channel ${i < 9 ? "move" : "still"}" id="ch${i}">
        <button class="pair" data-action="zone" aria-label="Edit ${name}">
          <span class="plot">
            <i class="fill"></i>
            <i class="peak"></i><b class="high"></b>
            <i class="mark saved"></i><i class="mark suggested"></i>
            <b class="set"></b><b class="next"></b>
            <b class="reading"></b><b class="delta"></b>
          </span>
        </button>
        <div class="tune">
          <label>Margin <input type="number" min="-1" max="100" step="1" inputmode="numeric"
            aria-label="${name} margin" data-key="${key}_margin"></label>
          <button data-action="set" data-key="${key}_threshold" title="Open direct radar control">Saved <b></b></button>
          <label class="adjust"><span>Suggested</span>
            <input type="range" min="0" max="100" step="1" data-index="${i}" data-key="${key}_margin"
              aria-label="${name} proposed threshold"><output></output>
          </label>
        </div>
      </td>`;
    };
    const zone = (i) => `<tr class="zone">
      <th scope="row"><div class="row-label">
        <input type="checkbox" data-zone="${i}" aria-label="Include zone ${i} in Apply">
        <button class="name" data-action="zone" aria-expanded="false"></button>
      </div></th>
      ${channel(i)}${channel(i + 9)}
    </tr>`;
    this.shadowRoot.innerHTML = `<style>${styles}</style>
    <div class="surface"><main>
      <div class="readings">
      <header>
        <div class="top">
          <div id="picker"></div>
          <div id="engineering" role="status"><i></i>Engineering <b id="mode"></b></div>
          <button id="options" data-action="options" aria-label="Radar settings" aria-expanded="false" aria-controls="settings">
            <svg width="19" height="19" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true">
              <path d="M2 5h4m4 0h8M2 15h8m4 0h4"/><circle cx="8" cy="5" r="2.2"/><circle cx="12" cy="15" r="2.2"/>
            </svg>
          </button>
        </div>
        <div id="settings" hidden>
          <div class="tools">
            <button id="reset" data-action="reset">Reset margins</button>
          </div>
          <div class="settings">
            <label>Move margin<input type="number" inputmode="numeric" min="0" max="100" step="1" required data-key="move_margin"></label>
            <label>Still margin<input type="number" inputmode="numeric" min="0" max="100" step="1" required data-key="still_margin"></label>
          </div>
          <div class="info"><span id="status"></span><span id="count"></span></div>
          <details><summary>How to tune the radar</summary>
            <p>Start clears previous results and turns Engineering on. Stop clears the timer and keeps the results for review. Sampling continues on the board when you close this panel.</p>
            <p>The white circle shows the change since the previous reading. The red bar runs from zero to the highest energy measured. Scales expand above 15 as needed.</p>
            <p>Tap a zone to adjust its margins. Press Enter or leave a field to save. Clear a zone margin to use the shared margin or a fixed default marked F. Suggested values are the peak plus margin, capped at 100. Higher thresholds reduce sensitivity.</p>
            <p>Check the ranges to include in Apply. The header checkbox selects or clears all nine. Each checkbox covers Move and Still. Review the yellow markers before applying. The Saved button opens direct radar control and bypasses the preview.</p>
            <p>The timer ticks locally between reports. Only the board supplies readings, peaks and frame counts. A delayed update does not change saved thresholds.</p>
          </details>
        </div>
        <div id="events" hidden>
          <details id="radar-event" hidden>
            <summary><b></b><span></span></summary>
            <div class="event-list"></div><p></p>
          </details>
          <details id="sample-events" hidden>
            <summary><b></b><span></span></summary>
            <div class="event-list"></div><p></p>
          </details>
        </div>
        <div class="legend">
          <span><i class="max"></i>Max</span>
          <span><i class="saved"></i>Saved</span><span id="proposal"><i class="suggested"></i>Suggested</span>
          <small id="selected"></small>
        </div>
        <div class="feedback">
          <div id="message" role="alert"></div>
          <div id="hint" role="status"></div>
        </div>
      </header>
      <table class="zones" aria-label="Radar zones">
        <thead><tr>
          <th scope="col"><label class="row-label"><input type="checkbox" id="all-zones" aria-label="Select all zones">Zone</label></th>
          <th scope="col">Move Energy</th>
          <th scope="col">Still Energy</th>
        </tr></thead>
        <tbody>${Array.from({ length: 9 }, (_, i) => zone(i)).join("")}</tbody>
      </table>
      </div>
      <div class="actions">
        <button id="sample" data-action="sample" disabled>
          <i aria-hidden="true"></i><span id="sample-label">Start</span>
          <b id="elapsed" role="timer" aria-label="Elapsed sampling time" hidden>00:00</b>
        </button>
        <button id="apply" data-action="apply_config">Apply</button>
      </div>
    </main></div>`;
    this.eventKey = null;
    this.zoneBoxes = Array.from(this.shadowRoot.querySelectorAll("[data-zone]"));
    this.groups = channels.map((_, i) => {
      const root = this.el("ch" + i);
      const get = (q) => root.querySelector(q);
      return {
        root,
        plot: get(".plot"),
        range: get("input[type=range]"),
        margin: get("input[type=number]"),
        saved: get("button[data-action=set]"),
        direct: get(".tune button b"),
        output: get("output"),
        next: get(".next"),
        set: get(".set"),
        high: get(".high"),
        reading: get(".reading"),
        delta: get(".delta"),
      };
    });
    this.resize?.disconnect();
    this.resize = new ResizeObserver(() => {
      if (this._ha) this.update();
    });
    if (this.isConnected) this.resize.observe(this.groups[0].plot);
    const main = this.shadowRoot.querySelector("main");
    main.onclick = async (e) => {
      const button = e.target.closest("button");
      if (!button || button.disabled) return;
      try {
        await this.act(button);
      } catch (err) {
        this.message(err.message);
      }
      this.update();
    };
    const commit = async (input) => {
      try {
        await this.edit(input);
      } catch (err) {
        this.message(err.message);
      }
      this.update();
    };
    main.onchange = (e) => {
      const t = e.target;
      if (t.type === "range") commit(t);
      if (t.type === "checkbox") {
        if (t.id === "all-zones") for (const box of this.zoneBoxes) box.checked = t.checked;
        const value = this.zoneBoxes.reduce((mask, box, i) => (box.checked ? mask | (1 << i) : mask), 0);
        this.message("");
        this.send("number", "set_value", "calibration_zone_mask", { value }).catch((err) =>
          this.message(err.message),
        );
      }
    };
    // Number steppers can fire change with every click. Commit the final draft on blur.
    main.addEventListener("focusout", (e) => {
      const t = e.target;
      if (t.type !== "number") return;
      if (t.dataset.dirty) {
        delete t.dataset.dirty;
        commit(t);
      } else this.update();
    });
    main.oninput = (e) => {
      const t = e.target;
      if (t.type === "number") t.dataset.dirty = "true";
      if (t.type === "range") {
        if (t.valueAsNumber < this.data.max[t.dataset.index]) t.value = this.data.max[t.dataset.index];
        this.groups[t.dataset.index].output.textContent = t.value;
      }
    };
    main.onkeydown = (e) => {
      if (e.target.type !== "number") return;
      e.stopPropagation();
      if (e.key === "Escape") delete e.target.dataset.dirty;
      if (e.key === "Enter" || e.key === "Escape") {
        e.preventDefault();
        e.target.blur();
      }
    };
  }
  // Keep the true positions for the bars and tick marks. Move labels only when they collide.
  paint(row, values, scale, width) {
    const { hi, now, change, set, next } = values;
    const p = (v) => Math.round((width * v) / scale);
    const plot = row.plot;
    const put = (key, x) => {
      const value = x + "px";
      if (plot.style.getPropertyValue("--" + key) !== value) plot.style.setProperty("--" + key, value);
    };
    const label = (el, v) => {
      const text = String(v ?? "");
      if (el.textContent !== text) el.textContent = text;
    };
    const clamp = (x, min, max) => Math.max(min, Math.min(max, x));
    const same = next != null && set === next;
    plot.classList.toggle("has-peak", hi != null);
    plot.classList.toggle("reading-on", now != null);
    plot.classList.toggle("known", set != null);
    plot.classList.toggle("proposed", next != null);
    plot.classList.toggle("same", same);
    label(row.high, hi);
    label(row.set, set);
    label(row.next, next);
    label(row.reading, now);
    label(
      row.delta,
      change == null ? "·" : change > 0 ? "+" + change : change < 0 ? "−" + Math.abs(change) : "0",
    );
    row.delta.classList.toggle("up", change > 0);
    row.delta.classList.toggle("down", change < 0);
    row.delta.classList.toggle("wide", Math.abs(change) >= 10);
    if (hi != null) {
      const pad = (hi === 100 ? 14 : 10) + (row.root.classList.contains("exceeded") ? 5 : 0);
      put("hi", p(hi));
      put("peakText", clamp(p(hi), pad, width - pad));
    }
    put("saved", clamp(p(set), 1, width - 1));
    put("next", clamp(p(next), 2, width - 2));
    const labels = [];
    const compact = width < 120;
    plot.classList.toggle("compact", compact);
    const labelWidth = (value) => Math.max(12, String(value).length * (compact ? 6 : 8) + (compact ? 2 : 4));
    if (set != null) labels.push({ name: "savedText", x: p(set), w: labelWidth(set) });
    if (next != null && !same) labels.push({ name: "nextText", x: p(next), w: labelWidth(next) });
    if (now != null) {
      const pos = p(now);
      const r = Math.abs(change) >= 10 ? (compact ? 13 : 17) : compact ? 9 : 10;
      const textWidth = String(now).length * (compact ? 7 : 9) + (compact ? 3 : 5);
      const flip = pos < r + textWidth;
      put("fill", pos);
      labels.push({
        name: "now",
        readingOffset: (flip ? 1 : -1) * (r + textWidth / 2 + 1),
        x: pos,
        w: 2 * r,
        before: flip ? 0 : textWidth,
        after: flip ? textWidth : 0,
      });
    }
    // Reserve the number and delta as a pair, even at zero and at the upper limit.
    let cursor = 1;
    for (const item of labels.sort((a, b) => a.x - b.x)) {
      item.left = item.w / 2 + (item.before || 0);
      item.right = item.w / 2 + (item.after || 0);
      item.x = Math.max(cursor + item.left, item.x);
      cursor = item.x + item.right + 2;
    }
    cursor = width - 1;
    for (const item of labels.reverse()) {
      item.x = Math.min(item.x, cursor - item.right);
      put(item.name, item.x);
      if (item.name === "now") put("readingOffset", item.readingOffset);
      cursor = item.x - item.left - 2;
    }
    plot.title = [
      hi != null ? "Max " + hi : "",
      now != null ? "Reading " + now : "",
      set != null ? "Saved " + set : "",
      next != null ? "Suggested " + next : "",
    ]
      .filter(Boolean)
      .join(" · ");
  }
  updateDetections(showSample) {
    const sessionData = this.state("sensor", "calibration_detections");
    const last = this._ha.states[this.id("sensor", "last_radar_detection")];
    // A retained sample stops changing, but new radar events still arrive.
    const key = [showSample, this.running, sessionData, last?.state, last?.last_changed].join("|");
    if (this.eventKey === key) return;
    this.eventKey = key;
    const [header, ...history] = (sessionData || "").split(";");
    const valid = /^\d+,\d+$/.test(header);
    const [count, mask] = valid ? header.split(",").map(Number) : [0, 0];
    const samplePanel = this.el("sample-events");
    samplePanel.hidden = !showSample || !valid;
    if (!samplePanel.hidden) {
      const title = this.running
        ? count + " detection" + (count === 1 ? "" : "s")
        : count + " in calibration";
      this.renderEvents(samplePanel, title, history.map(detection).filter(Boolean), true);
    }
    for (const [i, row] of this.groups.entries()) {
      const exceeded = !samplePanel.hidden && !!(mask & (1 << i));
      row.root.classList.toggle("exceeded", exceeded);
      row.root.querySelector(".pair").title = exceeded
        ? "Energy exceeded the saved threshold during collection"
        : "";
    }
    const latest = detection(last?.state);
    const radarPanel = this.el("radar-event");
    radarPanel.hidden = !latest || (this.running && valid);
    if (!radarPanel.hidden) {
      const stamp = Date.parse(last.last_changed);
      const zone = { timeZone: this._ha.config?.time_zone };
      const reported = Number.isFinite(stamp) ? new Date(stamp) : null;
      const time = reported?.toLocaleTimeString("en-GB", zone);
      const date = reported?.toLocaleDateString("en-GB", zone);
      this.renderEvents(radarPanel, time ? "Last · " + time : "Last detection", [latest], false, date);
    }
    this.el("events").hidden = radarPanel.hidden && samplePanel.hidden;
  }
  renderEvents(panel, title, records, inSession, date) {
    const latest = records[0];
    panel.querySelector("summary b").textContent = title;
    panel.querySelector("summary span").textContent = latest
      ? latest.estimate + " · " + latest.distance + " · E " + latest.energy
      : "";
    const list = panel.querySelector(".event-list");
    list.replaceChildren();
    for (const event of records) {
      const row = document.createElement("div");
      const heading = document.createElement("strong");
      const detail = document.createElement("div");
      heading.textContent =
        (inSession ? formatTime(event.time) + " · " : "") +
        event.type +
        " · " +
        event.estimate +
        " · " +
        event.distance +
        " · Energy " +
        event.energy;
      detail.textContent = event.info;
      row.append(heading, detail);
      list.append(row);
    }
    panel.querySelector("p").textContent =
      (inSession
        ? "Only detections during sampling count here. The latest five are shown. Orange arrows mark thresholds exceeded during the run. "
        : "Last radar detection" + (date ? " reported to Home Assistant on " + date : "") + ". ") +
      "≈ marks the estimated range at detection time. E is target energy.";
  }
  update() {
    const prev = this.data;
    const d = (this.data = session(this.state("sensor", "calibration_session")));
    const automatic = this.state("binary_sensor", "auto_calibration_running") === "on";
    const eng = this.state("switch", "engineering_mode");
    const ok = !!d && ["on", "off"].includes(eng) && this._ha.connected !== false;
    const running = (this.running = d?.phase === "running");
    const writing = d?.phase === "applying";
    if (this.request?.target === eng) this.request = null;
    if (d?.phase === "idle" || running) this.resetDelayed = false;
    const pendingMode = this.request && performance.now() - this.request.at < 15000;
    const busy = automatic || writing || this.resetting || this.toggling || pendingMode;
    const waiting = this.pending.size > 0;
    this.picker.disabled = waiting || !!this.resetting || !!this.toggling;
    const stamp = this._ha.states[this.id("sensor", "calibration_session")]?.last_updated;
    const reportAge = stamp ? Math.max(0, Date.now() - Date.parse(stamp)) : 0;
    const stale = running && reportAge > 7000;
    this.live = ok && eng === "on";
    const capturing = this.live || running;
    const sample = !!d?.samples;
    const disabled = !ok || busy || stale;
    this.editable = !disabled;
    this.updateDetections(running || sample);
    if (!ok || automatic) {
      this.el("events").hidden = true;
      this.eventKey = null;
    }
    const setText = (key, text) => {
      const e = this.el(key);
      if (e.textContent !== text) e.textContent = text;
    };
    const requested = (key) => this.pending.get(this.id("number", key))?.value ?? this.number(key);
    const input = (el, value) => {
      // Never replace a draft, even when the radar, margins or connection update.
      if (el === this.shadowRoot.activeElement || el.dataset.dirty) return;
      const text = value === -1 || value === null ? "" : String(value);
      const locked = disabled || value === null;
      if (el.disabled !== locked) el.disabled = locked;
      if (el.value !== text) el.value = text;
    };
    this.shadowRoot.querySelectorAll(".settings input").forEach((el) => input(el, requested(el.dataset.key)));
    const margins = [requested("move_margin"), requested("still_margin")];
    const mask = requested("calibration_zone_mask");
    const maskReady = Number.isInteger(mask) && mask >= 0 && mask <= ALL_ZONES;
    const resolution = this.state("select", "distance_resolution");
    const step = resolution === "0.75m" ? 75 : resolution === "0.2m" ? 20 : 0;
    const all = this.el("all-zones");
    all.disabled = disabled || !maskReady;
    all.checked = mask === ALL_ZONES;
    all.indeterminate = maskReady && mask !== 0 && !all.checked;
    this.zoneBoxes.forEach((box, i) => {
      box.checked = maskReady && !!(mask & (1 << i));
      box.disabled = all.disabled;
      const name = box.nextElementSibling;
      const label = zoneLabel(i, step);
      if (name.textContent !== label) name.textContent = label;
    });
    const selected = this.zoneBoxes.filter((box) => box.checked).length;
    setText("selected", maskReady ? selected + "/9 selected" : "");
    // The switch can turn off before the last session report reaches HA.
    const showTimer = this.live && !automatic;
    this.el("sample").classList.toggle("recording", showTimer);
    const changing = pendingMode && ok && !automatic;
    setText(
      "sample-label",
      changing ? (this.request.target === "off" ? "Stopping…" : "Starting…") : showTimer ? "Stop" : "Start",
    );
    this.updateTimer(showTimer, d, prev);
    this.changedZones = [];
    let valid = ok && !margins.includes(null);
    this.changes = 0;
    const review = ok && !automatic && !capturing && sample;
    this.el("proposal").hidden = !review;
    const width = this.groups[0].plot.clientWidth || 300;
    const newRun =
      running && (!prev || prev.phase !== "running" || d.samples < prev.samples || d.elapsed < prev.elapsed);
    if (newRun || !ok || !sample) this.lastFrame = null;
    const cycle = running ? d.elapsed : Math.floor(Date.now() / UPDATE_INTERVAL_MS);
    const liveValues = channels.map((k) => (this.live ? this.number(k + "_energy", "sensor") : null));
    if (newRun || !this.live || this.stream?.running !== running) this.stream = null;
    if (this.live && !stale) {
      if (this.stream?.cycle !== cycle) {
        this.stream = { running, cycle, previous: this.stream?.current, current: liveValues };
      } else this.stream.current = liveValues;
    }
    const frame = liveValues.map((now, i) => {
      const previous = this.stream?.previous?.[i];
      return { now, change: previous != null && now != null ? now - previous : null };
    });
    if (running && !stale && frame.every((f) => f.now != null)) this.lastFrame = frame;
    const frozen = review && !this.live && !!this.lastFrame;
    const values = this.groups.map((row, i) => {
      const k = channels[i];
      const { now, change } = frozen ? this.lastFrame[i] : frame[i];
      const set = this.number(k + "_threshold"),
        custom = requested(k + "_margin");
      const included = this.zoneBoxes[i % 9].checked;
      if (included && (set === null || custom === null)) valid = false;
      const hi = ok ? (sample ? d.max[i] : 0) : null;
      const inherited = custom === -1,
        fixed = inherited && d?.fixed[i] >= 0;
      const shared = margins[+(i >= 9)];
      const margin = inherited ? shared : custom;
      const next =
        review && margin !== null && custom !== null
          ? fixed
            ? d.fixed[i]
            : Math.min(100, hi + margin)
          : null;
      if (included && next !== null && next !== set) this.changes++;
      row.saved.disabled = disabled || capturing || set === null;
      row.direct.textContent = set ?? "–";
      input(row.margin, custom);
      const placeholder = fixed ? "F" + d.fixed[i] : String(shared ?? "");
      if (row.margin.placeholder !== placeholder) row.margin.placeholder = placeholder;
      row.margin.title = fixed
        ? "Fixed default. Enter a margin to override."
        : "Clear to inherit the default";
      row.margin.classList.toggle("custom", !inherited);
      row.range.parentElement.hidden = next === null;
      row.range.disabled = disabled || next === null;
      if (
        next !== null &&
        !row.range.matches(":active") &&
        (row.range.valueAsNumber !== next || row.output.textContent !== String(next))
      ) {
        row.range.value = next;
        row.output.textContent = next;
      }
      return { hi, now, change, set, next };
    });
    for (let i = 0; i < 9; i++) {
      const pair = [values[i], values[i + 9]];
      const max = Math.max(15, ...pair.flatMap((v) => [v.hi ?? 0, v.now ?? 0, v.set ?? 0, v.next ?? 0]));
      const scale = [15, 25, 50, 75, 100].find((s) => s >= max) ?? 100;
      if (this.zoneBoxes[i].checked && pair.some((v) => v.next !== null && v.next !== v.set))
        this.changedZones.push(i);
      this.paint(this.groups[i], pair[0], scale, width);
      this.paint(this.groups[i + 9], pair[1], scale, width);
    }
    const enabled = (key, yes) => {
      this.el(key).disabled = !yes;
    };
    setText("mode", !ok ? "Offline" : this.live ? "On" : "Off");
    this.el("engineering").classList.toggle("active", this.live);
    this.el("reset").hidden = !this.groups.some((r) => r.margin.classList.contains("custom"));
    enabled("reset", !disabled && !waiting);
    const buttonOk = (key) =>
      !this.pending.has(this.id("button", key)) &&
      !["unavailable", undefined].includes(this.state("button", key));
    enabled(
      "sample",
      ok &&
        !busy &&
        !waiting &&
        (!running || this.live) &&
        (capturing ? buttonOk("stop_calibration") : buttonOk("start_calibration") && buttonOk("reset_peaks")),
    );
    enabled(
      "apply",
      valid &&
        maskReady &&
        selected &&
        review &&
        !disabled &&
        !waiting &&
        this.changes &&
        buttonOk("apply_config"),
    );
    setText("count", (d?.samples || 0) + " frames");
    this.el("apply").title = this.changes + " thresholds would change";
    const presence = this.state("binary_sensor", "detection_presence");
    setText(
      "status",
      !ok
        ? "Waiting for controller"
        : (automatic ? "Auto" : labels[d.phase]) +
            (["on", "off"].includes(presence)
              ? " · " + (presence === "on" ? "Presence detected" : "Clear")
              : ""),
    );
    let hint = "";
    if (!ok) hint = "Check the board connection and enabled ESPHome entities.";
    else if (automatic) hint = "Automatic calibration in progress.";
    else if (this.request) {
      const action = this.request.target === "on" ? "Start" : "Stop";
      hint = pendingMode
        ? "Waiting for Engineering to turn " + this.request.target + "…"
        : action + " unconfirmed. Check the connection before retrying.";
    } else if (this.toggling === "start" && !this.live) hint = "Clearing the previous sample…";
    else if (this.resetDelayed) hint = "Reset unconfirmed. Sampling was not started.";
    else if (running && !this.live) hint = "Waiting for the final sample.";
    else if (this.live && !running) hint = "Engineering is on. Waiting for the first sample.";
    else if (this.live && reportAge > 3000)
      hint = "Last sample received " + Math.floor(reportAge / 1000) + "s ago. Timer estimated.";
    else if (!maskReady) hint = "Waiting for the controller's zone selection.";
    else if (!valid) hint = "Waiting for thresholds and margins.";
    else if (writing) hint = "Checking the new thresholds…";
    else if (!selected && review) hint = "Select a range to apply changes.";
    else if (d.phase === "empty") hint = "No complete samples. Check Engineering and try again.";
    else if (d.phase === "mismatch") hint = "Some thresholds differ. Check Saved before retrying.";
    else if (!capturing && !sample) hint = "Start with the area empty.";
    setText("hint", hint);
  }
}

const styles = `
:host{display:block;height:100%;color-scheme:dark;--line:#293441;--muted:#acbbcd;--bg:#101720;--fg:#f2f6fd;
  --panel:#192331;--blue:#356fe2;--mint:#50dbce;--max:#ff737b;--gold:#ffcb56}
*{box-sizing:border-box}
[hidden]{display:none!important}
.surface{height:100%;background:var(--bg);color:var(--fg);max-width:920px;margin:auto}
.readings{min-height:0;overflow:auto;overscroll-behavior:contain;padding:0 16px;scrollbar-gutter:stable}
main{height:100%;display:grid;grid-template-rows:minmax(0,1fr) auto;grid-template-columns:minmax(0,1fr);container-type:inline-size;font:14px/1.4 -apple-system,BlinkMacSystemFont,system-ui,sans-serif;font-variant-numeric:tabular-nums}
button,input{font:inherit;color:inherit;background:transparent;min-width:0;border:0;border-radius:0;padding:0}
button{cursor:pointer}button:disabled{cursor:default}
button:focus-visible,input:focus-visible,summary:focus-visible{outline:2px solid #92caff;outline-offset:2px}
.top,#engineering,.legend,.legend span,.actions,.pair,.settings,.tools,.info,.tune,.tune label,.name,.actions button{
 display:flex;align-items:center}
.top{height:60px;justify-content:space-between;gap:8px}
#picker{min-width:0;flex:1}
select{font:inherit;font-size:19px;font-weight:650;letter-spacing:-.4px;max-width:100%;cursor:pointer;
  min-height:38px;border:1px solid var(--line);padding:4px 7px;background:var(--panel);color:var(--fg);border-radius:0}
select:focus-visible{outline:2px solid #92caff;outline-offset:2px}
select:disabled{cursor:wait}
#engineering{gap:5px;color:var(--muted);white-space:nowrap;font-weight:520;margin-left:auto;margin-right:6px}
#engineering i{width:7px;height:7px;border-radius:50%;background:currentColor;margin-right:2px}
#engineering.active i,#engineering.active b{color:var(--mint)}
#options{display:grid;place-items:center;width:34px;flex-shrink:0;height:32px;border:1px solid var(--line);color:var(--muted)}
#options[aria-expanded=true],#options:hover{color:white;background:#28384c}
#settings{border-bottom:1px solid var(--line);padding:12px 0}
.settings,.tools,.info,.tune{gap:10px;font-size:12px;color:var(--muted)}
.tools,.tune{flex-wrap:wrap;gap:6px}
.tools button,.tune button{min-height:36px;padding:5px 9px;border:1px solid #3c4b60;color:var(--fg);font-weight:550}
.tools button:disabled,.tune button:disabled{opacity:.55}
.settings{margin:12px 0}
.settings label{flex:1;min-width:0}
input[type=number]{width:100%;background:var(--panel);border:1px solid #3c4b60;padding:6px;font-size:16px;display:block;color:var(--fg)}
input::placeholder{color:var(--muted)}
input:focus::placeholder{color:transparent}
.settings input{margin-top:4px}
.info{justify-content:space-between}
details{margin-top:10px;font-size:13px;color:var(--muted)}
summary{cursor:pointer}
p{margin:7px 0 0}
#events{margin:8px 0 0;background:var(--panel);padding:0 9px}
#events details{margin:0}
#radar-event:not([hidden])+#sample-events{border-top:1px solid var(--line)}
#events summary{cursor:pointer;min-height:32px;line-height:1.45;padding:7px 0;font-size:12px;color:var(--fg)}
#events summary span{color:var(--mint);float:right}
.event-list>div{padding:6px 0;border-top:1px solid var(--line);font-size:12px}
.event-list strong{font-weight:560;color:var(--fg)}
#events p{padding-bottom:9px;margin:4px 0 0;font-size:12px}
@container(max-width:384px){
 #events summary span:not(:empty){float:none;display:block;margin-left:15px}
}
#hint,#message{font-size:12px;color:var(--muted)}
#message{color:var(--max)}
.feedback{min-height:27px;padding-bottom:10px;overflow-wrap:anywhere}
#message:not(:empty)+#hint{display:none}
.legend{height:43px;gap:15px;color:var(--muted);font-size:12px;font-weight:520;white-space:nowrap}
.legend span{gap:5px}
small{margin-left:auto;color:var(--muted);font-size:12px;font-weight:450}
.legend .max{height:8px;width:8px;border-radius:50%;background:currentColor}
.legend span:first-child{color:var(--max)}
.saved,.suggested{background:var(--fg);width:2px;height:14px}
.suggested{background:var(--gold);width:3px}
.zones{width:100%;table-layout:fixed;border-spacing:0;--col:148px;--gap:16px}
.zones th,.zones td{padding:8px 0;text-align:left;border-top:1px solid var(--line);vertical-align:top}
.zones th:first-child{width:var(--col)}
.zones th+th,.zones td{padding-left:var(--gap)}
.zones thead th{background:var(--panel);position:sticky;top:0;z-index:3;vertical-align:middle;font-size:13px;font-weight:650}
.zones thead th:nth-child(2){color:#91bbff}
.zones thead th:nth-child(3){color:#c5afff}
.row-label{display:flex;gap:8px;align-items:center;min-height:40px;padding-left:5px}
thead .row-label{min-height:20px;cursor:pointer}
input[type=checkbox]{flex:none;width:17px;height:17px;margin:0;accent-color:#4286f8;cursor:pointer}
input[type=checkbox]:disabled{cursor:default}
.name{min-height:40px;flex:1;text-align:left;font-size:14px;line-height:17px;font-weight:620;white-space:nowrap}
.name[aria-expanded=true]{color:#9dc2ff}
input:not(:checked)+.name{color:var(--muted);font-weight:450}
.pair{width:100%;height:40px;text-align:left}
.exceeded .plot{outline:1px solid #ffab62}
.exceeded .plot .high{background:#ffab62}
.exceeded .high:before{content:"↑";font-size:11px}
.plot{flex:1;position:relative;display:block;overflow:clip;height:40px;background:#293647;font-weight:650;pointer-events:none}
.plot>*{display:none;position:absolute;left:0;white-space:nowrap;line-height:1;text-align:center}
.plot.has-peak :is(.peak,.high),.plot.reading-on :is(.delta,.reading,.fill),
.plot.known :is(.saved,.set),.plot.proposed :is(.suggested,.next){display:block}
.plot.same .suggested,.plot.same .next{display:none}
.fill{top:50%;height:50%;width:var(--fill);background:var(--blue)}
.still .fill{background:#7955d7}
.peak{top:0;height:50%;width:var(--hi);background:#c63746}
.plot .high{left:var(--peakText);top:25%;transform:translate(-50%,-50%);background:var(--max);color:#22090e;min-width:18px;padding:0 2px;border-radius:15px;font-size:12px;line-height:18px;box-shadow:0 0 0 1px #142130}
.mark{top:calc(50% + 1px);transform:translateX(-50%);height:6px}
.saved{left:var(--saved)}
.suggested{left:var(--next)}
.next,.set{top:calc(50% + 7px);font-size:11px;transform:translateX(-50%);color:var(--fg)}
.next{left:var(--nextText);color:var(--gold)}
.set{left:var(--savedText)}
.same .saved{background:linear-gradient(90deg,white 50%,var(--gold) 50%);width:4px}
.same .set{color:var(--gold)}
.delta,.reading{top:75%;left:var(--now);transform:translate(-50%,-50%);z-index:1}
.plot .delta{background:white;color:#101823;border-radius:22px;min-width:18px;line-height:18px;font-size:11px;font-weight:750;letter-spacing:-.4px;box-shadow:0 0 0 1px #101720;padding:0 2px}
.delta.up{color:#08783e}
.delta.down{color:#ce2034}
.plot .delta.wide{min-width:30px}
.reading{transform:translate(calc(-50% + var(--readingOffset)),-50%);font-size:13px;font-weight:720;color:#fff;text-shadow:0 1px 2px #102448}
.compact .reading{font-size:11px}
.compact .next,.compact .set{font-size:10px}
.compact .delta{font-size:9px;min-width:16px;line-height:16px}
.compact .delta.wide{min-width:24px}
.tune{display:none;margin:9px 0 0;justify-content:space-between}
.zone.editing .tune{display:flex}
.tune label{gap:6px}
.tune input[type=number]{width:67px}
.tune input.custom{border-color:#86adff}
.adjust{width:100%;min-height:32px;color:var(--gold)}
.adjust input{flex:1;accent-color:var(--gold);height:30px;cursor:pointer}
output{min-width:23px;text-align:right}
.actions{background:var(--bg);padding:8px 16px 10px;gap:10px;border-top:1px solid var(--line)}
.actions button{justify-content:center;height:42px;font-size:14px;font-weight:620;gap:7px;background:var(--blue);flex:1}
.actions #sample.recording{background:#c63745}
#elapsed{font-size:14px;font-weight:650;white-space:nowrap;font-variant-numeric:tabular-nums}
.actions button:disabled,.actions #sample:disabled{background:var(--panel);color:var(--muted)}
.actions i{width:10px;height:10px;background:currentColor}
#sample:not(.recording) i{clip-path:polygon(0 0,100% 50%,0 100%)}
@media(prefers-reduced-motion:no-preference){
 .plot>*{transition-property:left,width;transition-duration:${UPDATE_INTERVAL_MS}ms;transition-timing-function:linear}
 /* Move alongside the circle and switch sides without crossing through it. */
 .plot .reading{transition-property:left,transform;transition-timing-function:linear,steps(2,jump-none)}
}
@container(max-width:655px){
 .zones{--col:119px;--gap:10px}
 .row-label{gap:6px;padding-left:2px}
 .name,.zones thead th{font-size:12px}
 .tune label:not(.adjust),.tune button{width:100%;justify-content:space-between}
 .tune input[type=number]{flex:1;max-width:74px}
 .adjust span{display:none}
}
@container(max-width:490px){
 .top{height:auto;flex-wrap:wrap;gap:8px;padding:10px 0}
 #picker{flex-basis:100%}
 select{width:100%;font-size:16px}
 #engineering{margin-left:0;margin-right:auto}
}
@container(max-width:448px){
 .zones{--col:104px;--gap:7px}
 .zones th,.zones td{padding-block:6px}
 .row-label{gap:5px;padding-left:0}
 input[type=checkbox]{width:15px;height:15px}
 .name,.zones thead th{font-size:11.5px;letter-spacing:-.15px}
 .tune label{gap:4px}
 .tune button{padding:4px}
 .actions{gap:6px}
 .actions button{font-size:13px}
 .actions i{display:none}
 #elapsed{font-size:13px}
}
@container(max-width:365px){
 select{font-size:15px}
 #engineering{font-size:12px;gap:4px;margin-right:0}
 .legend{gap:10px;font-size:11px}
 .legend span{gap:3px}
 .zones{--col:98px;--gap:6px}
 .name,.zones thead th{font-size:11px}
 .settings{gap:5px;font-size:11px}
 .tune{font-size:11px}
 .tune input[type=number]{padding:5px 3px}
 .tune input[type=number]::-webkit-inner-spin-button{appearance:none}
}
@container(max-width:308px){
 select{font-size:14px}
 .actions button{font-size:12px}
 .zones{--col:92px;--gap:5px}
 .name{font-size:10.5px;letter-spacing:-.25px}
 .row-label{gap:4px}
 .actions{gap:4px}
 #elapsed{font-size:12px}
 .legend{gap:7px}
 .legend small{font-size:10px}
}
`;

// A separate view per device keeps drafts, measurements and pending writes isolated.
class RadarCalibrationPanel extends HTMLElement {
  constructor() {
    super();
    this.attachShadow({ mode: "open" });
    this.shadowRoot.innerHTML = `
      <style>
        :host{display:block;height:100%;background:#101720;color:#f2f6fd}
        .panel{height:100%;display:flex;flex-direction:column}
        header{display:flex;gap:12px;align-items:center;flex:none;height:var(--header-height,56px);
          background:var(--app-header-background-color,#192331);color:var(--app-header-text-color,#fff);
          padding-inline:4px 16px;border-bottom:1px solid #ffffff12}
        h1{font:500 20px/1.2 var(--ha-font-family-body,system-ui);margin:0}
        #content{flex:1;min-height:0;overflow:auto}
        #notice{max-width:540px;margin:48px auto;padding:16px;font:16px/1.5 system-ui;text-align:center}
        select,button{font:inherit;padding:8px 14px;background:#192331;color:inherit;border:1px solid #52647a;
          cursor:pointer;max-width:100%;color-scheme:dark}
      </style>
      <div class="panel">
        <header><ha-menu-button></ha-menu-button><h1>Radar Calibration</h1></header>
        <div id="content"><div id="notice" role="status">Finding radar boards…</div></div>
      </div>`;
    this.menu = this.shadowRoot.querySelector("ha-menu-button");
    this.content = this.shadowRoot.getElementById("content");
    this.notice = this.shadowRoot.getElementById("notice");
    this.revision = 0;
  }
  set narrow(value) {
    this.menu.narrow = value;
  }
  set hass(ha) {
    const prev = this._ha;
    this._ha = ha;
    this.menu.hass = ha;
    if (this.view) this.view.hass = ha;
    if (prev?.entities !== ha.entities || prev?.devices !== ha.devices || prev?.connected !== ha.connected)
      this.refresh();
  }
  connectedCallback() {
    this.refresh();
  }
  disconnectedCallback() {
    this.revision++;
    clearTimeout(this.refreshTimer);
  }
  refresh() {
    clearTimeout(this.refreshTimer);
    const revision = ++this.revision;
    if (!this.isConnected || !this._ha?.connected) return;
    // Home Assistant can publish many registry changes together after a firmware update.
    this.refreshTimer = setTimeout(async () => {
      try {
        const boards = await this._ha.callWS({ type: "radar_calibration/boards" });
        if (revision !== this.revision) return;
        this.boards = boards.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
        if (!this.selected && boards.length) {
          const online = boards.find((b) =>
            session(this._ha.states[b.ids["sensor.calibration_session"]]?.state),
          );
          this.selected = (online || boards[0]).id;
        }
        this.showBoard();
      } catch (err) {
        if (revision !== this.revision) return;
        this.showNotice("Unable to load radar boards. Check your Home Assistant connection.");
      }
    }, 150);
  }
  showNotice(text) {
    this.view?.remove();
    this.view = null;
    this.notice.hidden = false;
    const message = document.createElement("p");
    message.textContent = text;
    const retry = document.createElement("button");
    retry.textContent = "Refresh";
    retry.onclick = () => this.refresh();
    this.notice.replaceChildren(message, retry);
  }
  showBoard() {
    if (!this.boards.length) {
      this.showNotice(
        "No compatible boards found. Add an ESPHome device with the current LD2410 manual calibration package and enable its calibration controls.",
      );
      return;
    }
    const board = this.boards.find((b) => b.id === this.selected);
    const options = this.boards.map((b) => {
      const duplicate = this.boards.some((other) => other.id !== b.id && other.name === b.name);
      return new Option(duplicate ? b.name + " · " + b.id.slice(-6) : b.name, b.id);
    });
    if (
      board &&
      this.view?.board.id === board.id &&
      JSON.stringify(this.view.board.ids) === JSON.stringify(board.ids)
    ) {
      this.view.board = board;
      this.view.picker.replaceChildren(...options);
      this.view.picker.value = board.id;
      return;
    }
    const picker = document.createElement("select");
    picker.setAttribute("aria-label", "Radar board");
    picker.append(...options);
    picker.onchange = () => {
      this.selected = picker.value;
      this.showBoard();
    };
    if (!board) {
      this.showNotice("The selected board is no longer available. Choose another radar.");
      picker.prepend(new Option("Choose a board", ""));
      picker.value = "";
      picker.options[0].disabled = true;
      this.notice.prepend(picker);
      return;
    }
    this.view?.remove();
    this.notice.hidden = true;
    this.notice.replaceChildren();
    picker.value = board.id;
    this.view = document.createElement("radar-calibration-board");
    this.view.configure(board, picker);
    this.content.append(this.view);
    this.view.hass = this._ha;
    this.content.scrollTop = 0;
  }
}

if (!customElements.get("radar-calibration-board"))
  customElements.define("radar-calibration-board", RadarCalibrationBoard);
if (!customElements.get("radar-calibration-panel"))
  customElements.define("radar-calibration-panel", RadarCalibrationPanel);
