import { defineTool, ToolError } from "@lovable.dev/mcp-js";
import { z } from "zod";
import { supabaseForUser } from "../supabase";

const json = <T extends Record<string, unknown>>(v: T) => ({ content: [{ type: "text" as const, text: JSON.stringify(v) }], structuredContent: v });

export const listMailboxes = defineTool({
  name: "list_mailboxes",
  title: "List mailboxes",
  description: "List connected sending mailboxes with daily limits and send gaps (needed to create campaigns).",
  inputSchema: {},
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async (_i, ctx) => {
    const sb = supabaseForUser(ctx);
    const { data, error } = await sb.from("email_configurations")
      .select("id, name, from_email, from_name, daily_limit, delay_seconds, is_default, created_at")
      .order("created_at", { ascending: false });
    if (error) throw new ToolError(error.message);
    return json({ mailboxes: data ?? [] });
  },
});

const stepSchema = z.object({
  template_id: z.string().uuid(),
  step_order: z.number().int().min(1),
  delay_days: z.number().int().min(0).max(365),
  variant_template_id: z.string().uuid().optional(),
});

export const createCampaign = defineTool({
  name: "create_campaign",
  title: "Create campaign",
  description: "Create a draft email campaign for a contact list with ordered template steps. It does not send until started.",
  inputSchema: {
    name: z.string().min(1).max(200),
    list_id: z.string().uuid(),
    mailbox_id: z.string().uuid().describe("Mailbox id from list_mailboxes."),
    steps: z.array(stepSchema).min(1).max(20),
    send_window_start: z.string().optional().describe("HH:MM"),
    send_window_end: z.string().optional().describe("HH:MM"),
    send_days: z.array(z.number().int().min(0).max(6)).optional().describe("0=Sunday"),
    timezone: z.string().min(1).max(64).optional(),
    rotation_mailbox_ids: z.array(z.string().uuid()).max(20).optional(),
    recipient_timezone: z.boolean().optional(),
    include_unsubscribe: z.boolean().optional(),
    bounce_limit: z.number().int().min(1).max(1000).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  handler: async (i, ctx) => {
    const sb = supabaseForUser(ctx);
    const userId = ctx.getUserId()!;
    const { data: campaign, error } = await sb.from("campaigns").insert({
      user_id: userId, name: i.name, list_id: i.list_id, config_id: i.mailbox_id,
      send_window_start: i.send_window_start ?? null, send_window_end: i.send_window_end ?? null,
      send_days: i.send_days ?? [1, 2, 3, 4, 5], timezone: i.timezone ?? "UTC",
      rotation_config_ids: (i.rotation_mailbox_ids ?? []).filter((id) => id !== i.mailbox_id),
      recipient_timezone: i.recipient_timezone ?? false, include_unsubscribe: i.include_unsubscribe ?? false,
      ...(i.bounce_limit ? { bounce_limit: i.bounce_limit } : {}),
    }).select("id, name, status").single();
    if (error) throw new ToolError(error.message);
    const { error: e2 } = await sb.from("campaign_steps").insert(i.steps.map((s) => ({
      campaign_id: campaign.id, template_id: s.template_id, step_order: s.step_order,
      delay_days: s.delay_days, variant_template_id: s.variant_template_id ?? null,
    })));
    if (e2) {
      await sb.from("campaigns").delete().eq("id", campaign.id);
      throw new ToolError(e2.message);
    }
    return json({ campaign });
  },
});

export const setCampaignStatus = defineTool({
  name: "set_campaign_status",
  title: "Start, pause or stop campaign",
  description: "Start (running), pause, complete or discontinue a campaign. Starting queues step 1 for eligible contacts, skipping do-not-contact and blocked domains; sending then begins.",
  inputSchema: {
    campaign_id: z.string().uuid(),
    status: z.enum(["running", "paused", "completed", "discontinued"]),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  handler: async ({ campaign_id, status }, ctx) => {
    const sb = supabaseForUser(ctx);
    const userId = ctx.getUserId()!;
    const updates: { status: string; started_at?: string; completed_at?: string } = { status };
    let queued = 0;
    if (status === "running") {
      const { data: c } = await sb.from("campaigns").select("id, list_id, config_id").eq("id", campaign_id).maybeSingle();
      if (!c) throw new ToolError("Campaign not found");
      if (!c.config_id) throw new ToolError("Attach a mailbox before starting");
      updates.started_at = new Date().toISOString();
      const { data: contacts } = await sb.from("contacts").select("id, email").eq("list_id", c.list_id).eq("unsubscribed", false);
      const { data: bl } = await sb.from("blacklisted_domains").select("domain");
      const blocked = new Set((bl ?? []).map((b) => b.domain));
      const suppressed = new Set<string>();
      for (let from = 0; ; from += 1000) {
        const { data: sup } = await sb.from("suppressions").select("email").range(from, from + 999);
        for (const r of sup ?? []) suppressed.add(r.email.toLowerCase());
        if (!sup || sup.length < 1000) break;
      }
      const { data: steps } = await sb.from("campaign_steps").select("id").eq("campaign_id", campaign_id).eq("step_order", 1);
      const step1 = steps?.[0];
      if (step1 && contacts) {
        const rows = contacts
          .filter((x) => !blocked.has(x.email.split("@")[1]?.toLowerCase() ?? "") && !suppressed.has(x.email.toLowerCase()))
          .map((x) => ({ user_id: userId, campaign_id, step_id: step1.id, contact_id: x.id, status: "queued" as const }));
        if (rows.length) {
          const { error } = await sb.from("email_logs").upsert(rows, { onConflict: "campaign_id,step_id,contact_id", ignoreDuplicates: true });
          if (error) throw new ToolError(error.message);
          queued = rows.length;
        }
      }
    }
    if (status === "completed") updates.completed_at = new Date().toISOString();
    const { error } = await sb.from("campaigns").update(updates).eq("id", campaign_id);
    if (error) throw new ToolError(error.message);
    return json({ ok: true, status, queued });
  },
});

export const deleteCampaign = defineTool({
  name: "delete_campaign",
  title: "Delete campaign",
  description: "Permanently delete a campaign.",
  inputSchema: { campaign_id: z.string().uuid() },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ campaign_id }, ctx) => {
    const { error } = await supabaseForUser(ctx).from("campaigns").delete().eq("id", campaign_id);
    if (error) throw new ToolError(error.message);
    return json({ ok: true });
  },
});

