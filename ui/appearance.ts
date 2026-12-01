type Backdrop = "aurora" | "nebula" | "tide" | "graphite" | "plain" | "custom";

interface Appearance {
  backdrop: Backdrop;
  dim: number;
  blur: number;
  image: string | null;
}

export interface AppearanceElements {
  appearanceBtn: HTMLButtonElement;
  appearance: HTMLDialogElement;
  appearancePresets: HTMLElement;
  appearanceFile: HTMLInputElement;
  appearanceRemove: HTMLButtonElement;
  appearanceImageNote: HTMLElement;
  appearanceDim: HTMLInputElement;
  appearanceDimOut: HTMLOutputElement;
  appearanceBlur: HTMLInputElement;
  appearanceBlurOut: HTMLOutputElement;
  appearanceMsg: HTMLElement;
  appearanceReset: HTMLButtonElement;
  appearanceClose: HTMLButtonElement;
}

type MakeElement = <K extends keyof HTMLElementTagNameMap>(tag: K, cls?: string, text?: string) => HTMLElementTagNameMap[K];

const APPEARANCE_KEY = "vicbot.appearance";
const MAX_IMAGE_EDGE = 2200;
const MAX_IMAGE_FILE = 15_000_000;
const MAX_IMAGE_DATA = 3_800_000;
const BACKDROPS: { id: Exclude<Backdrop, "custom">; name: string; hint: string }[] = [
  { id: "aurora", name: "Aurora", hint: "Soft lime and teal light" },
  { id: "nebula", name: "Nebula", hint: "Violet and rose haze" },
  { id: "tide", name: "Tide", hint: "A cool sea-glass current" },
  { id: "graphite", name: "Graphite", hint: "A quiet technical grid" },
  { id: "plain", name: "Plain", hint: "Just the interface" },
];

function appearanceNumber(value: unknown, lo: number, hi: number, fallback: number): number {
  const n = Number(value);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, Math.round(n))) : fallback;
}

function loadAppearance(): Appearance {
  const fallback: Appearance = { backdrop: "aurora", dim: 55, blur: 0, image: null };
  try {
    const raw = localStorage.getItem(APPEARANCE_KEY);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw) as Partial<Appearance> | null;
    if (!parsed || typeof parsed !== "object") return fallback;
    const prefix = "data:image/";
    let image: string | null = null;
    if (typeof parsed.image === "string" && parsed.image.length <= MAX_IMAGE_DATA && parsed.image.startsWith(prefix)) {
      const comma = parsed.image.indexOf(",");
      const head = comma > 0 ? parsed.image.slice(0, comma) : "";
      const body = comma > 0 ? parsed.image.slice(comma + 1) : "";
      if (/^data:image\/(?:png|jpeg|webp|gif|avif);base64$/i.test(head) && body && /^[a-z0-9+/=]+$/i.test(body)) image = parsed.image;
    }
    const id = parsed.backdrop;
    const backdrop: Backdrop = id === "custom" && image ? "custom" : BACKDROPS.some((b) => b.id === id) ? (id as Backdrop) : "aurora";
    return { backdrop, dim: appearanceNumber(parsed.dim, 0, 90, 55), blur: appearanceNumber(parsed.blur, 0, 24, 0), image };
  } catch {
    return fallback;
  }
}

async function readBackdropImage(file: File): Promise<string> {
  if (!/^image\/(?:png|jpeg|webp|gif|avif)$/i.test(file.type)) throw new Error("Choose a PNG, JPEG, WebP, GIF or AVIF image.");
  if (file.size > MAX_IMAGE_FILE) throw new Error("That image is larger than 15 MB. Choose a smaller one.");
  const bitmap = await createImageBitmap(file);
  try {
    const scale = Math.min(1, MAX_IMAGE_EDGE / Math.max(bitmap.width, bitmap.height));
    const width = Math.max(1, Math.round(bitmap.width * scale));
    const height = Math.max(1, Math.round(bitmap.height * scale));
    const canvas = document.createElement("canvas");
    canvas.width = width;
    canvas.height = height;
    const ctx = canvas.getContext("2d");
    if (!ctx) throw new Error("This browser cannot prepare images.");
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = "high";
    ctx.drawImage(bitmap, 0, 0, width, height);
    for (const quality of [0.84, 0.72, 0.6, 0.5]) {
      const data = canvas.toDataURL("image/jpeg", quality);
      if (data.length <= MAX_IMAGE_DATA) return data;
    }
    throw new Error("That image is too detailed to store locally. Choose a smaller or simpler image.");
  } finally {
    bitmap.close();
  }
}

