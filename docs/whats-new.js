// The complete history and permanent links work without scripts.
const filters = document.querySelector(".update-filters");
const buttons = filters.querySelectorAll("button");
const releases = document.querySelectorAll(".release");
const statusLine = document.querySelector(".update-count");
const platforms = new Set(Array.from(buttons, (button) => button.dataset.filter));

function belongsTo(note, platform) {
  return platform === "all" || note.dataset.platform.split(" ").includes(platform);
}

function showUpdates(platform) {
  let count = 0;
  for (const button of buttons) {
    button.setAttribute("aria-pressed", String(button.dataset.filter === platform));
  }
  for (const release of releases) {
    const before = count;
    for (const note of release.querySelectorAll("article")) {
      note.hidden = !belongsTo(note, platform);
      if (!note.hidden) count++;
    }
    release.hidden = before === count;
  }
  statusLine.textContent = count === 1 ? "1 update" : `${count} updates`;
}

function linkedNote() {
  // Browsers decode fragments before looking up the target element.
  let id;
  try {
    id = decodeURIComponent(location.hash.slice(1));
  } catch {
    return null;
  }
  return document.getElementById(id)?.closest("article");
}

// A shared article always wins over a filter that would hide it.
function restoreView() {
  const url = new URL(location.href);
  const platform = url.searchParams.get("platform");
  const note = linkedNote();
  const reveal = note?.hidden;
  if (platforms.has(platform) && (!note || belongsTo(note, platform))) {
    showUpdates(platform);
  } else {
    showUpdates("all");
    if (url.searchParams.has("platform")) {
      url.searchParams.delete("platform");
      history.replaceState(null, "", url);
    }
  }
  document.querySelector('article a[aria-current="location"]')?.removeAttribute("aria-current");
  note?.querySelector("h3 a").setAttribute("aria-current", "location");
  if (reveal) note.scrollIntoView();
}

for (const button of buttons) {
  button.addEventListener("click", () => {
    const platform = button.dataset.filter;
    const url = new URL(location.href);
    if (platform === "all") url.searchParams.delete("platform");
    else url.searchParams.set("platform", platform);
    const note = linkedNote();
    if (note && !belongsTo(note, platform)) url.hash = "";
    if (url.href !== location.href) {
      history.pushState(null, "", url);
      restoreView();
    }
  });
}

window.addEventListener("popstate", restoreView);
window.addEventListener("hashchange", restoreView);
filters.hidden = false;
restoreView();
