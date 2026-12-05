import { describe, expect, it } from "bun:test";
import { RuntimeConfig } from "models/runtimeConfig.model";
import { SettingsCommandView, settingsCustomID } from "views/Settings";

const emojis = new Proxy({}, { get: () => "⭐" }) as any;

function config(overrides: Partial<RuntimeConfig> = {}): RuntimeConfig {
  return Object.assign(Object.create(RuntimeConfig.prototype), {
    ...RuntimeConfig.default("1"),
    ...overrides,
  });
}

function flatten(component: any): any[] {
  return [
    component,
    ...(component.components ?? []).flatMap(flatten),
    ...(component.accessory ? [component.accessory] : []),
  ];
}

function render(cfg: RuntimeConfig, available: boolean) {
  const message = SettingsCommandView.buildMessage(cfg, emojis, false, available);
  const all = message.components!.flatMap((c: any) => flatten(c.toJSON()));
  const text = all.filter((c) => c.type === 10).map((c) => c.content).join("\n");
  const button = all.find((c) => c.custom_id === settingsCustomID.imageTranscripts);
  return { all, text, button };
}

describe("SettingsCommandView image transcripts", () => {
  it("shows the toggle as enabled by default when the bot has a key", () => {
    const { text, button } = render(config(), true);

    expect(text).toContain("**Image Transcripts:** `Enabled`");
    expect(button.label).toBe("Toggle Image Transcripts");
    expect(button.disabled).toBe(false);
  });

  it("shows disabled after a server turns it off", () => {
    const { text } = render(config({ imageTranscripts: false }), true);

    expect(text).toContain("**Image Transcripts:** `Disabled`");
  });

  it("shows unavailable and disables the toggle without a key", () => {
    const { text, button } = render(config(), false);

    expect(text).toContain("**Image Transcripts:** `Unavailable`");
    expect(button.disabled).toBe(true);
  });

  it("stays within Discord's 40 component limit", () => {
    const { all } = render(config({ notificationRoleId: "123" }), true);

    expect(all.length).toBeLessThanOrEqual(40);
  });
});
