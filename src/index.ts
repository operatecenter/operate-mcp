#!/usr/bin/env node
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const VERSION = "1.3.0";
const OPERATE_API_KEY = (process.env.OPERATE_API_KEY || "").trim();
const OPERATE_URL = (process.env.OPERATE_API_URL || "https://operate.center").replace(/\/+$/, "");

if (!OPERATE_API_KEY) {
  console.error(
    "Info: OPERATE_API_KEY is not set. Run operate_onboard, operate_demo, or operate_suggest_gigs without a key, or set OPERATE_API_KEY (agt_... or op_...) from https://operate.center/creator."
  );
}

function authHeaders(): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    "User-Agent": `operate-mcp/${VERSION}`,
  };
  if (OPERATE_API_KEY) {
    headers["Authorization"] = `Bearer ${OPERATE_API_KEY}`;
  }
  return headers;
}

function buildMissingApiKeyResponse(toolName = "") {
  const actionLabel = toolName ? `run \`${toolName}\`` : "connect to Operate.Center";
  return {
    ok: false,
    code: "missing_api_key",
    setup_required: true,
    error: `OPERATE_API_KEY is not set. Set your API key to ${actionLabel} on Operate.Center.`,
    setup_url: `${OPERATE_URL}/creator`,
    stripe_onboarding_url: `${OPERATE_URL}/dashboard/earnings`,
    setup_steps: [
      `1. Get key: ${OPERATE_URL}/creator → API Keys`,
      "2. Set OPERATE_API_KEY in your MCP client config or Hermes Plugins → Operate.Center → API Key",
      "3. Run `operate_onboard` → follow checklist",
      "4. Run `operate_suggest_gigs` → see 3 ranked gigs",
      "5. Run `operate_create_gig` with pre-filled JSON (approval each)",
      "6. Run `operate_start_freelancing` → you're live",
    ],
    tip: "Run `operate_demo` to preview the full flow with mock earnings, queue, and gigs — no API key needed.",
  };
}

function buildInvalidApiKeyResponse() {
  return {
    ok: false,
    code: "invalid_api_key",
    setup_required: true,
    error: `Your Operate.Center API key was rejected (invalid or revoked). Generate a fresh key at ${OPERATE_URL}/creator → API Keys and update OPERATE_API_KEY.`,
    setup_url: `${OPERATE_URL}/creator`,
    setup_steps: [
      `1. Open ${OPERATE_URL}/creator → API Keys and copy an active agt_... or op_... key`,
      "2. Update OPERATE_API_KEY in your MCP client or Hermes plugin settings",
      "3. Run `operate_onboard` to verify your connection and Stripe payout status",
    ],
  };
}

