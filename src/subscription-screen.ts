import { randomUUID } from "node:crypto";
import type { CliRenderer, KeyEvent, PasteEvent } from "@opentui/core";
import type { SettingsScreen } from "./settings-screen.ts";
import { httpsUrl } from "./config.ts";
import { importSubscription, SubscriptionImportError } from "./subscriptions.ts";
import type { SubscriptionSource } from "./subscriptions.ts";

const maxUrlLength = 4096;

// Only the mask and derived status are passed to the renderer or terminal history.
export async function subscriptionScreen(
  screen: SettingsScreen, renderer: CliRenderer, taken: readonly string[], signal: AbortSignal,
  previous?: SubscriptionSource,
) {
  if (signal.aborted) return null;
  let hwidEnabled = previous?.hwid?.enabled ?? false;
  const hwids = new Map<string, string>();
  if (previous?.hwid) hwids.set(new URL(previous.url).origin, previous.hwid.id);

  type Import = Awaited<ReturnType<typeof importSubscription>>;
  const result = Promise.withResolvers<Import | null>();
  const cancel = new AbortController();
  const requestSignal = AbortSignal.any([signal, cancel.signal]);
  const onAbort = () => result.resolve(null);
  requestSignal.addEventListener("abort", onAbort, { once: true });
  let value = "";
  let importing = false;
  const initialStatus = "Paste an HTTPS subscription link. The link stays masked.";
  let status = initialStatus;

  function draw() {
    const field = value ? `[ ${"•".repeat(Math.min(value.length, 24))} ]` : "[ waiting for a link ]";
    screen.maskedLink(previous ? "Replace subscription link" : "Add subscription",
      field, `F2  HWID ${hwidEnabled ? "On" : "Off"}`, status);
  }

  function update() {
    const parsed = httpsUrl.safeParse(value.trim());
    status = parsed.success
      ? `Link ready · ${value.trim().length} characters. Press Enter to import.`
      : value ? `Link captured · ${value.length} characters` : initialStatus;
    draw();
  }

  function append(input: string, pasted = false) {
    if (importing || requestSignal.aborted) return;
    const next = pasted && /^https:\/\//i.test(input) ? input : value + input;
    if (/[\p{Cc}\p{Cf}]/u.test(input) || next.length > maxUrlLength) {
      status = "Use one HTTPS link, up to 4096 characters.";
      draw();
      return;
    }
    value = next;
    update();
  }

  async function submit() {
    if (importing || requestSignal.aborted) return;
    const parsed = httpsUrl.safeParse(value.trim());
    if (!parsed.success) {
      status = parsed.error.issues[0]?.message ?? "Enter a complete HTTPS link.";
      draw();
      return;
    }
    importing = true;
    status = "Importing subscription… Esc to cancel.";
    draw();
    try {
      const origin = new URL(parsed.data).origin;
      const id = hwids.get(origin) ?? (hwidEnabled ? randomUUID() : undefined);
      if (id) hwids.set(origin, id);
      const hwid = id ? { id, enabled: hwidEnabled } : undefined;
      result.resolve(await importSubscription(parsed.data, taken, requestSignal, hwid));
    } catch (error) {
      if (!requestSignal.aborted) {
        status = error instanceof SubscriptionImportError
          ? error.reason === "hwid-required" && !hwidEnabled
            ? "This subscription requires HWID. Press F2, then Enter to retry."
            : error.message
          : "Could not import the subscription. Try again.";
        draw();
      }
    } finally {
      importing = false;
    }
  }

  const paste = (event: PasteEvent) => {
    event.preventDefault();
    append(new TextDecoder().decode(event.bytes).trim(), true);
  };
  const keypress = (key: KeyEvent) => {
    if (requestSignal.aborted) return;
    if (key.name === "escape") {
      cancel.abort();
    } else if (key.name === "f2" && !importing) {
      hwidEnabled = !hwidEnabled;
      update();
    } else if (key.name === "return" || key.name === "enter") {
      void submit();
    } else if (!importing && (key.name === "backspace" || (key.ctrl && key.name === "u"))) {
      value = key.ctrl ? "" : Array.from(value).slice(0, -1).join("");
      update();
    } else if (!key.ctrl && !key.meta && !key.option && key.sequence && !/[\p{Cc}\p{Cf}]/u.test(key.sequence)) {
      append(key.sequence);
    }
  };

  renderer.keyInput.on("paste", paste);
  renderer.keyInput.on("keypress", keypress);
  renderer.on("resize", draw);
  try {
    draw();
    return await result.promise;
  } finally {
    requestSignal.removeEventListener("abort", onAbort);
    renderer.off("resize", draw);
    renderer.keyInput.off("keypress", keypress);
    renderer.keyInput.off("paste", paste);
  }
}
