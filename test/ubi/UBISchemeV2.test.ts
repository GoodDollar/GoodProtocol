import { ethers, upgrades } from "hardhat";
import {
  impersonateAccount,
  loadFixture,
  setBalance,
  stopImpersonatingAccount,
  time
} from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { UBIScheme, UBISchemeV2 } from "../../types";
import { createDAO, deployUBI, advanceBlocks, increaseTime } from "../helpers";
import FirstClaimPool from "@gooddollar/goodcontracts/stakingModel/build/contracts/FirstClaimPool.json";
import { flowedAmountSinceUpdatedAt } from "@superfluid-finance/sdk-core";
const BN = ethers.BigNumber;
export const NULL_ADDRESS = "0x0000000000000000000000000000000000000000";

const MAX_INACTIVE_DAYS = 3;
const ONE_DAY = 86400;
const ONE_HOUR = 3600;

describe("UBISchemeV2", () => {
  let goodDollar, identity, formula, avatar, ubi: UBISchemeV2, controller, firstClaimPool, setSchemes, addWhitelisted;
  let reputation;
  let root,
    claimer1,
    claimer2,
    claimer3,
    claimer4,
    claimer5,
    claimer6,
    claimer7,
    claimer8,
    signers,
    fisherman,
    nameService,
    genericCall,
    ubiScheme;

  before(async () => {
    [root, claimer1, claimer2, claimer3, claimer4, claimer5, claimer6, claimer7, claimer8, fisherman, ...signers] =
      await ethers.getSigners();
    const fcFactory = new ethers.ContractFactory(
      FirstClaimPool.abi,
      FirstClaimPool.bytecode,
      (await ethers.getSigners())[0]
    );
    const deployedDAO = await loadFixture(createDAO);
    let {
      nameService: ns,
      genericCall: gn,
      reputation: rep,
      setDAOAddress,
      setSchemes: sc,
      identityDeployed: id,
      addWhitelisted: aw,
      gd,
      avatar: av
    } = deployedDAO;
    nameService = ns;
    genericCall = gn;
    reputation = rep;
    setSchemes = sc;
    avatar = av;
    addWhitelisted = aw;
    goodDollar = await ethers.getContractAt("IGoodDollar", gd);
    firstClaimPool = await fcFactory.deploy(
      await nameService.getAddress("AVATAR"),
      await nameService.getAddress("IDENTITY"),
      100
    );
    identity = id;
    // setDAOAddress("GDAO_CLAIMERS", cd.address);
    //addWhitelisted(claimer1.address, "claimer1");
    //await addWhitelisted(claimer2.address, "claimer2");
    // await increaseTime(60 * 60 * 24);
  });

  async function deployNewUbi() {
    return await upgrades.deployProxy(await ethers.getContractFactory("UBISchemeV2"), [nameService.address, 1000]);
  }

  it("should not accept 0 inactive days in the constructor", async () => {
    let ubi1 = await (await ethers.getContractFactory("UBIScheme")).deploy();

    await expect(ubi1.initialize(nameService.address, firstClaimPool.address, 0)).revertedWith(
      /Max inactive days cannot be zero/
    );
  });

  it("should deploy the ubi", async () => {
    const block = await ethers.provider.getBlock("latest");
    const startUBI = block.timestamp;
    ubi = (await upgrades.deployProxy(await ethers.getContractFactory("UBISchemeV2"), [
      nameService.address,
      1000
    ])) as UBISchemeV2;
    const periodStart = await ubi.periodStart();
    // initializing the ubi
    let encodedCall = ubi.interface.encodeFunctionData("setCycleLength", [1]);
    await genericCall(ubi.address, encodedCall); // we should set cyclelength to one cause this tests was implemented according to it
    expect(periodStart.mod(60 * 60 * 24)).to.equal(60 * 60 * 12);
  });

  it.skip("should not be able to set the claim amount if the sender is not the avatar", async () => {
    let error = await firstClaimPool.setClaimAmount(200).catch(e => e);
    expect(error.message).to.have.string("only Avatar");
  });

  it.skip("should not be able to set the ubi scheme if the sender is not the avatar", async () => {
    let error = await firstClaimPool.setUBIScheme(ubi.address).catch(e => e);
    expect(error.message).to.have.string("only Avatar");
  });

  it("should return zero entitlement before UBI started", async () => {
    let blockTimestamp = (await ethers.provider.getBlock("latest")).timestamp;
    const timeInDay = blockTimestamp % ONE_DAY;
    // Move to before 12pm of the current day
    if (timeInDay > 12 * ONE_HOUR) {
      blockTimestamp += 12 * ONE_HOUR;
      await ethers.provider.send("evm_setNextBlockTimestamp", [blockTimestamp]);
      await ethers.provider.send("evm_mine", []);
    }
    const ubiNew = await deployNewUbi();
    let amount = await ubiNew.connect(claimer1)["checkEntitlement()"]();
    expect(amount).to.equal(0);
  });

  it("should start the ubi", async () => {
    await setSchemes([ubi.address]);
    // await ubi.start();
    const block = await ethers.provider.getBlock("latest");
    const startUBI = block.timestamp;
    let periodStart = await ubi.periodStart().then(_ => _.toNumber());
    let startDate = new Date(periodStart * 1000);
    expect(startDate.toISOString()).to.have.string("T12:00:00.000Z"); //contract set itself to start at noon GMT
    await increaseTime(ONE_DAY / 2); // increase time half of the day to make sure ubi period started
  });

  it("should not be able to execute claiming when the caller is not whitelisted", async () => {
    let error = await ubi.claim().catch(e => e);
    expect(error.message).to.have.string("UBIScheme: not whitelisted");
  });

  it.skip("should not be able to claim when the claim pool is not active", async () => {
    await addWhitelisted(claimer1.address, "claimer1");
    let error = await ubi
      .connect(claimer1)
      .claim()
      .catch(e => e);
    expect(error.message).to.have.string("is not active");
  });

  it.skip("should set the ubi scheme by avatar", async () => {
    let encodedCall = firstClaimPool.interface.encodeFunctionData("setUBIScheme", [NULL_ADDRESS]);
    await genericCall(firstClaimPool.address, encodedCall);
    const newUbi = await firstClaimPool.ubi();
    expect(newUbi.toString()).to.be.equal(NULL_ADDRESS);
  });

  it.skip("should not be able to claim when the ubi is not initialized", async () => {
    await setSchemes([firstClaimPool.address]);
    await firstClaimPool.start();
    let error = await ubi
      .connect(claimer1)
      .claim()
      .catch(e => e);
    expect(error.message).to.have.string("ubi has not initialized");

    // initializing the ubi
    let encodedCall = firstClaimPool.interface.encodeFunctionData("setUBIScheme", [ubi.address]);
    await genericCall(firstClaimPool.address, encodedCall);
  });

  it.skip("should not be able to call award user if the caller is not the ubi", async () => {
    let error = await firstClaimPool.awardUser(claimer1.address).catch(e => e);
    expect(error.message).to.have.string("Only UBIScheme can call this method");
  });

  it("should estimate next daily UBI to according to min value when no claimers and not using first claim pool", async () => {
    const nextDailyUBIBefore = await ubi.estimateNextDailyUBI();
    const minActiveUsers = await ubi.minActiveUsers();
    const cycleLength = await ubi.cycleLength();
    const pool = await goodDollar.balanceOf(ubi.address);
    const dailyPool = pool.div(cycleLength);
    const defaultDailyClaim = dailyPool.div(minActiveUsers);
    // let encodedCall = ubi.interface.encodeFunctionData("setUseFirstClaimPool", [
    //   false
    // ]);
    // await genericCall(ubi.address, encodedCall);
    const nextDailyUBIAfter = await ubi.estimateNextDailyUBI();

    expect(nextDailyUBIBefore.eq(0));
    expect(nextDailyUBIAfter.gt(nextDailyUBIBefore));
    expect(nextDailyUBIAfter.eq(defaultDailyClaim));

    // encodedCall = ubi.interface.encodeFunctionData("setUseFirstClaimPool", [
    //   true
    // ]);
    // await genericCall(ubi.address, encodedCall);
  });

  it.skip("should award a new user with 0 on first time execute claim if the first claim contract has no balance", async () => {
    let tx = await (await ubi.connect(claimer1).claim()).wait();
    let claimer1Balance = await goodDollar.balanceOf(claimer1.address);
    expect(claimer1Balance.toNumber()).to.be.equal(0);

    expect(tx.events.find(_ => _.event === "ActivatedUser")).to.be.not.empty;
    expect(tx.events.find(_ => _.event === "UBIClaimed")).to.be.not.empty;
  });

  it.skip("should award a new user with the award amount on first time execute claim", async () => {
    await goodDollar.mint(firstClaimPool.address, "10000000");
    await addWhitelisted(claimer2.address, "claimer2");
    let transaction = await (await ubi.connect(claimer2).claim()).wait();
    let activeUsersCount = await ubi.activeUsersCount();
    let claimer2Balance = await goodDollar.balanceOf(claimer2.address);
    const [claimersCount, amountClaimed] = await ubi.getDailyStats();
    expect(claimer2Balance.toNumber()).to.be.equal(100);
    expect(amountClaimed.eq(100));
    expect(activeUsersCount.toNumber()).to.be.equal(2);
    expect(claimersCount.eq(2));
    expect(transaction.events.find(_ => _.event === "ActivatedUser")).to.be.not.empty;
  });

  it.skip("should not be able to fish a new user", async () => {
    let error = await ubi
      .connect(fisherman)
      .fish(claimer1.address)
      .catch(e => e);
    expect(error.message).to.have.string("can't fish");
  });

  it("should not initiate the scheme balance and distribution formula when a new user execute claim", async () => {
    let balance = await goodDollar.balanceOf(ubi.address);
    let dailyUbi = await ubi.dailyUbi();
    expect(balance.toString()).to.be.equal("0");
    expect(dailyUbi.toString()).to.be.equal("0");
  });

  it("should returns a valid distribution calculation when the current balance is lower than the number of daily claimers", async () => {
    await addWhitelisted(claimer1.address, "claimer1");
    await addWhitelisted(claimer2.address, "claimer2");
    // there is 0.01 gd and 2 claimers
    // this is an edge case
    await goodDollar.mint(ubi.address, "1");
    await increaseTime(ONE_DAY);
    await ubi.connect(claimer1).claim();
    await ubi.connect(claimer2).claim();
    let ubiBalance = await goodDollar.balanceOf(ubi.address);
    await increaseTime(ONE_DAY);
    let dailyUbi = await ubi.dailyUbi();
    let claimer1Balance = await goodDollar.balanceOf(claimer1.address);
    expect(ubiBalance.toString()).to.be.equal("1");
    expect(dailyUbi.toString()).to.be.equal("0");
    expect(claimer1Balance.toString()).to.be.equal("0");
  });

  it("should updates the daily stats when claiming", async () => {
    await goodDollar.mint(ubi.address, 1000);
    await addWhitelisted(claimer3.address, "claimer3");
    const [claimersBefore, amountBefore] = await ubi.getDailyStats();

    await ubi.connect(claimer3).claim();

    const [claimersAfter, amountAfter] = await ubi.getDailyStats();
    expect(claimersAfter.sub(claimersBefore).toString()).to.be.equal("1");
    expect(amountAfter).to.be.gt(amountBefore);
  });

  it.skip("should calculate the daily distribution and withdraw balance from the dao when an active user executes claim", async () => {
    // checking that the distirbution works ok also when not all claimers claim
    // achieving that goal by leaving the claimed amount of the second claimer
    // in the ubi and in the next day after transferring the balances from the
    // dao, making sure that the tokens that have not been claimed are
    // taken by the formula as expected.
    let encoded = goodDollar.interface.encodeFunctionData("transfer", [signers[0].address, "1000"]);

    await genericCall(goodDollar.address, encoded); // There is 10gd initially allocated to avatar so I send it to another address for further transactions
    let encodedCall = ubi.interface.encodeFunctionData("setShouldWithdrawFromDAO", [true]);
    await genericCall(ubi.address, encodedCall); // we should set cyclelength to one cause this tests was implemented according to it
    const currentDay = await ubi.currentDayInCycle().then(_ => _.toNumber());
    await increaseTime(ONE_DAY);
    await goodDollar.mint(avatar, "300002");
    //ubi will have 902GD in pool so daily ubi is now 300002/1(cycle)/1000(min claimers) = 300
    await ubi.connect(claimer1).claim();
    await increaseTime(ONE_DAY);
    await goodDollar.mint(avatar, "1");
    //daily ubi is 0 since only 1 GD is in pool and can't be divided
    // an edge case
    await ubi.connect(claimer1).claim();
    let avatarBalance = await goodDollar.balanceOf(avatar);
    let claimer1Balance = await goodDollar.balanceOf(claimer1.address);
    expect(avatarBalance.toString()).to.be.equal("0");
    // 300 GD from first day and 299 (30002 - 300 /1 / 1000)  from the second day claimed in this test
    expect(claimer1Balance.toString()).to.be.equal("599");
  });

  it.skip("should return the reward value for entitlement user", async () => {
    let amount = await ubi.connect(claimer4)["checkEntitlement()"]();
    let claimAmount = await firstClaimPool.claimAmount();
    expect(amount.toString()).to.be.equal(claimAmount.toString());
  });

  it.skip("should return that a new user is not an active user", async () => {
    let isActiveUser = await ubi.isActiveUser(claimer7.address);
    expect(isActiveUser).to.be.false;
  });

  it.skip("should not be able to fish an active user", async () => {
    await addWhitelisted(claimer4.address, "claimer4");
    await ubi.connect(claimer3).claim();
    await ubi.connect(claimer4).claim();
    let isActiveUser = await ubi.isActiveUser(claimer4.address);
    let error = await ubi
      .connect(fisherman)
      .fish(claimer4.address)
      .catch(e => e);
    expect(isActiveUser).to.be.true;
    expect(error.message).to.have.string("can't fish");
  });

  it("should not be able to execute claim twice a day", async () => {
    await goodDollar.mint(avatar, "20");
    await addWhitelisted(claimer4.address, "claimer4");
    await increaseTime(ONE_DAY);
    let claimer4Balance1 = await goodDollar.balanceOf(claimer4.address);
    await ubi.connect(claimer4).claim();
    let claimer4Balance2 = await goodDollar.balanceOf(claimer4.address);
    let dailyUbi = await ubi.dailyUbi();
    await ubi.connect(claimer4).claim();
    let claimer4Balance3 = await goodDollar.balanceOf(claimer4.address);
    expect(claimer4Balance2.toNumber() - claimer4Balance1.toNumber()).to.be.equal(dailyUbi.toNumber());
    expect(claimer4Balance3.toNumber() - claimer4Balance1.toNumber()).to.be.equal(dailyUbi.toNumber());
  });

  it("should return the daily ubi for entitlement user", async () => {
    // claimer3 hasn't claimed during that interval so that user
    // may have the dailyUbi
    let amount = await ubi.connect(claimer3)["checkEntitlement()"]();
    let dailyUbi = await ubi.dailyUbi();
    expect(amount.toString()).to.be.equal(dailyUbi.toString());
  });
  it("should return 0 for entitlement if the user has already claimed for today", async () => {
    await ubi.connect(claimer4).claim();
    let amount = await ubi.connect(claimer4)["checkEntitlement()"]();
    expect(amount.toString()).to.be.equal("0");
  });

  it.skip("should be able to fish inactive user", async () => {
    await goodDollar.mint(avatar, "20");
    await increaseTime(MAX_INACTIVE_DAYS * ONE_DAY * 14);
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer4.address);
    let isFishedBefore = await ubi.fishedUsersAddresses(claimer1.address);
    let tx = await (await ubi.connect(claimer4).fish(claimer1.address)).wait();
    let isFishedAfter = await ubi.fishedUsersAddresses(claimer1.address);
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer4.address);
    let dailyUbi = await ubi.dailyUbi();
    expect(isFishedBefore).to.be.false;
    expect(isFishedAfter).to.be.true;
    expect(tx.events.find(_ => _.event === "InactiveUserFished")).to.be.not.empty;
    expect(claimer4BalanceAfter.toNumber() - claimer4BalanceBefore.toNumber()).to.be.equal(dailyUbi.toNumber());
  });

  it.skip("should not be able to fish the same user twice", async () => {
    await goodDollar.mint(avatar, "200");
    await increaseTime(MAX_INACTIVE_DAYS * ONE_DAY);
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer4.address);
    let isFishedBefore = await ubi.fishedUsersAddresses(claimer1.address);
    let error = await ubi
      .connect(claimer4)
      .fish(claimer1.address)
      .catch(e => e);
    let isFishedAfter = await ubi.fishedUsersAddresses(claimer1.address);
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer4.address);
    expect(error.message).to.have.string("can't fish");
    expect(isFishedBefore).to.be.true;
    expect(isFishedAfter).to.be.true;
    expect(claimer4BalanceAfter.toNumber()).to.be.equal(claimer4BalanceBefore.toNumber());
  });
  it.skip("should be able to fish multiple user", async () => {
    await goodDollar.mint(avatar, "20");
    await increaseTime(MAX_INACTIVE_DAYS * ONE_DAY);
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer4.address);
    let tx = await (await ubi.connect(claimer4).fishMulti([claimer2.address, claimer3.address])).wait();
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer4.address);
    let dailyUbi = await ubi.dailyUbi();
    const totalFishedEvent = tx.events.find(e => e.event === "TotalFished");
    expect(tx.events.find(e => e.event === "InactiveUserFished")).to.be.not.empty;
    expect(claimer4BalanceAfter.toNumber() - claimer4BalanceBefore.toNumber()).to.be.equal(2 * dailyUbi.toNumber());
    expect(totalFishedEvent.args.total.toNumber() === 2).to.be.true;
  });

  it.skip("should not be able to remove an active user that no longer whitelisted", async () => {
    await goodDollar.mint(avatar, "20");
    await ubi.connect(claimer2).claim(); // makes sure that the user is active
    await identity.removeWhitelisted(claimer2.address);
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer4.address);
    let isFishedBefore = await ubi.fishedUsersAddresses(claimer2.address);
    let error = await ubi
      .connect(claimer4)
      .fish(claimer2.address)
      .catch(e => e);
    let isFishedAfter = await ubi.fishedUsersAddresses(claimer2.address);
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer4.address);
    expect(error.message).to.have.string("can't fish");
    expect(isFishedBefore).to.be.false;
    expect(isFishedAfter).to.be.false;
    expect(claimer4BalanceAfter.toNumber()).to.be.equal(claimer4BalanceBefore.toNumber());
  });

  it.skip("should be able to remove an inactive user that no longer whitelisted", async () => {
    await goodDollar.mint(avatar, "20");
    await increaseTime(MAX_INACTIVE_DAYS * ONE_DAY * 14);
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer4.address);
    let isFishedBefore = await ubi.fishedUsersAddresses(claimer2.address);
    let tx = await (await ubi.connect(claimer4).fish(claimer2.address)).wait();
    let isFishedAfter = await ubi.fishedUsersAddresses(claimer2.address);
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer4.address);
    let dailyUbi = await ubi.dailyUbi();
    expect(isFishedBefore).to.be.false;
    expect(isFishedAfter).to.be.true;
    expect(tx.events.find(e => e.event === "InactiveUserFished")).to.be.not.empty;
    expect(claimer4BalanceAfter.toNumber() - claimer4BalanceBefore.toNumber()).to.be.equal(dailyUbi.toNumber());
  });

  it.skip("should be able to fish user that removed from the whitelist", async () => {
    await goodDollar.mint(avatar, "20");
    await identity.addWhitelisted(claimer2.address);
    await ubi.connect(claimer2).claim();
    await increaseTime(MAX_INACTIVE_DAYS * ONE_DAY * 14);
    await identity.removeWhitelisted(claimer2.address);
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer4.address);
    let isFishedBefore = await ubi.fishedUsersAddresses(claimer2.address);
    let tx = await (await ubi.connect(claimer4).fish(claimer2.address)).wait();
    let isFishedAfter = await ubi.fishedUsersAddresses(claimer2.address);
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer4.address);
    let dailyUbi = await ubi.dailyUbi();
    expect(isFishedBefore).to.be.false;
    expect(isFishedAfter).to.be.true;
    expect(tx.events.find(e => e.event === "InactiveUserFished")).to.be.not.empty;
    expect(claimer4BalanceAfter.toNumber() - claimer4BalanceBefore.toNumber()).to.be.equal(dailyUbi.toNumber());
  });

  it.skip("should recieves a claim reward on claim after removed and added again to the whitelist", async () => {
    let isFishedBefore = await ubi.fishedUsersAddresses(claimer2.address);
    let activeUsersCountBefore = await ubi.activeUsersCount();
    await identity.addWhitelisted(claimer2.address);
    let claimerBalanceBefore = await goodDollar.balanceOf(claimer2.address);
    await ubi.connect(claimer2).claim();
    let claimerBalanceAfter = await goodDollar.balanceOf(claimer2.address);
    let isFishedAfter = await ubi.fishedUsersAddresses(claimer2.address);
    let activeUsersCountAfter = await ubi.activeUsersCount();
    expect(isFishedBefore).to.be.true;
    expect(isFishedAfter).to.be.false;
    expect(activeUsersCountAfter.toNumber() - activeUsersCountBefore.toNumber()).to.be.equal(1);
    expect(claimerBalanceAfter.toNumber() - claimerBalanceBefore.toNumber()).to.be.equal(100);
  });

  it("distribute formula should return correct value", async () => {
    await goodDollar.mint(avatar, "20000");
    await increaseTime(ONE_DAY);
    let ubiBalance = await goodDollar.balanceOf(ubi.address);
    let activeUsersCount = await ubi.minActiveUsers(); // await ubi.activeUsersCount();
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer2.address);
    await ubi.connect(claimer2).claim();
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer2.address);
    expect(ubiBalance.div(activeUsersCount).toNumber()).to.be.equal(
      claimer4BalanceAfter.toNumber() - claimer4BalanceBefore.toNumber()
    );
    console.log({
      ubiBalance,
      activeUsersCount,
      claimer4BalanceBefore,
      claimer4BalanceAfter
    });
  });

  it("distribute formula should return correct value while gd has transferred directly to the ubi", async () => {
    await goodDollar.mint(ubi.address, "200");
    await increaseTime(ONE_DAY);
    let ubiBalance = await goodDollar.balanceOf(ubi.address);
    let activeUsersCount = await ubi.minActiveUsers(); // await ubi.activeUsersCount();
    let claimer4BalanceBefore = await goodDollar.balanceOf(claimer2.address);
    await ubi.connect(claimer2).claim();
    let claimer4BalanceAfter = await goodDollar.balanceOf(claimer2.address);
    let dailyUbi = await ubi.dailyUbi();
    expect(ubiBalance.div(activeUsersCount).toNumber()).to.be.equal(
      claimer4BalanceAfter.toNumber() - claimer4BalanceBefore.toNumber()
    );
    expect(ubiBalance.div(activeUsersCount).toNumber()).to.be.equal(dailyUbi.toNumber());
  });

  it("should calcualte the correct distribution formula and transfer the correct amount when the ubi has a large amount of tokens", async () => {
    await increaseTime(ONE_DAY);
    await goodDollar.mint(avatar, "948439324829"); // checking claim with a random number
    await increaseTime(ONE_DAY * 2);
    await identity.authenticate(claimer1.address);
    // first claim
    await ubi.connect(claimer1).claim();
    await increaseTime(ONE_DAY * 2);
    let claimer1Balance1 = await goodDollar.balanceOf(claimer1.address);
    // regular claim
    await ubi.connect(claimer1).claim();
    let claimer1Balance2 = await goodDollar.balanceOf(claimer1.address);
    let dailyCyclePool = await ubi.dailyCyclePool();
    let activeUsersCount = await ubi.minActiveUsers(); // await ubi.activeUsersCount();
    // the dailyCyclePool  divided by max(activeUser,minActiveUsers) should give the daily claim (diff between ubipool balances)
    expect(claimer1Balance2.sub(claimer1Balance1).toString()).to.be.equal(dailyCyclePool.div(activeUsersCount));
  });

  it.skip("should be able to iterate over all accounts if enough gas in fishMulti", async () => {
    //should not reach fishin first user because atleast 150k gas is required
    let tx = await ubi
      .connect(fisherman)
      .fishMulti([claimer5.address, claimer6.address, claimer1.address], {
        gasLimit: 100000
      })
      .then(_ => true)
      .catch(e => console.log({ e }));
    expect(tx).to.be.true;
    //should loop over all users when enough gas without exceptions
    let res = await ubi
      .fishMulti([claimer5.address, claimer6.address, claimer1.address], {
        gasLimit: 1000000
      })
      .then(_ => true)
      .catch(e => console.log({ e }));
    expect(res).to.be.true;
  });

  it("should return the estimated claim value for entitlement user before anyone claimed", async () => {
    await increaseTime(ONE_DAY);
    await ubi.connect(claimer1).claim();
    await increaseTime(ONE_DAY);
    let amount = await ubi.connect(claimer1)["checkEntitlement()"]();
    let balance2 = await goodDollar.balanceOf(ubi.address);
    let estimated = await ubi.estimateNextDailyUBI();
    expect(amount).to.be.equal(estimated);
  });

  it.skip("should set the ubi claim amount by avatar", async () => {
    let encodedCall = firstClaimPool.interface.encodeFunctionData("setClaimAmount", [200]);

    await genericCall(firstClaimPool.address, encodedCall);
    const claimAmount = await firstClaimPool.claimAmount();
    expect(claimAmount.toString()).to.be.equal("200");
  });

  it.skip("should set if withdraw from the dao or not", async () => {
    let encodedCall = ubi.interface.encodeFunctionData("setShouldWithdrawFromDAO", [false]);
    await genericCall(ubi.address, encodedCall); // we should set cyclelength to one cause this tests was implemented according to it
    const shouldWithdrawFromDAO = await ubi.shouldWithdrawFromDAO();
    expect(shouldWithdrawFromDAO).to.be.equal(false);
  });

  it("should award first claimer with default value when not using first claim pool", async () => {
    const ubiNew = await deployNewUbi();
    await goodDollar.mint(ubiNew.address, 1000);
    const expectedDailyUbi = 1; // 1000 divided by minActiveUsers which is also 1000 by default
    await addWhitelisted(claimer8.address, "claimer8");

    const claimerBalanceBefore = await goodDollar.balanceOf(claimer8.address);
    await (await ubiNew.connect(claimer8).claim()).wait();
    const claimerBalanceAfter = await goodDollar.balanceOf(claimer8.address);

    expect(claimerBalanceAfter.gt(claimerBalanceBefore));
    expect(claimerBalanceAfter.sub(claimerBalanceBefore).eq(expectedDailyUbi));
  });

  it("allows the avatar to configure a claim period longer than one day", async () => {
    const ubiNew = await deployNewUbi();
    expect(await ubiNew.claimPeriod()).to.equal(1);

    await expect(ubiNew.connect(claimer7).setClaimPeriod(2, 0)).to.be.reverted;

    await genericCall(
      ubiNew.address,
      ubiNew.interface.encodeFunctionData("setClaimPeriod", [2, 0])
    );
    expect(await ubiNew.claimPeriod()).to.equal(1);
    expect(await ubiNew.pendingClaimPeriod()).to.equal(2);
    await impersonateAccount(avatar);
    await setBalance(avatar, ethers.utils.parseEther("1"));
    await expect(ubiNew.connect(ethers.provider.getSigner(avatar)).setClaimPeriod(0, 0)).to.be.revertedWith(
      "claim period must be at least 1 day"
    );
    await stopImpersonatingAccount(avatar);
    expect(await ubiNew.pendingClaimPeriod()).to.equal(2);

    await goodDollar.mint(ubiNew.address, 1000000);
    await addWhitelisted(claimer7.address, "claimer7");

    const periodStart = (await ubiNew.periodStart()).toNumber();
    const startDay = (await ubiNew.pendingClaimPeriodStartDay()).toNumber();
    await time.increaseTo(periodStart + startDay * ONE_DAY);
    expect(await ubiNew.claimPeriod()).to.equal(2);

    await ubiNew.connect(claimer7).claim();
    const balanceAfterFirstClaim = await goodDollar.balanceOf(claimer7.address);
    await increaseTime(ONE_DAY);
    await ubiNew.connect(claimer7).claim();
    expect(await goodDollar.balanceOf(claimer7.address)).to.equal(balanceAfterFirstClaim);
    expect(await ubiNew.connect(claimer7)["checkEntitlement()"]()).to.equal(0);

    await increaseTime(ONE_DAY);
    await ubiNew.connect(claimer7).claim();
    expect(await goodDollar.balanceOf(claimer7.address)).to.be.gt(balanceAfterFirstClaim);
  });

  describe("shared claim-period pools", () => {
    before(async () => {
      await addWhitelisted(claimer5.address, "period-claimer5");
      await addWhitelisted(claimer6.address, "period-claimer6");
    });

    beforeEach(async () => {
      await identity.authenticate(claimer5.address);
      await identity.authenticate(claimer6.address);
    });

    async function deployPeriodUbi(length = 7, cycleLength = 30, minActiveUsers = 1000) {
      const scheme = await upgrades.deployProxy(await ethers.getContractFactory("UBISchemeV2"), [
        nameService.address,
        minActiveUsers
      ]);
      await goodDollar.mint(scheme.address, 30000000);
      const start = (await scheme.periodStart()).toNumber();
      const today = Math.floor(((await time.latest()) - start) / ONE_DAY);
      await time.increaseTo(start + (today + 1) * ONE_DAY);
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setCycleLength", [cycleLength]));
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [length, 0]));
      const windowDay = (await scheme.pendingClaimPeriodStartDay()).toNumber();
      const windowStart = start + windowDay * ONE_DAY;
      await time.increaseTo(windowStart);
      return { scheme, windowStart, windowDay };
    }

    it("allocates 7/30 of the pool and keeps one payout and claimer count throughout the window", async () => {
      const { scheme, windowStart, windowDay } = await deployPeriodUbi();
      const estimated = await scheme.connect(claimer5)["checkEntitlement()"]();
      expect(estimated).to.equal(7000);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimated);
      expect(await scheme.dailyCyclePool()).to.equal(7000000);
      expect(await scheme.currentCycleLength()).to.equal(30);
      expect(await scheme.currentDay()).to.equal(windowDay);

      await time.increaseTo(windowStart + 6 * ONE_DAY);
      await scheme.setDay();
      expect(await scheme.currentDay()).to.equal(windowDay + 6);
      expect(await scheme.currentClaimDay()).to.equal(windowDay);
      expect(await scheme.connect(claimer6)["checkEntitlement()"]()).to.equal(estimated);
      await expect(scheme.connect(claimer6).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer6.address, estimated);
      expect(await scheme.getClaimerCount(windowDay)).to.equal(2);
      expect(await scheme.getClaimAmount(windowDay)).to.equal(14000);
      const stats = await scheme.getDailyStats();
      expect(stats[0]).to.equal(2);
      expect(stats[1]).to.equal(14000);

      await time.increaseTo(windowStart + 7 * ONE_DAY - 2);
      expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(0);
      await expect(scheme.connect(claimer5).claim()).not.to.emit(scheme, "UBIClaimed");

      const nextEstimate = await scheme.estimateNextDailyUBI();
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      expect(await scheme.hasClaimed(claimer5.address)).to.equal(false);
      expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(nextEstimate);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, nextEstimate);
      expect(await scheme.currentDay()).to.equal(windowDay + 7);
      expect(await scheme.getClaimerCount(windowDay + 7)).to.equal(1);
      expect(await scheme.getClaimerCount(windowDay)).to.equal(2);
      expect(await scheme.dailyCyclePool()).to.equal(7000000);
    });

    it("uses the entire previous window's claimers in the next distribution", async () => {
      const { scheme, windowStart } = await deployPeriodUbi(7, 30, 2);
      await scheme.connect(claimer5).claim();
      await time.increaseTo(windowStart + 6 * ONE_DAY);
      await scheme.connect(claimer6).claim();
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      expect(estimate).to.equal(3500000);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
    });

    it("renews cycles in days across skipped windows and handles a period longer than a cycle", async () => {
      const { scheme, windowStart } = await deployPeriodUbi();
      await scheme.connect(claimer5).claim();
      await time.increaseTo(windowStart + 27 * ONE_DAY);
      const lateEstimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      await expect(scheme.connect(claimer5).claim()).not.to.emit(scheme, "UBICycleCalculated");
      expect(await scheme.dailyUbi()).to.equal(lateEstimate);
      expect(await scheme.dailyCyclePool()).to.equal(7000000);

      await time.increaseTo(windowStart + 28 * ONE_DAY);
      const balance = await goodDollar.balanceOf(scheme.address);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBICycleCalculated");
      expect(await scheme.dailyCyclePool()).to.equal(balance.mul(7).div(30));
      expect(await scheme.dailyUbi()).to.equal(estimate);
      expect(await scheme.currentCycleLength()).to.equal(30);

      await time.increaseTo(windowStart + 63 * ONE_DAY);
      const skippedEstimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBICycleCalculated");
      expect(await scheme.dailyUbi()).to.equal(skippedEstimate);

      const { scheme: shortCycle } = await deployPeriodUbi(7, 3);
      await shortCycle.connect(claimer5).claim();
      expect(await shortCycle.dailyCyclePool()).to.equal(30000000);
    });

    it("starts an early cycle with a scaled pool after additional funding", async () => {
      const { scheme, windowStart } = await deployPeriodUbi();
      await scheme.connect(claimer5).claim();
      await goodDollar.mint(scheme.address, 30000000);
      expect(await scheme.connect(claimer6)["checkEntitlement()"]()).to.equal(7000);
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      const balance = await goodDollar.balanceOf(scheme.address);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBICycleCalculated");
      expect(await scheme.dailyCyclePool()).to.equal(balance.mul(7).div(30));
      expect(await scheme.dailyUbi()).to.equal(estimate);
    });

    it("includes DAO withdrawals in the claim-period pool and entitlement estimate", async () => {
      const { scheme } = await deployPeriodUbi();
      await setSchemes([scheme.address]);
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setShouldWithdrawFromDAO", [true]));
      await goodDollar.mint(avatar, 30000000);
      const pool = (await goodDollar.balanceOf(scheme.address)).add(await goodDollar.balanceOf(avatar));
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      expect(estimate).to.equal(pool.mul(7).div(30).div(1000));
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
      expect(await scheme.dailyCyclePool()).to.equal(pool.mul(7).div(30));
      expect(await goodDollar.balanceOf(avatar)).to.equal(0);
    });

    for (const [oldPeriod, newPeriod] of [[1, 7], [7, 2], [7, 14]]) {
      it(`switches from ${oldPeriod}-day to ${newPeriod}-day windows only after the current window ends`, async () => {
        const { scheme, windowStart, windowDay } = await deployPeriodUbi(oldPeriod);
        await scheme.connect(claimer5).claim();
        const initialPayout = await scheme.dailyUbi();
        const initialPool = await scheme.dailyCyclePool();
        await time.increaseTo(windowStart + ONE_DAY / 2);
        await expect(
          genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [newPeriod, 0]))
        ).to.emit(scheme, "ClaimPeriodScheduled").withArgs(newPeriod, windowDay + oldPeriod);
        expect(await scheme.claimPeriod()).to.equal(oldPeriod);
        expect(await scheme.dailyUbi()).to.equal(initialPayout);
        expect(await scheme.dailyCyclePool()).to.equal(initialPool);
        expect(await scheme.currentCycleLength()).to.equal(30);
        expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(0);

        await time.increaseTo(windowStart + oldPeriod * ONE_DAY - 2);
        expect(await scheme.claimPeriod()).to.equal(oldPeriod);
        await expect(scheme.connect(claimer6).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer6.address, initialPayout);
        const balance = await goodDollar.balanceOf(scheme.address);
        const expectedPool = balance.mul(newPeriod).div(30);
        const expectedPayout = expectedPool.div(await scheme.minActiveUsers());
        expect(await scheme.estimateNextDailyUBI()).to.equal(expectedPayout);

        await time.increaseTo(windowStart + oldPeriod * ONE_DAY);
        expect(await scheme.claimPeriod()).to.equal(newPeriod);
        expect(await scheme.hasClaimed(claimer5.address)).to.equal(false);
        expect(await scheme.hasClaimed(claimer6.address)).to.equal(false);
        expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(expectedPayout);
        await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "ClaimPeriodSet").withArgs(newPeriod);
        expect(await scheme.dailyUbi()).to.equal(expectedPayout);
        expect(await scheme.dailyCyclePool()).to.equal(expectedPool);
        expect(await scheme.currentDay()).to.equal(windowDay + oldPeriod);
        expect(await scheme.getClaimerCount(windowDay)).to.equal(2);
        expect(await scheme.pendingClaimPeriod()).to.equal(0);

        await time.increaseTo(windowStart + (oldPeriod + newPeriod) * ONE_DAY - 2);
        await expect(scheme.connect(claimer5).claim()).not.to.emit(scheme, "UBIClaimed");
        await time.increaseTo(windowStart + (oldPeriod + newPeriod) * ONE_DAY);
        await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed");
      });
    }

    it("replaces a pending change without moving the current window's end", async () => {
      const { scheme, windowStart, windowDay } = await deployPeriodUbi();
      await scheme.connect(claimer5).claim();
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [14, 0]));
      await time.increaseTo(windowStart + 6 * ONE_DAY);
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [2, 0]));
      expect(await scheme.pendingClaimPeriodStartDay()).to.equal(windowDay + 7);
      expect(await scheme.claimPeriod()).to.equal(7);
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      expect(await scheme.claimPeriod()).to.equal(2);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "ClaimPeriodSet").withArgs(2);
    });

    it("uses the scheduled boundary even when claims skip the first new windows", async () => {
      const { scheme, windowStart, windowDay } = await deployPeriodUbi();
      await scheme.connect(claimer5).claim();
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [2, 0]));
      await time.increaseTo(windowStart + 12 * ONE_DAY);
      await scheme.setDay();
      expect(await scheme.currentDay()).to.equal(windowDay + 12);
      expect(await scheme.currentClaimDay()).to.equal(windowDay + 11);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
      expect(await scheme.dailyCyclePool()).to.equal(BN.from(29993000).mul(2).div(30));
    });

    it("renews before a partial cycle window and funds every claim through the boundary", async () => {
      const { scheme, windowStart } = await deployPeriodUbi(7, 30, 2);
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setNewClaimersReserveFactor", [10000]));
      let totalPaid = BN.from(0);
      for (let window = 0; window < 6; window++) {
        if (window > 0) await time.increaseTo(windowStart + window * 7 * ONE_DAY);
        const balance = await goodDollar.balanceOf(scheme.address);
        const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
        const firstClaim = scheme.connect(claimer5).claim();
        if (window === 0 || window === 4) {
          await expect(firstClaim).to.emit(scheme, "UBICycleCalculated");
        } else {
          await expect(firstClaim).not.to.emit(scheme, "UBICycleCalculated");
        }
        const pool = await scheme.dailyCyclePool();
        expect(pool).to.be.lte(balance);
        if (window < 4) expect(pool).to.equal(7000000);
        if (window === 4) {
          expect(balance).to.equal(2000000);
          expect(pool).to.equal(balance.mul(7).div(30));
          expect(await scheme.startOfCycle()).to.equal(windowStart + 28 * ONE_DAY);
        }
        expect(await scheme.dailyUbi()).to.equal(estimate);
        await expect(scheme.connect(claimer6).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer6.address, estimate);
        totalPaid = totalPaid.add(estimate.mul(2));
        expect(await goodDollar.balanceOf(scheme.address)).to.equal(BN.from(30000000).sub(totalPaid));
      }
    });

    it("renews when the balance cannot fund even one full window", async () => {
      const { scheme, windowStart } = await deployPeriodUbi();
      await scheme.connect(claimer5).claim();
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("withdraw", [27993000, root.address]));
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBICycleCalculated");
      expect(await scheme.dailyCyclePool()).to.equal(BN.from(2000000).mul(7).div(30));
      expect(await scheme.dailyUbi()).to.equal(estimate);
    });

    it("caches a calculated zero payout without repeatedly smoothing or changing later payouts", async () => {
      const { scheme, windowStart, windowDay } = await deployPeriodUbi(7, 30, 31);
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("withdraw", [29999870, root.address]));
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, 0);
      expect(await scheme.dailyCyclePool()).to.equal(30);
      expect(await scheme.minActiveUsers()).to.equal(29);
      await expect(scheme.connect(claimer5).claim()).not.to.emit(scheme, "UBICalculated");
      expect(await scheme.minActiveUsers()).to.equal(29);
      expect(await scheme.connect(claimer6)["checkEntitlement()"]()).to.equal(0);
      await goodDollar.mint(scheme.address, 30000000);
      await expect(scheme.connect(claimer6).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer6.address, 0);
      expect(await scheme.dailyUbi()).to.equal(0);
      expect(await scheme.minActiveUsers()).to.equal(29);
      expect(await scheme.getClaimerCount(windowDay)).to.equal(2);
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      expect(estimate).to.be.gt(0);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
    });

    for (const skippedWindows of [1, 2]) {
      it(`uses zero previous claimers after ${skippedWindows} empty windows`, async () => {
        const { scheme, windowStart, windowDay } = await deployPeriodUbi(7, 30, 2);
        await scheme.connect(claimer5).claim();
        await scheme.connect(claimer6).claim();
        expect(await scheme.minActiveUsers()).to.equal(1);
        await time.increaseTo(windowStart + (skippedWindows + 1) * 7 * ONE_DAY);
        await scheme.setDay();
        expect(await scheme.getClaimerCount(windowDay + skippedWindows * 7)).to.equal(0);
        const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
        expect(estimate).to.equal(7000000);
        await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
      });
    }

    it("uses the last old window's claimers at a transition, but not after skipped new windows", async () => {
      const { scheme, windowStart } = await deployPeriodUbi(7, 30, 2);
      await scheme.connect(claimer5).claim();
      await scheme.connect(claimer6).claim();
      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [2, 0]));
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      const firstPool = BN.from(23000000).mul(2).div(30);
      const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
      expect(estimate).to.equal(firstPool.div(2));
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
      await scheme.connect(claimer6).claim();
      await time.increaseTo(windowStart + 13 * ONE_DAY);
      const afterEmptyWindow = await scheme.connect(claimer5)["checkEntitlement()"]();
      expect(afterEmptyWindow).to.equal(firstPool);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, afterEmptyWindow);
    });

    it("keeps claims and estimates available after repeated empty preceding windows", async () => {
      const { scheme, windowStart } = await deployPeriodUbi(7, 30, 2);
      for (let window = 0; window < 5; window++) {
        if (window > 0) await time.increaseTo(windowStart + window * 14 * ONE_DAY);
        const estimate = await scheme.connect(claimer5)["checkEntitlement()"]();
        await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, estimate);
        expect(await scheme.minActiveUsers()).to.equal(1);
        await expect(scheme.estimateNextDailyUBI()).not.to.be.reverted;
      }
    });

    it("recovers a legacy proxy whose minimum is already zero without initialization", async () => {
      const legacy = await upgrades.deployProxy(await ethers.getContractFactory("UBISchemeV2Legacy"), [
        nameService.address, 0
      ], { kind: "uups" });
      await goodDollar.mint(legacy.address, 30000000);
      const start = (await legacy.periodStart()).toNumber();
      const nextDay = Math.floor(((await time.latest()) - start) / ONE_DAY) + 1;
      await time.increaseTo(start + nextDay * ONE_DAY);
      const factory = await ethers.getContractFactory("UBISchemeV2");
      await upgrades.validateUpgrade(legacy.address, factory, { kind: "uups" });
      const implementation = await factory.deploy();
      await genericCall(legacy.address, legacy.interface.encodeFunctionData("upgradeTo", [implementation.address]));
      const upgraded = factory.attach(legacy.address);
      expect(await upgraded.minActiveUsers()).to.equal(0);
      const estimate = await upgraded.connect(claimer5)["checkEntitlement()"]();
      expect(estimate).to.equal(1000000);
      expect(await upgraded.estimateNextDailyUBI()).to.equal(estimate);
      await expect(upgraded.connect(claimer5).claim()).to.emit(upgraded, "UBIClaimed").withArgs(claimer5.address, estimate);
      expect(await upgraded.minActiveUsers()).to.equal(1);
    });

    it("preserves populated legacy proxy state and schedules its first transition without initialization", async () => {
      const legacyFactory = await ethers.getContractFactory("UBISchemeV2Legacy");
      const legacy = await upgrades.deployProxy(legacyFactory, [nameService.address, 1000], { kind: "uups" });
      await goodDollar.mint(legacy.address, 30000000);
      const start = (await legacy.periodStart()).toNumber();
      const today = Math.floor(((await time.latest()) - start) / ONE_DAY);
      const firstDay = today + 1;
      await time.increaseTo(start + firstDay * ONE_DAY);
      await legacy.connect(claimer5).claim();
      await time.increaseTo(start + (firstDay + 1) * ONE_DAY);
      await legacy.connect(claimer6).claim();
      const day = await legacy.currentDay();
      const payout = await legacy.dailyUbi();
      const pool = await legacy.dailyCyclePool();
      const cycleStart = await legacy.startOfCycle();
      const minUsers = await legacy.minActiveUsers();
      const lastClaim = await legacy.lastClaimed(claimer6.address);
      const history = await legacy.dailyUBIHistory(day);
      const balance = await goodDollar.balanceOf(legacy.address);

      const factory = await ethers.getContractFactory("UBISchemeV2");
      await upgrades.validateUpgrade(legacy.address, factory, { kind: "uups" });
      const implementation = await factory.deploy();
      await genericCall(legacy.address, legacy.interface.encodeFunctionData("upgradeTo", [implementation.address]));
      const upgraded = factory.attach(legacy.address);
      expect(await upgraded.claimPeriod()).to.equal(1);
      expect(await upgraded.currentDay()).to.equal(day);
      expect(await upgraded.currentClaimDay()).to.equal(day);
      expect(await upgraded.lastWithdrawDay()).to.equal(day);
      expect(await upgraded.dailyUbi()).to.equal(payout);
      expect(await upgraded.dailyCyclePool()).to.equal(pool);
      expect(await upgraded.startOfCycle()).to.equal(cycleStart);
      expect(await upgraded.currentCycleLength()).to.equal(30);
      expect(await upgraded.minActiveUsers()).to.equal(minUsers);
      expect(await upgraded.lastClaimed(claimer6.address)).to.equal(lastClaim);
      expect(await upgraded.totalClaimsPerUser(claimer6.address)).to.equal(1);
      expect((await upgraded.dailyUBIHistory(day)).openAmount).to.equal(history.openAmount);
      expect(await goodDollar.balanceOf(upgraded.address)).to.equal(balance);
      expect(await upgraded.getClaimerCount(firstDay)).to.equal(1);
      expect(await upgraded.getClaimerCount(day)).to.equal(1);
      expect(await upgraded.hasClaimed(claimer6.address)).to.equal(true);
      expect(await upgraded.connect(claimer6)["checkEntitlement()"]()).to.equal(0);
      await expect(upgraded.connect(claimer6).claim()).not.to.emit(upgraded, "UBICalculated");
      expect(await upgraded.connect(claimer5)["checkEntitlement()"]()).to.equal(payout);
      await expect(upgraded.connect(claimer5).claim()).to.emit(upgraded, "UBIClaimed").withArgs(claimer5.address, payout);
      expect(await upgraded.minActiveUsers()).to.equal(minUsers);
      await expect(upgraded.initialize(nameService.address, 1000)).to.be.revertedWith(
        "Initializable: contract is already initialized"
      );

      await genericCall(upgraded.address, upgraded.interface.encodeFunctionData("setClaimPeriod", [7, 0]));
      expect(await upgraded.claimPeriod()).to.equal(1);
      expect(await upgraded.pendingClaimPeriodStartDay()).to.equal(day.add(1));
      expect(await upgraded.dailyUbi()).to.equal(payout);
      await time.increaseTo(start + day.add(1).toNumber() * ONE_DAY);
      const nextPool = (await goodDollar.balanceOf(upgraded.address)).mul(7).div(30);
      const estimate = await upgraded.connect(claimer6)["checkEntitlement()"]();
      expect(estimate).to.equal(nextPool.div(minUsers));
      await expect(upgraded.connect(claimer6).claim()).to.emit(upgraded, "UBIClaimed").withArgs(claimer6.address, estimate);
      expect(await upgraded.claimPeriod()).to.equal(7);
      expect(await upgraded.dailyCyclePool()).to.equal(nextPool);
      expect(await upgraded.getClaimerCount(day)).to.equal(2);
      expect(await upgraded.getClaimerCount(day.add(1))).to.equal(1);
    });

    it("applies avgClaimers override at transition without affecting current window or later windows", async () => {
      const { scheme, windowStart } = await deployPeriodUbi(1, 30, 100);
      await scheme.connect(claimer5).claim();
      const firstPayout = await scheme.dailyUbi();

      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [7, 200]));
      expect(await scheme.pendingAvgClaimers()).to.equal(200);
      expect(await scheme.dailyUbi()).to.equal(firstPayout);
      expect(await scheme.minActiveUsers()).to.equal(96);

      const expectedPool = (await goodDollar.balanceOf(scheme.address)).mul(7).div(30);
      const expectedDivisor = Math.floor((200 * 10500) / 10000);
      const expectedPayout = expectedPool.div(expectedDivisor);
      expect(await scheme.estimateNextDailyUBI()).to.equal(expectedPayout);

      await time.increaseTo(windowStart + ONE_DAY);
      expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(expectedPayout);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, expectedPayout);
      expect(await scheme.pendingAvgClaimers()).to.equal(0);
      expect(await scheme.minActiveUsers()).to.equal(200);

      await scheme.connect(claimer6).claim();
      await time.increaseTo(windowStart + 8 * ONE_DAY);
      const secondPool = expectedPool;
      const secondPayout = secondPool.div(200);
      expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(secondPayout);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, secondPayout);

      await genericCall(scheme.address, scheme.interface.encodeFunctionData("setClaimPeriod", [1, 50]));
      await time.increaseTo(windowStart + 15 * ONE_DAY);
      const shortenedPool = (await goodDollar.balanceOf(scheme.address)).mul(1).div(30);
      const shortenedDivisor = Math.floor((50 * 10500) / 10000);
      const shortenedPayout = shortenedPool.div(shortenedDivisor);
      expect(await scheme.connect(claimer5)["checkEntitlement()"]()).to.equal(shortenedPayout);
      await expect(scheme.connect(claimer5).claim()).to.emit(scheme, "UBIClaimed").withArgs(claimer5.address, shortenedPayout);
    });
  });
});
