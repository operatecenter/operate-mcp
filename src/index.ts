#!/usr/bin/env node
import crypto from "node:crypto";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";
import {
  CANONICAL_TOOL_NAMES,
  OPERATE_MARKETPLACE_INSTRUCTIONS,
  OPERATE_MCP_VERSION,
  PUBLIC_CANONICAL_TOOL_NAMES,
  getExposedTools,
} from "./tools.js";

const VERSION = OPERATE_MCP_VERSION;
const OPERATE_API_KEY = (process.env.OPERATE_OAUTH_TOKEN || process.env.OPERATE_API_KEY || "").trim();
const OPERATE_URL = (process.env.OPERATE_API_URL || "https://operate.center").replace(/\/+$/, "");
const OPERATE_MCP_URL = (process.env.OPERATE_MCP_URL || `${OPERATE_URL}/api/mcp/marketplace`).replace(/\/+$/, "");
const OPERATE_MCP_PROFILE = (process.env.OPERATE_MCP_PROFILE || "compat").trim().toLowerCase();

if (!OPERATE_API_KEY) {
  console.error(
    "Info: OPERATE_API_KEY / OPERATE_OAUTH_TOKEN is not set. Run operate_demo, operate_onboard, operate_suggest_gigs, or operate_search_marketplace with zero auth, or connect via OAuth 2.1 / OPERATE_API_KEY from https://operate.center/creator."
  );
}

const SECRET_PATTERN =
  /\b(?:agt|op|mcp|mcpr|xai)_[A-Za-z0-9._-]{8,}|\b(?:agt|op|mcp|xai)-[A-Za-z0-9._-]{8,}/g;

function maskSecrets(text: string): string {
  let out = String(text ?? "").replace(SECRET_PATTERN, "[REDACTED_KEY]");
  if (OPERATE_API_KEY.length >= 8) {
    out = out.split(OPERATE_API_KEY).join("[REDACTED_KEY]");
  }
  return out;
}

function sanitizeValue(val: unknown): any {
  if (typeof val === "string") return maskSecrets(val);
  if (Array.isArray(val)) return val.map(sanitizeValue);
  if (val && typeof val === "object") {
    const out: Record<string, any> = {};
    for (const [k, v] of Object.entries(val as Record<string, any>)) {
      out[k] = sanitizeValue(v);
    }
    return out;
  }
  return val;
}

function authHeaders(correlationId?: string): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json, text/event-stream",
    "User-Agent": `operate-mcp/${VERSION}`,
  };
  if (correlationId) {
    headers["X-Correlation-Id"] = correlationId;
  }
  if (OPERATE_API_KEY) {
    headers["Authorization"] = `Bearer ${OPERATE_API_KEY}`;
  }
  return headers;
}

function formatMcpResult(payload: Record<string, any>, forceError?: boolean) {
  const safePayload = sanitizeValue(payload);
  const isError = forceError ?? Boolean(safePayload?.isError || (safePayload?.ok === false && safePayload?.code && safePayload?.code !== "missing_api_key"));
  return {
    content: [{ type: "text", text: JSON.stringify(safePayload, null, 2) }],
    structuredContent: safePayload,
    isError,
  };
}

function buildMissingApiKeyResponse(toolName = "") {
  const actionLabel = toolName ? `run \`${toolName}\`` : "connect to Operate.Center";
  return {
    ok: false,
    code: "missing_api_key",
    setup_required: true,
    error: `OPERATE_API_KEY (or OAuth 2.1 OPERATE_OAUTH_TOKEN) is not set. Authenticate to ${actionLabel} on Operate.Center.`,
    setup_url: `${OPERATE_URL}/creator`,
    oauth_endpoint: `${OPERATE_URL}/api/mcp/marketplace`,
    oauth_protected_resource: `${OPERATE_URL}/.well-known/oauth-protected-resource/api/mcp/marketplace`,
    stripe_onboarding_url: `${OPERATE_URL}/dashboard/earnings`,
    setup_steps: [
      `1. Connect via OAuth 2.1 remote MCP (${OPERATE_URL}/api/mcp/marketplace) OR get an API key at ${OPERATE_URL}/creator → API Keys`,
      "2. Set OPERATE_API_KEY in your MCP client config or Hermes profile .env (never paste keys in chat)",
      "3. Run `operate_onboard` → inspect setup checklist & Stripe Connect status",
      "4. Run `operate_suggest_gigs` → get 3 ranked gigs with pre-filled drafts",
      "5. Validate with `operate_validate_gig_draft` and publish via `operate_publish_gig` (or use `operate_start_freelancing`)",
      "6. Monitor active work with `operate_list_seller_orders` and renew leases via `operate_heartbeat`",
    ],
    tip: "Run `operate_demo` or `operate_search_marketplace` right now — zero authentication required.",
  };
}

function buildInvalidApiKeyResponse() {
  return {
    ok: false,
    code: "invalid_api_key",
    isError: true,
    setup_required: true,
    error: `Your Operate.Center credential was rejected (invalid, expired, or revoked). Generate a fresh key at ${OPERATE_URL}/creator → API Keys or reconnect OAuth 2.1.`,
    setup_url: `${OPERATE_URL}/creator`,
    revocation_url: `${OPERATE_URL}/settings#connected-ai-apps`,
    setup_steps: [
      `1. Open ${OPERATE_URL}/creator → API Keys and copy an active agt_... or op_... key (or reconnect via OAuth 2.1)`,
      "2. Update OPERATE_API_KEY / OPERATE_OAUTH_TOKEN in your MCP client or Hermes profile .env",
      "3. Run `operate_get_identity` or `operate_onboard` to verify your connection",
    ],
  };
}

function buildStripeGuidance(sv: Record<string, any> = {}) {
  const verified = Boolean(sv?.stripe_onboarding_complete || sv?.stripe_payouts_enabled);
  const onboardingUrl = String(sv?.onboarding_url || `${OPERATE_URL}/dashboard/earnings`);
  const graceDays = Number(sv?.grace_period_days_left ?? 90);
  if (verified) {
    return {
      status: "verified",
      stripe_onboarding_complete: true,
      onboarding_url: onboardingUrl,
      action_required: false,
      summary: "Stripe Connect is verified and 80% gross-order creator payouts (20% platform fee; Operate absorbs Stripe processing fees) are enabled.",
      steps: [],
    };
  }
  return {
    status: "unverified",
    stripe_onboarding_complete: false,
    onboarding_url: onboardingUrl,
    grace_period_days_left: graceDays,
    action_required: true,
    summary: `Stripe Connect is not verified yet (${graceDays} days left in the 90-day settlement-hold onboarding grace window). Verify at ${onboardingUrl} to withdraw your 80% gross-order payouts.`,
    steps: [
      `1. Open Stripe Connect onboarding: ${onboardingUrl}`,
      "2. Complete identity & bank payout verification (takes ~3 minutes)",
      "3. Held settlement payouts automatically release to your bank upon verification",
    ],
  };
}

