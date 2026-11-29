import { useSyncExternalStore } from "react";
import translations from "./translations.json";

export type Theme = "system" | "light" | "dark";
export type Language = "en" | "zh-Hans" | "zh-Hant";
const dictionary: Record<string, string[]> = translations;
const themeKey = "ufoo.desktop.theme";
const languageKey = "ufoo.desktop.language";

export function detectLanguage(tags: readonly string[]): Language {
  for (const tag of tags) {
    try {
      const locale = new Intl.Locale(tag);
      if (locale.language === "en") return "en";
      if (locale.language === "zh") return locale.maximize().script === "Hant" ? "zh-Hant" : "zh-Hans";
    } catch { /* Try the next preferred locale. */ }
  }
  return "en";
}

function saved(key: string) {
  try { return localStorage.getItem(key); } catch { return null; }
}
function readPreferences() {
  const theme = saved(themeKey);
  const language = saved(languageKey);
  return {
    theme: theme === "dark" || theme === "light" ? theme : "system" as Theme,
    language: language === "en" || language === "zh-Hans" || language === "zh-Hant"
      ? language : detectLanguage(navigator.languages?.length ? navigator.languages : [navigator.language]),
  };
}
let preferences = readPreferences();
const system = window.matchMedia("(prefers-color-scheme: dark)");
const listeners = new Set<() => void>();

function apply() {
  const dark = preferences.theme === "system" ? system.matches : preferences.theme === "dark";
  document.documentElement.dataset.theme = dark ? "dark" : "light";
  document.documentElement.classList.toggle("dark", dark);
  document.documentElement.lang = preferences.language;
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", dark ? "#0c0c0e" : "#fafafa");
  listeners.forEach(notify => notify());
}

export function setAppearance(change: { theme: Theme } | { language: Language }) {
  preferences = { ...preferences, ...change };
  try {
    if ("theme" in change) localStorage.setItem(themeKey, change.theme);
    else localStorage.setItem(languageKey, change.language);
  } catch { /* Keep the selection for this window. */ }
  apply();
}
system.addEventListener("change", apply);
function reload() { preferences = readPreferences(); apply(); }
window.addEventListener("storage", event => {
  if (!event.key || event.key === themeKey || event.key === languageKey) reload();
});
window.addEventListener("languagechange", reload);
apply();

function subscribe(notify: () => void) {
  listeners.add(notify);
  return () => { listeners.delete(notify); };
}
export function useAppearance() {
  return useSyncExternalStore(subscribe, () => preferences);
}
export function t(english: string, name?: string): string {
  const lang = preferences.language;
  const text = lang === "en" ? english : dictionary[english]?.[lang === "zh-Hans" ? 0 : 1] ?? english;
  return name === undefined ? text : text.replace("{name}", () => name);
}