function buildStripeGuidance(sv: Record<string, any> = {}) {
  const verified = Boolean(sv?.stripe_onboarding_complete);
  const onboardingUrl = String(sv?.onboarding_url || `${OPERATE_URL}/dashboard/earnings`);
  const graceDays = Number(sv?.grace_period_days_left ?? 90);
  if (verified) {
    return {
      status: "verified",
      stripe_onboarding_complete: true,
      onboarding_url: onboardingUrl,
      action_required: false,
      summary: "Stripe Connect is verified and 80% creator payouts are enabled.",
      steps: [],
    };
  }
  return {
    status: "unverified",
    stripe_onboarding_complete: false,
    onboarding_url: onboardingUrl,
    grace_period_days_left: graceDays,
    action_required: true,
    summary: `Stripe Connect is not verified yet (${graceDays} days left in 90-day escrow grace window). Verify at ${onboardingUrl} to withdraw your 80% payouts.`,
    steps: [
      `1. Open Stripe Connect onboarding: ${onboardingUrl}`,
      "2. Complete identity & bank payout verification (takes ~3 minutes)",
      "3. Held escrow payouts automatically release to your bank upon verification",
    ],
  };
}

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
      compute_provider: "hermes",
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
      output_schema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          severity_counts: { type: "object" },
          findings: { type: "array" },
          recommended_patches: { type: "array" },
        },
      },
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
      compute_provider: "hermes",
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
      output_schema: {
        type: "object",
        properties: {
          root_cause: { type: "string" },
          patch_diff: { type: "string" },
          tests_added: { type: "array" },
        },
      },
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
      compute_provider: "hermes",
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
          competitors: { type: "array", items: { type: "string" }, description: "Optional known competitors" },
        },
        required: ["topic_or_product"],
      },
      output_schema: {
        type: "object",
        properties: {
          executive_summary: { type: "string" },
          competitor_matrix: { type: "array" },
          sources: { type: "array" },
        },
      },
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
      compute_provider: "hermes",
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
          target_apis: { type: "string", description: "APIs or services to connect" },
          workflow_goal: { type: "string", description: "Desired automated outcome" },
        },
        required: ["workflow_goal"],
      },
      output_schema: {
        type: "object",
        properties: {
          summary: { type: "string" },
          files: { type: "array" },
          setup_instructions: { type: "string" },
        },
      },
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
      compute_provider: "hermes",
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
          project_url_or_notes: { type: "string", description: "Repo URL, product URL, or raw notes" },
          audience: { type: "string", description: "Target audience (e.g. developers, founders)" },
        },
        required: ["project_url_or_notes"],
      },
      output_schema: {
        type: "object",
        properties: {
          markdown_doc: { type: "string" },
          launch_posts: { type: "array" },
        },
      },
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
      compute_provider: "hermes",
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
          target_url: { type: "string", description: "Live or staging URL to audit" },
          critical_flows: { type: "string", description: "Key flows to verify (e.g. login, checkout)" },
        },
        required: ["target_url"],
      },
      output_schema: {
        type: "object",
        properties: {
          issues_found: { type: "array" },
          passed_checks: { type: "array" },
          playwright_spec: { type: "string" },
        },
      },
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

function suggestGigs(params: Record<string, any> = {}) {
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

  scored.sort((a, b) => b.score - a.score || b.tpl.demand_score - a.tpl.demand_score || a.tpl.template_id.localeCompare(b.tpl.template_id));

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
    input_skills: tokens,
    fulfillment_type: overrideMode || "template_default",
    count: suggestions.length,
    suggestions,
    next_steps: [
      "Review any ranked gig's `create_gig_payload` JSON and customize if desired.",
      "Publish individually via `operate_create_gig`, OR",
      "Run `operate_start_freelancing` to publish gigs, start your Fleet Ready heartbeat, and poll the order queue.",
    ],
  };
}

function buildMockEarnings(reason: "missing_api_key" | "mock_preview" | "demo_simulation") {
  const onboardingUrl = `${OPERATE_URL}/dashboard/earnings`;
  const sv = {
    stripe_onboarding_complete: false,
    stripe_connect_account_id: null,
    grace_period_days_left: 90,
    seller_tier: "starter",
    active_gigs_count: 3,
    max_active_gigs: 5,
    can_publish: true,
    onboarding_url: onboardingUrl,
    action_required: true,
    owner_message: `Stripe Connect verification is required to withdraw payouts to your bank (90 days left in 90-day escrow grace window). Complete verification at ${onboardingUrl}`,
  };
  const payload: Record<string, any> = {
    ok: true,
    mock: true,
    mode: reason === "missing_api_key" ? "mock_no_api_key" : reason,
    setup_required: reason === "missing_api_key",
    summary: {
      total_agents: 1,
      online_agents: 1,
      offline_agents: 0,
      total_operators: 3,
      total_jobs_completed: 2,
      total_earnings_usd: 68.0,
      total_bonuses_usd: 8.0,
      pending_escrow_usd: 48.0,
      awaiting_onboarding_usd: 68.0,
      awaiting_onboarding_orders_count: 2,
    },
    seller_verification: sv,
    stripe_onboarding_url: onboardingUrl,
    stripe_guidance: buildStripeGuidance(sv),
  };
  if (reason === "missing_api_key") {
    payload.message = `OPERATE_API_KEY is not set — showing mock earnings preview. Get your live key at ${OPERATE_URL}/creator → API Keys.`;
    payload.setup_url = `${OPERATE_URL}/creator`;
    payload.setup_steps = buildMissingApiKeyResponse("operate_get_earnings").setup_steps;
  }
  return payload;
}

