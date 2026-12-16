import { expect, test, type APIResponse } from "@playwright/test";

// Ein iPhone mit offener Tastatur lässt nur etwa 330 px sichtbar. Anfrage-Karte,
// Kopfzeile und Eingabefeld zusammen sind höher; der Senden-Knopf muss trotzdem
// immer sichtbar bleiben, die Karte schrumpft und scrollt stattdessen.
test.use({ viewport: { width: 390, height: 664 }, isMobile: true, hasTouch: true });

async function json(response: APIResponse) {
  const body = await response.text();
  expect(response.ok(), `${response.status()} ${body}`).toBeTruthy();
  return JSON.parse(body);
}

for (const surface of ["Chat", "Tasks"]) test(`send button stays visible above the mobile keyboard in ${surface}`, async ({ page, request }) => {
  test.setTimeout(75_000);
  const company = await json(await request.post("/api/companies", { data: { name: `Mobile Composer Keyboard ${surface} ${Date.now()}` } }));
  const base = `/api/companies/${company.id}`;
  const experimental = await json(await request.get("/api/instance/settings/experimental"));
  const preferences = await json(await request.get("/api/workspace-preferences/me"));
  await page.route("**/api/instance/settings/experimental", route => route.fulfill({
    json: { ...experimental, enableAgentChat: true, enableClassicTaskInterface: false },
  }));
  await page.route("**/api/announcements/current", route => route.fulfill({ json: null }));
  await page.route("**/api/workspace-preferences/me", route => route.fulfill({
    json: { ...preferences, coordinatorWorkspaceEnabled: true },
  }));
  const agent = await json(await request.post(`${base}/agents`, { data: {
    name: "Mobile keyboard agent", adapterType: "process", adapterConfig: { command: "/usr/bin/false" },
    runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: false } },
  } }));
  const issue = surface === "Chat"
    ? await json(await request.post(`${base}/chats/${agent.id}`, { data: {} }))
    : await json(await request.post(`${base}/issues`, { data: { title: "Composer above the keyboard", status: "backlog" } }));
  const title = "Should the new dictation go to staging with punctuation and the central dictionary?";
  await json(await request.post(`/api/issues/${issue.id}/interactions`, { data: {
    kind: "request_confirmation", title, continuationPolicy: "none",
    payload: {
      version: 1, prompt: title, acceptLabel: "Publish", rejectLabel: "Change first",
      detailsMarkdown: Array.from({ length: 12 }, (_, index) => `Detail ${index + 1}: Check the recorded evidence.`).join("\n\n"),
    },
  } }));

  await page.goto(surface === "Chat"
    ? `/${company.issuePrefix}/chats/${agent.id}`
    : `/${company.issuePrefix}/issues/${issue.identifier}`);
  const card = page.getByTestId("task-chat-composer-takeover");
  await expect(card).toBeVisible();
  const editor = page.getByTestId("task-chat-composer-input").locator('[contenteditable="true"]');
  await editor.click();
  await page.keyboard.type("Thanks for preparing this. The timeline is tight, and I would also put the use cases at the end. ".repeat(3));

  // Tastatur offen: der sichtbare Bereich schrumpft auf die Höhe über der Tastatur,
  // und die App blendet die untere Navigation aus wie auf dem iPhone.
  await page.setViewportSize({ width: 390, height: 330 });
  await expect.poll(() => page.evaluate(() =>
    getComputedStyle(document.querySelector(".paperclip-app-shell")!).getPropertyValue("--mobile-chat-viewport-height"))).toBe("330px");
  await page.evaluate(() => { (document.querySelector(".paperclip-app-shell") as HTMLElement).dataset.keyboardOpen = "true"; });
  const send = page.getByTestId("task-chat-composer-send");
  await expect(send).toBeInViewport({ ratio: 1 });
  const layout = await page.evaluate(() => {
    const button = document.querySelector('[data-testid="task-chat-composer-send"]')!.getBoundingClientRect();
    const takeover = document.querySelector('[data-testid="task-chat-composer-takeover"]') as HTMLElement;
    const center = document.elementFromPoint(button.left + button.width / 2, button.top + button.height / 2);
    return {
      buttonBottom: button.bottom,
      viewport: window.visualViewport?.height ?? window.innerHeight,
      hit: Boolean(center?.closest('[data-testid="task-chat-composer-send"]')),
      cardScrolls: takeover.scrollHeight > takeover.clientHeight,
    };
  });
  expect(layout.buttonBottom, "The send button must sit inside the visible viewport").toBeLessThanOrEqual(layout.viewport);
  expect(layout.hit, "Nothing may cover the send button").toBe(true);
  await page.screenshot({ path: test.info().outputPath("keyboard-open.png") });
  expect(layout.cardScrolls, "The card gives up height and scrolls instead").toBe(true);
});
