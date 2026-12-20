const tabButtons = Array.from(document.querySelectorAll("[data-tab]"));
const tabPanels = Array.from(document.querySelectorAll("[data-panel]"));
const copyButtons = Array.from(document.querySelectorAll("[data-copy-target]"));
const revealNodes = Array.from(document.querySelectorAll("[data-reveal]"));

function setActiveTab(name) {
  tabButtons.forEach((button) => {
    const isActive = button.dataset.tab === name;
    button.classList.toggle("is-active", isActive);
    button.setAttribute("aria-selected", String(isActive));
    button.tabIndex = isActive ? 0 : -1;
  });

  tabPanels.forEach((panel) => {
    const isActive = panel.dataset.panel === name;
    panel.classList.toggle("is-active", isActive);
    panel.hidden = !isActive;
  });
}

const selectedTab = tabButtons.find((button) => button.getAttribute("aria-selected") === "true");
if (selectedTab) setActiveTab(selectedTab.dataset.tab);

tabButtons.forEach((button, index) => {
  button.addEventListener("click", () => setActiveTab(button.dataset.tab));
  button.addEventListener("keydown", (event) => {
    if (event.altKey || event.ctrlKey || event.metaKey) return;
    const count = tabButtons.length;
    const next = {
      ArrowLeft: (index + count - 1) % count,
      ArrowRight: (index + 1) % count,
      Home: 0,
      End: count - 1,
    }[event.key];
    if (!Number.isInteger(next)) return;
    event.preventDefault();
    const tab = tabButtons[next];
    setActiveTab(tab.dataset.tab);
    tab.focus();
  });
});

copyButtons.forEach((button) => {
  const originalLabel = button.textContent;
  const accessibleName = button.getAttribute("aria-label");
  let resetTimer;
  button.addEventListener("click", async () => {
    const target = document.getElementById(button.dataset.copyTarget);

    if (!target) {
      return;
    }

    clearTimeout(resetTimer);
    try {
      await navigator.clipboard.writeText(target.textContent.trim());
      button.textContent = "Copied";
      button.classList.add("is-copied");
    } catch {
      const selection = window.getSelection();
      selection?.selectAllChildren(target);
      button.classList.remove("is-copied");
      button.textContent = "Select manually";
    }
    button.setAttribute("aria-label", button.textContent);
    resetTimer = window.setTimeout(() => {
      button.textContent = originalLabel;
      if (accessibleName) button.setAttribute("aria-label", accessibleName);
      else button.removeAttribute("aria-label");
      button.classList.remove("is-copied");
    }, 1800);
  });
});

if ("IntersectionObserver" in window) {
  const observer = new IntersectionObserver(
    (entries) => {
      entries.forEach((entry) => {
        if (entry.isIntersecting) {
          entry.target.classList.add("is-visible");
          observer.unobserve(entry.target);
        }
      });
    },
    {
      threshold: 0.18,
      rootMargin: "0px 0px -40px 0px",
    }
  );

  revealNodes.forEach((node) => observer.observe(node));
} else {
  revealNodes.forEach((node) => node.classList.add("is-visible"));
}

const yearNode = document.getElementById("footer-year");

if (yearNode) {
  yearNode.textContent = new Date().getFullYear();
}
