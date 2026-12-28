import { DEFAULT_SETTINGS, type Settings } from "./shared";

const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;

async function load() {
    const stored = await chrome.storage.local.get(["settings", "password", "syncState"]);
    const settings: Settings = { ...DEFAULT_SETTINGS, ...(stored.settings ?? {}) };
    $<HTMLInputElement>("enabled").checked = settings.enabled;
    $<HTMLSelectElement>("translation").value = settings.translation;
    $<HTMLInputElement>("pinyin").checked = settings.pinyin;
    $<HTMLInputElement>("autoPause").checked = settings.autoPause;
    $<HTMLInputElement>("password").placeholder = stored.password ? "•••••••• (gespeichert)" : "das Passwort aus dem AIbot";
    showState(stored.syncState);
}

function showState(state: unknown) {
    const text = String(state ?? "");
    $("state").textContent = !text ? "" : text.startsWith("ok")
        ? `✓ Abgeglichen um ${new Date(Number(text.slice(3))).toLocaleTimeString()}`
        : text === "wrong password" ? "✗ Falsches Passwort" : `Abgleich: ${text}`;
}

async function saveSettings() {
    const settings: Settings = {
        enabled: $<HTMLInputElement>("enabled").checked,
        translation: $<HTMLSelectElement>("translation").value as Settings["translation"],
        pinyin: $<HTMLInputElement>("pinyin").checked,
        autoPause: $<HTMLInputElement>("autoPause").checked,
    };
    await chrome.storage.local.set({ settings });
}

for (const id of ["enabled", "translation", "pinyin", "autoPause"]) $(id).addEventListener("change", () => void saveSettings());
$("save").addEventListener("click", async () => {
    const input = $<HTMLInputElement>("password");
    if (!input.value) return;
    $("state").textContent = "Prüfe …";
    await chrome.storage.local.set({ password: input.value, syncState: "" });
    input.value = "";
    const answer = await chrome.runtime.sendMessage({ type: "sync" }) as { ok?: boolean; error?: string };
    if (!answer?.ok && answer?.error === "wrong password") await chrome.storage.local.remove("password");
    void load();
});
chrome.storage.onChanged.addListener((changes) => { if (changes.syncState) showState(changes.syncState.newValue); });
void load();
