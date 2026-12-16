/**
 * Integration tests for `../src/lib/restockRequests.js` — the 6
 * `restock_requests` lifecycle operations served by the Express API.
 *
 * Requires the Firestore emulator already running on 127.0.0.1:8090 (see
 * `backend/firebase.json`; from `backend/`:
 * `CI=true firebase emulators:start --only firestore`). Uses an isolated
 * project id and wipes it before every test, so it never touches the
 * seeded `bit-coffee-668f6` data.
 *
 * Run: `npm test` from `backend/server/`.
 */
const EMULATOR_HOST = process.env.FIRESTORE_EMULATOR_HOST || "127.0.0.1:8090";
const PROJECT_ID = "server-test-21-bit-coffee";
process.env.FIRESTORE_EMULATOR_HOST = EMULATOR_HOST;
process.env.FIREBASE_PROJECT_ID = PROJECT_ID;

const test = require("node:test");
const assert = require("node:assert/strict");
const { initializeFirebaseAdmin } = require("../src/firebaseAdmin");

initializeFirebaseAdmin();

const { getFirestore } = require("firebase-admin/firestore");
const {
  createRestockRequest,
  editPendingRequest,
  acceptRestockRequest,
  rejectRestockRequest,
  dispatchRestockRequest,
  confirmReceipt,
} = require("../src/lib/restockRequests");

const db = getFirestore();

const CAFE = "cafe-owner";
const CAFE_OTHER = "cafe-other";
const PROD = "prod-user";
const NO_ROLE = "no-role-user";

async function clearFirestore() {
  const res = await fetch(
    `http://${EMULATOR_HOST}/emulator/v1/projects/${PROJECT_ID}/databases/(default)/documents`,
    { method: "DELETE" },
  );
  if (!res.ok) {
    throw new Error(`Could not clear Firestore emulator (${res.status}). Is it running on ${EMULATOR_HOST}?`);
  }
}

async function seed() {
  await Promise.all([
    db.doc(`users/${CAFE}`).set({ role: "cafeteria" }),
    db.doc(`users/${CAFE_OTHER}`).set({ role: "cafeteria" }),
    db.doc(`users/${PROD}`).set({ role: "production" }),
    db.doc("products/cookie").set({ name: "Galleta" }),
    db.doc("variants/choco").set({ productId: "cookie", flavor: "Chocolate", stock: 50, active: true }),
    db.doc("variants/vanilla").set({ productId: "cookie", flavor: "Vainilla", stock: 20, active: true }),
    db.doc("variants/retired").set({ productId: "cookie", flavor: "Limón", stock: 5, active: false }),
  ]);
}

async function readRequest(id) {
  return (await db.doc(`restock_requests/${id}`).get()).data();
}

async function readStock(variantId) {
  return (await db.doc(`variants/${variantId}`).get()).data().stock;
}

async function countRequests() {
  return (await db.collection("restock_requests").get()).size;
}

/** Asserts the promise rejects with an AppError of the given code (and optional message pattern). */
async function assertAppError(promise, code, messagePattern) {
  await assert.rejects(promise, (err) => {
    assert.equal(err.code, code, `expected code "${code}", got "${err.code}": ${err.message}`);
    if (messagePattern) assert.match(err.message, messagePattern);
    return true;
  });
}

async function createPending(items = [{ variantId: "choco", requestedQty: 6 }]) {
  const { id } = await createRestockRequest(CAFE, "cafeteria", { items });
  return id;
}

async function createQueued(items) {
  const id = await createPending(items);
  await acceptRestockRequest(PROD, "production", { requestId: id });
  return id;
}

async function createDispatched(items, dispatchItems = []) {
  const id = await createQueued(items);
  await dispatchRestockRequest(PROD, "production", { requestId: id, items: dispatchItems });
  return id;
}

test.beforeEach(async () => {
  await clearFirestore();
  await seed();
});

// --- createRestockRequest -------------------------------------------------

test("create: cafetería creates a pending request with enriched items", async () => {
  const { id } = await createRestockRequest(CAFE, "cafeteria", {
    items: [{ variantId: "choco", requestedQty: 6 }],
  });

  const request = await readRequest(id);
  assert.equal(request.status, "pending");
  assert.equal(request.requestedBy, CAFE);
  assert.ok(request.createdAt);
  assert.deepEqual(request.items, [
    {
      variantId: "choco",
      productId: "cookie",
      productName: "Galleta",
      flavor: "Chocolate",
      currentStockAtRequest: 50,
      requestedQty: 6,
    },
  ]);
});

