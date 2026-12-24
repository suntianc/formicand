(function () {
  "use strict";
  const $ = (s) => document.querySelector(s),
    all = (s) => Array.from(document.querySelectorAll(s));
  const icon = (name) => '<svg aria-hidden="true"><use href="#i-' + name + '"/></svg>';
  all("[data-icon]").forEach((el) => (el.outerHTML = icon(el.dataset.icon)));
  const bar = $("header"),
    menu = $(".menu"),
    stage = $(".surface"),
    holder = $(".model"),
    gl = $("#scene"),
    story = $("#story"),
    backup = $(".backup"),
    panel = all(".panel"),
    tracks = all(".tracks a"),
    motion = $("#motion");
  const clamp = (x, a = 0, b = 1) => Math.min(Math.max(x, a), b),
    smooth = (x) => ((x = clamp(x)), x * x * (3 - 2 * x));
  const reduce = matchMedia("(prefers-reduced-motion: reduce)"),
    short = matchMedia("(max-height:550px)");
  const shots = all(".preview img"),
    tabs = all(".switch button"),
    lightbox = $("dialog"),
    movie = $("video"),
    fullshot = $(".fullshot");
  // When WebGL is unavailable, each chapter uses a render of its own geometry.
  const fallback = [
    "./assets/motion/overview.webp",
    "./assets/motion/team.webp",
    "./assets/motion/queen.webp"
  ];
  let index = 0,
    progress = 0,
    shot = 0,
    userPaused = reduce.matches,
    raf = 0,
    model,
    t = 1.85,
    last = 0,
    lastAction = 0;
  let dx = 0,
    dy = 0,
    rotX = 0,
    rotY = 0,
    azimuth = 0,
    tilt = 0,
    gesture = null,
    aim = 0,
    proc = 0,
    twist = 0,
    heat = 0,
    onscreen = true;
  let loaded = false,
    dirty = true,
    dimensions = null,
    sceneOffset = 0,
    stillMode = false;
  const setMenu = (v) => {
    bar.classList.toggle("open", v);
    menu.setAttribute("aria-expanded", v);
    menu.setAttribute("aria-label", v ? "关闭菜单" : "展开菜单");
    menu.innerHTML = icon(v ? "close" : "menu");
  };
  menu.onclick = () => setMenu(!bar.classList.contains("open"));
  document.addEventListener("click", (e) => {
    if (!e.composedPath().includes(menu) && bar.classList.contains("open")) setMenu(false);
  });
  function go(href, push = true) {
    const dest = $(href);
    if (!dest) return;
    setMenu(false);
    if (push && location.hash !== href) {
      try {
        history.pushState(null, "", href);
      } catch {}
    }
    dest.scrollIntoView({ behavior: reduce.matches || userPaused ? "instant" : "smooth", block: "start" });
  }
  all('a[href^="#"]').forEach((el) =>
    el.addEventListener("click", (e) => {
      e.preventDefault();
      go(el.hash);
    })
  );
  $(".explore").onclick = () => go(["#team", "#queen", "#workspace"][index]);
  const roles = [
    ["协调开发与交付", "明确流式导出和取消清理的验收条件，按需分工，核对结果后交付。"],
    ["开发与自查", "在独立的 Git 工作树里改写导出逻辑，补上取消任务时清理临时文件的测试。"],
    ["独立审查", "核对代码差异，实际取消一次导出，检查文件和句柄是否清理干净。发现遗漏就退回返修。"]
  ];
  function highlight(els, i) {
    els.forEach((el, j) => el.setAttribute("aria-pressed", i === j));
  }
  const roleButtons = all(".roles button");
  roleButtons.forEach(
    (el, i) =>
      (el.onclick = () => {
        highlight(roleButtons, i);
        $(".task strong").textContent = roles[i][0];
        $(".task p").textContent = roles[i][1];
        if (!userPaused)
          $(".task").animate(
            [
              { opacity: 0.12, transform: "translateY(6px)" },
              { opacity: 1, transform: "none" }
            ],
            { duration: 340, easing: "ease-out" }
          );
        aim = (i * 2 * Math.PI) / 3;
        heat = 0.19;
        wake();
      })
  );
  const budget = $("#nights");
  budget.oninput = () => {
    let n = +budget.value;
    $("#amount").textContent = "¥" + (360 + 420 * n).toLocaleString("en-US");
    $("#days").textContent = n + " 晚";
    budget.style.setProperty("--pct", ((n - 1) / 6) * 100 + "%");
    budget.setAttribute("aria-valuetext", n + " 晚");
    heat = 0.085;
    sceneOffset = (n - 3) * 0.17;
    wake();
  };
  function activate(i, force = false) {
    if (!force && index === i) return;
    index = i;
    panel.forEach((el, n) => {
      el.classList.toggle("past", n < i);
      el.classList.toggle("is-active", n === i);
      el.inert = !short.matches && n !== i;
      tracks[n].classList.toggle("on", n === i);
      if (n === i) tracks[n].setAttribute("aria-current", "step");
      else tracks[n].removeAttribute("aria-current");
    });
    $("#idx").textContent = "0" + (i + 1);
    $("#railLabel").textContent = ["向下探索", "认识 Queen", "查看工作空间"][i];
    if (stillMode) backup.src = fallback[i];
    rotX = rotY = 0;
    dirty = true;
  }
  const gallery = $(".window");
  function handleScroll() {
    let top = scrollY,
      storyH = story.offsetHeight / 3;
    onscreen = top < storyH * (short.matches ? 1.08 : 3.05);
    bar.classList.toggle("slim", top > 25);
    let raw = clamp(top / storyH, 0, 2),
      k = raw >= 1 ? 1 : 0;
    progress = k + smooth((raw - k - 0.12) / 0.76);
    activate(Math.round(raw));
    stage.style.setProperty("--warmth", clamp(progress - 1).toFixed(3));
    let rect = gallery.getBoundingClientRect();
    if (!userPaused && innerWidth > 760 && rect.top < innerHeight * 1.3 && rect.bottom > 0) {
      let reveal = smooth((rect.top - innerHeight * 0.24) / (innerHeight * 0.73));
      $(".preview").style.transform = "rotateX(" + reveal * 7 + "deg) scale(" + (1 - reveal * 0.057) + ")";
    } else $(".preview").style.transform = "";
    wake();
  }
  function viewStatic() {
    stillMode = true;
    stage.dataset.fallback = "true";
    backup.src = fallback[index];
    backup.hidden = false;
    gl.hidden = true;
    gl.tabIndex = -1;
    model = null;
    cancelAnimationFrame(raf);
    raf = 0;
  }
  function resize() {
    if (model) {
      let r = holder.getBoundingClientRect(),
        w = Math.max(1, Math.round(r.width)),
        h = Math.max(1, Math.round(r.height));
      const dpr = Math.min(2.1, Math.max(1.3, window.devicePixelRatio), Math.sqrt(2300000 / (w * h)));
      const next = [w, h, dpr].join("/");
      if (next !== dimensions) {
        dimensions = next;
        model.resize(w, h, dpr);
      }
    }
    activate(index, true);
    handleScroll();
  }
  // Render at full speed during interaction, idle at 30 fps and stop outside the story.
  function wake() {
    dirty = true;
    if (!raf && model && onscreen && !document.hidden && !lightbox.open) raf = requestAnimationFrame(render);
  }
  function render(now) {
    raf = 0;
    if (!model || !onscreen || document.hidden || lightbox.open) return;
    const elapsed = last ? now - last : 16;
    const active = gesture || now - lastAction < 750 || Math.abs(progress - proc) > 0.003;
    if (!dirty && !active && elapsed < 30) {
      raf = requestAnimationFrame(render);
      return;
    }
    let dt = clamp(elapsed * 0.001, 0.001, 0.05);
    last = now;
    if (!userPaused) t += dt;
    const al = 1 - Math.exp(-8 * dt);
    let targetX = rotX + (userPaused ? 0 : dx),
      targetY = rotY + (userPaused ? 0 : dy);
    let bank = aim * (1 - Math.abs(progress - 1)) + clamp(progress - 1) * sceneOffset;
    if (userPaused) {
      proc = index;
      twist = bank;
      azimuth = targetX;
      tilt = targetY;
      heat = 0;
    } else {
      proc += (progress - proc) * (1 - Math.exp(-12 * dt));
      twist += (bank - twist) * al;
      azimuth += (targetX - azimuth) * (gesture ? 0.32 : al);
      tilt += (targetY - tilt) * (gesture ? 0.32 : al);
      heat *= Math.exp(-7 * dt);
    }
    try {
      model.tick(t, proc, azimuth, tilt, 1, twist, heat);
    } catch (e) {
      console.warn("装置切换为静态图像", e);
      viewStatic();
      return;
    }
    if (!loaded) {
      backup.hidden = true;
      loaded = true;
    }
    dirty = false;
    if (!userPaused) raf = requestAnimationFrame(render);
  }
  function motionUI() {
    motion.innerHTML = icon(userPaused ? "play" : "pause");
    motion.title = userPaused ? "播放动画" : "暂停动画";
    motion.setAttribute("aria-label", motion.title);
    document.documentElement.classList.toggle("paused", userPaused);
  }
  motion.onclick = () => {
    userPaused = !userPaused;
    motionUI();
    handleScroll();
  };
  reduce.addEventListener("change", (e) => {
    userPaused = e.matches;
    motionUI();
    handleScroll();
  });
  gl.addEventListener("pointerdown", (e) => {
    if (e.button !== 0) return;
    gesture = { id: e.pointerId, x: e.clientX, y: e.clientY, a: rotX, b: rotY };
    gl.setPointerCapture(e.pointerId);
    wake();
  });
  window.addEventListener(
    "pointermove",
    (e) => {
      if (!onscreen || lightbox.open) return;
      if (gesture && gesture.id === e.pointerId) {
        rotX = gesture.a + (e.clientX - gesture.x) * 0.007;
        rotY = clamp(gesture.b + (e.clientY - gesture.y) * 0.005, -1.3, 1.3);
        lastAction = performance.now();
        wake();
      } else if (e.pointerType === "mouse" && !userPaused) {
        dx = (e.clientX / innerWidth - 0.5) * 0.34;
        dy = (e.clientY / innerHeight - 0.5) * 0.26;
        lastAction = performance.now();
        wake();
      }
    },
    { passive: true }
  );
  gl.onlostpointercapture = () => {
    gesture = null;
  };
  gl.ondblclick = () => {
    rotX = 0;
    rotY = 0;
    wake();
  };
  gl.onkeydown = (e) => {
    if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
      rotX += e.key === "ArrowLeft" ? -0.26 : 0.26;
      e.preventDefault();
      wake();
    } else if (e.key === "Home") {
      rotX = rotY = 0;
      e.preventDefault();
      wake();
    }
  };
  document.addEventListener("visibilitychange", () => {
    last = 0;
    wake();
  });
  window.addEventListener("resize", resize);
  window.addEventListener("scroll", handleScroll, { passive: true });
  gl.addEventListener("webglcontextlost", viewStatic);
  try {
    if (gl.getContext("webgl2", { antialias: true, alpha: true, powerPreference: "low-power" }))
      model = makeWorld(gl);
    else viewStatic();
  } catch (e) {
    console.info("使用静态预览", e);
    viewStatic();
  }
  motionUI();
  resize();
  if (!userPaused && !reduce.matches && scrollY < 10)
    all(".first>*").forEach((item, i) =>
      item.animate(
        [
          { opacity: 0, transform: "translateY(18px)" },
          { opacity: 1, transform: "none" }
        ],
        { duration: 800, delay: 45 + i * 70, fill: "backwards", easing: "cubic-bezier(.23,.83,.38,1)" }
      )
    );
  const captions = [
    "在同一个窗口对话、核对交付进度，查看每一处代码改动。",
    "一眼看清各个项目的进度、正在运行的任务和等待你回复的问题。",
    "拖动 Queen 回答里的滑块，看看搜索延迟超出预警阈值多少。"
  ];
  function choose(n) {
    shot = (n + 3) % 3;
    highlight(tabs, shot);
    shots.forEach((img, i) => (img.hidden = i !== shot));
    $("#caption").textContent = captions[shot];
    if (!userPaused)
      shots[shot].animate(
        [
          { opacity: 0.35, transform: "scale(1.012)" },
          { opacity: 1, transform: "none" }
        ],
        { duration: 440, easing: "ease-out" }
      );
    if (lightbox.open && !fullshot.hidden) {
      $(".fullshot img").src = shots[shot].src;
      $(".fullshot img").alt = shots[shot].alt;
      fullshot.classList.remove("zoom");
    }
  }
  tabs.forEach((b, i) => (b.onclick = () => choose(i)));
  all(".stepper button").forEach((b, i) => (b.onclick = () => choose(shot + (i ? 1 : -1))));
  function modal(film) {
    if (!film) {
      $(".fullshot img").src = shots[shot].src;
      $(".fullshot img").alt = shots[shot].alt;
      fullshot.classList.remove("zoom");
    }
    fullshot.hidden = film;
    movie.hidden = !film;
    lightbox.showModal();
    document.body.style.overflow = "hidden";
    if (film) {
      if (!movie.hasAttribute("src")) movie.src = movie.dataset.src;
      movie.currentTime = 0;
      movie.play().catch(() => movie.focus());
    }
  }
  $("#watch").onclick = () => modal(true);
  $(".preview").onclick = () => modal(false);
  $(".dismiss").onclick = () => lightbox.close();
  lightbox.onclick = (e) => {
    if (e.target === lightbox) lightbox.close();
  };
  lightbox.addEventListener("close", () => {
    movie.pause();
    document.body.style.overflow = "";
    resize();
  });
  function zoomIn() {
    fullshot.classList.toggle("zoom");
    fullshot.scrollTop = 0;
    fullshot.scrollLeft = 0;
  }
  $(".fullshot img").onclick = zoomIn;
  $(".fullshot button").onclick = zoomIn;
  document.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && bar.classList.contains("open")) {
      setMenu(false);
      menu.focus();
    }
    if (lightbox.open && !fullshot.hidden && ["ArrowLeft", "ArrowRight"].includes(e.key)) {
      e.preventDefault();
      choose(shot + (e.key === "ArrowLeft" ? -1 : 1));
    }
  });
  // Preserve section links from the previous homepage.
  const sections = new Map([
    ["#top", "#home"],
    ["#workspaces", "#workspace"],
    ["#delivery", "#team"],
    ["#runtime", "#team"],
    ["#quickstart", "#get"]
  ]);
  function restoreSection() {
    const id = sections.get(location.hash) || location.hash;
    if (["#team", "#queen", "#workspace", "#providers", "#get", "#home"].includes(id)) $(id).scrollIntoView();
  }
  window.addEventListener("hashchange", restoreSection);
  window.addEventListener("load", () => {
    restoreSection();
    resize();
  });
})();
