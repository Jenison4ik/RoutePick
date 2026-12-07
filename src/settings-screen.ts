import { BoxRenderable, createCliRenderer, InputRenderable, InputRenderableEvents, TextAttributes, TextRenderable } from "@opentui/core";
import type { CliRenderer, KeyEvent } from "@opentui/core";
import { PromptCancelledError } from "@bunli/runtime/prompt";
import type { ZodType } from "zod";

const color = {
  background: "#111827",
  text: "#F1F5F9",
  muted: "#AAB8CD",
  accent: "#7DD3FC",
  selection: "#243B53",
  success: "#86EFAC",
  error: "#FDA4AF",
};

type Choice<T> = { label: string; value: T; group?: string; detail?: string; shortcut?: string };
export type Notice = { text: string; error?: boolean };

function plainLine(value: string) {
  return value.replace(/[\p{Cc}\p{Cf}]/gu, " ");
}

export async function createSettingsRenderer() {
  let exitSignal: NodeJS.Signals | undefined;
  const terminate = (signal: NodeJS.Signals) => {
    exitSignal ??= signal;
    renderer.destroy();
  };
  const renderer = await createCliRenderer({
    screenMode: "alternate-screen",
    backgroundColor: color.background,
    exitOnCtrlC: false,
    useMouse: false,
    consoleMode: "disabled",
    openConsoleOnError: false,
    exitSignals: [],
    onDestroy() {
      process.off("SIGHUP", terminate);
      process.off("SIGQUIT", terminate);
      // Re-deliver the signal once OpenTUI has restored the terminal.
      if (exitSignal) process.kill(process.pid, exitSignal);
    },
  });
  process.on("SIGHUP", terminate);
  process.on("SIGQUIT", terminate);
  return renderer;
}

export class SettingsScreen {
  private readonly panel: BoxRenderable;

  constructor(private readonly renderer: CliRenderer, private readonly signal: AbortSignal) {
    this.panel = new BoxRenderable(renderer, { flexDirection: "column", overflow: "hidden" });
    renderer.root.add(this.panel);
  }

  private frame(title: string, notice?: Notice) {
    for (const child of this.panel.getChildren()) child.destroyRecursively();
    const available = this.resize();
    this.line(this.renderer.width >= 40 ? `RoutePick  /  ${title}` : title, color.accent, true);
    if (!notice || available < 2) return available;
    const wrapped = notice.error && available >= 4 && Bun.stringWidth(notice.text) > this.panelWidth();
    if (wrapped) {
      this.panel.add(new TextRenderable(this.renderer, {
        content: plainLine(notice.text), fg: color.error, height: 2, flexShrink: 0, wrapMode: "word",
      }));
      return available - 2;
    }
    this.line(notice.text, notice.error ? color.error : color.success);
    return available - 1;
  }

  private panelWidth() {
    return Math.max(1, Math.min(78, this.renderer.width - (this.renderer.width >= 40 ? 4 : 0)));
  }

  private resize() {
    const inset = this.renderer.width >= 40 ? 2 : 0;
    this.panel.width = this.panelWidth();
    this.panel.marginLeft = inset;
    const top = this.renderer.height >= 12 ? 1 : 0;
    this.panel.marginTop = top;
    return Math.max(1, this.renderer.height - top - 2);
  }

  async pager(title: string, content: string): Promise<void> {
    const height = this.frame(title);
    const body = new TextRenderable(this.renderer, {
      content: content.split("\n").map(plainLine).join("\n"),
      fg: color.text, height, flexShrink: 0, wrapMode: "word", selectable: false,
    });
    this.panel.add(body);
    this.line("↑↓ Scroll  ·  PgUp/PgDn  ·  Esc Back", color.muted);
    await this.interact<void>(() => { body.height = this.resize(); }, (key, done) => {
      switch (key.name) {
        case "up": body.scrollY--; break;
        case "down": body.scrollY++; break;
        case "pageup": body.scrollY -= body.height; break;
        case "pagedown": body.scrollY += body.height; break;
        case "home": body.scrollY = 0; break;
        case "end": body.scrollY = body.maxScrollY; break;
        case "return":
        case "enter":
        case "linefeed": done(); break;
      }
    }).catch((error: unknown) => {
      if (!(error instanceof PromptCancelledError) || this.signal.aborted) throw error;
    });
  }