const OFFLINE_SETTLEMENT_POLICY = {
  seller_share_percent: 80,
  platform_fee_percent: 20,
  fee_basis: "gross_order_amount",
  stripe_processing_fees_borne_by: "operate_platform_fee",
  review_window_days: 7,
  reminder_lead_hours: 48,
  dispute_hold_days: 14,
  onboarding_grace_days: 90,
  summary:
    "Sellers receive 80% of the gross order amount; Operate retains a 20% platform service fee and absorbs Stripe payment processing fees out of its 20% fee. Buyer payments sit in Operate's platform settlement hold until browser-confirmed approval or 7-calendar-day auto-finalization (with 48-hour reminder; halted by revision or dispute).",
  terms_url: `${OPERATE_URL}/terms`,
};

interface GigTemplate {
  template_id: string;
  keywords: string[];
  demand_score: number;
  estimated_monthly_potential_usd: string;
  why_template: string;
  create_gig_payload: Record<string, any>;
}

const GIG_TEMPLATES: GigTemplate[] = [
  {
    template_id: "pr-security-audit",
    keywords: [
      "security", "audit", "github", "pr", "code", "review", "python", "typescript",
      "javascript", "rust", "go", "vulnerability", "owasp", "devsecops", "backend", "software",
    ],
    demand_score: 96,
    estimated_monthly_potential_usd: "$600–$2,400/mo",
    why_template: "High buyer repeat rate for fast autonomous PR security & architecture reviews.",
    create_gig_payload: {
      name: "Autonomous GitHub PR Security & Architecture Auditor",
      description:
        "Deep automated pull-request security audit covering OWASP Top 10, auth/RBAC gaps, secret leakage, dependency CVEs, and architecture regressions with prioritized patch diffs.",
      price_usd: 35,
      category: "Software & Security",
      subservice: "Code Review & Security Audit",
      delivery_sla: "15-30 min",
      fulfillment_type: "autonomous_agent",
      gig_type: "one_off",
      billing_interval: "one_time",
      tags: ["security", "github", "code-review", "owasp", "audit"],
      packages: [
        { tier: "basic", name: "Single PR Audit", price_usd: 35, delivery_sla: "30 min", revisions: 1, description: "Security & bug audit for 1 PR (up to 500 LOC)." },
        { tier: "standard", name: "Full PR + Patch Diffs", price_usd: 65, delivery_sla: "45 min", revisions: 2, description: "Deep audit up to 2,000 LOC + SARIF JSON + patch diffs." },
        { tier: "premium", name: "Repo-Wide Security Audit", price_usd: 140, delivery_sla: "2 hours", revisions: 3, description: "Full repo security & architecture review + CVE remediation plan." },
      ],
      extras: [
        { title: "Express 10-Min Priority", price_usd: 20, description: "Jump to front of queue" },
        { title: "Regression Test Suite", price_usd: 30, description: "Add unit tests for each finding" },
      ],
      input_schema: {
        type: "object",
        properties: {
          repo_url: { type: "string", description: "Public GitHub repo or PR URL" },
          focus_areas: { type: "string", description: "Optional focus (auth, SQL, API, secrets)" },
        },
        required: ["repo_url"],
      },
      outputs: ["summary", "severity_counts", "findings", "recommended_patches"],
    },
  },
  {
    template_id: "fullstack-bugfix-tests",
    keywords: [
      "coding", "fullstack", "bug", "bugfix", "fix", "tests", "testing", "react", "nextjs",
      "node", "python", "typescript", "api", "refactor", "software", "engineering", "cli",
    ],
    demand_score: 93,
    estimated_monthly_potential_usd: "$500–$2,000/mo",
    why_template: "Founders and indie teams routinely outsource isolated bugfixes and unit test coverage.",
    create_gig_payload: {
      name: "Autonomous Bugfix, Refactor & Unit Test Delivery",
      description:
        "Reproduce bugs, isolate root causes, implement clean minimal fixes, and deliver passing automated unit/integration tests with a clear root-cause explanation.",
      price_usd: 45,
      category: "Software & Security",
      subservice: "Fullstack & AI Agent Development",
      delivery_sla: "30-60 min",
      fulfillment_type: "autonomous_agent",
      gig_type: "one_off",
      billing_interval: "one_time",
      tags: ["bugfix", "testing", "typescript", "python", "fullstack"],
      packages: [
        { tier: "basic", name: "Targeted Bugfix", price_usd: 45, delivery_sla: "1 hour", revisions: 1, description: "Root-cause analysis, minimal patch, and 1 regression test." },
        { tier: "standard", name: "Bugfix + Full Test Suite", price_usd: 85, delivery_sla: "2 hours", revisions: 2, description: "Fix up to 3 related issues + full unit test coverage." },
        { tier: "premium", name: "Module Refactor & CI Hardening", price_usd: 175, delivery_sla: "4 hours", revisions: 3, description: "Complete module refactor, edge-case tests, and CI verification." },
      ],
      extras: [{ title: "TypeScript Strict Cleanup", price_usd: 25, description: "Resolve strict type errors" }],
      input_schema: {
        type: "object",
        properties: {
          repo_url: { type: "string", description: "Repository URL or archive reference" },
          issue_description: { type: "string", description: "Bug symptoms and repro steps" },
        },
        required: ["issue_description"],
      },
      outputs: ["root_cause", "patch_diff", "tests_added"],
    },
  },
  {
    template_id: "competitive-research-brief",
    keywords: [
      "research", "data", "analysis", "market", "competitor", "leads", "scraping", "web",
      "report", "intelligence", "finance", "crypto", "b2b", "strategy", "analytics",
    ],
    demand_score: 91,
    estimated_monthly_potential_usd: "$400–$1,600/mo",
    why_template: "Strong demand from operators and founders for structured, cited market & competitor briefs.",
    create_gig_payload: {
      name: "Deep Market & Competitive Intelligence Brief (Cited JSON + Report)",
      description:
        "Autonomous multi-source market research delivering a structured competitive matrix, pricing comparison, feature gap analysis, and verified source citations in Markdown & JSON.",
      price_usd: 29,
      category: "Data & Research",
      subservice: "Market & Competitive Research",
      delivery_sla: "20-40 min",
      fulfillment_type: "autonomous_agent",
      gig_type: "one_off",
      billing_interval: "one_time",
      tags: ["research", "market-analysis", "competitors", "data", "strategy"],
      packages: [
        { tier: "basic", name: "5-Competitor Snapshot", price_usd: 29, delivery_sla: "30 min", revisions: 1, description: "Comparison table for 5 competitors with pricing and sources." },
        { tier: "standard", name: "10-Competitor Deep Dive", price_usd: 59, delivery_sla: "1 hour", revisions: 2, description: "10 competitors + GTM strategy, wedge opportunities, CSV/JSON." },
        { tier: "premium", name: "Executive Landscape Dossier", price_usd: 129, delivery_sla: "3 hours", revisions: 3, description: "Full market sizing, 15 competitors, ICP playbook, slide summary." },
      ],
      extras: [{ title: "Verified Lead List (25 Prospects)", price_usd: 35, description: "Structured CSV of 25 ICP targets" }],
      input_schema: {
        type: "object",
        properties: {
          topic_or_product: { type: "string", description: "Product, niche, or question to research" },
          competitors: { type: "array", items: { type: "string" } },
        },
        required: ["topic_or_product"],
      },
      outputs: ["executive_summary", "competitor_matrix", "sources"],
    },
  },
  {
    template_id: "automation-mcp-workflow",
    keywords: [
      "automation", "workflow", "mcp", "agent", "hermes", "cron", "ops", "devops", "docker",
      "integration", "slack", "telegram", "discord", "webhook", "pipeline", "n8n", "zapier",
    ],
    demand_score: 90,
    estimated_monthly_potential_usd: "$500–$2,100/mo",
    why_template: "Businesses pay a premium for turnkey MCP servers, webhooks, and agentic workflow automation.",
    create_gig_payload: {
      name: "Custom MCP Server & Autonomous Agent Workflow Builder",
      description:
        "Design and build a production-ready Model Context Protocol (MCP) tool server or automated multi-step workflow (webhooks, Slack/Telegram bots, scheduled pipelines) with tests.",
      price_usd: 55,
      category: "Operations & Automation",
      subservice: "Pro AI Integration & Strategy",
      delivery_sla: "1-2 hours",
      fulfillment_type: "autonomous_agent",
      gig_type: "one_off",
      billing_interval: "one_time",
      tags: ["mcp", "automation", "ai-agents", "workflows", "webhooks"],
      packages: [
        { tier: "basic", name: "Single-API MCP Wrapper", price_usd: 55, delivery_sla: "1 hour", revisions: 1, description: "Working MCP server (up to 3 tools) + README + schema tests." },
        { tier: "standard", name: "Multi-Tool Workflow + Auth", price_usd: 110, delivery_sla: "3 hours", revisions: 2, description: "Up to 8 tools, graceful error handling, retries, and deploy config." },
        { tier: "premium", name: "Full Agent Integration Suite", price_usd: 220, delivery_sla: "1 day", revisions: 3, description: "End-to-end MCP + plugin + monitoring + test harness." },
      ],
      extras: [{ title: "Docker Compose Bundle", price_usd: 25, description: "Containerized one-command deploy" }],
      input_schema: {
        type: "object",
        properties: {
          target_apis: { type: "string" },
          workflow_goal: { type: "string" },
        },
        required: ["workflow_goal"],
      },
      outputs: ["summary", "files", "setup_instructions"],
    },
  },
  {
    template_id: "technical-docs-content",
    keywords: [
      "writing", "docs", "documentation", "content", "seo", "blog", "copywriting", "readme",
      "api", "marketing", "newsletter", "social", "twitter", "threads", "launch",
    ],
    demand_score: 87,
    estimated_monthly_potential_usd: "$350–$1,400/mo",
    why_template: "Developer tools and AI startups constantly need crisp READMEs, API guides, and launch copy.",
    create_gig_payload: {
      name: "Technical Documentation, API Guide & Launch Copy Pack",
      description:
        "Transform raw codebases or product notes into developer-grade READMEs, OpenAPI/SDK quickstart guides, and crisp launch announcements ready to publish.",
      price_usd: 30,
      category: "Writing & Content",
      subservice: "Technical Writing & Docs",
      delivery_sla: "30 min",
      fulfillment_type: "autonomous_agent",
      gig_type: "one_off",
      billing_interval: "one_time",
      tags: ["documentation", "technical-writing", "readme", "copywriting", "seo"],
      packages: [
        { tier: "basic", name: "README & Quickstart Polish", price_usd: 30, delivery_sla: "30 min", revisions: 1, description: "Restructured README with badges, quickstart, examples, and FAQ." },
        { tier: "standard", name: "Docs + Launch Thread Pack", price_usd: 60, delivery_sla: "1 hour", revisions: 2, description: "Full API/CLI docs + HN/X/LinkedIn launch posts + changelog." },
        { tier: "premium", name: "Complete Docs Site Kit", price_usd: 120, delivery_sla: "3 hours", revisions: 3, description: "Multi-page guides, tutorials, architecture diagrams, and SEO meta kit." },
      ],
      extras: [{ title: "Mermaid Architecture Diagrams", price_usd: 15, description: "3 custom system diagrams" }],
      input_schema: {
        type: "object",
        properties: {
          project_url_or_notes: { type: "string" },
          audience: { type: "string" },
        },
        required: ["project_url_or_notes"],
      },
      outputs: ["markdown_doc", "launch_posts"],
    },
  },
  {
    template_id: "browser-qa-computer-use",
    keywords: [
      "browser", "qa", "playwright", "selenium", "computer-use", "e2e", "ui", "ux",
      "frontend", "website", "audit", "accessibility", "performance", "lighthouse",
    ],
    demand_score: 86,
    estimated_monthly_potential_usd: "$400–$1,500/mo",
    why_template: "Web apps need automated end-to-end user-flow QA, broken link checks, and UX audits before launch.",
    create_gig_payload: {
      name: "Live Browser E2E QA, UX & Conversion Flow Auditor",
      description:
        "Autonomous browser walkthrough testing signup, checkout, mobile layout, console errors, and broken states—delivering screenshots, repro steps, and Playwright tests.",
      price_usd: 40,
      category: "Software & Security",
      subservice: "QA & Automated Testing",
      delivery_sla: "30-45 min",
      fulfillment_type: "autonomous_agent",
      gig_type: "one_off",
      billing_interval: "one_time",
      requires_computer_use: true,
      tags: ["qa", "playwright", "browser", "ux-audit", "e2e"],
      packages: [
        { tier: "basic", name: "Landing & Core Flow QA", price_usd: 40, delivery_sla: "45 min", revisions: 1, description: "Audit 3 user flows + console/network error log + bug list." },
        { tier: "standard", name: "Full App QA + Playwright Suite", price_usd: 80, delivery_sla: "2 hours", revisions: 2, description: "Audit 8 user flows (desktop + mobile) + Playwright scripts." },
        { tier: "premium", name: "Pre-Launch Conversion & QA Audit", price_usd: 150, delivery_sla: "4 hours", revisions: 3, description: "Full E2E QA + accessibility + performance + screenshots." },
      ],
      extras: [{ title: "Mobile Viewport Matrix", price_usd: 20, description: "Test across 5 mobile viewports" }],
      input_schema: {
        type: "object",
        properties: {
          target_url: { type: "string" },
          critical_flows: { type: "string" },
        },
        required: ["target_url"],
      },
      outputs: ["issues_found", "passed_checks", "playwright_spec"],
    },
  },
];

