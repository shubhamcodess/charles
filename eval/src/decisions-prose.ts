import type { EstateDocument } from "./corpus.js";

/**
 * Ten decision histories written as free prose, the way they turn up in a real estate: design pages
 * with context and alternatives, meeting notes, pull-request descriptions, ticket comments, commit
 * bodies, an ADR, a post-incident review and a page edited in place. Most versions use no decision
 * cue at all ("Nobody objected, so…", "the pool goes from 20 to 40"), the questions are worded
 * differently from the text, and each history sits next to pages that name the same old or new value
 * without deciding anything (runbooks, dashboards, onboarding notes). They are hand-written, not
 * generated from templates, so they check the timeline on text the template chains never produce.
 */
export interface ProseChain {
  id: string;
  /** Class the history is about (added to the code lexicon). */
  cls: string;
  question: string;
  /** Every version, oldest first. `editOf` marks a later revision of the same page. */
  versions: EstateDocument[];
  /** Documents that belong in the timeline beside the versions (a revert commit). */
  extra?: EstateDocument[];
  /** Documents about the subject that decide nothing. */
  noise: EstateDocument[];
  /** Index into versions of the decision that holds now. */
  current: number;
  /** Days ago of a date between two versions, and which version held then. */
  probe?: { daysAgo: number; holds: number };
  /** Ingest newest first, as a backfill of an old export might. */
  reverseIngest?: boolean;
}