export const listOpenedEmails = defineTool({
  name: "list_opened_emails",
  title: "List opened emails",
  description: "List emails that recipients opened, newest first, with contact and campaign.",
  inputSchema: { limit: z.number().int().min(1).max(500).default(100) },
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ limit }, ctx) => {
    const { data, error } = await supabaseForUser(ctx).from("email_logs")
      .select("id, opened_at, sent_at, contacts(email, first_name, last_name, company), campaigns(name)")
      .eq("status", "opened").order("opened_at", { ascending: false }).limit(limit);
    if (error) throw new ToolError(error.message);
    type C = { email?: string; first_name?: string; last_name?: string; company?: string };
    const one = <T,>(v: T | T[] | null | undefined): T | undefined => (Array.isArray(v) ? v[0] : v ?? undefined);
    const opens = (data ?? []).map((row) => { const r = { ...row, contacts: one<C>(row.contacts as C | C[]), campaigns: one<{ name?: string }>(row.campaigns as { name?: string } | { name?: string }[]) }; return {
      id: r.id, opened_at: r.opened_at, sent_at: r.sent_at,
      email: r.contacts?.email ?? null, name: [r.contacts?.first_name, r.contacts?.last_name].filter(Boolean).join(" "),
      company: r.contacts?.company ?? null, campaign: r.campaigns?.name ?? null,
    }; });
    return json({ opens });
  },
});

export const deleteOutboxEmails = defineTool({
  name: "delete_outbox_emails",
  title: "Delete outbox emails",
  description: "Delete Outbox email records by id, or all with status bounced, failed or skipped. Removes them from stats.",
  inputSchema: {
    ids: z.array(z.string().uuid()).max(1000).optional(),
    status: z.enum(["bounced", "failed", "skipped"]).optional(),
  },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ ids, status }, ctx) => {
    if (!ids?.length && !status) throw new ToolError("Give ids or a status");
    let q = supabaseForUser(ctx).from("email_logs").delete({ count: "exact" });
    q = ids?.length ? q.in("id", ids) : q.eq("status", status!);
    const { error, count } = await q;
    if (error) throw new ToolError(error.message);
    return json({ deleted: count ?? 0 });
  },
});

export const manageBlockedDomains = defineTool({
  name: "manage_blocked_domains",
  title: "Blocked domains",
  description: "List blocked email domains, and optionally add or remove domains. Campaigns never email blocked domains.",
  inputSchema: {
    add: z.array(z.string().trim().toLowerCase().min(3).max(253)).max(200).default([]),
    remove: z.array(z.string().trim().toLowerCase()).max(200).default([]),
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  handler: async ({ add, remove }, ctx) => {
    const sb = supabaseForUser(ctx);
    const userId = ctx.getUserId()!;
    const { data: existing } = await sb.from("blacklisted_domains").select("domain");
    const have = new Set((existing ?? []).map((d) => d.domain));
    const toAdd = [...new Set(add)].filter((d) => !have.has(d));
    if (toAdd.length) {
      const { error } = await sb.from("blacklisted_domains").insert(toAdd.map((domain) => ({ user_id: userId, domain })));
      if (error) throw new ToolError(error.message);
    }
    if (remove.length) {
      const { error } = await sb.from("blacklisted_domains").delete().in("domain", remove);
      if (error) throw new ToolError(error.message);
    }
    const { data, error } = await sb.from("blacklisted_domains").select("domain, created_at").order("created_at", { ascending: false });
    if (error) throw new ToolError(error.message);
    return json({ added: toAdd.length, removed: remove.length, domains: data ?? [] });
  },
});

export const deleteTemplate = defineTool({
  name: "delete_template",
  title: "Delete template",
  description: "Permanently delete an email template.",
  inputSchema: { template_id: z.string().uuid() },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ template_id }, ctx) => {
    const { error } = await supabaseForUser(ctx).from("email_templates").delete().eq("id", template_id);
    if (error) throw new ToolError(error.message);
    return json({ ok: true });
  },
});

export const deleteContactList = defineTool({
  name: "delete_contact_list",
  title: "Delete contact list",
  description: "Permanently delete a contact list and its contacts.",
  inputSchema: { list_id: z.string().uuid() },
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  handler: async ({ list_id }, ctx) => {
    const { error } = await supabaseForUser(ctx).from("contact_lists").delete().eq("id", list_id);
    if (error) throw new ToolError(error.message);
    return json({ ok: true });
  },
});
