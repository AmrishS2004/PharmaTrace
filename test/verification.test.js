/*
 * Verification: what a consumer or regulator sees, including the full
 * provenance trail and the counterfeit check. Also checks that the ABI the
 * frontend loads matches the compiled contract.
 */
const { describe, it, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const path = require("path");
const { Status, abi, startChain, deployWithRoles, register, handOff, expectRevert } = require("./helpers");

const ID = "PT-2026-0001";

describe("Verification", () => {
  let ctx;
  let pt;

  before(async () => {
    ctx = await startChain();
  });

  beforeEach(async () => {
    pt = await deployWithRoles(ctx);
    await register(pt, ctx.manufacturer, ID);
  });

  it("flags an unregistered ID as not registered instead of reverting", async () => {
    const result = await pt.connect(ctx.outsider).verifyBatch("PT-FAKE-0001");
    assert.equal(result.isRegistered, false);
    assert.equal(Number(result.status), Status.None);
  });

  it("lets a wallet with no role verify a real batch", async () => {
    const result = await pt.connect(ctx.outsider).verifyBatch(ID);
    assert.equal(result.isRegistered, true);
    assert.equal(Number(result.status), Status.Registered);
    assert.equal(result.manufacturer, ctx.manufacturer.address);
    assert.equal(result.currentCustodian, ctx.manufacturer.address);
  });

  it("returns the full custody trail in order after a complete supply chain run", async () => {
    await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "Truck TRK-4471")).wait();
    await (await pt.connect(ctx.distributor).receiveBatch(ID)).wait();
    await (await pt.connect(ctx.distributor).shipBatch(ID, ctx.pharmacy.address, "Courier")).wait();
    await (await pt.connect(ctx.pharmacy).receiveBatch(ID)).wait();
    await (await pt.connect(ctx.pharmacy).dispenseBatch(ID)).wait();

    const history = await pt.connect(ctx.outsider).getBatchHistory(ID);
    const steps = history.map((h) => [Number(h.status), h.actor, h.note]);
    assert.deepEqual(steps, [
      [Status.Registered, ctx.manufacturer.address, "registered"],
      [Status.InTransit, ctx.manufacturer.address, "Truck TRK-4471"],
      [Status.Received, ctx.distributor.address, "received"],
      [Status.InTransit, ctx.distributor.address, "Courier"],
      [Status.Received, ctx.pharmacy.address, "received"],
      [Status.Dispensed, ctx.pharmacy.address, "dispensed"],
    ]);

    // Shipment entries name the receiver; timestamps never go backwards.
    assert.equal(history[1].to, ctx.distributor.address);
    assert.equal(history[3].to, ctx.pharmacy.address);
    for (let i = 1; i < history.length; i++) {
      assert.ok(history[i].timestamp >= history[i - 1].timestamp);
    }

    const result = await pt.verifyBatch(ID);
    assert.equal(Number(result.status), Status.Dispensed);
    assert.equal(result.currentCustodian, ctx.pharmacy.address);
  });

  it("reverts getBatch and getBatchHistory for unknown IDs", async () => {
    await expectRevert(pt.getBatch("PT-FAKE-0001"), "BatchNotFound", ["PT-FAKE-0001"]);
    await expectRevert(pt.getBatchHistory("PT-FAKE-0001"), "BatchNotFound", ["PT-FAKE-0001"]);
  });

  it("treats batch IDs as case-sensitive", async () => {
    const result = await pt.verifyBatch(ID.toLowerCase());
    assert.equal(result.isRegistered, false);
  });

  it("keeps the frontend ABI in sync with the compiled contract", () => {
    const frontendAbi = JSON.parse(
      fs.readFileSync(path.join(__dirname, "..", "frontend", "abi", "PharmaTrace.json"), "utf8")
    );
    assert.deepEqual(frontendAbi, abi, "Run `npm run compile` to refresh frontend/abi/PharmaTrace.json");
  });

  it("keeps the history unchanged when a transaction fails", async () => {
    const before = (await pt.getBatchHistory(ID)).length;
    await expectRevert(pt.connect(ctx.manufacturer).shipBatch(ID, ctx.pharmacy.address, ""), "InvalidRoute");
    assert.equal((await pt.getBatchHistory(ID)).length, before);
    assert.equal(Number((await pt.getBatch(ID)).status), Status.Registered);
  });
});