export const PROSE_CHAINS: ProseChain[] = [
  {
    id: "prose-notifications",
    cls: "NotificationHub",
    question: "How are order confirmation messages delivered to customers?",
    current: 2,
    probe: { daysAgo: 70, holds: 1 },
    versions: [
      {
        id: "p0-v0", source: "wiki", kind: "page", title: "NotificationHub design", daysAgo: 220,
        sections: [
          { heading: "Context", text: "Order confirmations are the most read message we send; support gets a ticket for every one that goes missing. NotificationHub owns every customer message the shop sends." },
          { heading: "Approach", text: "NotificationHub hands each order confirmation to SendGrid as an email. We looked at push notifications, but fewer than a third of app users have opted in, so email stays the default for now and we will revisit after the app redesign." },
        ],
      },
      {
        id: "p0-v1", source: "notes", kind: "note", title: "Messaging sync, Thursday", daysAgo: 120,
        sections: [
          { heading: "Notes", text: "Priya showed the opt-in numbers again: 71 percent since the redesign. Nobody objected, so NotificationHub will send order confirmations as push notifications first and fall back to email only when a customer has no device token. Ravi owns the rollout and will watch the support queue for a week." },
        ],
      },
      {
        id: "p0-v2", source: "gh", kind: "pull-request", title: "PR #212: Confirmations by SMS where customers order from the mobile web", daysAgo: 25,
        sections: [
          { heading: "Description", text: "In India and Brazil most orders come from the mobile web, where there is no device token, and the email fallback lands in promotions folders. With this change NotificationHub delivers order confirmations by SMS in those two markets. Push stays first everywhere else, with email as the fallback." },
          { heading: "Review", text: "Approved. Please keep the SMS template under 160 characters so it is never split." },
        ],
      },
    ],
    noise: [
      { id: "p0-n0", source: "wiki", kind: "page", title: "NotificationHub on-call runbook", daysAgo: 60, sections: [{ heading: "Bounces", text: "If SendGrid bounce alerts fire for NotificationHub, check the suppression list first, then the sender domain's DNS records. Push delivery problems go to the mobile team's channel." }] },
    ],
  },
  {
    id: "prose-ledger-export",
    cls: "LedgerExporter",
    question: "How often is the ledger exported to the finance warehouse?",
    current: 2,
    probe: { daysAgo: 90, holds: 1 },
    versions: [
      {
        id: "p1-v0", source: "wiki", kind: "page", title: "LedgerExporter", daysAgo: 300,
        sections: [{ heading: "Schedule", text: "LedgerExporter copies the day's ledger entries to the finance warehouse once a night, at 02:00 UTC, after the settlement batch has closed. Finance reads the numbers the next morning." }],
      },
      {
        id: "p1-v1", editOf: "p1-v0", source: "wiki", kind: "page", title: "LedgerExporter", daysAgo: 150,
        sections: [{ heading: "Schedule", text: "LedgerExporter copies ledger entries to the finance warehouse every four hours. Finance asked for fresher numbers during the quarter close, and the settlement batch now runs continuously, so there is no reason to wait for the night." }],
      },
      {
        id: "p1-v2", editOf: "p1-v0", source: "wiki", kind: "page", title: "LedgerExporter", daysAgo: 35,
        sections: [{ heading: "Schedule", text: "LedgerExporter copies ledger entries to the finance warehouse at the top of every hour. The four-hour gap left the treasury dashboard behind during the payment incident in October, and an hourly copy costs us almost nothing." }],
      },
    ],
    noise: [
      { id: "p1-n0", source: "wiki", kind: "page", title: "Finance warehouse dashboards", daysAgo: 20, sections: [{ heading: "Freshness", text: "The treasury dashboard shows when LedgerExporter last ran. A gap of more than two hours means the copy is stuck; restart the job rather than running it by hand." }] },
    ],
  },
  {
    id: "prose-thumbnails",
    cls: "ThumbnailService",
    question: "Which image format do product thumbnails use?",
    current: 2,
    probe: { daysAgo: 60, holds: 1 },
    versions: [
      {
        id: "p2-v0", source: "jira", kind: "issue", title: "SHOP-311: Product thumbnails look blurry on high-density screens", daysAgo: 260,
        sections: [
          { heading: "Description", text: "On retina screens product thumbnails look soft. ThumbnailService renders a single 200 pixel JPEG for every product." },
          { heading: "Comments", text: "Anna: I tried WebP at twice the size and the page weight still went down by a fifth. ThumbnailService now renders WebP at 2x and keeps the JPEG only for the old Android app. Closing this." },
        ],
      },
      {
        id: "p2-v1", source: "git", kind: "commit", title: "Serve AVIF thumbnails with a WebP fallback", daysAgo: 110, commit: "a2c4e6f80913",
        sections: [{ heading: "message", text: "AVIF came out 30 percent smaller than WebP for our catalogue photos at the same quality score. ThumbnailService now renders AVIF first and keeps WebP for browsers that do not accept it." }],
      },
      {
        id: "p2-v2", source: "git", kind: "commit", title: "Render thumbnails as WebP again", daysAgo: 15, commit: "b3d5f7091a2c",
        sections: [{ heading: "message", text: "AVIF encoding took four times longer and the nightly catalogue import kept missing its window. The size saving is not worth that, so ThumbnailService goes back to WebP only, at 2x." }],
      },
    ],
    noise: [
      { id: "p2-n0", source: "wiki", kind: "page", title: "Image pipeline overview", daysAgo: 40, sections: [{ heading: "Overview", text: "ThumbnailService sits behind the CDN. Formats such as JPEG, WebP and AVIF are negotiated from the Accept header; the CDN caches each format separately." }] },
    ],
  },
  {
    id: "prose-stock-pool",
    cls: "StockSync",
    question: "How large is the StockSync database connection pool?",
    current: 2,
    probe: { daysAgo: 50, holds: 1 },
    versions: [
      {
        id: "p3-v0", source: "wiki", kind: "page", title: "StockSync", daysAgo: 240,
        sections: [{ heading: "Database", text: "StockSync talks to the inventory database through a pool of 20 connections, which the DBA team sized for the three warehouses we had at launch." }],
      },
      {
        id: "p3-v1", source: "git", kind: "commit", title: "Raise the StockSync pool for peak traffic", daysAgo: 95, commit: "c4e6081a2b3d",
        sections: [{ heading: "message", text: "We kept running out of connections in the Black Friday load test, so the StockSync pool goes from 20 to 40. The DBA team checked that the primary has room." }],
      },
      {
        id: "p3-v2", source: "git", kind: "commit", title: "Size the StockSync pool down to 25", daysAgo: 12, commit: "d5f7192b3c4e",
        sections: [{ heading: "message", text: "Forty connections per instance starved the reporting jobs once we ran six instances. Batching the writes means StockSync needs far fewer, so the pool is now 25." }],
      },
    ],
    noise: [
      { id: "p3-n0", source: "jira", kind: "issue", title: "SHOP-402: Reporting jobs time out at night", daysAgo: 30, sections: [{ heading: "Description", text: "The nightly reports time out waiting for a database connection. The inventory database allows 300 connections and StockSync holds many of them." }] },
    ],
  },
  {
    id: "prose-partner-limit",
    cls: "PartnerGateway",
    question: "What request rate limit applies to each partner calling PartnerGateway?",
    current: 2,
    probe: { daysAgo: 40, holds: 1 },
    versions: [
      {
        id: "p4-v0", source: "wiki", kind: "page", title: "PartnerGateway onboarding", daysAgo: 200,
        sections: [{ heading: "Limits", text: "Each partner can make 100 requests per second through PartnerGateway. Partners that need more talk to their account manager first." }],
      },
      {
        id: "p4-v1", source: "notes", kind: "note", title: "Partner API review", daysAgo: 80,
        sections: [{ heading: "Notes", text: "Two marketplaces hit the ceiling every evening and retried in a tight loop, which made things worse. Marco suggested 250, Lea said the gateway handles that easily. Done: PartnerGateway allows 250 requests per second per partner, effective Monday." }],
      },
      {
        id: "p4-v2", source: "jira", kind: "issue", title: "SHOP-488: Limit partner bursts after the gateway outage", daysAgo: 8,
        sections: [
          { heading: "Description", text: "One partner's burst took PartnerGateway down for eleven minutes." },
          { heading: "Comments", text: "Lea: PartnerGateway now allows 150 requests per second per partner, with bursts up to 300 for ten seconds. That keeps the evening peaks working without letting one partner take the gateway down." },
        ],
      },
    ],
    noise: [
      { id: "p4-n0", source: "wiki", kind: "page", title: "Partner FAQ", daysAgo: 25, sections: [{ heading: "Errors", text: "A 429 from PartnerGateway means the partner went over its rate limit. Back off and retry with jitter; do not retry in a tight loop." }] },
    ],
  },
  {
    id: "prose-checkout-rollout",
    cls: "CheckoutFrontend",
    question: "What share of shoppers sees the new checkout?",
    current: 1,
    versions: [
      {
        id: "p5-v0", source: "wiki", kind: "page", title: "New checkout rollout plan", daysAgo: 90,
        sections: [{ heading: "Plan", text: "CheckoutFrontend shows the new checkout to 10 percent of shoppers while we compare conversion with the old flow. We widen it only when the numbers hold for two weeks." }],
      },
      {
        id: "p5-v1", source: "notes", kind: "note", title: "Checkout review", daysAgo: 45,
        sections: [{ heading: "Notes", text: "Conversion is flat and support tickets dropped. Product wanted everyone on it straight away; engineering asked for one more step. Landed on half: CheckoutFrontend shows the new checkout to 50 percent of shoppers from tomorrow." }],
      },
      {
        id: "p5-v2", source: "git", kind: "commit", title: "Show the new checkout to every shopper", daysAgo: 6, commit: "e6081a3c4d5f",
        sections: [{ heading: "message", text: "Two clean weeks at half the traffic, so CheckoutFrontend now shows the new checkout to every shopper." }],
      },
    ],
    extra: [
      { id: "p5-revert", source: "git", kind: "commit", title: "Revert \"Show the new checkout to every shopper\"", daysAgo: 2, commit: "f7192b4d5e60", sections: [{ heading: "message", text: "Conversion on the new CheckoutFrontend flow dropped 4 percent in the first hour at full traffic. Going back to half of shoppers while we look at the payment step." }] },
    ],
    noise: [
      { id: "p5-n0", source: "wiki", kind: "page", title: "CheckoutFrontend feature flags", daysAgo: 30, sections: [{ heading: "Flags", text: "The new checkout sits behind the checkout-v2 flag in CheckoutFrontend. The flag takes a percentage of shoppers and can be changed without a deploy." }] },
    ],
  },
  {
    id: "prose-session-store",
    cls: "SessionVault",
    question: "Where are shopper sessions kept?",
    current: 1,
    probe: { daysAgo: 300, holds: 0 },
    versions: [
      {
        id: "p6-v0", source: "wiki", kind: "adr", title: "ADR-014: Keep sessions in Redis", daysAgo: 420,
        sections: [
          { heading: "Status", text: "Accepted." },
          { heading: "Context", text: "SessionVault needs reads under a millisecond and survives losing a session now and then." },
          { heading: "Consequences", text: "SessionVault keeps shopper sessions in a Redis cluster with a 30 minute expiry. A failover logs some shoppers out, which we accept." },
        ],
      },
      {
        id: "p6-v1", source: "wiki", kind: "adr", title: "ADR-021: Move sessions to DynamoDB", daysAgo: 160,
        sections: [
          { heading: "Status", text: "Accepted. Replaces ADR-014." },
          { heading: "Context", text: "Every Redis failover this year logged out thousands of shoppers mid-checkout, and the cart went with them." },
          { heading: "Consequences", text: "SessionVault keeps shopper sessions in DynamoDB with a time-to-live of 30 minutes. Reads take two to four milliseconds, which the checkout can live with." },
        ],
      },
    ],
    noise: [
      { id: "p6-n0", source: "wiki", kind: "page", title: "Platform onboarding", daysAgo: 50, sections: [{ heading: "Datastores", text: "We run Redis for caches and rate limits and DynamoDB for SessionVault and the cart. Ask the platform team before adding a new datastore." }] },
    ],
  },
  {
    id: "prose-search-engine",
    cls: "SearchRanker",
    question: "Which search engine does SearchRanker run on?",
    current: 2,
    probe: { daysAgo: 100, holds: 1 },
    versions: [
      {
        id: "p7-v0", source: "wiki", kind: "page", title: "SearchRanker architecture", daysAgo: 380,
        sections: [{ heading: "Engine", text: "SearchRanker runs on a self-managed Elasticsearch 7 cluster of five nodes, with synonyms loaded from the merchandising sheet every night." }],
      },
      {
        id: "p7-v1", source: "wiki", kind: "page", title: "RFC: Upgrading the search cluster", daysAgo: 210,
        sections: [
          { heading: "Options", text: "We compared OpenSearch 2 with Elasticsearch 8. OpenSearch would mean rewriting the learning-to-rank plugin. Elasticsearch 8 keeps it working." },
          { heading: "Outcome", text: "SearchRanker moves to Elasticsearch 8 in place. We will look at OpenSearch again if the licence terms change." },
        ],
      },
      {
        id: "p7-v2", source: "gh", kind: "pull-request", title: "PR #305: Point SearchRanker at OpenSearch", daysAgo: 40,
        sections: [{ heading: "Description", text: "The new Elasticsearch licence terms ruled out our hosting setup, as the RFC expected. The ranking plugin is ported, so SearchRanker runs on OpenSearch 2 from this release. The Elasticsearch cluster stays read-only for a month in case we need to go back." }],
      },
    ],
    noise: [
      { id: "p7-n0", source: "jira", kind: "issue", title: "SHOP-377: Synonyms missing after reindex", daysAgo: 70, sections: [{ heading: "Description", text: "After the last reindex SearchRanker lost the merchandising synonyms. Elasticsearch and OpenSearch both read the same synonyms file, so the bug is in the loader." }] },
    ],
  },
  {
    id: "prose-returns-window",
    cls: "ReturnsPortal",
    question: "How many days do customers have to return an order?",
    current: 2,
    probe: { daysAgo: 30, holds: 1 },
    reverseIngest: true,
    versions: [
      {
        id: "p8-v0", source: "wiki", kind: "page", title: "ReturnsPortal policy rules", daysAgo: 330,
        sections: [{ heading: "Window", text: "ReturnsPortal accepts a return up to 14 days after delivery, which is the legal minimum in most of our markets." }],
      },
      {
        id: "p8-v1", source: "jira", kind: "issue", title: "SHOP-350: Longer return window for the holidays", daysAgo: 60,
        sections: [{ heading: "Comments", text: "Sara: Legal signed off. ReturnsPortal accepts returns for 30 days after delivery, so presents bought in November can still be returned in January." }],
      },
      {
        id: "p8-v2", source: "git", kind: "commit", title: "Keep the 30 day window but count from the first of January", daysAgo: 5, commit: "081a2b5e6f70",
        sections: [{ heading: "message", text: "Holiday orders delivered in December now count from 1 January in ReturnsPortal; every other order keeps 30 days after delivery." }],
      },
    ],
    noise: [
      { id: "p8-n0", source: "wiki", kind: "page", title: "Support macros", daysAgo: 15, sections: [{ heading: "Returns", text: "When a customer asks about returns, link the ReturnsPortal page for their order. It shows the last day they can send the parcel back." }] },
    ],
  },
  {
    id: "prose-tax-cache",
    cls: "CheckoutApi",
    question: "How long are tax rates cached at checkout?",
    current: 1,
    probe: { daysAgo: 50, holds: 0 },
    versions: [
      {
        id: "p9-v0", source: "wiki", kind: "page", title: "Checkout performance review, third quarter", daysAgo: 120,
        sections: [
          { heading: "Latency", text: "Checkout p95 went from 900 to 640 milliseconds over the quarter, mostly from moving the address check off the request path." },
          { heading: "Tax rates", text: "The tax service was a third of what was left. Going forward CheckoutApi caches tax rates for 10 minutes per region, which takes the call off nine requests in ten." },
          { heading: "Next quarter", text: "Look at the payment page bundle size and the coupon check." },
        ],
      },
      {
        id: "p9-v1", source: "wiki", kind: "page", title: "Post-incident review: wrong VAT after the rate change", daysAgo: 20,
        sections: [
          { heading: "What happened", text: "For ten minutes after the VAT change in Germany, CheckoutApi charged the old rate from its cache." },
          { heading: "Follow-up", text: "CheckoutApi caches tax rates for one minute now, and the tax service clears the cache when a rate table changes." },
        ],
      },
    ],
    noise: [
      { id: "p9-n0", source: "wiki", kind: "page", title: "CheckoutApi dependencies", daysAgo: 45, sections: [{ heading: "Tax service", text: "CheckoutApi calls the tax service for every basket. If the tax service is down, checkout shows an error rather than guess a rate." }] },
    ],
  },
];