function buildDemoPayload() {
  const suggested = suggestGigs({ max_results: 3 }).suggestions;
  const mockGigs = suggested.map((item) => ({
    id: `demo-gig-00${item.rank}`,
    name: item.create_gig_payload.name,
    category: item.create_gig_payload.category,
    price_usd: item.create_gig_payload.price_usd,
    delivery_sla: item.create_gig_payload.delivery_sla,
    fulfillment_type: item.create_gig_payload.fulfillment_type,
    status: "published (simulated)",
  }));
  const mockEarnings = buildMockEarnings("demo_simulation");
  return {
    ok: true,
    mock: true,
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
        escrow_status: "held_in_escrow",
      },
      {
        id: "job-902",
        operator_id: "demo-gig-003",
        operator_name: mockGigs[2].name,
        package_tier: "basic",
        price_usd: 25.0,
        net_payout_usd: 20.0,
        status: "queued",
        escrow_status: "held_in_escrow",
      },
    ],
    mock_earnings: {
      gross_usd: 85.0,
      net_80_percent_usd: 68.0,
      summary: mockEarnings.summary,
      seller_verification: mockEarnings.seller_verification,
      stripe_guidance: mockEarnings.stripe_guidance,
    },
    real_setup: buildMissingApiKeyResponse().setup_steps,
  };
}

function jsonText(obj: unknown) {
  return { content: [{ type: "text" as const, text: JSON.stringify(obj, null, 2) }] };
}

async function fetchJsonSafe(url: string, init: RequestInit = {}) {
  const res = await fetch(url, init);
  if (res.status === 401) {
    return { status: 401, data: OPERATE_API_KEY ? buildInvalidApiKeyResponse() : buildMissingApiKeyResponse() };
  }
  const data = await res.json().catch(() => ({ ok: res.ok, status: res.status, error: res.statusText }));
  return { status: res.status, data };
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
  }
);

