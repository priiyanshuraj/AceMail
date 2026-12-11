/** Preserve the stored primary mailbox while treating all selected mailboxes as one pool. */
export function campaignMailboxIds(primary: string | null, extra: readonly string[] = []): string[] {
  return [...new Set([primary, ...extra].filter((id): id is string => Boolean(id)))];
}

export function toggleCampaignMailbox(selected: readonly string[], id: string, checked: boolean): string[] {
  return checked ? [...new Set([...selected, id])] : selected.filter((value) => value !== id);
}

type AvailableMailbox = {
  remaining: number;
  lastSentAt: number;
  nextAvailableAt: number;
};

/** Oldest sender first, rather than draining the mailbox with the largest quota. */
export function pickCampaignMailbox<T extends AvailableMailbox>(boxes: readonly T[], now: number): T | undefined {
  return boxes
    .filter((box) => box.remaining > 0 && box.nextAvailableAt <= now)
    .sort((a, b) => a.lastSentAt - b.lastSentAt || b.remaining - a.remaining)[0];
}