export function initAppearance(els: AppearanceElements, h: MakeElement): void {
  let appearance = loadAppearance();

  function applyAppearance(): void {
    const root = document.documentElement;
    root.dataset.backdrop = appearance.backdrop;
    root.style.setProperty("--backdrop-dim", String(appearance.dim / 100));
    root.style.setProperty("--backdrop-blur", `${appearance.blur}px`);
    root.style.setProperty("--custom-bg-image", appearance.image ? `url("${appearance.image}")` : "none");
  }

  function persistAppearance(): boolean {
    try {
      localStorage.setItem(APPEARANCE_KEY, JSON.stringify(appearance));
      return true;
    } catch {
      return false;
    }
  }

  function appearanceSwatch(id: Backdrop): HTMLElement {
    const sw = h("span", `backdrop-swatch swatch-${id}`);
    if (id === "custom" && appearance.image) sw.style.backgroundImage = `url("${appearance.image}")`;
    return sw;
  }

  function backdropOption(id: Backdrop, name: string, hint: string): HTMLElement {
    const selected = appearance.backdrop === id;
    const b = h("button", `backdrop-option${selected ? " on" : ""}`) as HTMLButtonElement;
    b.type = "button";
    b.setAttribute("role", "radio");
    b.setAttribute("aria-checked", String(selected));
    b.append(appearanceSwatch(id), h("span", "backdrop-name", name), h("span", "backdrop-hint", hint));
    b.onclick = () => chooseBackdrop(id);
    return b;
  }

  function syncAppearance(): void {
    const options = BACKDROPS.map((b) => backdropOption(b.id, b.name, b.hint));
    if (appearance.image) options.push(backdropOption("custom", "Your image", "Stored on this device"));
    els.appearancePresets.replaceChildren(...options);
    els.appearanceDim.value = String(appearance.dim);
    els.appearanceDimOut.textContent = `${appearance.dim}%`;
    els.appearanceBlur.value = String(appearance.blur);
    els.appearanceBlurOut.textContent = `${appearance.blur} px`;
    els.appearanceRemove.hidden = !appearance.image;
    els.appearanceImageNote.textContent = appearance.image
      ? "Your image is stored only in this browser."
      : "PNG, JPEG, WebP, GIF or AVIF. Resized to at most 2200 px on the long edge.";
  }

  function chooseBackdrop(id: Backdrop): void {
    appearance = { ...appearance, backdrop: id };
    applyAppearance();
    const saved = persistAppearance();
    syncAppearance();
    els.appearanceMsg.textContent = saved ? "" : "This browser could not save the choice; it applies to this tab only.";
  }

  function readAppearanceRanges(commit: boolean): void {
    appearance = {
      ...appearance,
      dim: appearanceNumber(els.appearanceDim.value, 0, 90, 55),
      blur: appearanceNumber(els.appearanceBlur.value, 0, 24, 0),
    };
    applyAppearance();
    els.appearanceDimOut.textContent = `${appearance.dim}%`;
    els.appearanceBlurOut.textContent = `${appearance.blur} px`;
    if (commit) els.appearanceMsg.textContent = persistAppearance() ? "" : "This browser could not save the choice; it applies to this tab only.";
  }

  els.appearanceBtn.onclick = () => {
    els.appearanceMsg.textContent = "";
    syncAppearance();
    els.appearance.showModal();
  };
  els.appearanceClose.onclick = () => els.appearance.close();
  els.appearanceDim.oninput = () => readAppearanceRanges(false);
  els.appearanceDim.onchange = () => readAppearanceRanges(true);
  els.appearanceBlur.oninput = () => readAppearanceRanges(false);
  els.appearanceBlur.onchange = () => readAppearanceRanges(true);
  els.appearanceRemove.onclick = () => {
    appearance = { ...appearance, image: null, backdrop: appearance.backdrop === "custom" ? "aurora" : appearance.backdrop };
    applyAppearance();
    persistAppearance();
    syncAppearance();
    els.appearanceMsg.textContent = "Custom image removed.";
  };
  els.appearanceReset.onclick = () => {
    if (appearance.image && !window.confirm("Reset the appearance and remove the custom image from this browser?")) return;
    appearance = { backdrop: "aurora", dim: 55, blur: 0, image: null };
    applyAppearance();
    persistAppearance();
    syncAppearance();
    els.appearanceMsg.textContent = "Appearance reset.";
  };
  els.appearanceFile.onchange = () => {
    const file = els.appearanceFile.files?.[0];
    if (!file) return;
    els.appearanceMsg.textContent = "Preparing image…";
    void readBackdropImage(file)
      .then((image) => {
        appearance = { ...appearance, backdrop: "custom", image };
        applyAppearance();
        const saved = persistAppearance();
        syncAppearance();
        els.appearanceMsg.textContent = saved ? "Background set. It is stored only in this browser." : "The image is applied for this tab, but browser storage is full; it will not survive a reload.";
      })
      .catch((err) => {
        els.appearanceMsg.textContent = (err as Error).message;
      })
      .finally(() => {
        els.appearanceFile.value = "";
      });
  };

  applyAppearance();
}