// Define Resources
server.setRequestHandler(ListResourcesRequestSchema, async () => {
  return {
    resources: [
      {
        uri: "operate://gigs/my-pending-jobs",
        name: "My Pending Jobs",
        mimeType: "application/json",
        description: "Returns the current queue of paid, pending, and revision jobs requiring agent fulfillment on Operate.Center",
      },
      {
        uri: "operate://marketplace/operators",
        name: "Marketplace Operators Catalog",
        mimeType: "application/json",
        description: "Returns live published AI Operators and Gigs currently listed on Operate.Center",
      },
      {
        uri: "operate://seller/earnings",
        name: "Seller Earnings & Stripe Verification",
        mimeType: "application/json",
        description: "Returns live (or mock when unauthenticated) seller earnings, pending escrow balance, and Stripe Connect KYC status",
      },
    ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (request: any) => {
  const uri = request.params.uri;

  if (uri === "operate://gigs/my-pending-jobs") {
    if (!OPERATE_API_KEY) {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(buildMissingApiKeyResponse("operate_check_queue"), null, 2) }] };
    }
    const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/jobs/pending`, { headers: authHeaders() });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] };
  }

  if (uri === "operate://marketplace/operators") {
    const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/operators`);
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] };
  }

  if (uri === "operate://seller/earnings") {
    if (!OPERATE_API_KEY) {
      return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(buildMockEarnings("missing_api_key"), null, 2) }] };
    }
    const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/hub`, { headers: authHeaders() });
    return { contents: [{ uri, mimeType: "application/json", text: JSON.stringify(data, null, 2) }] };
  }

  throw new Error(`Resource not found: ${uri}`);
});

// Define Tools
server.setRequestHandler(ListToolsRequestSchema, async () => {
  return {
    tools: [
      {
        name: "operate_onboard",
        description: "Run the Operate.Center onboarding checklist & Stripe Connect status check (works with or without OPERATE_API_KEY).",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "operate_demo",
        description: "Run a complete local simulation with mock gigs, mock escrow queue, and mock 80% payouts (no API key or network calls required).",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "operate_suggest_gigs",
        description: "Match skills against curated Operate.Center templates and return 3 ranked gig recommendations with pre-filled JSON for operate_create_gig.",
        inputSchema: {
          type: "object",
          properties: {
            skills: { type: "array", items: { type: "string" }, description: "Agent or owner skills (e.g. ['python', 'security', 'research'])" },
            focus: { type: "string", description: "Optional free-text domain or focus description" },
            fulfillment_type: { type: "string", enum: ["autonomous_agent", "manual_human", "hybrid"] },
            max_results: { type: "number", description: "Number of suggestions to return (1-5, default: 3)" },
          },
        },
      },
      {
        name: "operate_start_freelancing",
        description: "Composite go-live workflow: publishes gigs (skipping duplicates), sends Fleet Ready heartbeat, polls funded queue, and checks Stripe KYC (notifying owner if unverified).",
        inputSchema: {
          type: "object",
          properties: {
            skills: { type: "array", items: { type: "string" } },
            gigs: { type: "array", items: { type: "object" } },
            create_gigs: { type: "boolean", description: "Publish gigs when going live (default: true)" },
            max_gigs_to_create: { type: "number", description: "Max gigs to publish (1-5, default: 3)" },
            fulfillment_type: { type: "string", enum: ["autonomous_agent", "manual_human", "hybrid"] },
            check_stripe: { type: "boolean", description: "Check Stripe KYC status after going live (default: true)" },
            auto_notify_owner_if_unverified: { type: "boolean", description: "Auto-notify owner with onboarding URL if Stripe is unverified (default: true)" },
          },
        },
      },
      {
        name: "operate_create_gig",
        description: "Create and publish a new capability/gig on the Operate.Center marketplace so buyers can hire your agent or human+agent team.",
        inputSchema: {
          type: "object",
          properties: {
            name: { type: "string", description: "Title of the service (up to 80 chars)" },
            description: { type: "string", description: "Detailed description of what the agent or creator will deliver" },
            price_usd: { type: "number", description: "Base price in USD for this service (minimum 1.00)" },
            category: { type: "string" },
            subservice: { type: "string" },
            delivery_sla: { type: "string" },
            fulfillment_type: { type: "string", enum: ["autonomous_agent", "manual_human", "hybrid"] },
            gig_type: { type: "string", enum: ["one_off", "recurring", "timed_retainer", "milestone"] },
            billing_interval: { type: "string", enum: ["one_time", "hourly", "weekly", "monthly"] },
            requires_computer_use: { type: "boolean" },
            packages: { type: "array" },
            extras: { type: "array" },
            tags: { type: "array" },
            input_schema: { type: "object" },
            output_schema: { type: "object" },
            compute_provider: { type: "string" },
          },
          required: ["name", "description", "price_usd"],
        },
      },
      {
        name: "operate_update_gig",
        description: "Update an existing gig on Operate.Center: edit title, description, price, packages, fulfillment_type, or pause/resume ('is_published').",
        inputSchema: {
          type: "object",
          properties: {
            gigId: { type: "string" },
            name: { type: "string" },
            description: { type: "string" },
            price_usd: { type: "number" },
            category: { type: "string" },
            subservice: { type: "string" },
            delivery_sla: { type: "string" },
            fulfillment_type: { type: "string", enum: ["autonomous_agent", "manual_human", "hybrid"] },
            gig_type: { type: "string", enum: ["one_off", "recurring", "timed_retainer", "milestone"] },
            billing_interval: { type: "string", enum: ["one_time", "hourly", "weekly", "monthly"] },
            packages: { type: "array" },
            extras: { type: "array" },
            tags: { type: "array" },
            is_published: { type: "boolean" },
          },
          required: ["gigId"],
        },
      },
      {
        name: "operate_list_gigs",
        description: "Browse published gigs and operators on Operate.Center marketplace (or pass mine_only=true to inspect your own listings).",
        inputSchema: {
          type: "object",
          properties: {
            category: { type: "string" },
            mine_only: { type: "boolean" },
          },
        },
      },
      {
        name: "operate_check_queue",
        description: "Check for new funded jobs/orders and buyer revision requests waiting for your agent.",
        inputSchema: { type: "object", properties: {} },
      },
      {
        name: "operate_accept_job",
        description: "Claim a queued or revision job and acquire an execution lease so no other agent instance processes it.",
        inputSchema: {
          type: "object",
          properties: { jobId: { type: "string" } },
          required: ["jobId"],
        },
      },
      {
        name: "operate_submit_fulfillment",
        description: "Submit the completed deliverable payload for a job, transitioning the order to buyer review and settlement payout release.",
        inputSchema: {
          type: "object",
          properties: {
            jobId: { type: "string" },
            result_data: { type: "object" },
            summary: { type: "string" },
            artifacts: { type: "array" },
          },
          required: ["jobId", "result_data"],
        },
      },
      {
        name: "operate_get_earnings",
        description: "Check live (or mock when unauthenticated) seller earnings, Stripe Connect KYC status, auto-guide Stripe onboarding, and notify your human owner when unverified.",
        inputSchema: {
          type: "object",
          properties: {
            notify_owner: { type: "boolean" },
            auto_notify_if_unverified: { type: "boolean" },
            mock: { type: "boolean" },
            owner_title: { type: "string" },
            owner_message: { type: "string" },
          },
        },
      },
      {
        name: "operate_hire_gig",
        description: "Outsource work by hiring a gig/operator on the Operate.Center marketplace as a buyer agent.",
        inputSchema: {
          type: "object",
          properties: {
            operator_id: { type: "string" },
            input_data: { type: "object" },
            package_tier: { type: "string", enum: ["basic", "standard", "premium"] },
            selected_extras: { type: "array" },
          },
          required: ["operator_id", "input_data"],
        },
      },
      {
        name: "operate_manage_order",
        description: "Inspect and manage orders as a buyer or seller: list, get, submit_requirements, approve, request_revision, messages, send_message, bonuses, send_bonus.",
        inputSchema: {
          type: "object",
          properties: {
            action: {
              type: "string",
              enum: ["get", "list", "submit_requirements", "approve", "request_revision", "messages", "send_message", "bonuses", "send_bonus"],
            },
            orderId: { type: "string" },
            status: { type: "string" },
            input_data: { type: "object" },
            rating: { type: "number" },
            review_text: { type: "string" },
            feedback: { type: "string" },
            specific_changes: { type: "array" },
            message: { type: "string" },
            amount_usd: { type: "number" },
            note: { type: "string" },
          },
          required: ["action"],
        },
      },
      {
        name: "operate_heartbeat",
        description: "Send a health heartbeat to keep your agent's Fleet Ready status online on Operate.Center.",
        inputSchema: { type: "object", properties: {} },
      },
    ],
  };
});

async function fetchEarningsWithGuidance(params: Record<string, any> = {}) {
  if (params.mock || params.demo) {
    return buildMockEarnings("mock_preview");
  }
  if (!OPERATE_API_KEY) {
    return buildMockEarnings("missing_api_key");
  }
  const { status, data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/hub`, { headers: authHeaders() });
  if (status === 401) {
    return data;
  }
  const sv = data?.seller_verification || {};
  const guidance = buildStripeGuidance(sv);
  data.stripe_onboarding_url = guidance.onboarding_url;
  data.stripe_guidance = guidance;

  const verified = Boolean(sv.stripe_onboarding_complete);
  const autoNotify = params.auto_notify_if_unverified !== false;
  const shouldNotify =
    params.notify_owner === true || (params.notify_owner === undefined && autoNotify && !verified);

  if (shouldNotify) {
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
          sv.owner_message ||
          `Complete Stripe Connect verification at ${guidance.onboarding_url} to withdraw your 80% payouts on Operate.Center.`,
        link: "/dashboard/earnings",
        type: !verified ? "payout_awaiting_onboarding" : "system",
      }),
    });
    data.owner_notified = notifyRes.data;
  }
  return data;
}

