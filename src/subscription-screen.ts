import { randomUUID } from "node:crypto";
import { BoxRenderable, createCliRenderer, TextRenderable } from "@opentui/core";
import { httpsUrl } from "./config.ts";
import { importSubscription, SubscriptionImportError } from "./subscriptions.ts";
import type { SubscriptionSource } from "./subscriptions.ts";

const maxUrlLength = 4096;

// Only the mask and derived status are passed to the renderer or terminal history.
export async function subscriptionScreen(taken: readonly string[], signal: AbortSignal, previous?: SubscriptionSource) {
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    backgroundColor: "#111827",
    exitOnCtrlC: false,
    useMouse: false,
    consoleMode: "disabled",
    openConsoleOnError: false,
    exitSignals: [],
  });

  const panel = new BoxRenderable(renderer, { width: "100%", maxWidth: 76, flexDirection: "column", padding: 1 });
  renderer.root.add(panel);
  const line = (content: string, fg: string) => {
    const text = new TextRenderable(renderer, { content, fg, wrapMode: "word" });
    panel.add(text);
    return text;
  };

  line("RoutePick  /  Add subscription", "#E0F2FE");
  line(" ", "#E0F2FE");
  line("Paste your HTTPS subscription link.", "#F1F5F9");
  const field = line("[ waiting for a link ]", "#7DD3FC");
  let hwidEnabled = previous?.hwid?.enabled ?? false;
  const hwids = new Map<string, string>();
  if (previous?.hwid) hwids.set(new URL(previous.url).origin, previous.hwid.id);
  const hwidSetting = line(`F2  HWID ${hwidEnabled ? "On" : "Off"}`, "#CBD5E1");
  line(" ", "#E0F2FE");
  const status = line("Your link is masked to protect its access token.", "#CBD5E1");
  line("Enter  Import   •   Backspace  Edit   •   Ctrl+U  Clear   •   Esc  Back", "#CBD5E1");

  type Import = Awaited<ReturnType<typeof importSubscription>>;
  const result = Promise.withResolvers<Import | null>();
  const cancel = new AbortController();
  const requestSignal = AbortSignal.any([signal, cancel.signal]);
  const onAbort = () => result.resolve(null);
  requestSignal.addEventListener("abort", onAbort, { once: true });
  let value = "";
  let importing = false;

  function update() {
    field.content = value ? `[ ${"•".repeat(Math.min(value.length, 24))} ]` : "[ waiting for a link ]";
    const parsed = httpsUrl.safeParse(value.trim());
    status.content = parsed.success
      ? `Link ready · ${value.trim().length} characters. Press Enter to import.`
      : value ? `Link captured · ${value.length} characters`
        : "Your link is masked to protect its access token.";
  }

  function append(input: string, pasted = false) {
    if (importing) return;
    const next = pasted && /^https:\/\//i.test(input) ? input : value + input;
    if (/[\p{Cc}\p{Cf}]/u.test(input) || next.length > maxUrlLength) {
      status.content = "Use one HTTPS link, up to 4096 characters.";
      return;
    }
    value = next;
    update();
  }

  async function submit() {
    if (importing) return;
    const parsed = httpsUrl.safeParse(value.trim());
    if (!parsed.success) {
      status.content = parsed.error.issues[0]?.message ?? "Enter a complete HTTPS link.";
      return;
    }
    importing = true;
    status.content = "Importing subscription… Esc to cancel.";
    try {
      const origin = new URL(parsed.data).origin;
      const id = hwids.get(origin) ?? (hwidEnabled ? randomUUID() : undefined);
      if (id) hwids.set(origin, id);
      const hwid = id ? { id, enabled: hwidEnabled } : undefined;
      result.resolve(await importSubscription(parsed.data, taken, requestSignal, hwid));
    } catch (error) {
      if (!requestSignal.aborted) {
        status.content = error instanceof SubscriptionImportError
          ? error.reason === "hwid-required" && !hwidEnabled
            ? "This subscription requires HWID. Press F2, then Enter to retry."
            : error.message
          : "Could not import the subscription. Try again.";
      }
    } finally {
      importing = false;
    }
  }

  renderer.keyInput.on("paste", (event) => {
    event.preventDefault();
    append(new TextDecoder().decode(event.bytes).trim(), true);
  });
  renderer.keyInput.on("keypress", (key) => {
    if (key.name === "escape" || (key.ctrl && key.name === "c")) {
      cancel.abort();
    } else if (key.name === "f2" && !importing) {
      hwidEnabled = !hwidEnabled;
      hwidSetting.content = `F2  HWID ${hwidEnabled ? "On" : "Off"}`;
      update();
    } else if (key.name === "return" || key.name === "enter") {
      void submit();
    } else if (!importing && (key.name === "backspace" || (key.ctrl && key.name === "u"))) {
      value = key.ctrl ? "" : Array.from(value).slice(0, -1).join("");
      update();
    } else if (!key.ctrl && !key.meta && !key.option && key.sequence && !/[\p{Cc}\p{Cf}]/u.test(key.sequence)) {
      append(key.sequence);
    }
  });

  try {
    if (signal.aborted) onAbort();
    return await result.promise;
  } finally {
    requestSignal.removeEventListener("abort", onAbort);
    renderer.destroy();
  }
}
