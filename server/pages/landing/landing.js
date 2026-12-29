(() => {
  const root = document.documentElement;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const prints = [...document.querySelectorAll("[data-print]")];
  const keys = document.querySelector("#keys");
  const reset = document.querySelector("#reset");
  const status = document.querySelector('[role="status"]');
  const mountain = document.querySelector('[data-print="mountain"]');
  const defaultPrint = document.querySelector('[data-print="stripe"]');
  const pc = /Win|Linux|Chrom(e|ium) ?OS|CrOS/.test(navigator.userAgentData?.platform || navigator.platform) &&
    !/Android/.test(navigator.userAgent);
  const shortcut = pc ? "Alt+C" : "Option+Shift+C";
  const [option, shift, c] = keys.querySelectorAll("kbd");
  if (pc) {
    option.textContent = "Alt";
    shift.hidden = true;
  }
  document.querySelector("[data-shortcut]").textContent = shortcut;
  keys.setAttribute("aria-keyshortcuts", pc ? "Alt+C" : "Alt+Shift+C");
  keys.hidden = false;

  // Copy starts with the centre print. Copying another borrows the previous
  // image treatment. The demo never writes to the clipboard or the vault.
  const sequence = ["mountain", "apple", "linear", "stripe", "teenage"];
  const fonts = { apple: "Hanken Grotesk", stripe: "Instrument Sans", linear: "Inter", teenage: "Space Grotesk" };
  let current = null;
  let requested = null;
  let revision = 0;
  let feedback;
  function releaseKeys() {
    keys.classList.remove("copied");
    for (const key of [option, shift, c]) key.classList.remove("down");
  }
  function showKeys() {
    clearTimeout(feedback);
    keys.classList.add("copied");
    for (const key of [option, shift, c]) key.classList.add("down");
    feedback = setTimeout(releaseKeys, 1100);
  }

  async function develop(print, origin = print ?? current ?? requested) {
    if (!origin) return;
    requested = print;
    const token = ++revision;
    clearTimeout(timer);
    transition?.skipTransition();
    const previous = current;
    if (print) showKeys();
    else {
      clearTimeout(feedback);
      releaseKeys();
    }
    // Load a face only when its print is requested, before taking
    // either snapshot. A newer interaction always takes precedence.
    const family = fonts[print?.dataset.print];
    if (family) {
      await document.fonts.load('500 64px "' + family + '"').catch(() => {});
      if (token !== revision) return;
    }
    const sheet = origin.querySelector(".sheet");
    const box = (sheet ?? origin).getBoundingClientRect();
    for (const item of prints) item.toggleAttribute("data-front", origin === item);
    const zoom = origin === mountain && box.top >= 0 && box.bottom <= innerHeight;
    root.toggleAttribute("data-zoom", zoom);
    if (zoom) {
      const width = Math.max(innerWidth * 1.06, innerWidth > 740 ? Math.min(innerHeight * 1.1, 1500) : innerHeight * .76);
      root.style.setProperty("--ratio", Math.max(box.width, box.height * 1632 / 1216) / width);
    }
    if (zoom && !print) {
      const film = ridge.querySelector(".film").getBoundingClientRect();
      root.style.setProperty("--summit", film.top + film.height * .57 + "px");
    }
    const x = Math.max(0, Math.min(innerWidth, box.left + box.width / 2));
    const y = Math.max(0, Math.min(innerHeight, box.top + box.height * (zoom ? .57 : .5)));
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.style.setProperty("--x", x + "px");
    root.style.setProperty("--y", y + "px");
    root.style.setProperty("--radius", Math.ceil(radius) + "px");
    root.toggleAttribute("data-return", !print);
    function apply() {
      if (token !== revision) return;
      root.toggleAttribute("data-moving", !still.matches && !!document.startViewTransition);
      current = print;
      for (const item of prints) lower(item);
      if (print) root.dataset.look = print.dataset.print;
      else delete root.dataset.look;
      if (zoom && print) {
        const film = ridge.querySelector(".film").getBoundingClientRect();
        root.style.setProperty("--summit", film.top + film.height * .57 + "px");
      }
      if (print && previous && previous !== print) root.dataset.binding = previous.dataset.print;
      else delete root.dataset.binding;
      if (!print && document.activeElement === reset) keys.focus({ preventScroll: true });
      reset.hidden = !print;
      if (print) reset.querySelector("img").src = print.querySelector("img").src;
      const source = print ?? defaultPrint;
      const image = source.querySelector("img");
      const preview = attachment.querySelector("img");
      preview.src = image.src;
      preview.alt = image.alt;
      attachment.querySelector(".strip").textContent = "tasteref " + source.dataset.id + " · call note_references";
      drawTicket();
      syncFilms();
      requestDrift();
      for (const item of prints) {
        item.setAttribute("aria-pressed", String(item === print));
        item.setAttribute("aria-label", item === print ? "Reset to plain" : "Copy " + item.querySelector("img").alt);
      }
      status.textContent = print ? "Demo styled from " + print.querySelector("img").alt : "Demo reset.";
      document.querySelector('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--paper").trim();
    }
    if (still.matches || !document.startViewTransition) apply();
    else {
      const change = document.startViewTransition(apply);
      transition = change;
      // A second gesture can cancel the snapshot before its first frame.
      change.ready.catch(error => {
        if (error.name !== "AbortError") console.error(error);
      });
      change.finished.then(() => {
        if (change !== transition) return;
        root.removeAttribute("data-moving");
        transition = null;
        automatic = false;
      });
    }
  }

  function lower(print) {
    for (const prop of ["--hx", "--hy", "--gain"]) print.style.removeProperty(prop);
  }
  for (const print of prints) {
    print.disabled = false;
    print.setAttribute("aria-label", "Copy " + print.querySelector("img").alt);
    print.setAttribute("aria-pressed", "false");
    // Only the paper moves. Clamp the enlarged preview inside the viewport
    // and leave its hit area where the visitor first pointed.
    function lift() {
      if (transition || print === current || innerWidth <= 740) return;
      const rect = print.getBoundingClientRect();
      if (print === mountain) {
        print.style.setProperty("--hy", "-9px");
        print.style.setProperty("--gain", "1.03");
        return;
      }
      const room = innerHeight - keys.getBoundingClientRect().bottom - 32;
      const width = Math.min(646, innerWidth * .62, innerHeight * .87, Math.max(rect.width, room * 1.6));
      const x = rect.x + rect.width / 2;
      const y = rect.y + rect.height / 2;
      const clamp = (point, limit, half) => Math.min(limit - half - 18, Math.max(half + 18, point));
      print.style.setProperty("--hx", clamp(x, innerWidth, width / 2) - x + "px");
      print.style.setProperty("--hy", clamp(y, innerHeight, width / 3.2) - y + "px");
      print.style.setProperty("--gain", Math.max(1, width / rect.width));
    }
    print.addEventListener("pointerenter", event => { if (event.pointerType === "mouse") lift(); });
    print.addEventListener("focus", () => { if (print.matches(":focus-visible")) lift(); });
    print.addEventListener("pointerleave", () => lower(print));
    print.addEventListener("blur", () => lower(print));
    print.addEventListener("click", () => develop(print === requested ? null : print));
  }
  // Chromium sends clicks on a view-transition snapshot to the document
  // root. Route an interrupted gesture to the live control underneath.
  addEventListener("click", event => {
    if (event.target !== root) return;
    const target = [...document.querySelectorAll("button:enabled, a")].find(element => {
      const box = element.getBoundingClientRect();
      return event.clientX >= box.left && event.clientX < box.right &&
        event.clientY >= box.top && event.clientY < box.bottom;
    });
    if (target) {
      transition?.skipTransition();
      target.click();
    }
  });

  function next() {
    const name = sequence[(sequence.indexOf(requested?.dataset.print) + 1) % sequence.length];
    return prints.find(print => print.dataset.print === name);
  }
  keys.addEventListener("click", () => develop(next()));
  reset.addEventListener("click", () => develop(null));

  function demo() {
    const target = document.querySelector("[data-print]:hover");
    const example = document.querySelector('[data-tasteref="demo"]:hover');
    if (target) develop(target);
    else if (example) develop(current ?? defaultPrint, example);
    else develop(next());
  }
  addEventListener("keydown", event => {
    if (event.key === "Escape") {
      ++revision; // Cancel a pending typeface load, even on the first print.
      develop(null);
      return;
    }
    if (event.repeat || event.metaKey || event.ctrlKey) return;
    option.classList.toggle("down", event.altKey);
    shift.classList.toggle("down", event.shiftKey);
    if (event.code === "KeyC" && event.altKey && event.shiftKey !== pc) {
      event.preventDefault();
      demo();
    }
  });
  addEventListener("keyup", event => {
    option.classList.toggle("down", event.altKey);
    shift.classList.toggle("down", event.shiftKey);
    if (event.code === "KeyC") c.classList.remove("down");
  });
  addEventListener("blur", () => {
    for (const key of [option, shift, c]) key.classList.remove("down");
  });
  document.addEventListener("tasteref:shortcut", () => { takeOver(); demo(); });

  // The installed extension consumes the key event. Its toast has a centre
  // crop of the actual copy, even if the pointer has since moved.
  function sample(image, ratio) {
    const w = image.naturalWidth || image.width;
    const h = image.naturalHeight || image.height;
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 8;
    const ctx = canvas.getContext("2d");
    const width = Math.min(w, h * ratio);
    const height = width / ratio;
    ctx.drawImage(image, (w - width) / 2, (h - height) / 2, width, height, 0, 0, 8, 8);
    return ctx.getImageData(0, 0, 8, 8).data;
  }
  let lastCopy;
  function realCopy(toast) {
    const image = toast.querySelector("canvas, img");
    if (!image || image === lastCopy || toast.style.background.includes("180") || toast.textContent.startsWith("Already")) return;
    lastCopy = image;
    const ratio = image.width / image.height;
    let closest = null;
    let distance = Infinity;
    try {
      const pixels = sample(image, ratio);
      for (const print of prints) {
        const original = print.querySelector("img");
        if (!original.naturalWidth) continue;
        const data = sample(original, ratio);
        const delta = data.reduce((sum, n, i) => sum + Math.abs(n - pixels[i]), 0);
        if (delta < distance) {
          closest = print;
          distance = delta;
        }
      }
    } catch {
      // A cross-origin image may not expose pixels.
      closest = document.querySelector("[data-print]:hover");
    }
    takeOver();
    if (closest) develop(closest);
    else showKeys();
  }
  const observer = new MutationObserver(changes => {
    for (const change of changes) {
      if (change.target.id === "cosmos-copy-toast") realCopy(change.target);
      for (const node of change.addedNodes) {
        if (node.id !== "cosmos-copy-toast") continue;
        observer.observe(node, { childList: true });
        realCopy(node);
      }
    }
  });
  observer.observe(root, { childList: true });

  // Load each film only for its own scene. No source on initial page load.
  const films = [...document.querySelectorAll(".film video")];
  const visible = new Set();
  function syncFilms() {
    for (const film of films) {
      if (root.dataset.look !== "mountain" || !visible.has(film) || document.hidden || still.matches || navigator.connection?.saveData) {
        film.pause();
        film.classList.remove("playing");
        continue;
      }
      if (!film.src) film.src = innerWidth * devicePixelRatio > 1700 ? film.dataset.large : film.dataset.src;
      if (film.paused) film.play().catch(() => {});
    }
  }
  const inView = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      const film = target.querySelector("video");
      if (isIntersecting) visible.add(film);
      else visible.delete(film);
    }
    syncFilms();
    requestDrift();
  });
  for (const film of films) {
    film.addEventListener("playing", () => {
      if (!film.paused) film.classList.add("playing");
    });
    inView.observe(film.closest(".landscape"));
  }
  document.addEventListener("visibilitychange", syncFilms);
  still.addEventListener("change", () => {
    syncFilms();
    if (still.matches) {
      transition?.skipTransition();
      for (const animation of chat.getAnimations({ subtree: true })) animation.cancel();
    }
  });

  // The ridge and its fog drift at different depths.
  const ridge = document.querySelector(".ridge");
  let frame, x = 0, y = 0, tx = 0, ty = 0;
  function drift() {
    frame = 0;
    root.toggleAttribute("data-scrolled", scrollY > 24);
    if (still.matches || root.dataset.look !== "mountain") return;
    x += (tx - x) * .1;
    y += (ty - y) * .1;
    for (const film of visible) {
      const scene = film.closest(".landscape");
      scene.style.setProperty("--mx", x.toFixed(3));
      scene.style.setProperty("--my", y.toFixed(3));
      const distance = scene === ridge ? scrollY : innerHeight - scene.getBoundingClientRect().bottom;
      scene.style.setProperty("--scroll", Math.min(64, Math.max(-40, distance * .1)) + "px");
    }
    if (Math.abs(tx - x) + Math.abs(ty - y) > .005) requestDrift();
  }
  function requestDrift() {
    if (!frame) frame = requestAnimationFrame(drift);
  }
  addEventListener("scroll", requestDrift, { passive: true });
  addEventListener("pointermove", event => {
    if (event.pointerType !== "mouse") return;
    tx = event.clientX / innerWidth * 2 - 1;
    ty = event.clientY / innerHeight * 2 - 1;
    requestDrift();
  });

  // Attach the chosen print. Draw the paper, artwork, lettering and barcode
  // on separate beats, only once the visitor actually sees the example.
  const chat = document.querySelector(".example");
  const attachment = chat.querySelector(".attachment");
  const album = document.querySelector(".album");
  let chatVisible = false;
  function drawTicket() {
    if (!chatVisible || still.matches) return;
    const ease = getComputedStyle(root).getPropertyValue("--out");
    function draw(selector, from, to, start, duration) {
      const node = chat.querySelector(selector);
      for (const animation of node.getAnimations()) animation.cancel();
      node.animate([from, to], { duration, delay: start, fill: "backwards", easing: ease });
    }
    const look = root.dataset.look;
    const entry = getComputedStyle(root).getPropertyValue("--type-entry");
    const start = ({
      linear: "inset(0 0 94% 0)", apple: "inset(12% 25% round 6cqw)",
      stripe: "polygon(0 0, 0 0, 0 100%, 0 100%)", teenage: "inset(0 100% 0 0)"
    })[look] ?? "inset(0 100% 0 0 round 2cqw)";
    const end = look === "stripe" ? "polygon(0 0, 145% 0, 100% 100%, 0 100%)" : "inset(0 round 0)";
    draw(".attachment", { opacity: 0, transform: entry }, { opacity: 1, transform: "none" }, 0, 440);
    draw(".prompt p", { clipPath: "inset(0 100% 0 0)" }, { clipPath: "inset(0)" }, 140, 470);
    draw(".flow", { opacity: 0, transform: "translateX(-20%)" }, { opacity: 1, transform: "none" }, 300, 360);
    draw(".ticket", { clipPath: start }, { clipPath: end }, 430, 640);
    draw(".art", { opacity: 0, transform: "scale(1.13)" }, { opacity: 1, transform: "none" }, 510, 750);
    for (const [i, part] of [".name", ".edition", ".event", ".stub"].entries()) {
      draw(part, { opacity: 0, transform: entry }, { opacity: 1, transform: "none" }, 640 + 85 * i, 460);
    }
    draw(".stub i", { clipPath: "inset(0 0 100%)" }, { clipPath: "inset(0)" }, 990, 550);
  }
  const illustrations = new IntersectionObserver(entries => {
    for (const { target, isIntersecting } of entries) {
      if (target === chat) {
        chatVisible = isIntersecting;
        if (chatVisible) drawTicket();
      } else target.classList.toggle("waiting", !isIntersecting);
    }
  }, { threshold: .22 });
  illustrations.observe(chat);
  illustrations.observe(album);

  // A single invitation per tab. Keep history navigation and a visitor's
  // first gesture in control, even when it arrives partway into the reveal.
  let timer, transition, automatic = false;
  function takeOver() {
    clearTimeout(timer);
    if (!automatic) return;
    automatic = false;
    transition?.skipTransition();
  }
  for (const type of ["pointerdown", "pointermove", "wheel", "keydown", "touchstart", "scroll", "focusin"]) {
    addEventListener(type, takeOver, { capture: true, passive: true });
  }
  addEventListener("pagehide", takeOver);
  document.addEventListener("visibilitychange", takeOver);
  still.addEventListener("change", takeOver);
  if (!still.matches && !location.hash && !document.hidden) {
    timer = setTimeout(() => {
      if (scrollY || current || still.matches) return;
      try {
        if (sessionStorage.getItem("ridge-played")) return;
        sessionStorage.setItem("ridge-played", "1");
      } catch { /* Storage is optional for the demo. */ }
      automatic = true;
      develop(mountain);
    }, 4200);
  }
})();
