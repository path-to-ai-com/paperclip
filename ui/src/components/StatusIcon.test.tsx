// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { StatusIcon } from "./StatusIcon";

it.each(["in_review", "in_progress"])("animates only the current in-progress glyph when picking a status from %s", async (status) => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  try {
    await act(async () => root.render(<StatusIcon status={status} onChange={vi.fn()} />));
    const trigger = host.querySelector("button")!;
    await act(async () => trigger.click());

    const option = document.querySelector('[role="dialog"] svg[aria-label="In Progress"]');
    expect(option).toBeTruthy();
    const isInProgress = status === "in_progress";
    expect(option!.classList.contains("motion-safe:animate-spin")).toBe(isInProgress);
    expect(trigger.querySelector("svg")!.classList.contains("motion-safe:animate-spin")).toBe(isInProgress);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
});

/** The visible label only; the glyph carries its own accessible title. */
const rowLabel = (option: HTMLButtonElement) => option.lastChild!.textContent;

/** Renders the picker, opens it and hands over its option buttons. */
async function withOpenPicker(
  props: { status: string; displayStatus?: string | null },
  check: (options: HTMLButtonElement[], onChange: ReturnType<typeof vi.fn>) => Promise<void> | void,
) {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const onChange = vi.fn();
  try {
    await act(async () => root.render(<StatusIcon {...props} onChange={onChange} />));
    await act(async () => host.querySelector("button")!.click());
    await check([...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')], onChange);
  } finally {
    await act(async () => root.unmount());
    host.remove();
  }
}

it("names the current row Monitoring while a task waits for its monitor", async () => {
  await withOpenPicker({ status: "in_progress", displayStatus: "monitoring" }, (options) => {
    expect(options.map(rowLabel)).toEqual([
      "Backlog", "Todo", "Monitoring", "In Review", "Done", "Cancelled", "Blocked",
    ]);
    const current = options.find((option) => rowLabel(option) === "Monitoring")!;
    expect(current.classList.contains("bg-accent")).toBe(true);
    expect(current.querySelector('svg[aria-label="Monitoring"]')).toBeTruthy();
  });
});

it("changes nothing when the current Monitoring row is picked", async () => {
  await withOpenPicker({ status: "in_progress", displayStatus: "monitoring" }, async (options, onChange) => {
    await act(async () => options.find((option) => rowLabel(option) === "Monitoring")!.click());
    expect(onChange).not.toHaveBeenCalled();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
  });
});

it("still moves a monitored task to another status", async () => {
  await withOpenPicker({ status: "in_progress", displayStatus: "monitoring" }, async (options, onChange) => {
    await act(async () => options.find((option) => rowLabel(option) === "Done")!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("done");
  });
});

it.each([
  { status: "in_progress", displayStatus: "in_progress" },
  { status: "in_progress", displayStatus: null },
  // A saved transition wins over a stale projection from the previous read.
  { status: "todo", displayStatus: "monitoring" },
])("keeps the In Progress row for $status shown as $displayStatus", async (props) => {
  await withOpenPicker(props, async (options, onChange) => {
    expect(options.map(rowLabel)).not.toContain("Monitoring");
    await act(async () => options.find((option) => rowLabel(option) === "In Progress")!.click());
    expect(onChange).toHaveBeenCalledExactlyOnceWith("in_progress");
  });
});