test("create: producción cannot create a request and nothing is written", async () => {
  await assertAppError(
    createRestockRequest(PROD, "production", { items: [{ variantId: "choco", requestedQty: 1 }] }),
    "permission-denied",
  );
  assert.equal(await countRequests(), 0);
});

test("create: a user without a users/{uid} role doc is rejected", async () => {
  await assertAppError(
    createRestockRequest(NO_ROLE, null, { items: [{ variantId: "choco", requestedQty: 1 }] }),
    "permission-denied",
  );
});

for (const [label, items, pattern] of [
  ["missing items", undefined, /al menos un producto/],
  ["empty items", [], /al menos un producto/],
  ["duplicate variant", [{ variantId: "choco", requestedQty: 1 }, { variantId: "choco", requestedQty: 2 }], /misma variante/],
  ["zero quantity", [{ variantId: "choco", requestedQty: 0 }], /mayor a 0/],
  ["fractional quantity", [{ variantId: "choco", requestedQty: 1.5 }], /número entero/],
  ["quantity above 500", [{ variantId: "choco", requestedQty: 501 }], /no puede superar 500/],
  ["nonexistent variant", [{ variantId: "ghost", requestedQty: 1 }], /ya no existe/],
  ["inactive variant", [{ variantId: "retired", requestedQty: 1 }], /ya no está activa/],
]) {
  test(`create: rejects ${label} with invalid-argument`, async () => {
    await assertAppError(createRestockRequest(CAFE, "cafeteria", { items }), "invalid-argument", pattern);
    assert.equal(await countRequests(), 0);
  });
}

test("create: accepts the boundary quantity of 500", async () => {
  const id = await createPending([{ variantId: "choco", requestedQty: 500 }]);
  assert.equal((await readRequest(id)).items[0].requestedQty, 500);
});

// --- editPendingRequest ---------------------------------------------------

test("edit: the owner can edit a pending request", async () => {
  const id = await createPending();
  await editPendingRequest(CAFE, "cafeteria", {
    requestId: id,
    items: [{ variantId: "vanilla", requestedQty: 3 }],
  });

  const request = await readRequest(id);
  assert.equal(request.status, "pending");
  assert.equal(request.updatedBy, CAFE);
  assert.equal(request.items.length, 1);
  assert.equal(request.items[0].variantId, "vanilla");
  assert.equal(request.items[0].requestedQty, 3);
});

test("edit: another cafetería user cannot edit someone else's request", async () => {
  const id = await createPending();
  await assertAppError(
    editPendingRequest(CAFE_OTHER, "cafeteria", { requestId: id, items: [{ variantId: "choco", requestedQty: 9 }] }),
    "permission-denied",
  );
  assert.equal((await readRequest(id)).items[0].requestedQty, 6);
});

test("edit: a queued request can no longer be edited", async () => {
  const id = await createQueued();
  await assertAppError(
    editPendingRequest(CAFE, "cafeteria", { requestId: id, items: [{ variantId: "choco", requestedQty: 9 }] }),
    "failed-precondition",
  );
});

test("edit: a nonexistent request returns not-found", async () => {
  await assertAppError(
    editPendingRequest(CAFE, "cafeteria", { requestId: "ghost", items: [{ variantId: "choco", requestedQty: 1 }] }),
    "not-found",
  );
});

// --- acceptRestockRequest -------------------------------------------------

test("accept: producción moves pending -> queued", async () => {
  const id = await createPending();
  await acceptRestockRequest(PROD, "production", { requestId: id });

  const request = await readRequest(id);
  assert.equal(request.status, "queued");
  assert.equal(request.acceptedBy, PROD);
  assert.ok(request.acceptedAt);
});

test("accept: cafetería cannot accept", async () => {
  const id = await createPending();
  await assertAppError(acceptRestockRequest(CAFE, "cafeteria", { requestId: id }), "permission-denied");
  assert.equal((await readRequest(id)).status, "pending");
});

test("accept: an already-queued request cannot be accepted again", async () => {
  const id = await createQueued();
  await assertAppError(acceptRestockRequest(PROD, "production", { requestId: id }), "failed-precondition");
});

