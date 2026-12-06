import {
  DEFAULT_SERVER_SETTINGS,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderInstanceConfig,
} from "@t3tools/contracts";

import { describe, expect, it } from "vite-plus/test";
import {
  autoSettleDaysField,
  type AutoSettleDaysField,
  commitAutoSettleDaysField,
  editAutoSettleDaysField,
  resolveEditableProviderInstance,
  syncAutoSettleDaysField,
} from "./SettingsPanels.logic";

describe("resolveEditableProviderInstance", () => {
  const claude = ProviderDriverKind.make("claudeAgent");

  it("gives an unconfigured default slot the driver's default config", () => {
    expect(
      resolveEditableProviderInstance({
        settings: DEFAULT_SERVER_SETTINGS,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: claude,
        isDefault: true,
      }),
    ).toEqual({ driver: claude });
  });

  it("prefers an explicit instance and never synthesizes a custom one", () => {
    const explicit = {
      driver: claude,
      config: { autoCompactWindow: "500000" },
    } satisfies ProviderInstanceConfig;
    const settings = {
      ...DEFAULT_SERVER_SETTINGS,
      providerInstances: { [ProviderInstanceId.make("claudeAgent")]: explicit },
    };

    expect(
      resolveEditableProviderInstance({
        settings,
        instanceId: ProviderInstanceId.make("claudeAgent"),
        driver: claude,
        isDefault: true,
      }),
    ).toBe(explicit);
    expect(
      resolveEditableProviderInstance({
        settings,
        instanceId: ProviderInstanceId.make("claude_work"),
        driver: claude,
        isDefault: false,
      }),
    ).toBeUndefined();
  });
});

describe("auto-settle days field", () => {
  const type = (field: AutoSettleDaysField, ...drafts: string[]) =>
    drafts.reduce(editAutoSettleDaysField, field);

  it("saves only the finished edit, never a value typed on the way", () => {
    const typed = type(autoSettleDaysField(14), "1", "", "3", "30");
    expect(typed.pending).toBeNull();

    const committed = commitAutoSettleDaysField(typed);
    expect(committed.submit).toBe(30);
    expect(commitAutoSettleDaysField(committed.field).submit).toBeNull();

    const confirmed = syncAutoSettleDaysField(committed.field, 30);
    expect(confirmed).toMatchObject({ saved: 30, draft: "30", pending: null });
  });

  it.each(["0", "91"])("restores the saved value for %j", (draft) => {
    const committed = commitAutoSettleDaysField(type(autoSettleDaysField(14), draft));
    expect(committed.submit).toBeNull();
    expect(committed.field.draft).toBe("14");
  });
});
