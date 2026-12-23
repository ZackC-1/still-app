// App Store Connect OpenAPI 4.6.1. Review items take a version ID, never a product or group ID.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { APP, APPLE_BACKUP_ID, APPLE_GROUP, APPLE_PLANS, AppleRefusal, summarizeIap } from "./apple-store.mjs";
import { checkPlan } from "./customer-protection.mjs";

export { APPLE_BACKUP_ID };
export const APPLE_SUBSCRIPTION_IDS = Object.freeze(Object.keys(APPLE_PLANS));
const products = [...APPLE_SUBSCRIPTION_IDS, APPLE_BACKUP_ID];
const byId = (a, b) => a.id.localeCompare(b.id);
const fail = (detail) => { throw new AppleRefusal("apple-catalog", detail); };
const single = (rows, label) => {
  if (rows.length > 1) fail(`Ambiguous ${label}`);
  return rows[0];
};

export async function readAppleCatalog(client) {
  const list = async path => (await client.list(path, { limit: 200 })).data;
  const iaps = (await list(`/v1/apps/${APP.id}/inAppPurchasesV2`)).map(i => ({
    ...summarizeIap(i), familySharable: i.attributes?.familySharable ?? null,
  })).sort(byId);
  const groups = (await list(`/v1/apps/${APP.id}/subscriptionGroups`)).map(g => ({
    id: g.id, referenceName: g.attributes?.referenceName,
  })).sort(byId);
  const subscriptions = [];
  for (const group of groups) {
    if (!group.id || !group.referenceName) fail("Unreadable subscription group");
    for (const { id, attributes: a } of await list(`/v1/subscriptionGroups/${group.id}/subscriptions`))
      subscriptions.push({ id, groupId: group.id, productId: a.productId, period: a.subscriptionPeriod,
        familySharable: a.familySharable, state: a.state });
  }
  if ([...iaps, ...subscriptions].some(i => !i.id || !i.productId || !i.state)) fail("Unreadable Apple product");
  return { iaps, groups, subscriptions: subscriptions.sort(byId) };
}

function targets({ iaps, groups, subscriptions }) {
  const group = single(groups.filter(g => g.referenceName === APPLE_GROUP), APPLE_GROUP);
  const backup = single(iaps.filter(i => i.productId === APPLE_BACKUP_ID), APPLE_BACKUP_ID);
  if (backup && (backup.type !== "NON_CONSUMABLE" || backup.familySharable !== false)) fail("Unexpected backup trial configuration");
  const plans = [];
  for (const productId of APPLE_SUBSCRIPTION_IDS) {
    if (iaps.some(i => i.productId === productId)) fail(`${productId} already exists as an in-app purchase`);
    const sub = single(subscriptions.filter(i => i.productId === productId), productId);
    if (!sub) continue;
    if (!group || sub.groupId !== group.id || sub.period !== APPLE_PLANS[productId].subscriptionPeriod || sub.familySharable !== false)
      fail(`Wrong group, period or Family Sharing for ${productId}`);
    plans.push(sub);
  }
  if (subscriptions.some(i => i.productId === APPLE_BACKUP_ID || (i.groupId === group?.id && !APPLE_SUBSCRIPTION_IDS.includes(i.productId))))
    fail("Unexpected subscription in the Still Pro catalog");
  return { group, plans, backup };
}

export function planAppleCatalog(catalog, registry, commit) {
  const lifetime = single(catalog.iaps.filter(i => i.productId === APP.iapProductId), APP.iapProductId);
  if (lifetime?.state !== "APPROVED" || lifetime.type !== "NON_CONSUMABLE") fail("Still Pro lifetime must be an approved non-consumable");
  if (!/^[a-f0-9]{40}$/.test(commit)) fail("Missing dispatched commit");
  const { group, plans, backup } = targets(catalog);
  const creates = [
    ...(!group ? [APPLE_GROUP] : []),
    ...APPLE_SUBSCRIPTION_IDS.filter(id => !plans.some(s => s.productId === id)),
    ...(!backup ? [APPLE_BACKUP_ID] : []),
  ];
  const actions = products.map(identifier => ({ action: "add_product", provider: "apple", kind: "product",
    identifier, benefit: APP.iapProductId, term: identifier === APPLE_BACKUP_ID ? "trial" : "subscription" }));
  const check = checkPlan({ actions }, registry);
  if (!check.ok || actions.some(a => !registry.items.some(i => i.provider === a.provider && i.kind === a.kind &&
    i.identifier === a.identifier && i.benefit === a.benefit && i.term === a.term)))
    throw new AppleRefusal("customer-protection", "Register both subscriptions and the backup trial under Still Pro with their exact terms before creating the catalog");
  const digest = createHash("sha256").update(JSON.stringify({ app: APP.id, commit, catalog, creates, actions })).digest("hex");
  return { creates, digest, check, groupId: group?.id };
}