test("accept: missing requestId is invalid-argument", async () => {
  await assertAppError(acceptRestockRequest(PROD, "production", {}), "invalid-argument");
});

// --- rejectRestockRequest -------------------------------------------------

test("reject: producción rejects a pending request with a trimmed reason", async () => {
  const id = await createPending();
  await rejectRestockRequest(PROD, "production", { requestId: id, reason: "  Sin harina  " });

  const request = await readRequest(id);
  assert.equal(request.status, "rejected");
  assert.equal(request.rejectionReason, "Sin harina");
  assert.equal(request.rejectedBy, PROD);
});

test("reject: a blank reason is invalid-argument", async () => {
  const id = await createPending();
  await assertAppError(
    rejectRestockRequest(PROD, "production", { requestId: id, reason: "   " }),
    "invalid-argument",
    /motivo del rechazo/,
  );
  assert.equal((await readRequest(id)).status, "pending");
});

test("reject: a queued request can no longer be rejected (pending only)", async () => {
  const id = await createQueued();
  await assertAppError(
    rejectRestockRequest(PROD, "production", { requestId: id, reason: "Tarde" }),
    "failed-precondition",
  );
  assert.equal((await readRequest(id)).status, "queued");
});

test("reject: cafetería cannot reject", async () => {
  const id = await createPending();
  await assertAppError(
    rejectRestockRequest(CAFE, "cafeteria", { requestId: id, reason: "x" }),
    "permission-denied",
  );
});

// --- dispatchRestockRequest -----------------------------------------------

test("dispatch: omitted items are dispatched in full", async () => {
  const id = await createQueued([
    { variantId: "choco", requestedQty: 6 },
    { variantId: "vanilla", requestedQty: 4 },
  ]);
  await dispatchRestockRequest(PROD, "production", { requestId: id, items: [] });

  const request = await readRequest(id);
  assert.equal(request.status, "dispatched");
  assert.equal(request.dispatchedBy, PROD);
  assert.deepEqual(
    request.items.map((i) => [i.variantId, i.dispatchedQty]),
    [["choco", 6], ["vanilla", 4]],
  );
});

test("dispatch: a quantity different from the requested one needs a note", async () => {
  const id = await createQueued();
  await assertAppError(
    dispatchRestockRequest(PROD, "production", { requestId: id, items: [{ variantId: "choco", dispatchedQty: 4 }] }),
    "invalid-argument",
    /agrega una nota/,
  );
  assert.equal((await readRequest(id)).status, "queued");
});

test("dispatch: a partial quantity with a note is accepted and the note trimmed", async () => {
  const id = await createQueued();
  await dispatchRestockRequest(PROD, "production", {
    requestId: id,
    items: [{ variantId: "choco", dispatchedQty: 4, dispatchNote: "  Se quemaron 2  " }],
  });

  const [item] = (await readRequest(id)).items;
  assert.equal(item.dispatchedQty, 4);
  assert.equal(item.dispatchNote, "Se quemaron 2");
});

test("dispatch: a variant that is not part of the request is rejected", async () => {
  const id = await createQueued();
  await assertAppError(
    dispatchRestockRequest(PROD, "production", { requestId: id, items: [{ variantId: "vanilla", dispatchedQty: 1 }] }),
    "invalid-argument",
    /no pertenece a este pedido/,
  );
});

test("dispatch: a pending request cannot skip straight to dispatched", async () => {
  const id = await createPending();
  await assertAppError(
    dispatchRestockRequest(PROD, "production", { requestId: id, items: [] }),
    "failed-precondition",
  );
});

test("dispatch: items must be an array", async () => {
  const id = await createQueued();
  await assertAppError(
    dispatchRestockRequest(PROD, "production", { requestId: id, items: "all" }),
    "invalid-argument",
  );
});

test("dispatch: cafetería cannot dispatch", async () => {
  const id = await createQueued();
  await assertAppError(
    dispatchRestockRequest(CAFE, "cafeteria", { requestId: id, items: [] }),
    "permission-denied",
  );
});

// --- confirmReceipt -------------------------------------------------------