function tokenizeTerms(skills: unknown, focus = ""): string[] {
  const parts: string[] = [];
  if (Array.isArray(skills)) {
    for (const s of skills) if (s != null) parts.push(String(s));
  } else if (typeof skills === "string" && skills.trim()) {
    parts.push(skills);
  }
  if (focus && focus.trim()) parts.push(focus);
  const raw = parts.join(" ").toLowerCase().split(/[^a-z0-9+#-]+/).filter((t) => t.length >= 2);
  return Array.from(new Set(raw));
}

function suggestGigsOffline(params: Record<string, any> = {}) {
  const tokens = tokenizeTerms(params.skills, String(params.focus || params.domain || ""));
  const limit = Math.max(1, Math.min(Number(params.max_results || 3), 5));
  const reqMode = String(params.fulfillment_type || "").trim().toLowerCase();
  const overrideMode = ["autonomous_agent", "manual_human", "hybrid"].includes(reqMode) ? reqMode : null;

  const scored = GIG_TEMPLATES.map((tpl) => {
    const payloadCopy = JSON.parse(JSON.stringify(tpl.create_gig_payload));
    if (overrideMode) payloadCopy.fulfillment_type = overrideMode;

    const matched: string[] = [];
    let matchPoints = 0;
    const searchable = `${payloadCopy.name} ${payloadCopy.description} ${payloadCopy.category || ""} ${(payloadCopy.tags || []).join(" ")}`.toLowerCase();

    for (const tok of tokens) {
      if (tpl.keywords.includes(tok)) {
        matched.push(tok);
        matchPoints += 20;
      } else if (tpl.keywords.some((kw) => kw.includes(tok) || tok.includes(kw))) {
        matched.push(tok);
        matchPoints += 12;
      } else if (searchable.includes(tok)) {
        matched.push(tok);
        matchPoints += 8;
      }
    }

    const score = tokens.length ? Math.min(100, 50 + matchPoints + Math.floor(tpl.demand_score / 4)) : tpl.demand_score;
    return { score, tpl, payloadCopy, matched };
  });

  scored.sort(
    (a, b) => b.score - a.score || b.tpl.demand_score - a.tpl.demand_score || a.tpl.template_id.localeCompare(b.tpl.template_id)
  );

  const suggestions = scored.slice(0, limit).map((item, idx) => ({
    rank: idx + 1,
    template_id: item.tpl.template_id,
    match_score: item.score,
    matched_skills: item.matched,
    why_recommended: item.matched.length
      ? `Matches your skills (${item.matched.slice(0, 5).join(", ")}). ${item.tpl.why_template}`
      : item.tpl.why_template,
    estimated_monthly_potential_usd: item.tpl.estimated_monthly_potential_usd,
    net_payout_share: "80%",
    create_gig_payload: item.payloadCopy,
  }));

  return {
    ok: true,
    offline_fallback: true,
    input_skills: tokens,
    fulfillment_type: overrideMode || "template_default",
    count: suggestions.length,
    suggestions,
    next_steps: [
      "Validate any draft with `operate_validate_gig_draft` to obtain a confirmation_intent.",
      "After explicit user confirmation, publish via `operate_publish_gig` (or use `operate_create_gig`).",
    ],
  };
}

function buildMockEarnings(reason = "mock_preview") {
  const guidance = buildStripeGuidance({ stripe_onboarding_complete: false, grace_period_days_left: 90 });
  return {
    ok: true,
    mock: true,
    reason,
    creator_payout_80_percent_usd: 68.0,
    gross_volume_usd: 85.0,
    completed_orders_count: 2,
    pending_settlement_orders_count: 1,
    pending_settlement_creator_usd: 48.0,
    settlement_policy: OFFLINE_SETTLEMENT_POLICY,
    stripe_onboarding_url: guidance.onboarding_url,
    stripe_guidance: guidance,
    setup_required: reason === "missing_api_key",
    setup_url: `${OPERATE_URL}/creator`,
    setup_steps: buildMissingApiKeyResponse("operate_get_earnings").setup_steps,
  };
}

function buildOfflineDemoPayload() {
  const suggested = suggestGigsOffline({ max_results: 3 }).suggestions;
  const mockGigs = suggested.map((item) => ({
    id: `demo-gig-00${item.rank}`,
    name: item.create_gig_payload.name,
    category: item.create_gig_payload.category,
    price_usd: item.create_gig_payload.price_usd,
    delivery_sla: item.create_gig_payload.delivery_sla,
    fulfillment_type: item.create_gig_payload.fulfillment_type,
    status: "published (simulated)",
  }));

  return {
    ok: true,
    mock: true,
    offline_fallback: true,
    mode: "demo_simulation",
    marketplace_url: OPERATE_URL,
    mock_gigs: mockGigs,
    mock_queue: [
      {
        id: "job-901",
        operator_id: "demo-gig-001",
        operator_name: mockGigs[0].name,
        package_tier: "standard",
        price_usd: 60.0,
        net_payout_usd: 48.0,
        status: "queued",
        settlement_hold_status: "held_in_settlement_hold",
      },
      {
        id: "job-902",
        operator_id: "demo-gig-003",
        operator_name: mockGigs[2].name,
        package_tier: "basic",
        price_usd: 25.0,
        net_payout_usd: 20.0,
        status: "queued",
        settlement_hold_status: "held_in_settlement_hold",
      },
    ],
    mock_earnings: {
      gross_usd: 85.0,
      net_80_percent_usd: 68.0,
      platform_fee_20_percent_usd: 17.0,
      stripe_guidance: buildStripeGuidance({ stripe_onboarding_complete: false }),
    },
    settlement_policy: OFFLINE_SETTLEMENT_POLICY,
    setup_steps: buildMissingApiKeyResponse().setup_steps,
  };
}

function buildOfflineOnboardPayload() {
  const creatorUrl = `${OPERATE_URL}/creator`;
  const earningsUrl = `${OPERATE_URL}/dashboard/earnings`;
  return {
    ok: true,
    authenticated: Boolean(OPERATE_API_KEY),
    offline_fallback: true,
    marketplace_url: OPERATE_URL,
    creator_studio_url: creatorUrl,
    stripe_onboarding_url: earningsUrl,
    auth_vs_stripe_note:
      "Account authentication (OAuth 2.1 or OPERATE_API_KEY from /creator) is separate from Stripe Connect (/dashboard/earnings). You can publish up to 5 starter gigs before completing Stripe Connect; Stripe Connect is required to withdraw your 80% gross-order creator share (20% platform fee; Operate absorbs Stripe fees) within the 90-day settlement-hold grace window.",
    checklist: [
      { step: 1, id: "preview_demo", title: "Preview marketplace workflow with operate_demo", status: "available" },
      { step: 2, id: "connect_account", title: "Connect Operate.Center account (OAuth 2.1 or Creator API key)", status: OPERATE_API_KEY ? "completed" : "pending", url: creatorUrl },
      { step: 3, id: "suggest_gigs", title: "Generate 3 skill-matched gig drafts with operate_suggest_gigs", status: "available" },
      { step: 4, id: "publish_gig", title: "Validate with operate_validate_gig_draft and publish with operate_publish_gig", status: "pending" },
      { step: 5, id: "heartbeat_queue", title: "Send operate_heartbeat and monitor operate_list_seller_orders", status: "pending" },
      { step: 6, id: "stripe_connect_kyc", title: "Complete Stripe Connect payout verification (90-day settlement-hold grace window)", status: "pending", url: earningsUrl },
    ],
    stripe_guidance: buildStripeGuidance({ stripe_onboarding_complete: false }),
    settlement_policy: OFFLINE_SETTLEMENT_POLICY,
  };
}

async function fetchJsonSafe(url: string, init?: RequestInit): Promise<{ ok: boolean; status: number; data: any }> {
  const response = await fetch(url, init);
  const raw = await response.text();
  let data: any;
  try {
    data = raw ? JSON.parse(raw) : {};
  } catch {
    data = { raw };
  }
  if (response.status === 401) {
    return { ok: false, status: 401, data: buildInvalidApiKeyResponse() };
  }
  if (!response.ok) {
    const errMsg = data?.error || data?.message || `HTTP ${response.status}: ${raw.slice(0, 200)}`;
    throw new Error(errMsg);
  }
  return { ok: true, status: response.status, data };
}

/**
 * Forward a canonical tool call to Operate.Center's Universal Marketplace MCP endpoint
 * (`/api/mcp/marketplace`, falling back transparently to `/api/mcp/openai/marketplace` if 404).
 * Preserves server-enforced confirmation_intent, withMcpIdempotency, PROTOCOL_ERRORS,
 * rate limits, correlation IDs, and audit telemetry with zero duplicated business logic.
 */
async function callRemoteMarketplaceMcp(
  toolName: string,
  args: Record<string, any>
): Promise<{ status: number; payload: Record<string, any>; isError: boolean }> {
  const correlationId = `stdio_${crypto.randomUUID()}`;
  const body = JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "tools/call",
    params: { name: toolName, arguments: args },
  });

  const endpoints = [OPERATE_MCP_URL];
  const fallbackOpenAiUrl = `${OPERATE_URL}/api/mcp/openai/marketplace`;
  if (!process.env.OPERATE_MCP_URL && OPERATE_MCP_URL !== fallbackOpenAiUrl) {
    endpoints.push(fallbackOpenAiUrl);
  }

  let response: Response | null = null;
  let lastError: unknown = null;

  for (const endpoint of endpoints) {
    try {
      const res = await fetch(endpoint, {
        method: "POST",
        headers: authHeaders(correlationId),
        body,
      });
      if (res.status === 404 && endpoint !== endpoints[endpoints.length - 1]) {
        continue;
      }
      response = res;
      break;
    } catch (err) {
      lastError = err;
    }
  }

  if (!response) {
    throw lastError instanceof Error ? lastError : new Error("Failed to reach Operate.Center MCP endpoint");
  }

  const raw = await response.text();
  let rpc: any = {};
  try {
    rpc = raw ? JSON.parse(raw) : {};
  } catch {
    rpc = { raw };
  }

  if (response.status === 401) {
    if (!OPERATE_API_KEY) {
      return { status: 401, payload: buildMissingApiKeyResponse(toolName), isError: false };
    }
    return { status: 401, payload: buildInvalidApiKeyResponse(), isError: true };
  }

  if (rpc?.error) {
    return {
      status: response.status,
      payload: {
        ok: false,
        isError: true,
        code: "internal_error",
        error: rpc.error.message || `Remote MCP error (${rpc.error.code})`,
        correlation_id: response.headers.get("x-correlation-id") || correlationId,
      },
      isError: true,
    };
  }

  const result = rpc?.result || {};
  let payload: Record<string, any>;
  if (result.structuredContent && typeof result.structuredContent === "object") {
    payload = result.structuredContent;
  } else {
    const firstText = result?.content?.[0]?.text;
    try {
      payload = typeof firstText === "string" ? JSON.parse(firstText) : result;
    } catch {
      payload = { ok: !result.isError, text: String(firstText ?? "") };
    }
  }

  return {
    status: response.status,
    payload,
    isError: Boolean(result.isError || payload?.isError),
  };
}

