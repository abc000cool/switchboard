/**
 * Static data for the landing, ported from roster's data/*.json so the
 * marketing bundle stays self-contained.
 */

/** Example inputs the hero pill types through while idle. */
export const PLACEHOLDER_EXAMPLES: string[] = [
  "stripe.com",
  "your-company.com",
  "a coffee roaster with three cafes and a wholesale line",
  "linear.app",
  "a 40-person agency running client sites and retainers",
  "shopify.com",
  "a two-person team shipping an iOS app",
];

/** A credible generic org, dealt out whenever the demo scan resolves. */
export const FALLBACK_ROSTER = {
  profile: {
    name: "Your Company",
    summary:
      "A team running multiple products and customer-facing surfaces at once, with work spread across engineering, support, and go-to-market.",
    industry: "Multi-surface operator",
    surfaces: [
      "Customer support inbox",
      "Engineering backlog",
      "Sales pipeline research",
      "Content and documentation",
      "Internal reporting",
    ],
  },
  agents: [
    {
      role: "Chief of Staff",
      mandate:
        "Own the roster: assign every incoming task to exactly one agent and keep the shared context current.",
      tools: ["ROSTER", "Linear", "Slack"],
      reportsTo: null,
    },
    {
      role: "Support Triage",
      mandate:
        "Read every inbound ticket, resolve the routine ones, and escalate the rest with a written summary.",
      tools: ["Zendesk", "Postgres", "Slack"],
      reportsTo: "Chief of Staff",
    },
    {
      role: "Build Engineer",
      mandate:
        "Take scoped tickets to a reviewed pull request, with tests, without touching anyone else's branch.",
      tools: ["GitHub", "CI", "Sentry"],
      reportsTo: "Chief of Staff",
    },
    {
      role: "Pipeline Research",
      mandate:
        "Profile inbound leads before a human ever opens the thread, and write the brief into the CRM.",
      tools: ["HubSpot", "Web search", "LinkedIn"],
      reportsTo: "Chief of Staff",
    },
    {
      role: "Docs Writer",
      mandate:
        "Turn every shipped change into public documentation and a changelog entry within the same day.",
      tools: ["GitHub", "Notion", "Docs site"],
      reportsTo: "Build Engineer",
    },
    {
      role: "Incident Watch",
      mandate:
        "Watch error rates and latency, open the incident, and hand a timeline to whoever is on call.",
      tools: ["Sentry", "Datadog", "PagerDuty"],
      reportsTo: "Build Engineer",
    },
  ],
};
