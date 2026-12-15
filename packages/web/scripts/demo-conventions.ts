// Commit history and pull-request review threads for the demo, so mining finds real conventions:
// the shop repository puts the ticket key first, the web app uses Conventional Commits, and
// reviewers keep asking for the same few things on different pull requests.
import type { CanonicalDocument } from "@kg/connectors";
import type { Embedder } from "@kg/inference";
import { Ingestor, IngestRun, embedPending } from "@kg/pipeline";
import type { KnowledgeStore } from "@kg/store";

const DAY = 86_400_000;
const at = (daysAgo: number) => new Date(Date.now() - daysAgo * DAY).toISOString();

/** [title, body, files] for the shop repository: ticket key first, lower case, with tests. */
const SHOP_COMMITS: Array<[string, string, string[]]> = [
  ["ORD-11 hold stock only after the cart is validated", "Validation used to run after the hold, so a bad cart held stock for 15 minutes.", ["orders/src/OrderService.java", "orders/test/OrderServiceTest.java"]],
  ["ORD-12 return a clear error for an empty cart", "The API answered 500; it now answers 422 with a message.", ["orders/src/CartValidator.java", "orders/test/CartValidatorTest.java"]],
  ["PAY-15 record the gateway reference on each capture", "Support needs it to find a payment in the gateway's dashboard.", ["payments/src/PaymentGateway.java", "payments/test/PaymentGatewayTest.java"]],
  ["PAY-16 stop retrying hard declines", "Only soft declines get the one retry from PAY-12.", ["payments/src/RetryPolicy.java", "payments/test/RetryPolicyTest.java"]],
  ["INV-6 release holds when a payment fails", "The sweep caught them later, but the stock looked sold out until then.", ["inventory/src/InventoryService.java", "inventory/test/InventoryServiceTest.java"]],
  ["NOT-11 retry outbox sends with backoff", "Backs off for up to an hour, as decided after the Dec 2 outage.", ["notify/src/OutboxRelay.java", "notify/test/OutboxRelayTest.java"]],
  ["NOT-12 skip sends for cancelled orders", "A cancelled order's confirmation stayed in the outbox and went out late.", ["notify/src/OutboxRelay.java", "notify/test/OutboxRelayTest.java"]],
  ["ORD-14 log the order id on every checkout error", "Makes the errors searchable by order.", ["orders/src/OrderService.java"]],
  ["PAY-18 add the second approver check for large refunds", "Refunds over 500 euros need finance's approval, per the Q3 audit.", ["payments/src/RefundService.java", "payments/test/RefundServiceTest.java"]],
  ["INV-7 make the hold time a setting", "Defaults to 15 minutes.", ["inventory/src/InventoryService.java", "inventory/src/application.yml", "inventory/test/InventoryServiceTest.java"]],
  ["ORD-15 cancel an order that waits too long for payment", "Orders waiting more than an hour are cancelled and their holds released.", ["orders/src/OrderService.java", "orders/test/OrderServiceTest.java"]],
  ["PAY-19 time out gateway calls after ten seconds", "The default was a minute, which held checkout threads.", ["payments/src/PaymentGateway.java", "payments/test/PaymentGatewayTest.java"]],
  ["NOT-13 send the shipping mail through the outbox", "Same path as the confirmation mail since NOT-9.", ["notify/src/ShippingMailer.java", "notify/test/ShippingMailerTest.java"]],
  ["ORD-16 use the injected clock in order expiry", "Tests can now fix the time.", ["orders/src/OrderService.java", "orders/test/OrderServiceTest.java"]],
  ["Fixed typo in README", "", ["README.md"]],
  ["INV-8 count reserved stock separately from sold stock", "The stock page showed reserved items as sold.", ["inventory/src/StockLevels.java", "inventory/test/StockLevelsTest.java"]],
];

/** Conventional Commits for the web app. */
const WEB_COMMITS: Array<[string, string, string[]]> = [
  ["feat(cart): show the hold timer on the cart page", "The timer counts down the 15 minutes stock is held.", ["src/cart/CartPage.tsx", "src/cart/CartPage.test.tsx"]],
  ["fix(checkout): keep the address when payment fails", "The form was reset after a declined card.", ["src/checkout/AddressForm.tsx", "src/checkout/AddressForm.test.tsx"]],
  ["feat(orders): list cancelled orders with the reason", "", ["src/orders/OrderList.tsx", "src/orders/OrderList.test.tsx"]],
  ["chore(deps): update react to 19.1", "", ["package.json", "pnpm-lock.yaml"]],
  ["fix(cart): round prices once, at the total", "Line totals were rounded twice.", ["src/cart/price.ts", "src/cart/price.test.ts"]],
  ["feat(account): show refunds waiting for approval", "Refunds over 500 euros wait for finance.", ["src/account/Refunds.tsx", "src/account/Refunds.test.tsx"]],
  ["refactor(checkout): split the payment step into its own component", "", ["src/checkout/PaymentStep.tsx", "src/checkout/Checkout.tsx"]],
  ["fix(i18n): translate the empty cart message", "", ["src/i18n/en.json", "src/i18n/de.json"]],
  ["feat(checkout): retry a soft decline once from the page", "Mirrors PAY-12 on the server.", ["src/checkout/PaymentStep.tsx", "src/checkout/PaymentStep.test.tsx"]],
  ["test(cart): cover the expired hold banner", "", ["src/cart/CartPage.test.tsx"]],
  ["fix(orders): show times in the shopper's time zone", "", ["src/orders/OrderList.tsx", "src/orders/time.ts", "src/orders/time.test.ts"]],
  ["Update checkout copy", "", ["src/checkout/Checkout.tsx"]],
];

