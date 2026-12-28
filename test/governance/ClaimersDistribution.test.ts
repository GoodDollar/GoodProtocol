import { ethers, upgrades } from "hardhat";
import { impersonateAccount, loadFixture, setBalance, stopImpersonatingAccount, time } from "@nomicfoundation/hardhat-network-helpers";
import { expect } from "chai";
import { ClaimersDistribution, GReputation } from "../../types";
import { createDAO, deployUBI, advanceBlocks, increaseTime } from "../helpers";

describe("ClaimersDistribution", () => {
  let reputation;
  let root,
    acct,
    claimer1,
    claimer2,
    claimer3,
    signers,
    nameService,
    genericCall,
    ubiScheme,
    cd: ClaimersDistribution;

  const regularTokenState = async () => {
    const deployedDAO = await createDAO("regular");
    let ubi = await deployUBI(deployedDAO, false);
    const currentTime = (await ethers.provider.getBlock("latest")).timestamp;
    if (currentTime % 2592000 > 2505600) {
      await increaseTime(60 * 60 * 24);
    }

    if (currentTime % 86400 <= 43200) {
      const increaseAmount = 50000 - (currentTime % 86400); // make sure that it passes noon
      await increaseTime(increaseAmount);
    }

    const cd = (await upgrades.deployProxy(
      await ethers.getContractFactory("ClaimersDistribution"),
      [deployedDAO.nameService.address],
      { kind: "uups" }
    )) as ClaimersDistribution;

    const ubiScheme = ubi.ubiScheme;
    await deployedDAO.setDAOAddress("GDAO_CLAIMERS", cd.address);
    await deployedDAO.addWhitelisted(claimer1.address, "claimer1");
    await deployedDAO.addWhitelisted(claimer2.address, "claimer2");
    await deployedDAO.addWhitelisted(claimer3.address, "claimer3");

    await increaseTime(60 * 60 * 24);
    return ubiScheme;
  };

  before(async () => {
    [root, acct, claimer1, claimer2, claimer3, ...signers] =
      await ethers.getSigners();

    const deployedDAO = await loadFixture(createDAO);
    let {
      nameService: ns,
      genericCall: gn,
      reputation: rep,
      setDAOAddress,
      setSchemes,
      addWhitelisted
    } = deployedDAO;
    nameService = ns;
    genericCall = gn;
    reputation = rep;
    const currentTime = (await ethers.provider.getBlock("latest")).timestamp;
    if (currentTime % 2592000 > 2505600) {
      await increaseTime(60 * 60 * 24);
    }

    if (currentTime % 86400 <= 43200) {
      const increaseAmount = 50000 - (currentTime % 86400); // make sure that it passes noon
      await increaseTime(increaseAmount);
    }
    let ubi = await deployUBI(deployedDAO, false);
    cd = (await upgrades.deployProxy(
      await ethers.getContractFactory("ClaimersDistribution"),
      [ns.address],
      { kind: "uups" }
    )) as ClaimersDistribution;

    ubiScheme = ubi.ubiScheme;
    await setDAOAddress("GDAO_CLAIMERS", cd.address);
    addWhitelisted(claimer1.address, "claimer1");
    await addWhitelisted(claimer2.address, "claimer2");
    await addWhitelisted(claimer3.address, "claimer3");

    await increaseTime(60 * 60 * 24);
  });

  describe("ClaimersDistribution with weekly UBI", () => {
    const ONE_DAY = 86400;
    const ONE_MONTH = 30 * ONE_DAY;

    async function weeklyClaims() {
      const dao = await createDAO("regular");
      const [, alice, bob] = await ethers.getSigners();
      const ubi = await upgrades.deployProxy(await ethers.getContractFactory("UBISchemeV2"), [
        dao.nameService.address, 1000
      ]);
      const distribution = await upgrades.deployProxy(await ethers.getContractFactory("ClaimersDistribution"), [
        dao.nameService.address
      ], { kind: "uups" });
      await dao.setDAOAddress("UBISCHEME", ubi.address);
      await dao.setDAOAddress("GDAO_CLAIMERS", distribution.address);
      await dao.addWhitelisted(alice.address, "weekly-alice");
      await dao.addWhitelisted(bob.address, "weekly-bob");
      const token = await ethers.getContractAt("IGoodDollar", dao.gd);
      await token.mint(ubi.address, 30000000);
      const monthStart = (Math.floor((await time.latest()) / ONE_MONTH) + 2) * ONE_MONTH;
      await time.increaseTo(monthStart - 3 * ONE_DAY);
      await dao.genericCall(ubi.address, ubi.interface.encodeFunctionData("setClaimPeriod", [7, 0]));
      const windowDay = (await ubi.pendingClaimPeriodStartDay()).toNumber();
      const windowStart = (await ubi.periodStart()).toNumber() + windowDay * ONE_DAY;
      await time.increaseTo(windowStart);
      return { dao, ubi, distribution, alice, bob, windowDay, windowStart };
    }

    it("counts each actual claim once despite daily updates and a month boundary", async () => {
      const { dao, ubi, distribution, alice, bob, windowDay, windowStart } = await loadFixture(weeklyClaims);
      await ubi.connect(alice).claim();
      await ubi.connect(bob).claim();
      const month = await distribution.currentMonth();
      const lastUpdated = await distribution.lastUpdated(alice.address);
      for (let day = 1; day < 7; day++) {
        await time.increaseTo(windowStart + day * ONE_DAY);
        await ubi.setDay();
        expect(await ubi.currentDay()).to.equal(windowDay + day);
        expect(await ubi.hasClaimed(alice.address)).to.equal(true);
        await expect(distribution.updateClaim(alice.address)).to.be.revertedWith(
          "ClaimersDistribution: already updated"
        );
        expect(await distribution.lastUpdated(alice.address)).to.equal(lastUpdated);
        expect(await distribution.getMonthClaims(alice.address)).to.equal(1);
        expect((await distribution.months(month)).totalClaims).to.equal(2);
        expect((await distribution.months(month.add(1))).totalClaims).to.equal(0);
      }

      await time.increaseTo(windowStart + 7 * ONE_DAY);
      await ubi.connect(alice).claim();
      await ubi.connect(bob).claim();
      expect(await distribution.currentMonth()).to.equal(month.add(1));
      expect(await distribution.getMonthClaims(alice.address)).to.equal(1);
      expect((await distribution.months(month.add(1))).totalClaims).to.equal(2);
      const rep = await ethers.getContractAt("GReputation", dao.reputation);
      expect(await rep.balanceOfLocal(alice.address)).to.equal(ethers.utils.parseEther("2000000"));
      expect(await rep.balanceOfLocal(bob.address)).to.equal(ethers.utils.parseEther("2000000"));
    });

    it("records a missed callback later in the window but never records that claim twice", async () => {
      const { dao, ubi, distribution, alice, windowStart } = await loadFixture(weeklyClaims);
      await dao.setDAOAddress("GDAO_CLAIMERS", ethers.constants.AddressZero);
      await ubi.connect(alice).claim();
      expect(await distribution.getMonthClaims(alice.address)).to.equal(0);
      await dao.setDAOAddress("GDAO_CLAIMERS", distribution.address);
      await time.increaseTo(windowStart + 3 * ONE_DAY);
      await ubi.setDay();
      await distribution.updateClaim(alice.address);
      expect(await distribution.getMonthClaims(alice.address)).to.equal(1);
      await time.increaseTo(windowStart + 4 * ONE_DAY);
      await ubi.setDay();
      await expect(distribution.updateClaim(alice.address)).to.be.revertedWith(
        "ClaimersDistribution: already updated"
      );
      await time.increaseTo(windowStart + 7 * ONE_DAY);
      await ubi.connect(alice).claim();
      expect(await distribution.getMonthClaims(alice.address)).to.equal(2);
    });

    it("caps periods at 30 days only when reputation distribution is configured", async () => {
      const { dao, ubi } = await loadFixture(weeklyClaims);
      await impersonateAccount(dao.avatar);
      await setBalance(dao.avatar, ethers.utils.parseEther("1"));
      const governedUbi = ubi.connect(ethers.provider.getSigner(dao.avatar));
      try {
        await governedUbi.setClaimPeriod(30, 0);
        const boundary = await ubi.pendingClaimPeriodStartDay();
        for (const period of [31, 60]) {
          await expect(governedUbi.setClaimPeriod(period, 0)).to.be.revertedWith(
            "claim period exceeds reputation month"
          );
          expect(await ubi.pendingClaimPeriod()).to.equal(30);
          expect(await ubi.pendingClaimPeriodStartDay()).to.equal(boundary);
        }
        await dao.setDAOAddress("GDAO_CLAIMERS", ethers.constants.AddressZero);
        await governedUbi.setClaimPeriod(60, 0);
        expect(await ubi.pendingClaimPeriod()).to.equal(60);
      } finally {
        await stopImpersonatingAccount(dao.avatar);
      }
    });

    it("settles reputation at the next window start with a 30-day period", async () => {
      const { dao, ubi, distribution, alice, bob } = await loadFixture(weeklyClaims);
      await dao.genericCall(ubi.address, ubi.interface.encodeFunctionData("setClaimPeriod", [30, 0]));
      const start = (await ubi.periodStart()).toNumber() +
        (await ubi.pendingClaimPeriodStartDay()).toNumber() * ONE_DAY;
      await time.increaseTo(start);
      await ubi.connect(alice).claim();
      await ubi.connect(bob).claim();
      const month = await distribution.currentMonth();
      await time.increaseTo(start + ONE_MONTH);
      await ubi.connect(alice).claim();
      await ubi.connect(bob).claim();
      expect(await distribution.currentMonth()).to.equal(month.add(1));
      expect(await distribution.lastMonthClaimed(alice.address)).to.equal(month);
      expect(await distribution.lastMonthClaimed(bob.address)).to.equal(month);
      const rep = await ethers.getContractAt("GReputation", dao.reputation);
      expect(await rep.balanceOfLocal(alice.address)).to.equal(ethers.utils.parseEther("2000000"));
      expect(await rep.balanceOfLocal(bob.address)).to.equal(ethers.utils.parseEther("2000000"));
    });

    it("settles owed reputation when a 30-day window starts on day 5 and the next claim lands in month M+2", async () => {
      const { dao, ubi, distribution, alice, bob } = await loadFixture(weeklyClaims);
      const month0Start = (Math.floor((await time.latest()) / ONE_MONTH) + 1) * ONE_MONTH;
      await time.increaseTo(month0Start + 4 * ONE_DAY);
      await dao.genericCall(ubi.address, ubi.interface.encodeFunctionData("setClaimPeriod", [30, 0]));
      const start = (await ubi.periodStart()).toNumber() +
        (await ubi.pendingClaimPeriodStartDay()).toNumber() * ONE_DAY;
      await time.increaseTo(start);
      await ubi.connect(alice).claim();
      await ubi.connect(bob).claim();
      const monthM = await distribution.currentMonth();
      expect(monthM).to.equal(Math.floor(start / ONE_MONTH));

      // Next 30-day window is [start + 30d, start + 60d); claiming near its end lands in M+2.
      await time.increaseTo(start + 59 * ONE_DAY);
      expect(Math.floor((await time.latest()) / ONE_MONTH)).to.equal(monthM.toNumber() + 2);
      await ubi.connect(alice).claim();
      await distribution.claimReputation(bob.address);
      expect(await distribution.currentMonth()).to.equal(monthM.add(2));
      expect(await distribution.lastMonthClaimed(alice.address)).to.equal(monthM);
      expect(await distribution.lastMonthClaimed(bob.address)).to.equal(monthM);
      const rep = await ethers.getContractAt("GReputation", dao.reputation);
      expect(await rep.balanceOfLocal(alice.address)).to.equal(ethers.utils.parseEther("2000000"));
      expect(await rep.balanceOfLocal(bob.address)).to.equal(ethers.utils.parseEther("2000000"));
      await expect(distribution.claimReputation(alice.address)).not.to.be.reverted;
      expect(await rep.balanceOfLocal(alice.address)).to.equal(ethers.utils.parseEther("2000000"));
    });
  });

  it("should initialize with monthly distribution", async () => {
    expect(await cd.monthlyReputationDistribution()).to.gt(0);
    expect(await cd.currentMonth()).to.gt(0);
  });

  it("should not be able to set monthly distribution", async () => {
    await expect(
      cd["setMonthlyReputationDistribution(uint256)"](10)
    ).to.revertedWith(/only avatar/);
  });

  it("should be able to set monthly distribution by avatar", async () => {
    const encoded = cd.interface.encodeFunctionData(
      "setMonthlyReputationDistribution",
      [1000]
    );
    await genericCall(cd.address, encoded);
    expect(await cd.monthlyReputationDistribution()).to.equal(1000);
  });

  it("should not update claim if didnt claim today", async () => {
    await expect(cd.updateClaim(claimer1.address)).to.revertedWith(
      /ClaimersDistribution: didn't claim today/
    );
  });

  it("should update claim if claimed today", async () => {
    const ts = await ethers.provider.getBlock("latest").then(_ => _.timestamp);
    await ubiScheme.connect(claimer1).claim();
    expect(await cd.lastUpdated(claimer1.address)).gt(ts.toFixed(0));
    expect(await cd.getMonthClaims(claimer1.address)).to.equal(1);
    const monthData = await cd.months(await cd.currentMonth());
    expect(monthData.totalClaims).to.equal(1);
    expect(monthData.monthlyDistribution).to.equal(
      ethers.utils.parseEther("4000000")
    );
  });

  it("should not update claim if already updated", async () => {
    await expect(cd.updateClaim(claimer1.address)).to.revertedWith(
      /ClaimersDistribution: already updated/
    );
  });

  it("should update stats after second claimer", async () => {
    const ts = await ethers.provider.getBlock("latest").then(_ => _.timestamp);
    await ubiScheme.connect(claimer2).claim();
    expect(await cd.lastUpdated(claimer2.address)).gt(ts.toFixed(0));
    expect(await cd.getMonthClaims(claimer2.address)).to.equal(1);
    const monthData = await cd.months(await cd.currentMonth());
    expect(monthData.totalClaims).to.equal(2);
    expect(monthData.monthlyDistribution).to.equal(
      ethers.utils.parseEther("4000000")
    );
  });

  it("should distribute reputation after a month and update to current monthly distribution", async () => {
    await increaseTime(60 * 60 * 24 * 30);
    const ts = await ethers.provider.getBlock("latest").then(_ => _.timestamp);
    await ubiScheme.connect(claimer2).claim();
    expect(await cd.lastUpdated(claimer2.address)).gt(ts.toFixed(0));
    expect(await cd.getMonthClaims(claimer2.address)).to.equal(1);
    const monthData = await cd.months(await cd.currentMonth());
    expect(monthData.totalClaims).to.equal(1);
    expect(monthData.monthlyDistribution).to.equal(1000); //the newly set distribution is now 1000, set in previous test

    //distribution tests
    const curmonth = await cd.currentMonth();
    expect(await cd.lastMonthClaimed(claimer2.address)).to.equal(
      curmonth.sub(1)
    );
    const rep = (await ethers.getContractAt(
      "GReputation",
      reputation
    )) as GReputation;
    expect(await rep.balanceOfLocal(claimer2.address)).to.equal(
      ethers.utils.parseEther("2000000")
    ); //half of reputation since he claimed once out of 2 claims
  });

  it("should be able to call distribute reputation directly", async () => {
    await cd.claimReputation(claimer1.address);

    //distribution tests
    const curmonth = await cd.currentMonth();
    expect(await cd.lastMonthClaimed(claimer1.address)).to.equal(
      curmonth.sub(1)
    );
    const rep = (await ethers.getContractAt(
      "GReputation",
      reputation
    )) as GReputation;
    expect(await rep.balanceOfLocal(claimer1.address)).to.equal(
      ethers.utils.parseEther("2000000")
    ); //half of reputation since he claimed once out of 2 claims
  });

  //testing branch condition in ClaimersDistribution.sol line 85
  //`if (lastMonthClaimed[_claimer] >= prevMonth) return;`
  it("should not try to claimReputation when updating claim second time in month", async () => {
    const prevMonth = (await cd.currentMonth()).sub(1);
    expect(await cd.lastMonthClaimed(claimer1.address)).gte(prevMonth);
    await expect(ubiScheme.connect(claimer1).claim()).to.not.reverted;
  });

  it("should not be able to double claim reputation if already distributed", async () => {
    const rep = (await ethers.getContractAt(
      "GReputation",
      reputation
    )) as GReputation;
    const startrep = await rep.balanceOfLocal(claimer1.address);
    await expect(cd.claimReputation(claimer1.address)).to.not.reverted;
    const endrep = await rep.balanceOfLocal(claimer1.address);
    expect(startrep).to.equal(endrep);
  });

  it("should be able to claim reputation if never claimed but get 0 reputation", async () => {
    await cd.claimReputation(claimer3.address);

    const curmonth = await cd.currentMonth();
    expect(await cd.lastMonthClaimed(claimer3.address)).to.equal(0);

    const rep = (await ethers.getContractAt(
      "GReputation",
      reputation
    )) as GReputation;
    expect(await rep.balanceOfLocal(claimer3.address)).to.equal(0);
  });

  it("should be able to claim every day", async () => {
    const startCount = await ubiScheme.totalClaimsPerUser(claimer3.address);
    await increaseTime(60 * 60 * 24);
    await ubiScheme.connect(claimer3).claim();
    await increaseTime(60 * 60 * 24);
    await ubiScheme.connect(claimer3).claim();
    const endCount = await ubiScheme.totalClaimsPerUser(claimer3.address);

    expect(endCount).to.be.equal(startCount.add(2));
  });

  it("should cost alot of gas to claim with reputation distribution with superfluid [@skip-on-coverage]", async () => {
    let totalGas = 0;
    let gasCosts = {};
    for (let i = 0; i < 31; i++) {
      await increaseTime(60 * 60 * 24);
      const tx = await (await ubiScheme.connect(claimer3).claim()).wait();
      // const tx2 = await (await ubiScheme.connect(claimer2).claim()).wait();
      gasCosts[tx.gasUsed.toString()] = true;
      // gasCosts[tx2.gasUsed.toString()] = true;
      totalGas += tx.gasUsed.toNumber();
      // console.log({ totalGas }, tx.gasUsed.toNumber(), tx2.gasUsed.toNumber());
    }
    console.log(Object.keys(gasCosts));
    expect(totalGas / 30).gt(470000);
  });

  it("should not cost alot of gas to claim with reputation distribution with regular token [@skip-on-coverage]", async () => {
    const ubiScheme = await loadFixture(regularTokenState);
    const claimCount = 31;
    let totalGas = 0;
    let gasCosts = {};
    for (let i = 0; i < claimCount; i++) {
      await increaseTime(60 * 60 * 24);
      const tx = await (await ubiScheme.connect(claimer3).claim()).wait();
      // const tx2 = await (await ubiScheme.connect(claimer2).claim()).wait();
      gasCosts[tx.gasUsed.toString()] = true;
      // gasCosts[tx2.gasUsed.toString()] = true;
      totalGas += tx.gasUsed.toNumber();
      // console.log({ totalGas }, tx.gasUsed.toNumber(), tx2.gasUsed.toNumber());
    }
    console.log(Object.keys(gasCosts));
    expect(totalGas / claimCount).lt(350000);
  });
});