  async confirm(title: string, initial = false) {
    return await this.select(title, [
      { label: "No", value: false, shortcut: "n" },
      { label: "Yes", value: true, shortcut: "y" },
    ], initial);
  }

  async text<T>(title: string, options: { schema: ZodType<T>; default?: string }): Promise<T> {
    this.frame(title);
    const original = options.default ?? "";
    // The single-line editor displays control characters as spaces. Keep the
    // stored value intact when the field is accepted without changes.
    const displayed = original.replace(/[\p{Cc}]/gu, " ");
    const input = new InputRenderable(this.renderer, {
      value: displayed,
      maxLength: Number.MAX_SAFE_INTEGER,
      width: "100%",
      textColor: color.text,
      focusedTextColor: color.text,
      focusedBackgroundColor: color.selection,
      cursorColor: color.accent,
    });
    let edited = false;
    let hadSelection = false;
    const initialValue = input.value;
    const rememberSelection = () => { hadSelection = input.hasSelection(); };
    input.onKeyDown = rememberSelection;
    input.onPaste = rememberSelection;
    input.on(InputRenderableEvents.INPUT, (value: string) => {
      // Replacing a selection can leave the displayed text identical.
      edited ||= value !== initialValue || (hadSelection && !input.hasSelection());
    });
    this.panel.add(input);
    const feedback = this.line("", color.error);
    this.line("Enter Continue  ·  Ctrl+U Clear  ·  Esc Back", color.muted);
    input.focus();
    try {
      return await this.interact<T>(() => { this.resize(); }, (key, done) => {
        if (key.ctrl && key.name === "u") {
          key.preventDefault();
          input.value = "";
        } else if (key.name === "return" || key.name === "enter" || key.name === "linefeed") {
          key.preventDefault();
          const checked = options.schema.safeParse(edited ? input.value.trim() : original);
          if (checked.success) done(checked.data);
          else feedback.content = checked.error.issues[0]?.message ?? "Invalid value.";
        }
      });
    } finally {
      input.blur();
    }
  }

  maskedLink(title: string, field: string, setting: string, status: string) {
    const available = this.frame(title);
    this.line(field, color.accent);
    if (available >= 2) this.line(setting, color.muted);
    if (available >= 3) this.line(status);
    if (available >= 4) this.line("Enter Import  ·  Ctrl+U Clear  ·  Backspace Edit  ·  Esc Back", color.muted);
    else this.line("Enter  F2  Esc", color.muted);
  }

  async activity<T>(title: string, message: string, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const cancel = new AbortController();
    const signal = AbortSignal.any([this.signal, cancel.signal]);
    signal.throwIfAborted();
    const draw = () => {
      this.frame(title);
      this.line(message);
      this.line("Esc Cancel", color.muted);
    };
    const keypress = (key: KeyEvent) => {
      if (key.name === "escape") cancel.abort(new PromptCancelledError());
    };
    this.renderer.keyInput.on("keypress", keypress);
    this.renderer.on("resize", draw);
    try {
      draw();
      const value = await run(signal);
      signal.throwIfAborted();
      return value;
    } catch (error) {
      if (cancel.signal.aborted) throw cancel.signal.reason;
      throw error;
    } finally {
      this.renderer.keyInput.off("keypress", keypress);
      this.renderer.off("resize", draw);
    }
  }

  private line(content: string, fg = color.text, bold = false, parent = this.panel) {
    const text = new TextRenderable(this.renderer, {
      content: plainLine(content),
      fg,
      height: 1,
      flexShrink: 0,
      truncate: true,
      selectable: false,
      attributes: bold ? TextAttributes.BOLD : undefined,
    });
    parent.add(text);
    return text;
  }

  private choice<T>(option: Choice<T>, selected: boolean) {
    const row = new BoxRenderable(this.renderer, {
      flexDirection: "row",
      height: 1,
      flexShrink: 0,
      backgroundColor: selected ? color.selection : "transparent",
    });
    this.panel.add(row);
    const label = `${selected ? "›" : " "} ${option.label}`;
    if (option.detail && this.renderer.width >= 48) {
      const field = new BoxRenderable(this.renderer, { width: "55%", flexShrink: 0 });
      row.add(field);
      this.line(label, selected ? color.accent : color.text, selected, field);
      const detail = new BoxRenderable(this.renderer, { width: "45%", flexShrink: 0 });
      row.add(detail);
      this.line(option.detail, color.muted, false, detail);
    } else {
      this.line(option.detail ? `${label}  ·  ${option.detail}` : label,
        selected ? color.accent : color.text, selected, row);
    }
  }

