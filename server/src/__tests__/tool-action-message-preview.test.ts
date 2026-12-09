// Lokaler Patch Path to AI (09.12.2026): Freigabe-Karten für Nachrichten zeigen den Text
// vollständig, mit Absätzen, Empfänger und Cc (PAT-1058).
import { describe, expect, it } from "vitest";
import { buildHumanizedActionPreview } from "../services/tool-gateway.js";
import { summarizeToolValue } from "../services/tool-content-guards.js";

function preview(name: string, args: Record<string, unknown>, displayName?: string) {
  return buildHumanizedActionPreview({
    tool: {
      name,
      displayName,
      description: "",
      parametersSchema: { type: "object" },
      providerType: "composio",
      risk: "write",
    } as never,
    argumentsSummary: summarizeToolValue(args),
  });
}

const mailBody =
  "Hey Lars,\n\ndanke fürs Aufräumen bei Knigge und Staffler.\n\nZu deiner Frage: SAP soll führend sein, da sind wir uns einig. Heute kommen Kundenkonto, Umsatz und Außendienst schon aus SAP.\n\nDamit sich das ändert, fehlen zwei Dinge:\n1. Cube läuft automatisch auf der VM.\n2. Frederik legt in SAP die Views an.\n\nBG\nYves";

describe("message preview on approval cards", () => {
  it("shows a Gmail reply in full with recipient and cc", () => {
    const text = preview("GMAIL_REPLY_TO_THREAD", {
      thread_id: "1a259bc76221b872",
      recipient_email: "lbuculie@rotwild.de",
      cc: ["freusch@rotwild.de"],
      message_body: mailBody,
      is_html: false,
      include_signature: false,
      timezone: "Europe/Berlin",
    });
    expect(text.split("\n")[0]).toBe("**Gmail · Reply to thread**");
    expect(text).toContain("**To:** lbuculie@rotwild.de");
    expect(text).toContain("**Cc:** freusch@rotwild.de");
    expect(text).toContain("> Zu deiner Frage: SAP soll führend sein, da sind wir uns einig. Heute kommen Kundenkonto, Umsatz und Außendienst schon aus SAP.");
    expect(text).toContain("> 2. Frederik legt in SAP die Views an.");
    expect(text).toContain("> BG  \n> Yves");
    expect(text).not.toContain("…");
    expect(text).not.toContain("Include Signature");
    expect(text).not.toContain("1a259bc76221b872");
  });

  it("keeps Slack mentions literal and notes the thread", () => {
    const text = preview(
      "SLACK_SEND_MESSAGE",
      {
        channel_id: "C0CNCL768N9",
        thread_ts: "1796761318.480859",
        message: "Hey <@U021SL37SLC>, danke dir.\n\n1. Search Console verknüpfen\n2. Auktionsdaten *Corridge*",
      },
      "Send message",
    );
    expect(text.split("\n")[0]).toBe("**Send message**");
    expect(text).toContain("**Thread:** reply in the existing thread");
    expect(text).toContain("> Hey \\<@U021SL37SLC\\>, danke dir.");
    expect(text).toContain("\\*Corridge\\*");
    expect(text).not.toContain("C0CNCL768N9");
  });

  it("keeps the one-line preview for short single-line values", () => {
    const text = preview("mcp-remote-fixture:update_note", { noteId: "n1", body: "short" }, "Remote fixture update note");
    expect(text.startsWith("Remote fixture update note · **Body:** short")).toBe(true);
    expect(text).not.toContain("\n");
  });

  it("says why the preview is missing when the arguments were cut", () => {
    const text = preview("GMAIL_REPLY_TO_THREAD", { message_body: "x".repeat(5000) });
    expect(text).toContain("too long for this preview");
  });
});