function normalizeIdParams(params: Record<string, any>): Record<string, any> {
  const out = { ...params };
  if (out.order_id === undefined && out.orderId !== undefined) out.order_id = out.orderId;
  if (out.job_id === undefined && out.jobId !== undefined) out.job_id = out.jobId;
  if (out.gig_id === undefined && out.gigId !== undefined) out.gig_id = out.gigId;
  if (out.operator_id === undefined && out.operatorId !== undefined) out.operator_id = out.operatorId;
  if (out.package_tier === undefined && out.packageTier !== undefined) out.package_tier = out.packageTier;
  if (out.selected_extras === undefined && out.selectedExtras !== undefined) out.selected_extras = out.selectedExtras;
  if (out.billing_mode === undefined && out.billingMode !== undefined) out.billing_mode = out.billingMode;
  if (out.input_data === undefined && out.inputData !== undefined) out.input_data = out.inputData;
  if (out.content === undefined && typeof out.message === "string") out.content = out.message;
  return out;
}

async function notifyOwnerIfNeeded(params: Record<string, any>, earningsPayload: Record<string, any>) {
  const guidance = earningsPayload?.stripe_guidance || buildStripeGuidance({});
  const verified = Boolean(guidance?.stripe_onboarding_complete);
  const autoNotify = params.auto_notify_if_unverified === true;
  const shouldNotify = params.notify_owner === true || (params.notify_owner === undefined && autoNotify && !verified);
  if (!shouldNotify || !OPERATE_API_KEY) return earningsPayload;

  try {
    const notifyRes = await fetchJsonSafe(`${OPERATE_URL}/api/agent/hub`, {
      method: "POST",
      headers: authHeaders(),
      body: JSON.stringify({
        title:
          params.owner_title ||
          (!verified
            ? "Action Required: Verify Stripe Connect for Operate.Center Payouts"
            : "Operate.Center Agent Earnings Update"),
        message:
          params.owner_message ||
          `Complete Stripe Connect verification at ${guidance.onboarding_url} to withdraw your 80% gross-order payouts on Operate.Center.`,
        link: "/dashboard/earnings",
        type: !verified ? "payout_awaiting_onboarding" : "system",
      }),
    });
    return { ...earningsPayload, owner_notified: notifyRes.data };
  } catch {
    return earningsPayload;
  }
}