test("confirmReceipt: marks received and increments stock by the dispatched quantity", async () => {
  const id = await createDispatched(
    [{ variantId: "choco", requestedQty: 6 }, { variantId: "vanilla", requestedQty: 4 }],
    [{ variantId: "choco", dispatchedQty: 5, dispatchNote: "Faltó una" }],
  );
  await confirmReceipt(CAFE, "cafeteria", { requestId: id });

  const request = await readRequest(id);
  assert.equal(request.status, "received");
  assert.equal(request.receivedBy, CAFE);
  assert.equal(await readStock("choco"), 55);
  assert.equal(await readStock("vanilla"), 24);
});

test("confirmReceipt: only the creator can confirm; stock unchanged otherwise", async () => {
  const id = await createDispatched();
  await assertAppError(confirmReceipt(CAFE_OTHER, "cafeteria", { requestId: id }), "permission-denied");
  assert.equal((await readRequest(id)).status, "dispatched");
  assert.equal(await readStock("choco"), 50);
});

test("confirmReceipt: a queued request cannot be confirmed; stock unchanged", async () => {
  const id = await createQueued();
  await assertAppError(confirmReceipt(CAFE, "cafeteria", { requestId: id }), "failed-precondition");
  assert.equal(await readStock("choco"), 50);
});

test("confirmReceipt: producción cannot confirm", async () => {
  const id = await createDispatched();
  await assertAppError(confirmReceipt(PROD, "production", { requestId: id }), "permission-denied");
});

test("confirmReceipt: nonexistent request returns not-found", async () => {
  await assertAppError(confirmReceipt(CAFE, "cafeteria", { requestId: "ghost" }), "not-found");
});

test("confirmReceipt: a deleted variant aborts the whole transaction atomically", async () => {
  const id = await createDispatched([
    { variantId: "choco", requestedQty: 6 },
    { variantId: "vanilla", requestedQty: 4 },
  ]);
  await db.doc("variants/vanilla").delete();

  await assertAppError(
    confirmReceipt(CAFE, "cafeteria", { requestId: id }),
    "failed-precondition",
    /ya no existe en el catálogo/,
  );
  assert.equal((await readRequest(id)).status, "dispatched");
  assert.equal(await readStock("choco"), 50, "no partial stock increment");
});

test("confirmReceipt: a received request cannot be confirmed twice", async () => {
  const id = await createDispatched();
  await confirmReceipt(CAFE, "cafeteria", { requestId: id });
  await assertAppError(confirmReceipt(CAFE, "cafeteria", { requestId: id }), "failed-precondition");
  assert.equal(await readStock("choco"), 56);
});

// --- Concurrency ----------------------------------------------------------

test("concurrency: two simultaneous confirmations of the same request increment stock once", async () => {
  const id = await createDispatched();

  const results = await Promise.allSettled([
    confirmReceipt(CAFE, "cafeteria", { requestId: id }),
    confirmReceipt(CAFE, "cafeteria", { requestId: id }),
  ]);

  const fulfilled = results.filter((r) => r.status === "fulfilled");
  const rejected = results.filter((r) => r.status === "rejected");
  assert.equal(fulfilled.length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.code, "failed-precondition");
  assert.equal(await readStock("choco"), 56);
});

test("concurrency: two requests confirmed at once on the same variant both add their stock", async () => {
  const first = await createDispatched([{ variantId: "choco", requestedQty: 6 }]);
  const second = await createDispatched([{ variantId: "choco", requestedQty: 9 }]);

  await Promise.all([
    confirmReceipt(CAFE, "cafeteria", { requestId: first }),
    confirmReceipt(CAFE, "cafeteria", { requestId: second }),
  ]);

  assert.equal(await readStock("choco"), 50 + 6 + 9);
});

// --- Full lifecycle -------------------------------------------------------

test("lifecycle: create -> edit -> accept -> dispatch -> confirm leaves stock consistent", async () => {
  const id = await createPending([{ variantId: "choco", requestedQty: 3 }]);
  await editPendingRequest(CAFE, "cafeteria", { requestId: id, items: [{ variantId: "choco", requestedQty: 6 }] });
  await acceptRestockRequest(PROD, "production", { requestId: id });
  await dispatchRestockRequest(PROD, "production", { requestId: id, items: [] });
  await confirmReceipt(CAFE, "cafeteria", { requestId: id });

  const request = await readRequest(id);
  assert.equal(request.status, "received");
  assert.equal(request.items[0].dispatchedQty, 6);
  assert.equal(await readStock("choco"), 56);
});
