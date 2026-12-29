(() => {
  const KEY = "theme_mode";

  function applyTheme(mode) {
    const isDark = mode === "dark";
    document.documentElement.setAttribute("data-theme", isDark ? "dark" : "light");
    const btn = document.getElementById("themeToggleBtn");
    if (btn) {
      btn.setAttribute("aria-pressed", String(isDark));
      btn.setAttribute("aria-label", isDark ? "Switch to light mode" : "Switch to dark mode");
      btn.innerHTML = isDark
        ? '<span aria-hidden="true">☀️</span><span>Light</span>'
        : '<span aria-hidden="true">🌙</span><span>Dark</span>';
    }
  }

  let initial = "light";
  try {
    const saved = localStorage.getItem(KEY);
    if (saved === "dark" || saved === "light") {
      initial = saved;
    }
  } catch {
    // Ignore storage errors
  }
  applyTheme(initial);

  document.addEventListener("DOMContentLoaded", () => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.id = "themeToggleBtn";
    btn.className = "theme-toggle";
    btn.addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      try {
        localStorage.setItem(KEY, next);
      } catch {
        // Ignore storage errors
      }
      applyTheme(next);
    });
    document.body.appendChild(btn);
    applyTheme(document.documentElement.getAttribute("data-theme") || "light");
  });
})();
