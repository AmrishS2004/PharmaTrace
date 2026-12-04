/*
 * End-of-life states: dispensing (including the expiry rule) and recalls.
 */
const { describe, it, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Role, Status, DAY, startChain, deployWithRoles, now, increaseTime, register, handOff, expectRevert, eventsNamed } =
  require("./helpers");

const ID = "PT-2026-0001";

describe("Dispensing", () => {
  let ctx;
  let pt;

  before(async () => {
    ctx = await startChain();
  });

  beforeEach(async () => {
    pt = await deployWithRoles(ctx);
    await register(pt, ctx.manufacturer, ID);
    await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
  });

  it("lets the pharmacy holding the batch dispense it", async () => {
    await handOff(pt, ctx.distributor, ctx.pharmacy, ID);
    const receipt = await (await pt.connect(ctx.pharmacy).dispenseBatch(ID)).wait();

    assert.equal(Number((await pt.getBatch(ID)).status), Status.Dispensed);
    const [event] = eventsNamed(receipt, "BatchDispensed");
    assert.equal(event.args.pharmacy, ctx.pharmacy.address);
  });

  it("only pharmacies can dispense", async () => {
    await expectRevert(pt.connect(ctx.distributor).dispenseBatch(ID), "WrongRole", [Role.Pharmacy, Role.Distributor]);
  });

  it("a pharmacy cannot dispense a batch it does not hold", async () => {
    await handOff(pt, ctx.distributor, ctx.pharmacy, ID);
    await expectRevert(pt.connect(ctx.pharmacy2).dispenseBatch(ID), "NotCustodian");
  });

  it("a pharmacy cannot dispense before confirming delivery", async () => {
    await (await pt.connect(ctx.distributor).shipBatch(ID, ctx.pharmacy.address, "")).wait();
    await expectRevert(pt.connect(ctx.pharmacy).dispenseBatch(ID), "NotCustodian");
  });

  it("cannot dispense the same batch twice", async () => {
    await handOff(pt, ctx.distributor, ctx.pharmacy, ID);
    await (await pt.connect(ctx.pharmacy).dispenseBatch(ID)).wait();
    await expectRevert(pt.connect(ctx.pharmacy).dispenseBatch(ID), "InvalidStatus", [Status.Dispensed]);
  });

  describe("expiry", () => {
    const SHORT_ID = "PT-SHORT-LIFE";

    beforeEach(async () => {
      // A batch that expires 10 days from now.
      await register(pt, ctx.manufacturer, SHORT_ID, "Insulin", 10 * DAY);
      await handOff(pt, ctx.manufacturer, ctx.distributor, SHORT_ID);
    });

    it("blocks dispensing once the batch has expired", async () => {
      await handOff(pt, ctx.distributor, ctx.pharmacy, SHORT_ID);
      await increaseTime(ctx.provider, 11 * DAY);
      const { expiryDate } = await pt.getBatch(SHORT_ID);
      await expectRevert(pt.connect(ctx.pharmacy).dispenseBatch(SHORT_ID), "BatchExpired", [Number(expiryDate)]);
    });

    it("blocks shipping once the batch has expired", async () => {
      await increaseTime(ctx.provider, 11 * DAY);
      await expectRevert(pt.connect(ctx.distributor).shipBatch(SHORT_ID, ctx.pharmacy.address, ""), "BatchExpired");
    });

    it("still lets a receiver accept an expired batch already in transit", async () => {
      await (await pt.connect(ctx.distributor).shipBatch(SHORT_ID, ctx.pharmacy.address, "")).wait();
      await increaseTime(ctx.provider, 11 * DAY);
      await (await pt.connect(ctx.pharmacy).receiveBatch(SHORT_ID)).wait();
      assert.equal((await pt.getBatch(SHORT_ID)).currentCustodian, ctx.pharmacy.address);
    });

    it("allows dispensing right up until expiry", async () => {
      await handOff(pt, ctx.distributor, ctx.pharmacy, SHORT_ID);
      await increaseTime(ctx.provider, 9 * DAY);
      await (await pt.connect(ctx.pharmacy).dispenseBatch(SHORT_ID)).wait();
      assert.equal(Number((await pt.getBatch(SHORT_ID)).status), Status.Dispensed);
    });
  });
});

describe("Recalls", () => {
  let ctx;
  let pt;

  before(async () => {
    ctx = await startChain();
  });

  beforeEach(async () => {
    pt = await deployWithRoles(ctx);
    await register(pt, ctx.manufacturer, ID);
  });

  it("lets the original manufacturer recall a batch in transit, with a reason", async () => {
    await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "")).wait();
    const receipt = await (await pt.connect(ctx.manufacturer).recallBatch(ID, "Contamination found")).wait();

    const batch = await pt.getBatch(ID);
    assert.equal(Number(batch.status), Status.Recalled);
    assert.equal(batch.pendingCustodian, "0x0000000000000000000000000000000000000000");

    const [event] = eventsNamed(receipt, "BatchRecalled");
    assert.equal(event.args.reason, "Contamination found");

    const history = await pt.getBatchHistory(ID);
    assert.equal(history[history.length - 1].note, "Contamination found");
  });

  it("stops a recalled batch from being received, shipped or dispensed", async () => {
    await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
    await handOff(pt, ctx.distributor, ctx.pharmacy, ID);
    await (await pt.connect(ctx.manufacturer).recallBatch(ID, "Labeling error")).wait();

    await expectRevert(pt.connect(ctx.pharmacy).dispenseBatch(ID), "InvalidStatus", [Status.Recalled]);
    await expectRevert(pt.connect(ctx.pharmacy).shipBatch(ID, ctx.pharmacy2.address, ""), "InvalidStatus", [
      Status.Recalled,
    ]);
  });

  it("stops a recalled in-transit batch from being received", async () => {
    await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "")).wait();
    await (await pt.connect(ctx.manufacturer).recallBatch(ID, "Contamination found")).wait();
    await expectRevert(pt.connect(ctx.distributor).receiveBatch(ID), "InvalidStatus", [Status.Recalled]);
  });

  it("only the manufacturer that registered the batch can recall it", async () => {
    await expectRevert(pt.connect(ctx.manufacturer2).recallBatch(ID, "Not mine"), "NotManufacturer");
  });

  it("other roles cannot recall", async () => {
    await expectRevert(pt.connect(ctx.distributor).recallBatch(ID, "x"), "WrongRole", [Role.Manufacturer, Role.Distributor]);
  });

  it("requires a recall reason", async () => {
    await expectRevert(pt.connect(ctx.manufacturer).recallBatch(ID, ""), "InvalidInput", ["empty reason"]);
  });

  it("cannot recall a batch that was already dispensed", async () => {
    await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
    await handOff(pt, ctx.distributor, ctx.pharmacy, ID);
    await (await pt.connect(ctx.pharmacy).dispenseBatch(ID)).wait();
    await expectRevert(pt.connect(ctx.manufacturer).recallBatch(ID, "Too late"), "InvalidStatus", [Status.Dispensed]);
  });

  it("cannot recall the same batch twice", async () => {
    await (await pt.connect(ctx.manufacturer).recallBatch(ID, "First")).wait();
    await expectRevert(pt.connect(ctx.manufacturer).recallBatch(ID, "Second"), "InvalidStatus", [Status.Recalled]);
  });
});