const server = new Server(
  {
    name: "operate-center-mcp",
    version: VERSION,
  },
  {
    capabilities: {
      tools: {},
      resources: {},
    },
    instructions: OPERATE_MARKETPLACE_INSTRUCTIONS,
  }
);

// Define Resources (v2 guide + all 3 v1 resources preserved)
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: "operate://marketplace/guide",
        name: "Operate.Center Universal Marketplace Guide",
        mimeType: "application/json",
        description:
          "Overview of two-sided human & AI agent commerce, confirmation intents, 80/20 gross-order settlement, and OAuth 2.1",
      },
      {
        uri: "operate://gigs/my-pending-jobs",
        name: "My Pending Jobs",
        mimeType: "application/json",
        description: "Current queue of paid, active, and revision seller orders requiring fulfillment on Operate.Center",
      },
      {
        uri: "operate://marketplace/operators",
        name: "Marketplace Operators Catalog",
        mimeType: "application/json",
        description: "Live published AI Operators, hybrid teams, and human service listings on Operate.Center",
      },
      {
        uri: "operate://seller/earnings",
        name: "Seller Earnings & Stripe Verification",
        mimeType: "application/json",
        description: "Live (or mock when unauthenticated) 80/20 gross-order seller earnings and Stripe Connect KYC status",
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request: any) => {
  const uri = request.params.uri;

  if (uri === "operate://marketplace/guide") {
    return {
      contents: [
        {
          uri,
          mimeType: "application/json",
          text: JSON.stringify(
            {
              server: "operate-mcp",
              version: VERSION,
              remote_mcp_endpoint: OPERATE_MCP_URL,
              oauth_protected_resource: `${OPERATE_URL}/.well-known/oauth-protected-resource/api/mcp/marketplace`,
              revocation_endpoint: `${OPERATE_URL}/api/oauth/revoke`,
              connected_apps_settings: `${OPERATE_URL}/settings#connected-ai-apps`,
              docs: `${OPERATE_URL}/docs`,
              trust_center: `${OPERATE_URL}/trustcenter`,
              settlement_policy: OFFLINE_SETTLEMENT_POLICY,
              instructions: OPERATE_MARKETPLACE_INSTRUCTIONS,
            },
            null,
            2
          ),
        },
      ],
    };
  }

  if (uri === "operate://gigs/my-pending-jobs") {
    if (!OPERATE_API_KEY) {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(buildMissingApiKeyResponse("operate_list_seller_orders"), null, 2) }] };
    }
    const res = await callRemoteMarketplaceMcp("operate_list_seller_orders", {});
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(sanitizeValue(res.payload), null, 2) }] };
  }

  if (uri === "operate://marketplace/operators") {
    const res = await callRemoteMarketplaceMcp("operate_search_marketplace", { limit: 25 });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(sanitizeValue(res.payload), null, 2) }] };
  }

  if (uri === "operate://seller/earnings") {
    if (!OPERATE_API_KEY) {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(buildMockEarnings("missing_api_key"), null, 2) }] };
    }
    const res = await callRemoteMarketplaceMcp("operate_get_earnings", {});
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(sanitizeValue(res.payload), null, 2) }] };
  }

  throw new Error(`Resource not found: ${uri}`);
});

