// Runs before the first paint (a classic script in <head>): pins the theme the user chose on this
// page, so a dark page never flashes light. "system" (or nothing saved) leaves it to the system.
(function () {
  try {
    var saved = localStorage.getItem("pleed.theme");
    if (saved === "light" || saved === "dark") document.documentElement.setAttribute("data-theme", saved);
  } catch (e) {
    // storage blocked: follow the system
  }
})();