  private async interact<T>(draw: () => void, handle: (key: KeyEvent, done: (value: T) => void) => void): Promise<T> {
    this.signal.throwIfAborted();
    const result = Promise.withResolvers<T>();
    const cancel = () => result.reject(new PromptCancelledError());
    const keypress = (key: KeyEvent) => {
      if (key.name === "escape" || this.signal.aborted) {
        key.preventDefault();
        cancel();
      }
      else handle(key, result.resolve);
    };
    this.signal.addEventListener("abort", cancel, { once: true });
    this.renderer.keyInput.on("keypress", keypress);
    this.renderer.on("resize", draw);
    try {
      draw();
      return await result.promise;
    } finally {
      this.renderer.off("resize", draw);
      this.renderer.keyInput.off("keypress", keypress);
      this.signal.removeEventListener("abort", cancel);
    }
  }

  select<T>(title: string, options: Choice<T>[], initial?: T, notice?: Notice, root = false): Promise<T> {
    return this.list(title, options, initial, (option) => option.value, notice, root);
  }

  multiselect<T>(title: string, options: Choice<T>[], initial: T[]): Promise<T[]> {
    const checked = new Set(initial);
    return this.list(title, options, undefined,
      () => options.filter((option) => checked.has(option.value)).map((option) => option.value),
      undefined, false, checked);
  }

  private list<T, R>(title: string, options: Choice<T>[], initial: T | undefined,
    submit: (option: Choice<T>) => R, notice?: Notice, root = false, checked?: Set<T>,
  ): Promise<R> {
    let selected = Math.max(0, options.findIndex((option) => option.value === initial));
    let offset = 0;
    let visible = options.length;
    const shortcuts = new Map(options.filter((option) => option.shortcut).map((option) => [option.shortcut, option]));
    const groupHeaders = options.filter((option, index) => option.group && option.group !== options[index - 1]?.group).length;
    const draw = () => {
      const available = this.frame(title, notice);
      const showGroups = available >= options.length + groupHeaders;
      const spaced = groupHeaders > 0 && available >= options.length + groupHeaders * 2 + 1;
      visible = Math.min(available, options.length);
      offset = Math.max(0, Math.min(offset, selected, options.length - visible));
      if (selected >= offset + visible) offset = selected - visible + 1;
      options.slice(offset, offset + visible).forEach((option, index) => {
        if (showGroups && option.group && option.group !== options[offset + index - 1]?.group) {
          if (spaced) this.line("");
          this.line(option.group, color.muted, true);
        }
        const row = checked ? { ...option, label: `${checked.has(option.value) ? "[x]" : "[ ]"} ${option.label}` } : option;
        this.choice(row, offset + index === selected);
      });
      if (spaced) this.line("");
      const back = root ? "Exit" : "Back";
      const wide = this.renderer.width >= 52;
      const keys = checked
        ? wide ? "↑↓  Space Toggle  Enter Apply  Esc Back" : "↑↓  Space  Enter  Esc Back"
        : wide ? `↑ ↓ Navigate  ·  Enter Select  ·  Esc ${back}` : `↑↓  Enter  Esc ${back}`;
      this.line(visible < options.length ? `${selected + 1}/${options.length}  ${keys}` : keys, color.muted);
    };
    return this.interact<R>(draw, (key, done) => {
      if (key.ctrl || key.meta || key.option) return;
      const shortcut = shortcuts.get(key.name.toLowerCase());
      if (shortcut) {
        done(submit(shortcut));
        return;
      }
      if (key.name === "return" || key.name === "enter" || key.name === "linefeed") {
        done(submit(options[selected]!));
        return;
      }
      switch (key.name) {
        case "k":
        case "up": selected = (selected - 1 + options.length) % options.length; break;
        case "j":
        case "down": selected = (selected + 1) % options.length; break;
        case "pageup": selected = Math.max(0, selected - visible); break;
        case "pagedown": selected = Math.min(options.length - 1, selected + visible); break;
        case "space": {
          if (!checked) return;
          const value = options[selected]!.value;
          if (!checked.delete(value)) checked.add(value);
          break;
        }
        case "home": selected = 0; break;
        case "end": selected = options.length - 1; break;
        default: return;
      }
      draw();
    });
  }
}
