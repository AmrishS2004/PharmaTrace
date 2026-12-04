/*
 * Custody transfer: the two-step ship and receive handoff and the
 * downstream-only shipping routes.
 */
const { describe, it, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { Role, Status, startChain, deployWithRoles, register, handOff, expectRevert, eventsNamed } =
  require("./helpers");

const ID = "PT-2026-0001";
const ZERO = "0x0000000000000000000000000000000000000000";

describe("Custody transfer", () => {
  let ctx;
  let pt;

  before(async () => {
    ctx = await startChain();
  });

  beforeEach(async () => {
    pt = await deployWithRoles(ctx);
    await register(pt, ctx.manufacturer, ID);
  });

  describe("two-step handoff", () => {
    it("shipping sets a pending receiver but does not move custody", async () => {
      const receipt = await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "TRK-4471")).wait();

      const batch = await pt.getBatch(ID);
      assert.equal(Number(batch.status), Status.InTransit);
      assert.equal(batch.currentCustodian, ctx.manufacturer.address);
      assert.equal(batch.pendingCustodian, ctx.distributor.address);

      const [event] = eventsNamed(receipt, "BatchShipped");
      assert.equal(event.args.from, ctx.manufacturer.address);
      assert.equal(event.args.to, ctx.distributor.address);
      assert.equal(event.args.note, "TRK-4471");
    });

    it("receiving moves custody to the receiver and clears the pending receiver", async () => {
      await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "")).wait();
      const receipt = await (await pt.connect(ctx.distributor).receiveBatch(ID)).wait();

      const batch = await pt.getBatch(ID);
      assert.equal(Number(batch.status), Status.Received);
      assert.equal(batch.currentCustodian, ctx.distributor.address);
      assert.equal(batch.pendingCustodian, ZERO);

      const [event] = eventsNamed(receipt, "BatchReceived");
      assert.equal(event.args.from, ctx.manufacturer.address);
      assert.equal(event.args.to, ctx.distributor.address);
    });

    it("only the named receiver can confirm delivery", async () => {
      await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "")).wait();
      await expectRevert(pt.connect(ctx.distributor2).receiveBatch(ID), "NotPendingReceiver");
      await expectRevert(pt.connect(ctx.pharmacy).receiveBatch(ID), "NotPendingReceiver");
      await expectRevert(pt.connect(ctx.manufacturer).receiveBatch(ID), "NotPendingReceiver");
    });

    it("cannot receive a batch that is not in transit", async () => {
      await expectRevert(pt.connect(ctx.distributor).receiveBatch(ID), "InvalidStatus", [Status.Registered]);
    });

    it("cannot ship a batch that is already in transit", async () => {
      await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "")).wait();
      await expectRevert(
        pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor2.address, ""),
        "InvalidStatus",
        [Status.InTransit]
      );
    });

    it("a receiver cannot ship before confirming delivery", async () => {
      await (await pt.connect(ctx.manufacturer).shipBatch(ID, ctx.distributor.address, "")).wait();
      await expectRevert(pt.connect(ctx.distributor).shipBatch(ID, ctx.pharmacy.address, ""), "NotCustodian");
    });

    it("only the current custodian can ship", async () => {
      await expectRevert(pt.connect(ctx.manufacturer2).shipBatch(ID, ctx.distributor.address, ""), "NotCustodian");
      await expectRevert(pt.connect(ctx.outsider).shipBatch(ID, ctx.distributor.address, ""), "NotCustodian");
    });

    it("rejects shipping to yourself", async () => {
      await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
      await expectRevert(
        pt.connect(ctx.distributor).shipBatch(ID, ctx.distributor.address, ""),
        "InvalidInput",
        ["cannot ship to self"]
      );
    });

    it("rejects actions on a batch ID that was never registered", async () => {
      await expectRevert(pt.connect(ctx.manufacturer).shipBatch("PT-NOPE", ctx.distributor.address, ""), "BatchNotFound", [
        "PT-NOPE",
      ]);
      await expectRevert(pt.connect(ctx.distributor).receiveBatch("PT-NOPE"), "BatchNotFound", ["PT-NOPE"]);
    });
  });

  describe("shipping routes", () => {
    it("allows Manufacturer -> Distributor -> Distributor -> Pharmacy", async () => {
      await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
      await handOff(pt, ctx.distributor, ctx.distributor2, ID);
      await handOff(pt, ctx.distributor2, ctx.pharmacy, ID);
      const batch = await pt.getBatch(ID);
      assert.equal(batch.currentCustodian, ctx.pharmacy.address);
      assert.equal(Number(batch.status), Status.Received);
    });

    it("blocks Manufacturer -> Pharmacy", async () => {
      await expectRevert(
        pt.connect(ctx.manufacturer).shipBatch(ID, ctx.pharmacy.address, ""),
        "InvalidRoute",
        [Role.Manufacturer, Role.Pharmacy]
      );
    });

    it("blocks Manufacturer -> Manufacturer", async () => {
      await expectRevert(
        pt.connect(ctx.manufacturer).shipBatch(ID, ctx.manufacturer2.address, ""),
        "InvalidRoute",
        [Role.Manufacturer, Role.Manufacturer]
      );
    });

    it("blocks shipping to a wallet with no role", async () => {
      await expectRevert(
        pt.connect(ctx.manufacturer).shipBatch(ID, ctx.outsider.address, ""),
        "InvalidRoute",
        [Role.Manufacturer, Role.None]
      );
    });

    it("blocks Distributor -> Manufacturer (no shipping upstream)", async () => {
      await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
      await expectRevert(
        pt.connect(ctx.distributor).shipBatch(ID, ctx.manufacturer.address, ""),
        "InvalidRoute",
        [Role.Distributor, Role.Manufacturer]
      );
    });

    it("blocks a pharmacy from shipping onward", async () => {
      await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
      await handOff(pt, ctx.distributor, ctx.pharmacy, ID);
      await expectRevert(
        pt.connect(ctx.pharmacy).shipBatch(ID, ctx.pharmacy2.address, ""),
        "InvalidRoute",
        [Role.Pharmacy, Role.Pharmacy]
      );
    });

    it("blocks a custodian whose role was revoked mid-route", async () => {
      await handOff(pt, ctx.manufacturer, ctx.distributor, ID);
      await (await pt.revokeRole(ctx.distributor.address)).wait();
      await expectRevert(
        pt.connect(ctx.distributor).shipBatch(ID, ctx.pharmacy.address, ""),
        "InvalidRoute",
        [Role.None, Role.Pharmacy]
      );
    });
  });
});
