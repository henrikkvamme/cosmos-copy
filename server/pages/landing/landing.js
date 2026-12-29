(() => {
  const root = document.documentElement;
  const still = matchMedia("(prefers-reduced-motion: reduce)");
  const prints = [...document.querySelectorAll("[data-print]")];
  const keys = document.querySelector("#keys");
  const reset = document.querySelector("#reset");
  const status = document.querySelector('[role="status"]');
  const film = document.querySelector("video");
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
  const sequence = ["poster", "glass", "book", "icons", "room"];
  let current = null;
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

  async function develop(print, origin = print ?? current) {
    if (!origin) return;
    const token = ++revision;
    const previous = current;
    if (print) showKeys();
    else {
      clearTimeout(feedback);
      releaseKeys();
    }
    // Load the second face only when its print is requested, before taking
    // either snapshot. A newer interaction always takes precedence.
    if (print?.dataset.print === "book") {
      await document.fonts.load('600 64px "Bodoni Moda"').catch(() => {});
      if (token !== revision) return;
    }
    const box = origin.getBoundingClientRect();
    const x = Math.max(0, Math.min(innerWidth, box.left + box.width / 2));
    const y = Math.max(0, Math.min(innerHeight, box.top + box.height / 2));
    const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
    root.style.setProperty("--x", x + "px");
    root.style.setProperty("--y", y + "px");
    root.style.setProperty("--radius", Math.ceil(radius) + "px");
    root.toggleAttribute("data-return", !print);
    function apply() {
      if (token !== revision) return;
      current = print;
      if (print) root.dataset.look = print.dataset.print;
      else delete root.dataset.look;
      if (print && previous && previous !== print) root.dataset.binding = previous.dataset.print;
      else delete root.dataset.binding;
      if (!print && document.activeElement === reset) keys.focus({ preventScroll: true });
      reset.hidden = !print;
      for (const item of prints) item.setAttribute("aria-pressed", String(item === print));
      status.textContent = print ? "Demo styled from " + print.querySelector("img").alt : "Demo reset.";
      document.querySelector('meta[name="theme-color"]').content = getComputedStyle(root).getPropertyValue("--paper").trim();
    }
    if (still.matches || !document.startViewTransition) apply();
    else document.startViewTransition(apply);
  }

  for (const print of prints) {
    print.disabled = false;
    print.setAttribute("aria-label", "Copy " + print.querySelector("img").alt);
    print.setAttribute("aria-pressed", "false");
    print.insertAdjacentHTML("beforeend", '<svg aria-hidden="true"><use href="#copy"/></svg>');
    print.addEventListener("click", () => develop(print === current ? null : print));
  }
  function next() {
    const name = sequence[(sequence.indexOf(current?.dataset.print) + 1) % sequence.length];
    return prints.find(print => print.dataset.print === name);
  }
  keys.addEventListener("click", () => develop(next()));
  reset.addEventListener("click", () => develop(null));

  function demo() {
    const target = document.querySelector("[data-print]:hover") ?? document.querySelector("[data-print]:focus-visible");
    const example = document.querySelector('[data-tasteref="demo"]:hover');
    if (example) develop(prints[0], example);
    else develop(target ?? next());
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
  document.addEventListener("tasteref:shortcut", demo);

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

  // One short entrance for each illustration. The still is the complete
  // composition, also when the browser refuses autoplay.
  if ("IntersectionObserver" in window && !still.matches) {
    const enter = new IntersectionObserver(entries => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting) continue;
        target.classList.remove("waiting");
        if (target.contains(film) && !still.matches && !navigator.connection?.saveData) film.play().catch(() => {});
        enter.unobserve(target);
      }
    }, { threshold: .22 });
    for (const figure of document.querySelectorAll("figure")) {
      figure.classList.add("waiting");
      enter.observe(figure);
    }
    still.addEventListener("change", () => { if (still.matches) film.pause(); });
  }
})();
