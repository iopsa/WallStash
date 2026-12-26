(function () {
  var stored = null;
  try {
    stored = window.localStorage.getItem("wallstash-theme");
  } catch (e) {
    stored = null;
  }
  var theme =
    stored === "light" || stored === "dark"
      ? stored
      : window.matchMedia("(prefers-color-scheme: dark)").matches
        ? "dark"
        : "light";
  document.documentElement.setAttribute("data-theme", theme);
  var icon = document.getElementById("favicon");
  if (icon) {
    icon.setAttribute(
      "href",
      theme === "dark" ? "/favicon-dark.svg" : "/favicon.svg",
    );
  }
})();