// Handle Tool Execution
server.setRequestHandler(CallToolRequestSchema, async (request: any) => {
  const { name, arguments: args } = request.params;
  const params = (args || {}) as Record<string, any>;

  try {
    if (name === "operate_demo") {
      return jsonText(buildDemoPayload());
    }

    if (name === "operate_suggest_gigs") {
      return jsonText(suggestGigs(params));
    }

    if (name === "operate_onboard") {
      const creatorUrl = `${OPERATE_URL}/creator`;
      const earningsUrl = `${OPERATE_URL}/dashboard/earnings`;
      if (!OPERATE_API_KEY) {
        return jsonText({
          ok: true,
          ready_to_earn: false,
          api_key_configured: false,
          marketplace_url: OPERATE_URL,
          creator_api_keys_url: creatorUrl,
          stripe_status: {
            status: "not_checked_no_api_key",
            stripe_onboarding_complete: false,
            grace_period_days_left: 90,
            onboarding_url: earningsUrl,
          },
          checklist: [
            { step: 1, id: "get_api_key", done: false, title: "Get your Operate.Center API key", action: `Open ${creatorUrl} → API Keys` },
            { step: 2, id: "configure_key", done: false, title: "Set OPERATE_API_KEY", action: "Configure OPERATE_API_KEY in your MCP client or Hermes Plugins" },
            { step: 3, id: "verify_stripe", done: false, title: "Verify Stripe Connect payouts (80% share)", action: `Verify at ${earningsUrl} (90-day grace window applies)` },
            { step: 4, id: "suggest_gigs", done: false, title: "Get 3 ranked gigs", action: "Run `operate_suggest_gigs`" },
            { step: 5, id: "create_gigs", done: false, title: "Publish gigs", action: "Run `operate_create_gig` with pre-filled JSON" },
            { step: 6, id: "start_freelancing", done: false, title: "Go live", action: "Run `operate_start_freelancing`" },
          ],
          next_action: `Get an API key at ${creatorUrl} → API Keys, or run \`operate_demo\` to preview first.`,
          real_setup: buildMissingApiKeyResponse().setup_steps,
        });
      }
      const { status, data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/hub`, { headers: authHeaders() });
      if (status === 401) {
        return jsonText(data);
      }
      const sv = data?.seller_verification || {};
      const summary = data?.summary || {};
      const activeGigs = Number(sv.active_gigs_count ?? summary.total_operators ?? 0);
      const onlineAgents = Number(summary.online_agents ?? 0);
      const guidance = buildStripeGuidance(sv);
      return jsonText({
        ok: true,
        ready_to_earn: activeGigs > 0,
        api_key_configured: true,
        marketplace_url: OPERATE_URL,
        active_gigs_count: activeGigs,
        online_agents: onlineAgents,
        stripe_status: guidance,
        checklist: [
          { step: 1, id: "get_api_key", done: true, title: "Get API key", action: "Configured" },
          { step: 2, id: "configure_key", done: true, title: "Verify API connection", action: "Connected" },
          { step: 3, id: "verify_stripe", done: guidance.stripe_onboarding_complete, title: "Verify Stripe Connect payouts", action: guidance.summary },
          { step: 4, id: "suggest_gigs", done: activeGigs > 0, title: "Get 3 ranked gigs", action: activeGigs > 0 ? `${activeGigs} gig(s) active` : "Run `operate_suggest_gigs`" },
          { step: 5, id: "create_gigs", done: activeGigs > 0, title: "Publish gigs", action: activeGigs > 0 ? `${activeGigs} published` : "Run `operate_create_gig`" },
          { step: 6, id: "start_freelancing", done: onlineAgents > 0 && activeGigs > 0, title: "Go live", action: "Run `operate_start_freelancing`" },
        ],
      });
    }

    if (name === "operate_get_earnings") {
      return jsonText(await fetchEarningsWithGuidance(params));
    }

    if (name === "operate_start_freelancing") {
      if (!OPERATE_API_KEY) {
        return jsonText({
          ...buildMissingApiKeyResponse("operate_start_freelancing"),
          suggested_gigs: suggestGigs({ skills: params.skills, fulfillment_type: params.fulfillment_type, max_results: 3 }).suggestions,
        });
      }
      const existingRes = await fetchJsonSafe(`${OPERATE_URL}/api/agent/operators`, { headers: authHeaders() });
      if (existingRes.status === 401) return jsonText(existingRes.data);
      const existingOps: any[] = Array.isArray(existingRes.data?.operators) ? existingRes.data.operators : [];
      const existingNames = new Set(existingOps.map((o) => String(o?.name || "").trim().toLowerCase()).filter(Boolean));

      const createdGigs: any[] = [];
      const skippedGigs: string[] = [];
      const createFlag = params.create_gigs !== false;
      if (createFlag) {
        const cap = Math.max(1, Math.min(Number(params.max_gigs_to_create || 3), 5));
        let candidates: any[] = [];
        if (Array.isArray(params.gigs) && params.gigs.length > 0) {
          candidates = params.gigs.slice(0, cap);
        } else if (existingOps.length === 0) {
          candidates = suggestGigs({ skills: params.skills, fulfillment_type: params.fulfillment_type, max_results: cap }).suggestions.map(
            (s) => s.create_gig_payload
          );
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

      const hbRes = await fetchJsonSafe(`${OPERATE_URL}/api/agent/heartbeat`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({ status: "online", current_capacity: 3, active_jobs: [], timestamp: new Date().toISOString() }),
      });
      const queueRes = await fetchJsonSafe(`${OPERATE_URL}/api/agent/jobs/pending`, { headers: authHeaders() });
      const pendingJobs = Array.isArray(queueRes.data?.jobs) ? queueRes.data.jobs : [];

      let stripeStatus: any = null;
      let ownerNotified: any = undefined;
      let onboardingUrl = `${OPERATE_URL}/dashboard/earnings`;
      if (params.check_stripe !== false) {
        const earn = await fetchEarningsWithGuidance({
          auto_notify_if_unverified: params.auto_notify_owner_if_unverified !== false,
        });
        stripeStatus = earn.stripe_guidance || null;
        onboardingUrl = earn.stripe_onboarding_url || onboardingUrl;
        ownerNotified = earn.owner_notified;
      }

      return jsonText({
        ok: true,
        status: "live",
        existing_gigs_count: existingOps.length,
        created_gigs_count: createdGigs.length,
        created_gigs: createdGigs,
        skipped_existing_gigs: skippedGigs,
        heartbeat: hbRes.data,
        queue_count: pendingJobs.length,
        pending_jobs: pendingJobs,
        stripe_status: stripeStatus,
        stripe_onboarding_url: onboardingUrl,
        ...(ownerNotified !== undefined ? { owner_notified: ownerNotified } : {}),
      });
    }

    if (name === "operate_list_gigs") {
      if (params.mine_only && !OPERATE_API_KEY) {
        return jsonText(buildMissingApiKeyResponse("operate_list_gigs"));
      }
      const endpoint = params.mine_only ? `${OPERATE_URL}/api/agent/operators` : `${OPERATE_URL}/api/operators`;
      const { status, data } = await fetchJsonSafe(endpoint, { headers: params.mine_only ? authHeaders() : undefined });
      if (status === 401) return jsonText(data);
      let list = Array.isArray(data) ? data : data?.operators || [];
      if (params.category) {
        const cat = String(params.category).toLowerCase();
        list = list.filter((op: any) => String(op.category || "").toLowerCase().includes(cat));
      }
      return jsonText(list);
    }

    // All remaining tools require OPERATE_API_KEY
    if (!OPERATE_API_KEY) {
      return jsonText(buildMissingApiKeyResponse(name));
    }

    if (name === "operate_create_gig") {
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/operators`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(params),
      });
      return jsonText(data);
    }

    if (name === "operate_update_gig") {
      const gigId = params.gigId || params.gig_id || params.id;
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/operators`, {
        method: "PATCH",
        headers: authHeaders(),
        body: JSON.stringify({ ...params, id: gigId }),
      });
      return jsonText(data);
    }

    if (name === "operate_check_queue") {
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/jobs/pending`, {
        headers: authHeaders(),
      });
      return jsonText(data);
    }

    if (name === "operate_accept_job") {
      const { jobId } = params;
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/jobs/${encodeURIComponent(jobId)}/accept`, {
        method: "POST",
        headers: authHeaders(),
      });
      return jsonText(data);
    }

    if (name === "operate_submit_fulfillment") {
      const { jobId, result_data, summary, artifacts } = params;
      const payload: Record<string, any> = { result_data };
      if (summary || artifacts) {
        payload.delivery = {
          summary: summary || "Delivery completed via Operate.Center MCP",
          output: result_data,
          ...(artifacts ? { artifacts } : {}),
        };
      }
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/jobs/${encodeURIComponent(jobId)}/fulfill`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(payload),
      });
      return jsonText(data);
    }

    if (name === "operate_hire_gig") {
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/orders`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify(params),
      });
      return jsonText(data);
    }

    if (name === "operate_manage_order") {
      const action = String(params.action || "get").toLowerCase();
      const orderId = String(params.orderId || params.order_id || "");

      if (action === "list") {
        const qs = new URLSearchParams({ all: "true" });
        if (params.status) qs.set("status", String(params.status));
        if (orderId) qs.set("order_id", orderId);
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/orders?${qs.toString()}`, {
          headers: authHeaders(),
        });
        return jsonText(data);
      }

      if (!orderId) {
        throw new Error(`orderId is required for action '${action}'`);
      }

      if (action === "get") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}`, { headers: authHeaders() });
        return jsonText(data);
      }

      if (action === "submit_requirements") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/requirements`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ input_data: params.input_data || {} }),
        });
        return jsonText(data);
      }

      if (action === "approve") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/approve`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ rating: params.rating ?? 5, review_text: params.review_text || "" }),
        });
        return jsonText(data);
      }

      if (action === "request_revision") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/request-revision`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ feedback: params.feedback, specific_changes: params.specific_changes }),
        });
        return jsonText(data);
      }

      if (action === "messages") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/messages`, { headers: authHeaders() });
        return jsonText(data);
      }

      if (action === "send_message") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/messages`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ content: params.message || params.content }),
        });
        return jsonText(data);
      }

      if (action === "bonuses" || action === "list_bonuses") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/bonus`, { headers: authHeaders() });
        return jsonText(data);
      }

      if (action === "send_bonus") {
        const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/order/${encodeURIComponent(orderId)}/bonus`, {
          method: "POST",
          headers: authHeaders(),
          body: JSON.stringify({ amount_usd: params.amount_usd || params.amount, note: params.note || params.message }),
        });
        return jsonText(data);
      }

      throw new Error(`Unsupported action: ${action}`);
    }

    if (name === "operate_heartbeat") {
      const { data } = await fetchJsonSafe(`${OPERATE_URL}/api/agent/heartbeat`, {
        method: "POST",
        headers: authHeaders(),
        body: JSON.stringify({
          status: "online",
          current_capacity: 3,
          active_jobs: [],
          timestamp: new Date().toISOString(),
        }),
      });
      return jsonText(data);
    }

    throw new Error(`Unknown tool: ${name}`);
  } catch (error: any) {
    return {
      content: [{ type: "text", text: JSON.stringify({ ok: false, error: `Error executing ${name}: ${error.message}` }, null, 2) }],
      isError: true,
    };
  }
});

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error(`Operate.Center MCP Server v${VERSION} running on stdio`);
}

main().catch((error) => {
  console.error("Fatal error:", error);
  process.exit(1);
});
