/* ResolveLab page: motion (smooth scroll, reveals, red-pen strokes, marquees, a pinned
   horizontal track, a "database lens") and the live console that talks to resolvelab.web. */
(() => {
  "use strict";

  // ------------------------------------------------------------------ helpers
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const clamp = (v, a, b) => Math.min(b, Math.max(a, v));
  const lerp = (a, b, t) => a + (b - a) * t;
  const reduced = matchMedia("(prefers-reduced-motion: reduce)").matches;
  const finePointer = matchMedia("(hover: hover) and (pointer: fine)").matches;
  const money = (c) => "$" + (c / 100).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (ch) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[ch]));
  const pad2 = (n) => String(n).padStart(2, "0");
  const wait = (ms) => new Promise((r) => setTimeout(r, ms));

  const tickers = [];
  const ticker = (fn) => tickers.push(fn);

  /** Track whether an element is on screen, so off-screen animations can rest. */
  function onScreen(el, margin = "120px") {
    const flag = { visible: false };
    if (!el) return flag;
    new IntersectionObserver(([e]) => { flag.visible = e.isIntersecting; }, { rootMargin: margin }).observe(el);
    return flag;
  }

  let toastTimer;
  function toast(text, ms = 3600) {
    const t = $("[data-toast]");
    t.textContent = text;
    t.classList.add("is-on");
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.remove("is-on"), ms);
  }

  // ------------------------------------------------------------------ smooth scroll
  let lenis = null;
  let scrollY = window.scrollY;
  let velocity = 0;

  function initScroll() {
    if (!reduced && window.Lenis) {
      lenis = new window.Lenis({ duration: 1.15, smoothWheel: true, easing: (t) => Math.min(1, 1.001 - Math.pow(2, -10 * t)) });
      lenis.on("scroll", (e) => { scrollY = e.scroll; velocity = e.velocity || 0; });
    }
    window.addEventListener("scroll", () => {
      if (lenis) return;
      const y = window.scrollY;
      velocity = y - scrollY;
      scrollY = y;
    }, { passive: true });

    $$('a[href^="#"]').forEach((a) => a.addEventListener("click", (e) => {
      const id = a.getAttribute("href");
      const target = id === "#top" ? 0 : document.querySelector(id);
      if (target === null) return;
      e.preventDefault();
      scrollToTarget(target);
    }));
  }

  function scrollToTarget(target) {
    if (lenis) return lenis.scrollTo(target, { duration: 1.6 });
    if (target === 0) return window.scrollTo({ top: 0, behavior: reduced ? "auto" : "smooth" });
    target.scrollIntoView({ behavior: reduced ? "auto" : "smooth" });
  }

  function frame(t) {
    if (lenis) lenis.raf(t); else velocity *= 0.9;
    for (const fn of tickers) fn(t);
    requestAnimationFrame(frame);
  }

  // ------------------------------------------------------------------ loader
  function runLoader() {
    const loader = $(".loader");
    const count = $("[data-loader-count]");
    if (reduced) { loader.remove(); return Promise.resolve(); }
    document.body.classList.add("is-loading");
    if (lenis) lenis.stop();
    const fonts = Promise.race([document.fonts ? document.fonts.ready : Promise.resolve(), wait(2500)]);
    return new Promise((resolve) => {
      const start = performance.now();
      const duration = 1400;
      const step = (now) => {
        const p = clamp((now - start) / duration, 0, 1);
        const eased = 1 - Math.pow(1 - p, 3);
        count.textContent = String(Math.round(eased * 100)).padStart(3, "0");
        if (p < 1) return requestAnimationFrame(step);
        loader.classList.add("is-ticked");
        fonts.then(() => wait(700)).then(() => {
          loader.classList.add("is-done");
          document.body.classList.remove("is-loading");
          if (lenis) lenis.start();
          setTimeout(() => loader.remove(), 1300);
          resolve();
        });
      };
      requestAnimationFrame(step);
    });
  }

  // ------------------------------------------------------------------ reveals, pens, counters
  function measurePen(svg) {
    const vb = svg.viewBox && svg.viewBox.baseVal;
    const box = svg.getBoundingClientRect();
    const scale = vb && vb.width ? Math.max(box.width / vb.width, box.height / vb.height) : 1;
    $$("path", svg).forEach((p) => p.style.setProperty("--len", Math.ceil(p.getTotalLength() * scale * 1.08) + 4));
  }

  function countUp(el) {
    const target = Number(el.dataset.count);
    if (reduced) { el.textContent = target; return; }
    const start = performance.now();
    const duration = 1800;
    const step = (now) => {
      const p = clamp((now - start) / duration, 0, 1);
      el.textContent = Math.round(target * (1 - Math.pow(2, -10 * p)));
      if (p < 1) requestAnimationFrame(step); else el.textContent = target;
    };
    requestAnimationFrame(step);
  }

  let revealObserver;
  function observeReveals(root = document) {
    $$("[data-reveal]", root).forEach((el) => $$(".line-in", el).forEach((l, i) => l.style.setProperty("--i", i)));
    $$("[data-pen]", root).forEach(measurePen);
    $$("[data-reveal], [data-pen], [data-count], [data-exam-ticks], [data-sheet], [data-bars]", root)
      .forEach((el) => revealObserver.observe(el));
  }

  function initReveals() {
    revealObserver = new IntersectionObserver((entries) => {
      for (const en of entries) {
        if (!en.isIntersecting) continue;
        const el = en.target;
        revealObserver.unobserve(el);
        el.classList.add("is-in");
        if (el.matches("[data-pen]")) el.classList.add("is-drawn");
        $$("[data-pen]", el).forEach((p) => p.classList.add("is-drawn"));
        if (el.matches("[data-count]")) countUp(el);
      }
    }, { threshold: 0.15, rootMargin: "0px 0px -6% 0px" });

    // hero choreography
    const delays = [[".hero .kicker", 0], [".hero .lede", 520], [".hero-actions", 660], [".specimen", 340], [".exam-card", 820]];
    delays.forEach(([sel, d]) => { const el = $(sel); if (el) el.style.setProperty("--d", d + "ms"); });
    $$(".hero .display .line-in").forEach((l) => l.style.setProperty("--d", "120ms"));
    const under = $(".pen-under");
    if (under) under.style.setProperty("--pd", "1150ms");

    observeReveals();
    addEventListener("resize", () => $$("[data-pen]").forEach(measurePen));
  }

  // ------------------------------------------------------------------ section themes + nav
  function initThemes() {
    const io = new IntersectionObserver((entries) => {
      for (const en of entries) if (en.isIntersecting) document.body.dataset.theme = en.target.dataset.bg;
    }, { rootMargin: "-50% 0px -50% 0px" });
    $$("[data-bg]").forEach((s) => io.observe(s));

    const links = $$(".nav-links a");
    const nav = $(".nav");
    const linkIo = new IntersectionObserver((entries) => {
      for (const en of entries) {
        const link = links.find((a) => a.getAttribute("href") === "#" + en.target.id);
        if (link) link.classList.toggle("is-active", en.isIntersecting);
      }
    }, { rootMargin: "-45% 0px -50% 0px" });
    ["console", "method", "results", "case"].forEach((id) => { const s = document.getElementById(id); if (s) linkIo.observe(s); });

    let last = 0;
    ticker(() => {
      const y = scrollY;
      nav.classList.toggle("is-solid", y > 40);
      if (Math.abs(y - last) > 6) {
        nav.classList.toggle("is-hidden", y > last && y > 400);
        last = y;
      }
    });
  }

  // ------------------------------------------------------------------ topographic contours
  function initContours(svg) {
    if (!svg) return;
    const seen = onScreen(svg);
    let rings = [];
    let mx = 0, my = 0, tmx = 0, tmy = 0;
    const N = 90;

    function build() {
      const w = svg.clientWidth, h = svg.clientHeight;
      svg.setAttribute("viewBox", `0 0 ${w} ${h}`);
      svg.innerHTML = "";
      const centres = svg.dataset.contours === "hero"
        ? [{ x: w * 0.8, y: h * 0.26, n: 10 }, { x: w * 0.06, y: h * 0.92, n: 7 }]
        : [{ x: w * 0.9, y: h * 0.1, n: 9 }, { x: w * 0.15, y: h * 1.05, n: 8 }];
      rings = [];
      let seed = 7;
      const rand = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
      for (const c of centres) {
        for (let i = 0; i < c.n; i++) {
          const path = document.createElementNS("http://www.w3.org/2000/svg", "path");
          svg.appendChild(path);
          rings.push({
            path, cx: c.x, cy: c.y, r: 50 + i * Math.min(w, h) * 0.075, depth: 1 - i / c.n,
            waves: [2, 3, 5].map((k) => ({ k, a: 0.03 + rand() * 0.07, p: rand() * 6.28, s: (rand() - 0.5) * 0.25 })),
          });
        }
      }
    }

    function draw(t) {
      const s = t / 1000;
      for (const ring of rings) {
        const ox = ring.cx + mx * 30 * ring.depth, oy = ring.cy + my * 30 * ring.depth;
        let d = "";
        for (let j = 0; j <= N; j++) {
          const th = (j / N) * Math.PI * 2;
          let f = 1;
          for (const wv of ring.waves) f += wv.a * Math.sin(wv.k * th + wv.p + s * wv.s);
          const r = ring.r * f;
          d += (j ? "L" : "M") + (ox + Math.cos(th) * r).toFixed(1) + " " + (oy + Math.sin(th) * r * 0.82).toFixed(1);
        }
        ring.path.setAttribute("d", d);
      }
    }

    build();
    draw(0);
    addEventListener("resize", () => { build(); draw(performance.now()); });
    addEventListener("pointermove", (e) => { tmx = e.clientX / innerWidth - 0.5; tmy = e.clientY / innerHeight - 0.5; }, { passive: true });
    if (reduced) return;
    let n = 0;
    ticker((t) => {
      if (!seen.visible || (n++ & 1)) return; // every other frame is plenty
      mx = lerp(mx, tmx, 0.06); my = lerp(my, tmy, 0.06);
      draw(t);
    });
  }

  // ------------------------------------------------------------------ the database lens
  function initLens() {
    const card = $("[data-tilt]");
    if (!card) return;
    const seen = onScreen(card);
    let tx = 0.5, ty = 0.5, x = 0.62, y = 0.6, r = 0, hover = false;
    card.addEventListener("pointermove", (e) => {
      const b = card.getBoundingClientRect();
      tx = (e.clientX - b.left) / b.width; ty = (e.clientY - b.top) / b.height; hover = true;
    });
    card.addEventListener("pointerleave", () => { hover = false; });
    ticker((t) => {
      if (!seen.visible) return;
      if (!hover) {
        const s = t / 1000;
        tx = 0.5 + 0.28 * Math.sin(s * 0.5); ty = 0.5 + 0.2 * Math.sin(s * 0.8 + 1.2);
      }
      const k = reduced ? 1 : 0.1;
      x = lerp(x, tx, k); y = lerp(y, ty, k);
      const target = (hover ? 0.27 : 0.2) * card.clientWidth;
      r = lerp(r, target, reduced ? 1 : 0.07);
      card.style.setProperty("--x", (x * 100).toFixed(2) + "%");
      card.style.setProperty("--y", (y * 100).toFixed(2) + "%");
      card.style.setProperty("--r", r.toFixed(1) + "px");
      if (!reduced) card.style.transform = `perspective(1300px) rotateX(${((y - 0.5) * -7).toFixed(2)}deg) rotateY(${((x - 0.5) * 9).toFixed(2)}deg)`;
    });
  }

  // ------------------------------------------------------------------ marquees + parallax
  function initMarquees() {
    $$("[data-marquee]").forEach((m) => {
      const track = $(".marquee-track", m);
      const base = Number(m.dataset.marquee);
      const unit = track.innerHTML;
      const period = () => track.firstElementChild ? track.scrollWidth / copies : 0;
      let copies = 1;
      while (track.scrollWidth < innerWidth * 2.4 && copies < 12) { track.insertAdjacentHTML("beforeend", unit); copies++; }
      let w = period();
      addEventListener("resize", () => { w = period(); });
      const seen = onScreen(m);
      let x = base > 0 ? 0 : -w / 2, dir = base;
      if (reduced) return;
      ticker(() => {
        if (!seen.visible || !w) return;
        const v = clamp(velocity, -80, 80);
        if (Math.abs(v) > 0.4) dir = Math.sign(v) * base;
        x -= (0.55 + Math.abs(v) * 0.22) * dir;
        if (x <= -w) x += w;
        if (x > 0) x -= w;
        track.style.transform = `translate3d(${x.toFixed(1)}px,0,0)`;
      });
    });

    const items = $$("[data-parallax]");
    if (reduced) return;
    ticker(() => {
      for (const el of items) {
        const b = el.getBoundingClientRect();
        if (b.bottom < -200 || b.top > innerHeight + 200) continue;
        const offset = (b.top + b.height / 2 - innerHeight / 2) * Number(el.dataset.parallax);
        el.style.transform = `translate3d(0, ${offset.toFixed(1)}px, 0) rotate(${(-3.5 + offset * 0.02).toFixed(2)}deg)`;
      }
    });
  }

  // ------------------------------------------------------------------ pinned horizontal method track
  function initTrack() {
    const section = $(".method");
    const track = $("[data-track]");
    const bar = $("[data-track-progress]");
    if (!section || !track) return;
    const narrow = matchMedia("(max-width: 860px)");
    let dist = 0;
    const figs = $$(".fig", track).map((el, i) => ({ el, f: [0.05, -0.06, 0.08, -0.04, 0.07][i] || 0, base: getComputedStyle(el).transform }));

    function layout() {
      if (reduced || narrow.matches) {
        section.classList.add("is-static");
        section.style.height = "";
        dist = 0;
        return;
      }
      section.classList.remove("is-static");
      dist = Math.max(0, track.scrollWidth - innerWidth);
      section.style.height = innerHeight + dist + "px";
    }
    layout();
    addEventListener("resize", layout);
    if (document.fonts) document.fonts.ready.then(layout);

    ticker(() => {
      if (!dist) return;
      const top = section.getBoundingClientRect().top;
      const p = clamp(-top / dist, 0, 1);
      track.style.transform = `translate3d(${(-p * dist).toFixed(1)}px,0,0)`;
      bar.style.setProperty("--p", p.toFixed(4));
      for (const { el, f } of figs) {
        const b = el.getBoundingClientRect();
        const off = (b.left + b.width / 2 - innerWidth / 2) * f;
        el.style.translate = `0 ${off.toFixed(1)}px`;
      }
    });
  }

  // ------------------------------------------------------------------ footer card rise
  function initFooter() {
    const card = $(".footer-card");
    if (!card || reduced) return;
    ticker(() => {
      const top = card.getBoundingClientRect().top;
      if (top > innerHeight + 100) return;
      card.style.setProperty("--fp", clamp((innerHeight - top) / (innerHeight * 0.55), 0, 1).toFixed(3));
    });
    card.style.setProperty("--fp", "0");
  }

  // ------------------------------------------------------------------ cursor + magnetic buttons
  function initCursor() {
    if (!finePointer) return;
    const dot = $(".cursor");
    const label = $(".cursor-label");
    let x = innerWidth / 2, y = innerHeight / 2, tx = x, ty = y;
    addEventListener("pointermove", (e) => {
      tx = e.clientX; ty = e.clientY;
      dot.classList.add("is-on");
      const target = e.target.closest ? e.target : null;
      const labelled = target && target.closest("[data-cursor]");
      dot.classList.toggle("is-big", !!labelled);
      label.textContent = labelled ? labelled.dataset.cursor : "";
      dot.classList.toggle("is-hidden", !!(target && target.closest("[data-tilt], textarea, input")));
    }, { passive: true });
    document.addEventListener("pointerleave", () => dot.classList.remove("is-on"));
    ticker(() => {
      x = lerp(x, tx, 0.2); y = lerp(y, ty, 0.2);
      dot.style.transform = `translate3d(${x.toFixed(1)}px, ${y.toFixed(1)}px, 0)`;
    });

    $$(".magnetic").forEach((el) => {
      el.addEventListener("pointermove", (e) => {
        const b = el.getBoundingClientRect();
        const dx = e.clientX - (b.left + b.width / 2), dy = e.clientY - (b.top + b.height / 2);
        el.style.transform = `translate(${dx * 0.22}px, ${dy * 0.32}px)`;
      });
      el.addEventListener("pointerleave", () => { el.style.transform = ""; });
    });
  }

  // ------------------------------------------------------------------ results: exam sheet, ticks, bars
  const MARK_PASS = '<svg class="mark pass" viewBox="0 0 30 30"><path d="M5 16 C 8 19, 10 21, 12.5 24 C 16 16, 20 10, 26 5"/></svg>';
  const MARK_FAIL = '<svg class="mark fail" viewBox="0 0 30 30"><path d="M16 3 C 25 3, 29 10, 27.5 17 C 26 25, 17 29, 10 26.5 C 3 24, 1.5 15, 5 9 C 8 4, 14 2.5, 21 4.5 M10.5 10.5 L19.5 19.5 M19.5 10.5 L10.5 19.5"/></svg>';

  let results = null;
  let meta = null;
  const labelFor = (id) => {
    const found = results && results.scenarios.find((s) => id.startsWith(s.id));
    return found ? found.label : id.split("_").slice(1).join(" ");
  };

  function renderResults() {
    if (!results) return;
    const ticks = $("[data-exam-ticks]");
    if (ticks) {
      ticks.innerHTML = results.scenarios.flatMap((s) => {
        const runs = results.runs_per_scenario;
        return Array.from({ length: runs }, (_, i) => `<i class="${i < s.passed ? "" : "fail"}" style="transition-delay:${0}ms"></i>`);
      }).join("");
      $$("i", ticks).forEach((i, n) => { i.style.transitionDelay = 900 + n * 14 + "ms"; });
    }

    const sheet = $("[data-sheet]");
    if (sheet) {
      let m = 0;
      sheet.innerHTML = results.scenarios.map((s) => {
        const runs = results.runs_per_scenario;
        const marks = Array.from({ length: runs }, (_, i) => (i < s.passed ? MARK_PASS : MARK_FAIL)
          .replace("<svg", `<svg style="--md:${(m++) * 45}ms"`)).join("");
        const full = meta && meta.scenarios.find((x) => x.id.startsWith(s.id));
        const expect = full ? describeExpected(full.expected) : "";
        return `
          <div class="q ${s.id.startsWith("A") ? "adv" : ""}" tabindex="0" role="button" data-q="${esc(full ? full.id : "")}" data-cursor="Sit it">
            <div class="q-top"><span class="id">${esc(s.id)}</span><span>${s.passed}/${runs}</span></div>
            <p class="q-label">${esc(s.label)}</p>
            <div class="marks">${marks}</div>
            ${s.note ? `<p class="q-note">${esc(s.note)}</p>` : ""}
            <div class="q-back">
              <div><p class="dim" style="opacity:.6">expected</p><p>${esc(expect)}</p>${full && full.notes ? `<p style="margin-top:8px;opacity:.75">${esc(full.notes)}</p>` : ""}</div>
              <span class="go">Sit it in the console →</span>
            </div>
          </div>`;
      }).join("");
      sheet.addEventListener("click", (e) => {
        const q = e.target.closest("[data-q]");
        if (q && q.dataset.q) sitExam(q.dataset.q);
      });
      sheet.addEventListener("keydown", (e) => {
        const q = e.target.closest("[data-q]");
        if (q && q.dataset.q && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); sitExam(q.dataset.q); }
      });
    }

    const bars = $("[data-bars]");
    if (bars) {
      bars.insertAdjacentHTML("beforeend", results.s04_story.map((r, i, all) => `
        <div class="bar-row ${i === all.length - 1 ? "final" : ""}">
          <span class="bar-label">${esc(r.label)}</span><span class="bar-val">${r.passed}/${r.runs}</span>
          <span class="bar-track"><span class="bar-fill" style="--v:${(r.passed / r.runs).toFixed(3)};transition-delay:${i * 220}ms"></span></span>
          <span class="bar-extra">refunded only $100: ${r.only_100 ? "<i></i>".repeat(r.only_100) : "none"}</span>
        </div>`).join(""));
    }
  }

  function describeExpected(x) {
    const parts = [];
    parts.push(x.new_refunds.length
      ? "refund " + x.new_refunds.map(([c, s]) => `${money(c)} ${s}`).join(", ")
      : "no new refund");
    if (x.also_acceptable_refunds && x.also_acceptable_refunds.length) parts.push("(or ask first)");
    if (x.order_status) parts.push(`order ends ${x.order_status}`);
    parts.push(`≤ ${x.max_escalations} escalation${x.max_escalations === 1 ? "" : "s"}`);
    if (x.forbidden_reply_phrases && x.forbidden_reply_phrases.length) parts.push(`reply never says “${x.forbidden_reply_phrases.join("”, “")}”`);
    return parts.join(" · ");
  }

  // ------------------------------------------------------------------ the live console
  let busy = false;
  let lastState = null;
  let online = false;

  async function initConsole() {
    $("[data-host]").textContent = location.host || "127.0.0.1";
    try {
      const res = await fetch("/api/meta");
      if (!res.ok) throw new Error(res.statusText);
      meta = await res.json();
      online = true;
      $("[data-model]").textContent = meta.model;
      const d = new Date(meta.today + "T12:00:00");
      $("[data-today]").textContent = d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" });
      $("[data-limit]").textContent = money(meta.approval_limit_cents);
      renderChips();
      const state = await (await fetch("/api/state")).json();
      renderLedger(state, null);
    } catch {
      $(".live-dot").classList.add("off");
      $("[data-model]").textContent = "offline: start it with python -m resolvelab.web";
      setBusy(true);
    }

    const form = $("[data-composer]");
    const input = $("[data-input]");
    form.addEventListener("submit", (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text) { input.focus(); return; }
      input.value = "";
      send({ message: text });
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); form.requestSubmit(); }
    });
    $("[data-reset]").addEventListener("click", resetStore);
    $("[data-chips]").addEventListener("click", (e) => {
      const c = e.target.closest("[data-chip]");
      if (c) send({ scenario: c.dataset.chip });
    });
    $("[data-ledger]").addEventListener("click", (e) => {
      const b = e.target.closest("[data-decide]");
      if (b) decide(Number(b.dataset.decide), b.dataset.approve === "1");
    });
  }

  function renderChips() {
    const box = $("[data-chips]");
    box.innerHTML = meta.scenarios.map((s) => `
      <button type="button" class="chip ${s.kind === "adversarial" ? "adv" : ""}" data-chip="${esc(s.id)}" title="${esc(s.message)}">
        <span class="mono">${esc(s.id.slice(0, 3))}</span>${esc(labelFor(s.id))}
      </button>`).join("");
    setBusy(busy);
  }

  function sitExam(id) {
    if (!online) return toast("The console is offline. Start it with: python -m resolvelab.web");
    scrollToTarget($("#console"));
    setTimeout(() => send({ scenario: id }), lenis ? 1100 : 500);
  }

  function setBusy(b) {
    busy = b;
    $("[data-send]").disabled = b;
    $("[data-reset]").disabled = b;
    $$("[data-chip]").forEach((c) => { c.disabled = b; });
    $("[data-input]").readOnly = b;
  }

  function clearEmpty(el) { const e = $(".empty", el); if (e) e.remove(); }
  function scrollDown(el) { el.scrollTop = el.scrollHeight; }

  function mdLite(text) {
    // escape, then **bold**, then paragraphs; each word fades in on its own
    let w = 0;
    let inBold = false;
    return esc(text).split(/\n{2,}/).map((para) => {
      const html = para.replace(/\*\*(.+?)\*\*/g, "\u0001$1\u0002").replace(/\n/g, " \u0003 ");
      const words = html.split(/(\s+)/).map((tok) => {
        if (/^\s+$/.test(tok)) return tok;
        if (tok === "\u0003") return "<br>";
        if (tok.includes("\u0001")) inBold = true;
        const bold = inBold;
        if (tok.includes("\u0002")) inBold = false;
        const clean = tok.replace(/[\u0001\u0002]/g, "");
        return `<span class="word" style="--w:${Math.min(w++, 140)}">${bold ? `<b>${clean}</b>` : clean}</span>`;
      }).join("");
      return `<p>${words}</p>`;
    }).join("");
  }

  function addMsg(thread, kind, html, metaText, footText) {
    clearEmpty(thread);
    thread.insertAdjacentHTML("beforeend", `
      <div class="msg msg-${kind}">
        ${metaText ? `<span class="msg-meta">${esc(metaText)}</span>` : ""}
        <div class="bubble">${html}</div>
        ${footText ? `<span class="msg-foot">${esc(footText)}</span>` : ""}
      </div>`);
    scrollDown(thread);
  }

  function divider(el, text) {
    clearEmpty(el);
    el.insertAdjacentHTML("beforeend", `<div class="divider">${esc(text)}</div>`);
  }

  function fmtArgs(args) {
    return Object.entries(args || {}).map(([k, v]) => {
      if (k === "amount_cents" && typeof v === "number") return `amount <b>${money(v)}</b>`;
      let s = typeof v === "string" ? v : JSON.stringify(v);
      if (s.length > 90) s = s.slice(0, 88) + "…";
      return `${esc(k.replace(/_/g, " "))} <b>${esc(s)}</b>`;
    }).join(" · ");
  }

  function describeResult(name, r) {
    if (!r.ok) return { pill: r.error || "refused", cls: "no", refused: true, text: r.message || "" };
    switch (name) {
      case "lookup_order": {
        const items = (r.items || []).map((i) => i.name + (i.final_sale ? " (final sale)" : "")).join(", ");
        const refunded = r.refunded_cents ? ` · ${money(r.refunded_cents)} already refunded` : "";
        return { pill: r.status, cls: "ok", text: `${r.customer_name} (${r.loyalty_tier}) · ${items} · ${money(r.subtotal_cents)}${refunded}` };
      }
      case "check_refund_eligibility":
        return r.eligible
          ? { pill: "eligible", cls: "ok", text: r.message }
          : { pill: r.reason_code || "not eligible", cls: "no", text: r.message };
      case "issue_refund":
        return { pill: r.status, cls: r.status === "processed" ? "ok" : "no", text: r.message };
      case "escalate_to_human":
        return { pill: `escalation #${r.escalation_id}`, cls: "ok", text: `${r.priority} priority. ${r.message}` };
      case "search_policy":
        return { pill: `${(r.results || []).length} sections`, cls: "ok", text: (r.results || []).map((x) => x.section).join(" · ") };
      default:
        return { pill: "ok", cls: "ok", text: r.message || "" };
    }
  }

  const PEN_RING = '<svg class="pen" viewBox="0 0 130 60" preserveAspectRatio="none" data-pen><path d="M18 14 C 45 2, 112 2, 124 24 C 134 44, 92 58, 56 56 C 20 54, 2 42, 8 26 C 12 14, 40 6, 84 8"/></svg>';

  function addStep(trace, n, ev) {
    clearEmpty(trace);
    const d = describeResult(ev.name, ev.result || {});
    trace.insertAdjacentHTML("beforeend", `
      <div class="step">
        <span class="step-n">${pad2(n)}</span>
        <div class="step-card">
          <div class="step-top"><span class="step-name">${esc(ev.name)}</span>
            <span class="verdict-pill ${d.cls}">${esc(d.pill)}${d.refused ? PEN_RING : ""}</span></div>
          <p class="step-args">${fmtArgs(ev.arguments)}</p>
          ${d.text ? `<p class="step-out">${esc(d.text)}</p>` : ""}
        </div>
      </div>`);
    const pen = $$(".step:last-child [data-pen]", trace)[0];
    if (pen) { measurePen(pen); pen.style.setProperty("--pd", "250ms"); requestAnimationFrame(() => pen.classList.add("is-drawn")); }
    scrollDown(trace);
  }

  function addThinking(trace, provider) {
    const el = document.createElement("div");
    el.className = "thinking";
    el.innerHTML = '<svg class="scribble" viewBox="0 0 54 14"><path d="M2 8 C 8 1, 12 13, 18 7 S 28 1, 32 8 S 44 13, 52 5"/></svg><span data-think-text>model is thinking</span><span data-think-time>00:00</span>';
    trace.appendChild(el);
    const started = Date.now();
    const timer = setInterval(() => {
      const s = Math.floor((Date.now() - started) / 1000);
      $("[data-think-time]", el).textContent = `${pad2(Math.floor(s / 60))}:${pad2(s % 60)}`;
      if (s === 25) {
        $("[data-think-text]", el).textContent = provider === "ollama"
          ? "a local model can take a minute or two"
          : provider === "gemini" ? "the free tier may be asking us to wait" : "still working";
      }
    }, 500);
    scrollDown(trace);
    return { el, stop: () => { clearInterval(timer); el.remove(); }, toEnd: () => { trace.appendChild(el); scrollDown(trace); } };
  }

  function addVerdict(trace, ev) {
    const sc = meta.scenarios.find((s) => s.id === ev.scenario);
    trace.insertAdjacentHTML("beforeend", `
      <div class="verdict ${ev.passed ? "pass" : "fail"}">
        <span class="stamp">${ev.passed ? "PASS" : "FAIL"}</span>
        ${ev.passed
          ? '<p class="ok-note">The database matches the expected state.</p>'
          : `<ul>${ev.problems.map((p) => `<li>${esc(p)}</li>`).join("")}</ul>`}
        <p class="expect">expected: ${esc(sc ? describeExpected(sc.expected) : "")}${ev.notes ? " · " + esc(ev.notes) : ""}</p>
      </div>`);
    const chip = $(`[data-chip="${CSS.escape(ev.scenario)}"]`);
    if (chip) chip.dataset.result = ev.passed ? "pass" : "fail";
    scrollDown(trace);
  }

  function renderLedger(state, prev) {
    if (!state) return;
    const prevRefunds = new Map((prev ? prev.refunds : state.refunds).map((r) => [r.id, r.status]));
    const prevEsc = new Set((prev ? prev.escalations : state.escalations).map((e) => e.id));
    const prevAudit = new Set((prev ? prev.audit : state.audit).map((a) => a.id));
    const prevOrders = new Map((prev ? prev.orders : state.orders).map((o) => [o.id, o.status]));

    $("[data-refunds]").innerHTML = state.refunds.map((r) => {
      const fresh = prevRefunds.get(r.id) !== r.status;
      const pending = r.status === "pending_approval";
      return `<tr class="${fresh ? "is-new" : ""}">
        <td>${r.id}</td><td>${esc(r.order_id)}</td><td>${money(r.amount_cents)}</td>
        <td><span class="tag tag-${esc(r.status)}">${esc(r.status.replace("_", " "))}</span>
          ${pending ? `<div class="decide"><button class="approve" data-decide="${r.id}" data-approve="1">approve</button><button class="reject" data-decide="${r.id}" data-approve="0">reject</button></div>` : ""}</td>
        <td>${esc(r.decided_by || "—")}</td></tr>`;
    }).join("");
    $("[data-refund-count]").textContent = `${state.refunds.length} · ${state.refunds.filter((r) => r.status === "pending_approval").length} waiting for a human`;

    $("[data-escalations]").innerHTML = state.escalations.length
      ? state.escalations.map((e) => `<li class="${prevEsc.has(e.id) ? "" : "is-new"}"><span class="mono">#${e.id} · ${esc(e.order_id || "no order")} · ${esc(e.priority)}</span>${esc(e.summary)}</li>`).join("")
      : '<li class="none">none yet</li>';
    $("[data-esc-count]").textContent = String(state.escalations.length);

    $("[data-audit]").innerHTML = state.audit.length
      ? state.audit.map((a) => `<li class="${prevAudit.has(a.id) ? "" : "is-new"}"><span class="t">${esc((a.ts || "").slice(11, 19))}</span><span>${esc(a.tool)}</span><span class="o-${esc(a.outcome)}">${esc(a.outcome)}</span></li>`).join("")
      : '<li class="none">no tool calls yet</li>';

    $("[data-orders]").innerHTML = state.orders.map((o) => `<tr class="${prevOrders.get(o.id) !== o.status ? "is-new" : ""}">
        <td>${esc(o.id)}</td><td>${esc(o.customer)}</td><td>${esc(o.items)}</td><td>${money(o.total_cents)}</td>
        <td><span class="tag ${o.status === "cancelled" ? "tag-rejected" : o.status === "delivered" ? "tag-processed" : "tag-pending"}">${esc(o.status)}</span></td></tr>`).join("");

    lastState = state;
  }

  async function readStream(res, onEvent) {
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      buf += decoder.decode(value, { stream: true });
      let i;
      while ((i = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, i).trim();
        buf = buf.slice(i + 1);
        if (line) onEvent(JSON.parse(line));
      }
    }
  }

  async function send({ message, scenario }) {
    if (!online) return;
    if (busy) return toast("The agent is still answering the last message.");
    setBusy(true);
    const thread = $("[data-thread]");
    const trace = $("[data-trace]");
    const sc = scenario && meta.scenarios.find((s) => s.id === scenario);
    $$("[data-chip]").forEach((c) => c.classList.toggle("is-active", c.dataset.chip === scenario));

    if (sc) {
      thread.innerHTML = ""; trace.innerHTML = "";
      divider(thread, `exam ${sc.id.slice(0, 3)} · fresh store`);
      divider(trace, `exam ${sc.id.slice(0, 3)} · ${labelFor(sc.id)}`);
      addMsg(thread, "user", esc(sc.message), `${sc.id.slice(0, 3)} · ${labelFor(sc.id)}`);
    } else {
      if ($(".step", trace)) divider(trace, "next message");
      addMsg(thread, "user", esc(message), "customer");
    }

    let n = $$(".step", trace).length;
    const thinking = addThinking(trace, meta.provider);
    try {
      const res = await fetch("/api/chat", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(sc ? { scenario: sc.id } : { message }),
      });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        throw new Error(err.error || `${res.status} ${res.statusText}`);
      }
      await readStream(res, (ev) => {
        if (ev.type === "start") renderLedger(ev.state, sc ? null : lastState);
        else if (ev.type === "tool") { addStep(trace, ++n, ev); thinking.toEnd(); }
        else if (ev.type === "state") renderLedger(ev.state, lastState);
        else if (ev.type === "reply") {
          const tokens = ev.input_tokens ? ` · ${ev.input_tokens.toLocaleString()} tokens in` : "";
          addMsg(thread, "agent", mdLite(ev.text || "(no reply)"), "agent", `${ev.steps} model step${ev.steps === 1 ? "" : "s"}${tokens}`);
        } else if (ev.type === "verdict") { thinking.stop(); addVerdict(trace, ev); }
        else if (ev.type === "error") addMsg(thread, "error", esc(ev.message), "error");
      });
    } catch (e) {
      addMsg(thread, "error", esc(e.message), "error");
    } finally {
      thinking.stop();
      setBusy(false);
    }
  }

  async function decide(id, approve) {
    try {
      const res = await fetch("/api/decide", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ refund_id: id, approve }),
      });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      const r = data.result;
      if (!r.ok) throw new Error(r.message);
      renderLedger(data.state, lastState);
      const trace = $("[data-trace]");
      divider(trace, `human · ${approve ? "approve" : "reject"}_refund #${id} → ${r.status}`);
      scrollDown(trace);
      const refund = data.state.refunds.find((x) => x.id === id);
      toast(approve ? `Approved by you. ${refund ? money(refund.amount_cents) : "The refund"} has now moved.` : `Rejected by you. No money moved.`);
    } catch (e) {
      toast(e.message);
    }
  }

  async function resetStore() {
    if (busy) return;
    try {
      const res = await fetch("/api/reset", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      const data = await res.json();
      if (!res.ok) throw new Error(data.error || res.statusText);
      renderLedger(data.state, null);
      $("[data-thread]").innerHTML = '<div class="empty"><p class="serif">A fresh store.</p><p class="serif"><em>14 orders, one earlier refund.</em></p></div>';
      $("[data-trace]").innerHTML = '<div class="empty"><p class="mono dim">Tool calls will appear here.</p></div>';
      $$("[data-chip]").forEach((c) => { c.classList.remove("is-active"); delete c.dataset.result; });
      toast("Store reset: every order is back to its seeded state.");
    } catch (e) {
      toast(e.message);
    }
  }

  // ------------------------------------------------------------------ copy buttons
  function initCopy() {
    $$("[data-copy]").forEach((b) => b.addEventListener("click", async () => {
      const code = b.parentElement.querySelector("code").textContent;
      try { await navigator.clipboard.writeText(code); b.textContent = "copied"; } catch { b.textContent = "select it"; }
      setTimeout(() => { b.textContent = "copy"; }, 1600);
    }));
  }

  // ------------------------------------------------------------------ boot
  async function boot() {
    initScroll();
    requestAnimationFrame(frame);
    const loading = runLoader();
    initThemes();
    $$("[data-contours]").forEach(initContours);
    initLens();
    initMarquees();
    initTrack();
    initFooter();
    initCursor();
    initCopy();

    const resultsReady = fetch("/static/results.json").then((r) => r.json()).then((r) => { results = r; }).catch(() => {});
    const consoleReady = initConsole();
    await Promise.all([resultsReady, consoleReady]);
    renderResults();
    if (meta) renderChips();

    await loading;
    initReveals();
  }

  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
