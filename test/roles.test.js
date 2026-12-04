/*
 * Role management: only the admin assigns roles, and every role-gated
 * function checks the caller's role.
 */
const { describe, it, before, beforeEach } = require("node:test");
const assert = require("node:assert/strict");
const { ethers } = require("ethers");
const { Role, startChain, deployWithRoles, register, expectRevert, eventsNamed } = require("./helpers");

describe("Role management", () => {
  let ctx;
  let pt;

  before(async () => {
    ctx = await startChain();
  });

  beforeEach(async () => {
    pt = await deployWithRoles(ctx);
  });

  it("makes the deployer the admin", async () => {
    assert.equal(await pt.admin(), ctx.admin.address);
  });

  it("lets the admin grant a role and emits RoleGranted", async () => {
    const receipt = await (await pt.grantRole(ctx.outsider.address, Role.Distributor)).wait();
    assert.equal(Number(await pt.getRole(ctx.outsider.address)), Role.Distributor);

    const [event] = eventsNamed(receipt, "RoleGranted");
    assert.equal(event.args.account, ctx.outsider.address);
    assert.equal(Number(event.args.role), Role.Distributor);
    assert.equal(event.args.grantedBy, ctx.admin.address);
  });

  it("rejects role grants from anyone except the admin", async () => {
    await expectRevert(pt.connect(ctx.manufacturer).grantRole(ctx.outsider.address, Role.Manufacturer), "NotAdmin");
    await expectRevert(pt.connect(ctx.outsider).grantRole(ctx.outsider.address, Role.Pharmacy), "NotAdmin");
  });

  it("rejects granting a role to the zero address", async () => {
    await expectRevert(pt.grantRole(ethers.ZeroAddress, Role.Manufacturer), "InvalidInput", ["zero address"]);
  });

  it("rejects granting Role.None (revokeRole is the way to remove a role)", async () => {
    await expectRevert(pt.grantRole(ctx.outsider.address, Role.None), "InvalidInput", ["use revokeRole"]);
  });

  it("lets the admin change a wallet's role", async () => {
    await (await pt.grantRole(ctx.distributor.address, Role.Pharmacy)).wait();
    assert.equal(Number(await pt.getRole(ctx.distributor.address)), Role.Pharmacy);
  });

  it("revokes a role, emits RoleRevoked, and blocks the wallet from role-gated functions", async () => {
    const receipt = await (await pt.revokeRole(ctx.manufacturer.address)).wait();
    assert.equal(Number(await pt.getRole(ctx.manufacturer.address)), Role.None);

    const [event] = eventsNamed(receipt, "RoleRevoked");
    assert.equal(event.args.account, ctx.manufacturer.address);
    assert.equal(Number(event.args.previousRole), Role.Manufacturer);

    await expectRevert(
      () => register(pt, ctx.manufacturer, "PT-REVOKED"),
      "WrongRole",
      [Role.Manufacturer, Role.None]
    );
  });

  it("rejects revokeRole from anyone except the admin", async () => {
    await expectRevert(pt.connect(ctx.manufacturer).revokeRole(ctx.distributor.address), "NotAdmin");
  });

  it("reports Role.None for wallets that were never assigned a role", async () => {
    assert.equal(Number(await pt.getRole(ctx.outsider.address)), Role.None);
  });
});
