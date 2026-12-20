// The complete history and permanent links work without scripts.
const filters = document.querySelector(".update-filters");
const buttons = filters.querySelectorAll("button");
const releases = document.querySelectorAll(".release");
const statusLine = document.querySelector(".update-count");

function showUpdates(platform) {
  let count = 0;
  for (const button of buttons) {
    button.setAttribute("aria-pressed", String(button.dataset.filter === platform));
  }
  for (const release of releases) {
    const before = count;
    for (const note of release.querySelectorAll("article")) {
      note.hidden = platform !== "all" && !note.dataset.platform.split(" ").includes(platform);
      if (!note.hidden) count++;
    }
    release.hidden = before === count;
  }
  statusLine.textContent = count === 1 ? "1 update" : `${count} updates`;
}

for (const button of buttons) {
  button.addEventListener("click", () => {
    showUpdates(button.dataset.filter);
    const current = document.querySelector('article a[aria-current="location"]');
    if (current?.closest("article").hidden) {
      current.removeAttribute("aria-current");
      history.replaceState(null, "", location.pathname + location.search);
    }
  });
}

// Following a link to a different platform on this page must reveal the note.
function showLinkedNote() {
  document.querySelector('article a[aria-current="location"]')?.removeAttribute("aria-current");
  const note = document.getElementById(location.hash.slice(1))?.closest("article");
  if (note?.hidden) {
    showUpdates("all");
    note.scrollIntoView();
  }
  note?.querySelector("h3 a").setAttribute("aria-current", "location");
}
window.addEventListener("hashchange", showLinkedNote);
showLinkedNote();
filters.hidden = false;
