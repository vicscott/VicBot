import { applyStaticI18n, getLang, isDevMode, setDevMode, setLang, type Lang } from "./i18n";

type Theme = "auto" | "light" | "dark";

interface Appearance {
  theme: Theme;
}

export interface AppearanceElements {
  appearanceBtn: HTMLButtonElement;
  appearance: HTMLDialogElement;
  appearanceMsg: HTMLElement;
  appearanceReset: HTMLButtonElement;
  appearanceClose: HTMLButtonElement;
}

const APPEARANCE_KEY = "vicbot.appearance";

function loadAppearance(): Appearance {
  try {
    const parsed = JSON.parse(localStorage.getItem(APPEARANCE_KEY) ?? "null") as Partial<Appearance> | null;
    return { theme: parsed?.theme === "light" || parsed?.theme === "dark" ? parsed.theme : "auto" };
  } catch {
    return { theme: "auto" };
  }
}

export function initAppearance(els: AppearanceElements): void {
  let appearance = loadAppearance();

  function applyAppearance(): void {
    if (appearance.theme === "auto") delete document.documentElement.dataset.theme;
    else document.documentElement.dataset.theme = appearance.theme;
  }

  function persistAppearance(): boolean {
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
      return true;
    } catch {
      return false;
    }
  }

  function syncAppearance(): void {
    const langSeg = document.getElementById("lang-seg");
    for (const button of langSeg?.querySelectorAll<HTMLButtonElement>("button[data-lang]") ?? []) {
      const selected = button.dataset.lang === getLang();
      button.classList.toggle("on", selected);
      button.setAttribute("aria-checked", String(selected));
    }
    const modeSeg = document.getElementById("mode-seg");
    for (const button of modeSeg?.querySelectorAll<HTMLButtonElement>("button[data-mode]") ?? []) {
      const selected = (button.dataset.mode === "dev") === isDevMode();
      button.classList.toggle("on", selected);
      button.setAttribute("aria-checked", String(selected));
    }
    const themeSeg = document.getElementById("theme-seg");
    for (const button of themeSeg?.querySelectorAll<HTMLButtonElement>("button[data-theme]") ?? []) {
      const selected = (button.dataset.theme || "auto") === appearance.theme;
      button.classList.toggle("on", selected);
      button.setAttribute("aria-checked", String(selected));
    }
  }

  els.appearanceBtn.onclick = () => {
    els.appearanceMsg.textContent = "";
    syncAppearance();
    els.appearance.showModal();
  };
  els.appearanceClose.onclick = () => els.appearance.close();
  document.getElementById("lang-seg")?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-lang]");
    if (!button) return;
    setLang(button.dataset.lang === "en" ? ("en" as Lang) : ("zh" as Lang));
    applyStaticI18n();
    syncAppearance();
  });
  document.getElementById("mode-seg")?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-mode]");
    if (!button) return;
    setDevMode(button.dataset.mode === "dev");
    applyStaticI18n();
    syncAppearance();
  });
  document.getElementById("theme-seg")?.addEventListener("click", (event) => {
    const button = (event.target as HTMLElement).closest<HTMLButtonElement>("button[data-theme]");
    if (!button) return;
    appearance = { theme: (button.dataset.theme || "auto") as Theme };
    applyAppearance();
    syncAppearance();
    els.appearanceMsg.textContent = persistAppearance() ? "" : "This browser could not save the choice; it applies to this tab only.";
  });
  els.appearanceReset.onclick = () => {
    appearance = { theme: "auto" };
    applyAppearance();
    syncAppearance();
    els.appearanceMsg.textContent = persistAppearance() ? "Appearance reset." : "Appearance reset for this tab only.";
  };
  applyAppearance();
}
