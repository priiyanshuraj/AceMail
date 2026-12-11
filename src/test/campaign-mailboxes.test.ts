import { describe, expect, it } from "vitest";
import { campaignMailboxIds, pickCampaignMailbox, toggleCampaignMailbox } from "@/lib/campaign-mailboxes";

describe("campaign mailbox selection", () => {
  it("keeps both selected mailboxes in the campaign pool", () => {
    const selected = toggleCampaignMailbox(["gmail-one"], "gmail-two", true);
    expect(campaignMailboxIds(selected[0] ?? null, selected.slice(1))).toEqual(["gmail-one", "gmail-two"]);
  });

  it("retains the second mailbox when the first is deselected", () => {
    const selected = toggleCampaignMailbox(["gmail-one", "gmail-two"], "gmail-one", false);
    expect(campaignMailboxIds(selected[0] ?? null, selected.slice(1))).toEqual(["gmail-two"]);
  });

  it("does not duplicate a selected mailbox", () => {
    expect(campaignMailboxIds("gmail-one", ["gmail-one", "gmail-two", "gmail-two"])).toEqual(["gmail-one", "gmail-two"]);
  });
});

describe("campaign mailbox allocation", () => {
  it("uses both mailboxes rather than draining the larger quota", () => {
    const boxes = [
      { id: "gmail-one", remaining: 100, lastSentAt: 0, nextAvailableAt: 0 },
      { id: "gmail-two", remaining: 20, lastSentAt: 0, nextAvailableAt: 0 },
    ];
    const first = pickCampaignMailbox(boxes, 1_000);
    expect(first?.id).toBe("gmail-one");
    if (!first) throw new Error("Expected an available mailbox");
    first.lastSentAt = 1_000;
    first.remaining--;
    expect(pickCampaignMailbox(boxes, 1_001)?.id).toBe("gmail-two");
  });

  it("uses the other mailbox while a 120-second gap is active", () => {
    const boxes = [
      { id: "gmail-one", remaining: 100, lastSentAt: 1_000, nextAvailableAt: 121_000 },
      { id: "gmail-two", remaining: 20, lastSentAt: 2_000, nextAvailableAt: 2_000 },
    ];
    expect(pickCampaignMailbox(boxes, 120_999)?.id).toBe("gmail-two");
    expect(pickCampaignMailbox(boxes, 121_000)?.id).toBe("gmail-one");
  });

  it("never selects an exhausted mailbox", () => {
    expect(pickCampaignMailbox([
      { id: "gmail-one", remaining: 0, lastSentAt: 0, nextAvailableAt: 0 },
      { id: "gmail-two", remaining: 1, lastSentAt: 1_000, nextAvailableAt: 1_000 },
    ], 2_000)?.id).toBe("gmail-two");
  });

  it("leaves emails queued when both mailboxes are cooling down", () => {
    expect(pickCampaignMailbox([
      { remaining: 1, lastSentAt: 1_000, nextAvailableAt: 121_000 },
      { remaining: 1, lastSentAt: 2_000, nextAvailableAt: 122_000 },
    ], 3_000)).toBeUndefined();
  });
});