export async function applyAppleCatalog(client, catalog, registry, commit, digest, log) {
  let plan = planAppleCatalog(catalog, registry, commit);
  if (plan.digest !== digest) fail("The catalog or commit changed. Run iap-plan again.");
  const { creates, check } = plan;
  for (const identifier of creates) {
    const previous = catalog;
    const created = await client.createCatalogItem(identifier, plan.groupId);
    catalog = await readAppleCatalog(client);
    const fresh = planAppleCatalog(catalog, registry, commit);
    const collection = identifier === APPLE_GROUP ? "groups" : identifier === APPLE_BACKUP_ID ? "iaps" : "subscriptions";
    const row = catalog[collection].find(i => i.id === created?.data?.id);
    const beforeCreation = { ...catalog, [collection]: catalog[collection].filter(i => i !== row) };
    if (!row || (row.referenceName ?? row.productId) !== identifier || !isDeepStrictEqual(previous, beforeCreation) ||
      !isDeepStrictEqual(fresh.creates, plan.creates.slice(1)))
      fail(`Unexpected readback after creating ${identifier}. Run iap-plan before continuing.`);
    log(`Created and verified ${identifier}`);
    plan = fresh;
  }
  return { ...catalog, creates, digest, check };
}

const relation = (item, name) => item.relationships?.[name]?.data?.id;
const readVersions = async (client, kind, id) => (await client.list(`/v1/${kind}/${id}/versions`, { limit: 200 })).data;
export async function readReviewItems(client, id) {
  return (await client.list(`/v1/reviewSubmissions/${id}/items`, {
    include: "appStoreVersion,subscriptionVersion,subscriptionGroupVersion", limit: 200,
  })).data;
}

// Check both Apple's state and the exact reviewed revision. A product in a different
// submission or one that is merely READY_TO_SUBMIT gives no evidence for this version.
export async function readAppleSubmission(client, catalog, submissionId) {
  const items = (await readReviewItems(client, submissionId)).filter(i => !["REMOVED", "REJECTED"].includes(i.attributes?.state));
  const submittedProducts = [];
  for (const sub of targets(catalog).plans) {
    if (sub.state !== "WAITING_FOR_REVIEW") continue;
    const versions = await readVersions(client, "subscriptions", sub.id);
    if (versions.some(v => v.id && v.attributes.state === "WAITING_FOR_REVIEW" && items.some(i => relation(i, "subscriptionVersion") === v.id)))
      submittedProducts.push(sub.productId);
  }
  return { submittedProducts, missing: APPLE_SUBSCRIPTION_IDS.filter(id => !submittedProducts.includes(id)),
    versionIds: items.map(i => relation(i, "appStoreVersion")).filter(Boolean) };
}

export async function firstReviewItems(client, catalog, platforms) {
  const { group, plans } = targets(catalog);
  if (!group && !plans.length) return [];
  if (plans.length !== APPLE_SUBSCRIPTION_IDS.length) fail("Missing Still Pro subscription");
  if (plans.every(s => s.state === "APPROVED")) return [];
  if (plans.every(s => s.state === "WAITING_FOR_REVIEW")) return null;
  if (!platforms.includes("IOS") || !plans.every(s => s.state === "READY_TO_SUBMIT"))
    fail("The first subscription review needs iOS and both subscriptions ready to submit");
  const expected = [];
  for (const row of [group, ...plans]) {
    const name = row === group ? "subscriptionGroupVersion" : "subscriptionVersion";
    const versions = await readVersions(client, row === group ? "subscriptionGroups" : "subscriptions", row.id);
    const draft = single(versions.filter(v => ["PREPARE_FOR_SUBMISSION", "READY_FOR_REVIEW"].includes(v.attributes.state)), name);
    if (!draft?.id) fail(`Missing review version for ${row.productId ?? APPLE_GROUP}`);
    expected.push({ name, id: draft.id });
  }
  return expected;
}

export function remainingReviewItems(items, expected) {
  return items.filter(item => !expected.some(e => relation(item, e.name) === e.id && item.attributes?.state === "READY_FOR_REVIEW"));
}

export async function attachFirstReview(client, id, versionId, expected) {
  const items = await readReviewItems(client, id);
  const other = remainingReviewItems(items, expected);
  if (other.length !== 1 || relation(other[0], "appStoreVersion") !== versionId)
    fail("The review draft changed before the subscriptions could be attached");
  for (const { name, id: version } of expected) {
    if (items.some(i => relation(i, name) === version)) continue;
    await client.post("/v1/reviewSubmissionItems", { data: { type: "reviewSubmissionItems", relationships: {
      reviewSubmission: { data: { type: "reviewSubmissions", id } }, [name]: { data: { type: name + "s", id: version } },
    } } });
  }
  const after = await readReviewItems(client, id);
  if (after.length !== expected.length + 1 || !after.some(i => relation(i, "appStoreVersion") === versionId) ||
    !expected.every(e => after.some(i => relation(i, e.name) === e.id && i.attributes?.state === "READY_FOR_REVIEW")))
    fail("The app, group and subscriptions are not together in the draft. Nothing was submitted.");
}