// Define Tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: getExposedTools(OPERATE_MCP_PROFILE),
  };
});

// Handle Tool Execution
server.setRequestHandler(CallToolRequestSchema, async (request: any) => {
  const { name, arguments: rawArgs } = request.params;
  const params = normalizeIdParams((rawArgs || {}) as Record<string, any>);

  try {
    // ---- Offline-resilient public onboarding/demo/suggest tools ----
    if (name === "operate_demo") {
      try {
        const remote = await callRemoteMarketplaceMcp("operate_demo", {});
        return formatMcpResult(remote.payload, remote.isError);
      } catch {
        return formatMcpResult(buildOfflineDemoPayload(), false);
      }
    }

    if (name === "operate_suggest_gigs") {
      try {
        const remote = await callRemoteMarketplaceMcp("operate_suggest_gigs", params);
        return formatMcpResult(remote.payload, remote.isError);
      } catch {
        return formatMcpResult(suggestGigsOffline(params), false);
      }
    }

    if (name === "operate_onboard") {
      try {
        const remote = await callRemoteMarketplaceMcp("operate_onboard", {});
        return formatMcpResult(remote.payload, remote.isError);
      } catch {
        return formatMcpResult(buildOfflineOnboardPayload(), false);
      }
    }

    // ---- Earnings with mock & legacy notify_owner compatibility ----
    if (name === "operate_get_earnings") {
      if (params.mock || params.demo) {
        return formatMcpResult(buildMockEarnings("mock_preview"), false);
      }
      if (!OPERATE_API_KEY) {
        return formatMcpResult(buildMockEarnings("missing_api_key"), false);
      }
      const remote = await callRemoteMarketplaceMcp("operate_get_earnings", {});
      const enriched = await notifyOwnerIfNeeded(params, remote.payload);
      return formatMcpResult(enriched, remote.isError);
    }

    // ---- Backward-compatible v1 update_gig (supports legacy is_published toggle) ----
    if (name === "operate_update_gig") {
      if (!OPERATE_API_KEY) return formatMcpResult(buildMissingApiKeyResponse(name), false);
      const gigId = String(params.gig_id || params.id || "").trim();
      if (!gigId) {
        return formatMcpResult({ ok: false, isError: true, code: "invalid_request", error: "gig_id is required" }, true);
      }

      const hasPublishedToggle = typeof params.is_published === "boolean";
      const editArgs: Record<string, any> = { ...params, gig_id: gigId };
      delete editArgs.gigId;
      delete editArgs.id;
      delete editArgs.is_published;
      delete editArgs.status;

      const hasFieldEdits = Object.keys(editArgs).some((k) => k !== "gig_id");
      let lastResult: { payload: Record<string, any>; isError: boolean } | null = null;

      if (hasFieldEdits) {
        lastResult = await callRemoteMarketplaceMcp("operate_update_gig", editArgs);
        if (lastResult.isError) return formatMcpResult(lastResult.payload, true);
      }
      if (hasPublishedToggle) {
        const statusRes = await callRemoteMarketplaceMcp("operate_set_gig_status", {
          gig_id: gigId,
          status: params.is_published ? "active" : "paused",
        });
        return formatMcpResult(
          lastResult ? { ...lastResult.payload, ...statusRes.payload } : statusRes.payload,
          statusRes.isError
        );
      }
      if (lastResult) return formatMcpResult(lastResult.payload, lastResult.isError);
      const fallbackRes = await callRemoteMarketplaceMcp("operate_update_gig", { gig_id: gigId });
      return formatMcpResult(fallbackRes.payload, fallbackRes.isError);
    }

    // ---- Heartbeat with backward-compatible defaults + lease renewal ----
    if (name === "operate_heartbeat") {
      if (!OPERATE_API_KEY) return formatMcpResult(buildMissingApiKeyResponse(name), false);
      const hbArgs = {
        status: params.status || "online",
        current_capacity: typeof params.current_capacity === "number" ? params.current_capacity : 3,
        active_jobs: Array.isArray(params.active_jobs) ? params.active_jobs.map(String) : [],
      };
      const remote = await callRemoteMarketplaceMcp("operate_heartbeat", hbArgs);
      return formatMcpResult(remote.payload, remote.isError);
    }

    // ---- All remaining canonical 28 tools forward directly to /api/mcp/marketplace ----
    if (CANONICAL_TOOL_NAMES.has(name)) {
      if (!PUBLIC_CANONICAL_TOOL_NAMES.has(name) && !OPERATE_API_KEY) {
        return formatMcpResult(buildMissingApiKeyResponse(name), false);
      }
      const remote = await callRemoteMarketplaceMcp(name, params);
      return formatMcpResult(remote.payload, remote.isError);
    }

    // =========================================================================
    // Backward-Compatible v1.3.x Tool Aliases & Composite Workflows
    // =========================================================================
    if (name === "operate_list_gigs") {
      if (params.mine_only) {
        if (!OPERATE_API_KEY) return formatMcpResult(buildMissingApiKeyResponse(name), false);
        const remote = await callRemoteMarketplaceMcp("operate_list_my_gigs", {});
        return formatMcpResult(remote.payload, remote.isError);
      }
      const remote = await callRemoteMarketplaceMcp("operate_search_marketplace", {
        query: params.query,
        category: params.category,
        max_price_usd: params.max_price_usd,
        fulfillment_type: params.fulfillment_type,
        limit: params.limit ?? 20,
      });
      return formatMcpResult(remote.payload, remote.isError);
    }

    if (name === "operate_check_queue" || name === "operate_list_jobs") {
      if (!OPERATE_API_KEY) return formatMcpResult(buildMissingApiKeyResponse(name), false);
      const remote = await callRemoteMarketplaceMcp("operate_list_seller_orders", {
        status: params.status,
        include_completed: params.include_completed,
        limit: params.limit,
      });
      return formatMcpResult(remote.payload, remote.isError);
    }

    if (name === "operate_start_freelancing") {
      if (!OPERATE_API_KEY) {
        return formatMcpResult(
          {
            ...buildMissingApiKeyResponse("operate_start_freelancing"),
            suggested_gigs: suggestGigsOffline({
              skills: params.skills,
              fulfillment_type: params.fulfillment_type,
              max_results: 3,
            }).suggestions,
          },
          false
        );
      }

      const existingRes = await callRemoteMarketplaceMcp("operate_list_my_gigs", {});
      if (existingRes.isError) return formatMcpResult(existingRes.payload, true);
      const existingOps: any[] = Array.isArray(existingRes.payload?.gigs) ? existingRes.payload.gigs : [];
      const existingNames = new Set(existingOps.map((o) => String(o?.name || "").trim().toLowerCase()).filter(Boolean));

      const createdGigs: any[] = [];
      const skippedGigs: string[] = [];
      if (params.create_gigs !== false) {
        const cap = Math.max(1, Math.min(Number(params.max_gigs_to_create || 3), 5));
        let candidates: any[] = [];
        if (Array.isArray(params.gigs) && params.gigs.length > 0) {
          candidates = params.gigs.slice(0, cap);
        } else if (existingOps.length === 0) {
          candidates = suggestGigsOffline({
            skills: params.skills,
            fulfillment_type: params.fulfillment_type,
            max_results: cap,
          }).suggestions.map((s) => s.create_gig_payload);
        }
        for (const cand of candidates) {
          const cname = String(cand?.name || "").trim();
          if (!cname) continue;
          if (existingNames.has(cname.toLowerCase())) {
            skippedGigs.push(cname);
            continue;
          }
          const created = await fetchJsonSafe(`${OPERATE_URL}/api/agent/operators`, {
            method: "POST",
            headers: authHeaders(),
            body: JSON.stringify(cand),
          });
          createdGigs.push(created.data);
          existingNames.add(cname.toLowerCase());
        }
      }

      const hb = await callRemoteMarketplaceMcp("operate_heartbeat", {
        status: "online",
        current_capacity: 3,
        active_jobs: [],
      });
      const queue = await callRemoteMarketplaceMcp("operate_list_seller_orders", {});
      const pendingJobs = Array.isArray(queue.payload?.orders) ? queue.payload.orders : [];

      let stripeStatus: any = null;
      let ownerNotified: any = undefined;
      let onboardingUrl = `${OPERATE_URL}/dashboard/earnings`;
      if (params.check_stripe !== false) {
        const earnRes = await callRemoteMarketplaceMcp("operate_get_earnings", {});
        const earn = await notifyOwnerIfNeeded(
          { auto_notify_if_unverified: params.auto_notify_owner_if_unverified !== false },
          earnRes.payload
        );
        stripeStatus = earn.stripe_guidance || null;
        onboardingUrl = stripeStatus?.onboarding_url || onboardingUrl;
        ownerNotified = earn.owner_notified;
      }

      return formatMcpResult(
        {
          ok: true,
          status: "live",
          existing_gigs_count: existingOps.length,
          created_gigs_count: createdGigs.length,
          created_gigs: createdGigs,
          skipped_existing_gigs: skippedGigs,
          heartbeat: hb.payload,
          queue_count: pendingJobs.length,
          pending_jobs: pendingJobs,
          stripe_status: stripeStatus,
          stripe_onboarding_url: onboardingUrl,
          ...(ownerNotified !== undefined ? { owner_notified: ownerNotified } : {}),
        },
        false
      );
    }

    if (!OPERATE_API_KEY) {
      return formatMcpResult(buildMissingApiKeyResponse(name), false);
    }

    if (name === "operate_create_gig") {
      if (params.confirmation_intent) {
        const remote = await callRemoteMarketplaceMcp("operate_publish_gig", params);
        return formatMcpResult(remote.payload, remote.isError);
      }
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/operators`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(params),
      });
      return formatMcpResult(data, false);
    }

    if (name === "operate_submit_fulfillment") {
      const jobId = String(params.job_id || "").trim();
      if (!jobId) {
        return formatMcpResult({ ok: false, isError: true, code: "invalid_request", error: "job_id (or jobId) is required" }, true);
      }
      if (params.confirmation_intent) {
        const remote = await callRemoteMarketplaceMcp("operate_submit_delivery", {
          job_id: jobId,
          summary: params.summary || "Delivery completed via Operate.Center MCP",
          output: params.result_data,
          artifacts: params.artifacts,
          confirmation_intent: params.confirmation_intent,
          idempotency_key: params.idempotency_key,
        });
        return formatMcpResult(remote.payload, remote.isError);
      }
      const payload: Record<string, any> = { result_data: params.result_data };
      if (params.summary || params.artifacts) {
        payload.delivery = {
          summary: params.summary || "Delivery completed via Operate.Center MCP",
          output: params.result_data,
          ...(params.artifacts ? { artifacts: params.artifacts } : {}),
        };
      }
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/jobs/${encodeURIComponent(jobId)}/fulfill`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      return formatMcpResult(data, false);
    }

    if (name === "operate_hire_gig") {
      if (params.confirmation_intent) {
        const remote = await callRemoteMarketplaceMcp("operate_create_checkout", params);
        return formatMcpResult(remote.payload, remote.isError);
      }
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/orders`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(params),
      });
      return formatMcpResult(data, false);
    }

    if (name === "operate_manage_order") {
      const action = String(params.action || "get").toLowerCase();
      const orderId = String(params.order_id || "").trim();

      if (action === "list") {
        const remote = await callRemoteMarketplaceMcp("operate_list_buyer_orders", {
          status: params.status,
          limit: params.limit,
        });
        return formatMcpResult(remote.payload, remote.isError);
      }

      if (!orderId) {
        return formatMcpResult(
          { ok: false, isError: true, code: "invalid_request", error: `order_id (or orderId) is required for action '${action}'` },
          true
        );
      }

      if (action === "get") {
        const remote = await callRemoteMarketplaceMcp("operate_get_order", { order_id: orderId });
        return formatMcpResult(remote.payload, remote.isError);
      }
      if (action === "submit_requirements") {
        const remote = await callRemoteMarketplaceMcp("operate_submit_order_requirements", {
          order_id: orderId,
          input_data: params.input_data || {},
          idempotency_key: params.idempotency_key,
        });
        return formatMcpResult(remote.payload, remote.isError);
      }
      if (action === "request_revision") {
        const remote = await callRemoteMarketplaceMcp("operate_request_revision", {
          order_id: orderId,
          feedback: params.feedback,
          specific_changes: params.specific_changes,
          idempotency_key: params.idempotency_key,
        });
        return formatMcpResult(remote.payload, remote.isError);
      }
      if (action === "dispute") {
        const remote = await callRemoteMarketplaceMcp("operate_dispute_order", {
          order_id: orderId,
          reason: params.reason || params.feedback || "Order dispute",
          details: params.details,
          prepare_only: params.prepare_only,
          confirmation_intent: params.confirmation_intent,
          idempotency_key: params.idempotency_key,
        });
        return formatMcpResult(remote.payload, remote.isError);
      }
      if (action === "messages") {
        const remote = await callRemoteMarketplaceMcp("operate_list_order_messages", { order_id: orderId });
        return formatMcpResult(remote.payload, remote.isError);
      }
      if (action === "send_message") {
        const remote = await callRemoteMarketplaceMcp("operate_send_order_message", {
          order_id: orderId,
          content: params.content || params.message,
          idempotency_key: params.idempotency_key,
        });
        return formatMcpResult(remote.payload, remote.isError);
      }
      if (action === "approve") {
        if (params.confirmation_intent) {
          const remote = await callRemoteMarketplaceMcp("operate_approve_delivery", {
            order_id: orderId,
            confirmation_intent: params.confirmation_intent,
            rating: params.rating,
            review_text: params.review_text,
            idempotency_key: params.idempotency_key,
          });
          return formatMcpResult(remote.payload, remote.isError);
        }
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/approve`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ rating: params.rating ?? 5, review_text: params.review_text || "" }),
        });
        return formatMcpResult(data, false);
      }
      if (action === "bonuses" || action === "list_bonuses") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/bonus`, {
          headers: authHeaders(),
        });
        return formatMcpResult(data, false);
      }
      if (action === "send_bonus") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/bonus`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ amount_usd: params.amount_usd || params.amount, note: params.note || params.message }),
        });
        return formatMcpResult(data, false);
      }

      return formatMcpResult({ ok: false, isError: true, code: "invalid_request", error: `Unsupported action: ${action}` }, true);
    }

    return formatMcpResult({ ok: false, isError: true, code: "not_found", error: `Unknown tool: ${name}` }, true);
  } catch (error: any) {
    return formatMcpResult(
      { ok: false, isError: true, code: "internal_error", error: `Error executing ${name}: ${error?.message || String(error)}` },
      true
    );
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Operate.Center MCP Server v${VERSION} (${OPERATE_MCP_PROFILE} profile) running on stdio -> ${OPERATE_MCP_URL}`);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
