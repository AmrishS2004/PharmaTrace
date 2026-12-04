/*
 * Batch registration: who can register, what gets stored, and input validation.
 */
const { describe, it, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Role, Status, DAY, YEAR, startChain, deployWithRoles, now, register, expectRevert, eventsNamed } =
  require("./helpers");

describe("Batch registration", () => {
  let ctx;
  let pt;

  before(async () => {
    ctx = await startChain();
  });

  beforeEach(async () => {
    pt = await deployWithRoles(ctx);
  });

  it("stores the batch with the manufacturer as first custodian", async () => {
    const t = await now(ctx.provider);
    const receipt = await (
      await pt.connect(ctx.manufacturer).registerBatch("PT-2026-0001", "Amoxicillin 500mg", t - DAY, t + YEAR)
    ).wait();

    const batch = await pt.getBatch("PT-2026-0001");
    assert.equal(batch.batchId, "PT-2026-0001");
    assert.equal(batch.drugName, "Amoxicillin 500mg");
    assert.equal(batch.manufacturer, ctx.manufacturer.address);
    assert.equal(batch.currentCustodian, ctx.manufacturer.address);
    assert.equal(batch.pendingCustodian, "0x0000000000000000000000000000000000000000");
    assert.equal(Number(batch.manufactureDate), t - DAY);
    assert.equal(Number(batch.expiryDate), t + YEAR);
    assert.equal(Number(batch.status), Status.Registered);

    const [event] = eventsNamed(receipt, "BatchRegistered");
    assert.equal(event.args.batchId, "PT-2026-0001");
    assert.equal(event.args.drugName, "Amoxicillin 500mg");
    assert.equal(event.args.manufacturer, ctx.manufacturer.address);
  });

  it("records registration as the first history entry", async () => {
    await register(pt, ctx.manufacturer, "PT-2026-0001");
    const history = await pt.getBatchHistory("PT-2026-0001");
    assert.equal(history.length, 1);
    assert.equal(Number(history[0].status), Status.Registered);
    assert.equal(history[0].actor, ctx.manufacturer.address);
    assert.equal(history[0].note, "registered");
  });

  it("lists registered batches in order", async () => {
    await register(pt, ctx.manufacturer, "PT-A");
    await register(pt, ctx.manufacturer2, "PT-B");
    assert.equal(Number(await pt.totalBatches()), 2);
    assert.equal(await pt.batchIdAt(0), "PT-A");
    assert.equal(await pt.batchIdAt(1), "PT-B");
  });

  it("only lets manufacturers register", async () => {
    await expectRevert(() => register(pt, ctx.distributor, "PT-X"), "WrongRole", [Role.Manufacturer, Role.Distributor]);
    await expectRevert(() => register(pt, ctx.pharmacy, "PT-X"), "WrongRole", [Role.Manufacturer, Role.Pharmacy]);
    await expectRevert(() => register(pt, ctx.outsider, "PT-X"), "WrongRole", [Role.Manufacturer, Role.None]);
  });

  it("rejects a duplicate batch ID, even from another manufacturer", async () => {
    await register(pt, ctx.manufacturer, "PT-2026-0001");
    await expectRevert(() => register(pt, ctx.manufacturer2, "PT-2026-0001"), "BatchAlreadyExists", ["PT-2026-0001"]);
  });

  it("rejects an empty batch ID", async () => {
    await expectRevert(() => register(pt, ctx.manufacturer, ""), "InvalidInput", ["empty batchId"]);
  });

  it("accepts a 64-byte batch ID and rejects a 65-byte one", async () => {
    await register(pt, ctx.manufacturer, "A".repeat(64));
    await expectRevert(() => register(pt, ctx.manufacturer, "B".repeat(65)), "InvalidInput", ["batchId too long"]);
  });

  it("rejects an empty drug name", async () => {
    await expectRevert(() => register(pt, ctx.manufacturer, "PT-X", ""), "InvalidInput", ["empty drugName"]);
  });

  it("rejects an expiry date that is not after the manufacture date", async () => {
    const t = await now(ctx.provider);
    await expectRevert(
      pt.connect(ctx.manufacturer).registerBatch("PT-X", "Drug", t + YEAR, t + YEAR),
      "InvalidInput",
      ["expiry before manufacture"]
    );
  });

  it("rejects a batch that has already expired", async () => {
    const t = await now(ctx.provider);
    await expectRevert(
      pt.connect(ctx.manufacturer).registerBatch("PT-X", "Drug", t - 2 * YEAR, t - YEAR),
      "InvalidInput",
      ["already expired"]
    );
  });

  it("rejects batchIdAt with an index past the end", async () => {
    await register(pt, ctx.manufacturer, "PT-A");
    await expectRevert(pt.batchIdAt(1), "InvalidInput", ["index out of range"]);
  });
});
