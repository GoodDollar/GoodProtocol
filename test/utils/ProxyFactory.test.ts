import hre, { ethers } from "hardhat";
import { loadFixture } from "@nomicfoundation/hardhat-network-helpers";
import { BigNumber, Contract } from "ethers";
import { expect } from "chai";

import { ProxyFactory1967, ERC1967Proxy } from "../../types";
import { verifyProxyNotPoisoned } from "../../scripts/multichain-deploy/helpers";
const BN = ethers.BigNumber;
const MaxUint256 = ethers.constants.MaxUint256;
export const NULL_ADDRESS = ethers.constants.AddressZero;
export const BLOCK_INTERVAL = 30;

describe("proxyfactory", () => {
  let factory: ProxyFactory1967, signers;
  let proxy;
  before(async () => {
    signers = await ethers.getSigners();
    const f = await ethers.getContractFactory("ProxyFactory1967");
    factory = (await f.deploy()) as unknown as ProxyFactory1967;
  });

  it("should deploy with linked library", async () => {
    const uf = await ethers.getContractFactory("UniswapV2SwapHelper");
    const uniswap = await uf.deploy();
    const Contract = await ethers.getContractFactory("CompoundStakingFactory", {
      libraries: { UniswapV2SwapHelper: uniswap.address }
    });
    // expect(
    //   await factory.deployCode(308932532, Contract.bytecode).catch(e => e)
    // ).to.be.an("error");
    const tx = await (
      await factory.deployCode(308932532, Contract.bytecode, {
        gasLimit: 30000000 //required for hardhat, reverts without putting a specific gaslimit
      })
    ).wait();
    const event = tx.events.find(_ => _.event === "ContractCreated");
    expect(event).not.empty;
  });

  it("should deploy non upgradable code", async () => {
    const Contract = await ethers.getContractFactory("UniswapV2SwapHelper");
    const constructor = Contract.interface.encodeDeploy([]);
    const bytecode = ethers.utils.solidityPack(
      ["bytes", "bytes"],
      [Contract.bytecode, constructor]
    );
    const deployTX = await (await factory.deployCode(123, bytecode)).wait();
    const proxyAddr = deployTX.events.find(_ => _.event === "ContractCreated")
      .args.addr;
    expect(proxyAddr).to.equal(
      await factory["getDeploymentAddress(uint256,address,bytes32)"](
        123,
        signers[0].address,
        ethers.utils.keccak256(bytecode)
      )
    );
  });

  it("should deploy proxy with impl", async () => {
    const c1 = await (
      await ethers.getContractFactory("UpgradableMock")
    ).deploy();
    const deployTX = await (
      await factory.deployProxy(1, c1.address, ethers.utils.toUtf8Bytes(""))
    ).wait();
    const proxyAddr = deployTX.events.find(_ => _.event === "ProxyCreated").args
      .proxy;
    proxy = await ethers.getContractAt("UpgradableMock", proxyAddr);
    expect(await proxy.decimals()).to.eq(8);
  });

  it("should be able to upgrade impl", async () => {
    const c2 = await (
      await ethers.getContractFactory("UpgradableMock2")
    ).deploy();
    await proxy.upgradeTo(c2.address);
    expect(await proxy.decimals()).to.eq(18);
  });

  it("should not be upgradable if not authorized", async () => {
    const c1 = await (
      await ethers.getContractFactory("UpgradableMock")
    ).deploy();
    await expect(proxy.connect(signers[1]).upgradeTo(c1.address)).revertedWith(
      /authorized/
    );
    expect(await proxy.decimals()).to.eq(18);
  });

  it("should deploy proxy with impl and initialize it", async () => {
    const c1 = await (
      await ethers.getContractFactory("UpgradableMock")
    ).deploy();
    const encoded = c1.interface.encodeFunctionData("initialize", [
      signers[2].address
    ]);
    const deployTX = await (
      await factory.deployProxy(3, c1.address, encoded)
    ).wait();
    const proxyAddr = deployTX.events.find(_ => _.event === "ProxyCreated").args
      .proxy;
    proxy = await ethers.getContractAt("UpgradableMock", proxyAddr);
    expect(await proxy.owner()).to.eq(signers[2].address);
  });

  it("should not be able to re-initialize proxy", async () => {
    const c1 = await (
      await ethers.getContractFactory("UpgradableMock")
    ).deploy();
    const encoded = c1.interface.encodeFunctionData("initialize", [
      signers[2].address
    ]);

    const deployTX = await (
      await factory.deployProxy(4, c1.address, encoded)
    ).wait();
    const proxyAddr = deployTX.events.find(_ => _.event === "ProxyCreated").args
      .proxy;
    let proxy = await ethers.getContractAt(
      "contracts/utils/ProxyFactory1967.sol:ERC1967Proxy",
      proxyAddr
    );

    const c2 = await (
      await ethers.getContractFactory("UpgradableMock")
    ).deploy();

    const encoded2 = c1.interface.encodeFunctionData("initialize", [
      signers[3].address
    ]);

    await expect(
      proxy["initialize(address,bytes)"](c2.address, encoded)
    ).revertedWith(/initialized/);

    let orgproxy = await ethers.getContractAt("UpgradableMock", proxyAddr);
    expect(await orgproxy.owner()).to.eq(signers[2].address);
  });

  it("should use deploy minimal to deploy proxy with impl and initialize it", async () => {
    const c1 = await (
      await ethers.getContractFactory("UpgradableMock")
    ).deploy();

    const encoded = c1.interface.encodeFunctionData("initialize", [
      signers[2].address
    ]);
    const deployTX = await (
      await factory.deployMinimal(c1.address, encoded)
    ).wait();
    const proxyAddr = deployTX.events.find(_ => _.event === "ProxyCreated").args
      .proxy;
    proxy = await ethers.getContractAt("UpgradableMock", proxyAddr);
    expect(await proxy.owner()).to.eq(signers[2].address);
  });

  describe("verifyProxyNotPoisoned", () => {
    const proxyAddr = "0x62B8B11039FcfE5aB0C56E502b1C372A3d2a9c7A";
    const proxyLower = proxyAddr.toLowerCase();
    const deployTx = "0x1111111111111111111111111111111111111111111111111111111111111111";
    const initProxyTx = "0x2222222222222222222222222222222222222222222222222222222222222222";
    const initTokenTx = "0x3333333333333333333333333333333333333333333333333333333333333333";
    const attackerTx = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const postInitUserTx = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

    const makeMockProvider = (blocks: Record<number, { traces: any[]; txs?: string[] }>) => ({
      send: async (method: string, params: any[]) => {
        expect(method).to.equal("debug_traceBlockByNumber");
        expect(params[1]).to.deep.equal({ tracer: "prestateTracer", tracerConfig: { diffMode: true } });
        const blockNum = parseInt(params[0], 16);
        return blocks[blockNum]?.traces || [];
      },
      getBlock: async (blockNum: number) => ({
        transactions: blocks[blockNum]?.txs || []
      })
    });

    it("passes when only deployer txs modify proxy and ignores txs after finalInitTxHash", async () => {
      const mockProvider = makeMockProvider({
        100: {
          traces: [{ txHash: deployTx, result: { pre: {}, post: { [proxyLower]: { code: "0x6080", nonce: 1 } } } }]
        },
        101: {
          traces: [
            {
              txHash: initProxyTx,
              result: {
                pre: {},
                post: {
                  [proxyLower]: {
                    storage: { "0x360894a13ba1a3210667c828492db98dca3e2076cc3735a920a3ca505d382bbc": "0x1234" }
                  }
                }
              }
            },
            {
              txHash: initTokenTx,
              result: { pre: {}, post: { [proxyLower]: { storage: { "0x00": "0x01" } } } }
            },
            {
              txHash: postInitUserTx,
              result: { pre: {}, post: { [proxyLower]: { storage: { "0xdead": "0x64" } } } }
            }
          ]
        }
      });

      await verifyProxyNotPoisoned(
        proxyAddr,
        [deployTx, initProxyTx, initTokenTx],
        100,
        101,
        initTokenTx,
        mockProvider
      );
    });

    it("rejects 1-tx re-armed storage poisoning via internal call before initializeProxy", async () => {
      const mockProvider = makeMockProvider({
        100: {
          traces: [
            { txHash: deployTx, result: { pre: {}, post: { [proxyLower]: { code: "0x6080", nonce: 1 } } } },
            // Attacker router leaves _IMPLEMENTATION_SLOT == 0 (omitted in diffMode) but plants a hidden mapping slot
            {
              txHash: attackerTx,
              result: {
                pre: {},
                post: {
                  "0x9999999999999999999999999999999999999999": { nonce: 2 },
                  [proxyLower]: {
                    storage: { "0xabcdef0000000000000000000000000000000000000000000000000000000001": "0x01" }
                  }
                }
              }
            }
          ]
        },
        101: {
          traces: [
            { txHash: initProxyTx, result: { pre: {}, post: { [proxyLower]: { storage: { "0x3608": "0x12" } } } } },
            { txHash: initTokenTx, result: { pre: {}, post: { [proxyLower]: { storage: { "0x00": "0x01" } } } } }
          ]
        }
      });

      let thrown: Error | undefined;
      try {
        await verifyProxyNotPoisoned(
          proxyAddr,
          [deployTx, initProxyTx, initTokenTx],
          100,
          101,
          initTokenTx,
          mockProvider
        );
      } catch (e: any) {
        thrown = e;
      }
      expect(thrown?.message).to.include("CRITICAL: Unexpected state modification on proxy");
      expect(thrown?.message).to.include(attackerTx);
    });

    it("supports RPC responses without txHash on trace entries by falling back to block.transactions", async () => {
      const mockProvider = makeMockProvider({
        100: {
          txs: [deployTx, attackerTx],
          traces: [
            { result: { pre: {}, post: { [proxyLower]: { code: "0x6080" } } } },
            { result: { pre: { [proxyLower]: { storage: { "0x55": "0x01" } } }, post: {} } }
          ]
        }
      });

      let thrown: Error | undefined;
      try {
        await verifyProxyNotPoisoned(proxyAddr, [deployTx], 100, 100, undefined, mockProvider);
      } catch (e: any) {
        thrown = e;
      }
      expect(thrown?.message).to.include(attackerTx);
    });
  });
});