/** [pr, file, reviewer, comment]: the same asks across pull requests, plus one-off remarks. */
const SHOP_REVIEWS: Array<[number, string, string, string]> = [
  [61, "orders/src/OrderService.java", "Priya", "Please add a test for the failure path before merging this."],
  [64, "payments/src/RetryPolicy.java", "Raj", "Please add a test for the failure path before we merge this."],
  [67, "inventory/src/InventoryService.java", "Priya", "Please add a test for the failure path here before merging."],
  [70, "notify/src/OutboxRelay.java", "Meera", "Can you add a test for the failure path before merging this?"],
  [61, "orders/src/OrderService.java", "Raj", "Log the order id with this error so support can find it."],
  [66, "payments/src/PaymentGateway.java", "Raj", "Log the order id with this error so support can find it later."],
  [69, "orders/src/CartValidator.java", "Ankit", "Please log the order id with this error so support can find it."],
  [64, "payments/src/RetryPolicy.java", "Ankit", "Use the injected clock instead of Instant.now() so tests can fix the time."],
  [68, "orders/src/OrderService.java", "Priya", "Use the injected clock instead of Instant.now() so the tests can fix the time."],
  [71, "inventory/src/InventoryService.java", "Ankit", "Use the injected clock here instead of Instant.now() so tests can fix the time."],
  [66, "payments/src/PaymentGateway.java", "Meera", "Nit: this variable name could be clearer, maybe captureResult."],
  [70, "notify/src/OutboxRelay.java", "Raj", "Why one hour? A comment pointing at the outage decision would help readers."],
];

const WEB_REVIEWS: Array<[number, string, string, string]> = [
  [212, "src/cart/CartPage.tsx", "Lena", "Move this string into the translations file instead of hard-coding it."],
  [215, "src/checkout/AddressForm.tsx", "Lena", "Please move this string into the translations file instead of hard-coding it."],
  [219, "src/orders/OrderList.tsx", "Tom", "Move this string into the translations file rather than hard-coding it."],
  [215, "src/checkout/AddressForm.tsx", "Tom", "This needs an aria-label so screen readers announce the button."],
  [221, "src/account/Refunds.tsx", "Lena", "This button needs an aria-label so screen readers can announce it."],
  [224, "src/checkout/PaymentStep.tsx", "Tom", "This icon button needs an aria-label so screen readers announce it."],
];

function commitDoc(repo: string, i: number, [title, body, files]: [string, string, string[]], daysAgo: number): CanonicalDocument {
  const sha = `${repo === "shop" ? "a" : "b"}${String(i).padStart(3, "0")}`.padEnd(40, "0");
  const text = [title, body, `Files changed:\n${files.map((f) => `- ${f}`).join("\n")}`].filter(Boolean).join("\n\n");
  return {
    externalId: `commit:${sha}`, kind: "commit", title, authors: ["demo"], createdAt: at(daysAgo), updatedAt: at(daysAgo), repo, commit: sha,
    blocks: [{ headingPath: [title], text }],
  };
}

function reviewDoc(repo: string, [pr, path, reviewer, comment]: [number, string, string, string], n: number, daysAgo: number): CanonicalDocument {
  const text = [`Review thread on ${path} in PR #${pr}.`, `${reviewer}: ${comment}`].join("\n\n");
  return {
    externalId: `${repo}#${pr}/thread:${n}`, kind: "review-thread", title: `Review: ${path} (#${pr})`, url: `https://github.com/acme/${repo}/pull/${pr}#discussion_r${n}`,
    authors: [reviewer], repo, createdAt: at(daysAgo), updatedAt: at(daysAgo),
    blocks: [{ headingPath: [], text, kind: "comment", standalone: true, author: reviewer, at: at(daysAgo), locator: { path } }],
    metadata: { pr },
  };
}

/** Ingest the history and threads into the project's git and GitHub sources. */
export async function seedDemoConventions(store: KnowledgeStore, embedder: Embedder, projectId: string): Promise<void> {
  const sources = await store.listSources(projectId);
  const git = sources.find((s) => s.kind === "git");
  const gh = sources.find((s) => s.kind === "github");
  if (!git || !gh) return;
  const ingestor = new Ingestor(store);
  const run = await IngestRun.open(store, projectId);
  for (const [i, c] of SHOP_COMMITS.entries()) await ingestor.ingest(run, git, commitDoc("shop", i, c, 60 - i * 3));
  for (const [i, c] of WEB_COMMITS.entries()) await ingestor.ingest(run, git, commitDoc("shop-web", i, c, 50 - i * 3));
  for (const [i, r] of SHOP_REVIEWS.entries()) await ingestor.ingest(run, gh, reviewDoc("shop", r, 9000 + i, 40 - i * 2));
  for (const [i, r] of WEB_REVIEWS.entries()) await ingestor.ingest(run, gh, reviewDoc("shop-web", r, 9500 + i, 30 - i * 3));
  await embedPending(store, embedder, projectId);
}
