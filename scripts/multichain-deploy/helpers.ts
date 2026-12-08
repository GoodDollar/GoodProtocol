import { readFileSync } from "fs";
import { Contract, ContractFactory, Signer } from "ethers";
import { network, ethers } from "hardhat";
import { TransactionResponse, TransactionReceipt } from "@ethersproject/providers";
import { getImplementationAddress } from "@openzeppelin/upgrades-core";

import SafeApiKit from "@safe-global/api-kit";
import Safe, { SafeTransactionOptionalProps } from "@safe-global/protocol-kit";
import { MetaTransactionData } from "@safe-global/types-kit";

import util from "util";
import dao from "../../releases/deployment.json";
import { ProxyFactory1967 } from "../../types";

const exec = util.promisify(require("child_process").exec);

const networkName = network.name;
let totalGas = 0;
const gasUsage = {};
const GAS_SETTINGS = { gasLimit: 10000000 };
let release: { [key: string]: any } = dao[networkName];

export const verifyProductionSigner = signer => {
  if (signer.address.toLowerCase() !== "0x5128E3C1f8846724cc1007Af9b4189713922E4BB".toLowerCase()) {
    throw new Error(
      "signer not 0x5128E3C1f8846724cc1007Af9b4189713922E4BB to get same deployed addresses on production"
    );
  }
};
export const printDeploy = async (
  c: Contract | TransactionResponse
): Promise<Contract | TransactionReceipt | TransactionResponse> => {
  if (c instanceof Contract) {
    await c.deployed();
    console.log("deployed to: ", c.address);
    return c.deployed();
  }
  if (c.wait) {
    const receipt = await c.wait();
    console.log("tx done:", c.hash);
    return receipt;
  }
  return c;
};

export const verifyProxyNotPoisoned = async (
  proxyAddress: string,
  allowedTxHashes: string[],
  fromBlock: number,
  toBlock: number,
  finalInitTxHash?: string,
  customProvider?: any
) => {
  const target = proxyAddress.toLowerCase();
  const allowed = new Set(allowedTxHashes.filter(Boolean).map(h => h.toLowerCase()));
  const stopHash = finalInitTxHash?.toLowerCase();
  const traceProvider =
    customProvider ||
    (process.env.TRACE_RPC_URL ? new ethers.providers.JsonRpcProvider(process.env.TRACE_RPC_URL) : ethers.provider);

  console.log("verifying proxy not poisoned:", {
    proxyAddress,
    fromBlock,
    toBlock,
    allowedTxHashes: Array.from(allowed)
  });

  for (let blockNum = fromBlock; blockNum <= toBlock; blockNum++) {
    const blockHex = ethers.utils.hexValue(blockNum);
    let traces: any[];
    try {
      traces = await traceProvider.send("debug_traceBlockByNumber", [
        blockHex,
        { tracer: "prestateTracer", tracerConfig: { diffMode: true } }
      ]);
    } catch (err: any) {
      const isLocalDev =
        network.name === "hardhat" || network.name === "localhost" || network.name.startsWith("develop");
      if (!customProvider && !process.env.TRACE_RPC_URL && isLocalDev) {
        console.warn(
          `skipping debug_traceBlockByNumber poison check on local network '${network.name}': ${err.message || err}`
        );
        return;
      }
      throw new Error(
        `Failed to run debug_traceBlockByNumber (prestateTracer) at block ${blockNum} for proxy ${proxyAddress}. ` +
          `Provide a debug-capable RPC via TRACE_RPC_URL. Underlying error: ${err.message || err}`
      );
    }

    const needsBlockTxs = traces.some(entry => !entry?.txHash);
    const block = needsBlockTxs ? await traceProvider.getBlock(blockNum) : undefined;

    for (let i = 0; i < traces.length; i++) {
      const entry = traces[i];
      const txHash = (entry?.txHash || block?.transactions?.[i] || "").toLowerCase();
      const diff = entry?.result ?? entry;
      const postTarget = diff?.post
        ? Object.entries<any>(diff.post).find(([k]) => k.toLowerCase() === target)?.[1]
        : undefined;
      const preTarget = diff?.pre
        ? Object.entries<any>(diff.pre).find(([k]) => k.toLowerCase() === target)?.[1]
        : undefined;

      const modifiedTarget = Boolean(
        (postTarget &&
          (postTarget.code !== undefined ||
            postTarget.nonce !== undefined ||
            (postTarget.storage && Object.keys(postTarget.storage).length > 0))) ||
          (preTarget?.storage && Object.keys(preTarget.storage).length > 0)
      );

      if (modifiedTarget && !allowed.has(txHash)) {
        throw new Error(
          `CRITICAL: Unexpected state modification on proxy ${proxyAddress} in block ${blockNum} by tx ${txHash}! ` +
            `Possible UUPSProxy storage poisoning attack.`
        );
      }

      if (stopHash && blockNum === toBlock && txHash === stopHash) {
        break;
      }
    }
  }

  console.log("proxy verified clean (no unexpected state modifications):", proxyAddress);
};

export const countTotalGas = async (tx, name) => {
  let res = tx;
  if (tx.deployTransaction) tx = tx.deployTransaction;
  if (tx.wait) res = await tx.wait();
  if (res.gasUsed) {
    totalGas += parseInt(res.gasUsed);
    gasUsage[name] = gasUsage[name] || 0;
    gasUsage[name] += parseInt(res.gasUsed);
  } else console.log("no gas data", { res, tx });
};

export const deploySuperGoodDollar = async (
  { superfluidHost, superfluidInflowNFTLogic, superfluidOutflowNFTLogic },
  tokenArgs
) => {
  const withNFTs = !!(superfluidInflowNFTLogic && superfluidOutflowNFTLogic);
  const SuperGoodDollarFlows = (await deployDeterministic({ name: "SuperGoodDollarFlows" }, []).then(
    printDeploy
  )) as Contract;
  const SuperGoodDollar = (await deployDeterministic(
    {
      name: "SuperGoodDollar",
      salt: "SuperGoodDollarLogic"
    },
    [superfluidHost],
    { libraries: { SuperGoodDollarFlows: SuperGoodDollarFlows.address } }
  ).then(printDeploy)) as Contract;

  console.log("supergoodollar logic deployed:", SuperGoodDollar.address);
  const uupsFactory = await ethers.getContractFactory("UUPSProxy");
  const GoodDollarProxy = (await deployDeterministic(
    {
      name: "SuperGoodDollar",
      factory: uupsFactory
    },
    []
  ).then(printDeploy)) as Contract;
  const gdDeployReceipt: TransactionReceipt | undefined = (GoodDollarProxy as any).deployReceipt;
  console.log("supergoodollar proxy deployed:", GoodDollarProxy.address);
  let gdInitProxyReceipt: TransactionReceipt | undefined;
  try {
    gdInitProxyReceipt = (await GoodDollarProxy.initializeProxy(SuperGoodDollar.address).then(
      printDeploy
    )) as TransactionReceipt;
  } catch (e) {
    console.log("failed initialized supergd proxy. probably already was init");
  }
  console.log("supergoodollar proxy initialized:", GoodDollarProxy.address);
  let OutFlowNFT = await ethers.getContractAt("ConstantOutflowNFT", ethers.constants.AddressZero);
  let InFlowNFT = await ethers.getContractAt("ConstantOutflowNFT", ethers.constants.AddressZero);
  let outNftInitProxyReceipt: TransactionReceipt | undefined;
  let inNftInitProxyReceipt: TransactionReceipt | undefined;

  if (withNFTs) {
    OutFlowNFT = (await deployDeterministic(
      {
        name: "SuperGoodDollar OutflowNFT",
        factory: uupsFactory
      },
      []
    ).then(printDeploy)) as Contract;

    InFlowNFT = (await deployDeterministic(
      {
        name: "SuperGoodDollar InflowNFT",
        factory: uupsFactory
      },
      []
    ).then(printDeploy)) as Contract;

    console.log("initializing superfluid nfts proxies");
    outNftInitProxyReceipt = (await OutFlowNFT.initializeProxy(superfluidOutflowNFTLogic).then(
      printDeploy
    )) as TransactionReceipt;
    inNftInitProxyReceipt = (await InFlowNFT.initializeProxy(superfluidInflowNFTLogic).then(
      printDeploy
    )) as TransactionReceipt;
  }
  let gdInitReceipt: TransactionReceipt | undefined;
  console.log("initializing supergooddollar");
  try {
    gdInitReceipt = (await SuperGoodDollar.attach(GoodDollarProxy.address)[
      "initialize(string,string,uint256,address,address,address,address)"
    ](...tokenArgs).then(printDeploy)) as TransactionReceipt;
  } catch (e) {
    console.log("failed initializing supergd. probably already was init");
  }

  if (gdDeployReceipt) {
    const gdEndBlock =
      gdInitReceipt?.blockNumber ?? gdInitProxyReceipt?.blockNumber ?? (await ethers.provider.getBlockNumber());
    await verifyProxyNotPoisoned(
      GoodDollarProxy.address,
      [
        gdDeployReceipt.transactionHash,
        gdInitProxyReceipt?.transactionHash,
        gdInitReceipt?.transactionHash
      ].filter(Boolean) as string[],
      gdDeployReceipt.blockNumber,
      gdEndBlock,
      gdInitReceipt?.transactionHash
    );
  }

  const GoodDollar = await ethers.getContractAt("ISuperGoodDollar", GoodDollarProxy.address);

  if (withNFTs) {
    const constantInflowNFT = await ethers.getContractAt("ConstantInflowNFT", InFlowNFT.address);

    const constantOutflowNFT = await ethers.getContractAt("ConstantOutflowNFT", OutFlowNFT.address);

    console.log("initializing inflow and outflow nfts");
    const outNftInitReceipt = (await constantOutflowNFT
      .attach(OutFlowNFT.address)
      .initialize(
        GoodDollarProxy.address,
        (await GoodDollar.symbol()) + " Outflow NFT",
        (await GoodDollar.symbol()) + " COF"
      )
      .then(printDeploy)) as TransactionReceipt;
    const inNftInitReceipt = (await constantInflowNFT
      .attach(InFlowNFT.address)
      .initialize(
        GoodDollarProxy.address,
        (await GoodDollar.symbol()) + " Inflow NFT",
        (await GoodDollar.symbol()) + " CIF"
      )
      .then(printDeploy)) as TransactionReceipt;

    const outNftDeployReceipt: TransactionReceipt | undefined = (OutFlowNFT as any).deployReceipt;
    if (outNftDeployReceipt) {
      await verifyProxyNotPoisoned(
        OutFlowNFT.address,
        [
          outNftDeployReceipt.transactionHash,
          outNftInitProxyReceipt?.transactionHash,
          outNftInitReceipt?.transactionHash
        ].filter(Boolean) as string[],
        outNftDeployReceipt.blockNumber,
        outNftInitReceipt?.blockNumber ?? outNftInitProxyReceipt?.blockNumber ?? outNftDeployReceipt.blockNumber,
        outNftInitReceipt?.transactionHash
      );
    }

    const inNftDeployReceipt: TransactionReceipt | undefined = (InFlowNFT as any).deployReceipt;
    if (inNftDeployReceipt) {
      await verifyProxyNotPoisoned(
        InFlowNFT.address,
        [
          inNftDeployReceipt.transactionHash,
          inNftInitProxyReceipt?.transactionHash,
          inNftInitReceipt?.transactionHash
        ].filter(Boolean) as string[],
        inNftDeployReceipt.blockNumber,
        inNftInitReceipt?.blockNumber ?? inNftInitProxyReceipt?.blockNumber ?? inNftDeployReceipt.blockNumber,
        inNftInitReceipt?.transactionHash
      );
    }
  }
  return GoodDollar;
};

export const deployDeterministic = async (
  contract,
  args: any[],
  factoryOpts = {},
  redeployProxyFactory = false,
  networkName = network.name
) => {
  try {
    let release: { [key: string]: any } = dao[networkName];
    let proxyFactory: ProxyFactory1967;
    if (networkName.startsWith("develop") && redeployProxyFactory) {
      proxyFactory = (await (await ethers.getContractFactory("ProxyFactory1967")).deploy()) as ProxyFactory1967;
    } else proxyFactory = (await ethers.getContractAt("ProxyFactory1967", release.ProxyFactory)) as ProxyFactory1967;
    const Contract =
      (contract.factory as ContractFactory) || (await ethers.getContractFactory(contract.name, factoryOpts));

    const salt = ethers.BigNumber.from(
      ethers.utils.keccak256(ethers.utils.toUtf8Bytes(contract.salt || contract.name))
    );

    if (contract.isUpgradeable === true) {
      const proxyAddr = await proxyFactory["getDeploymentAddress(uint256,address)"](
        salt,
        await proxyFactory.signer.getAddress()
      );
      const code = await ethers.provider.getCode(proxyAddr);
      if (code && code !== "0x") {
        const implAddr = await getImplementationAddress(ethers.provider, proxyAddr).catch(e => "0x");
        if (implAddr && implAddr !== "0x") {
          console.log("proxy exists and impl set already:", contract.name, proxyAddr, implAddr);
          return Contract.attach(proxyAddr);
        }
      }

      console.log("Deploying:", contract.name, "using proxyfactory", {
        args,
        proxyAddr,
        proxyFactory: proxyFactory.address
      });

      const encoded = Contract.interface.encodeFunctionData(contract.initializer || "initialize", args);
      const tx = await Contract.deploy(GAS_SETTINGS);
      const impl = await tx.deployed();
      console.log("implementation deployed:", contract.name, impl.address);
      await countTotalGas(tx, contract.name);
      let tx2;
      let nonAtomicDeployReceipt: TransactionReceipt | undefined;
      let nonAtomicInitReceipt: TransactionReceipt | undefined;
      try {
        if (contract.withProxyFactory === false) {
          console.log("deploying proxy without proxy factory", { salt, impl: impl.address, encoded });
          const proxy = await ethers.getContractFactory("contracts/utils/ProxyFactory1967.sol:ERC1967Proxy");
          tx2 = await proxyFactory.deployCode(salt, proxy.bytecode, GAS_SETTINGS);
          nonAtomicDeployReceipt = await tx2.wait();
          console.log("proxy deployed initializing...", contract.name, proxyAddr, tx2.hash);
          tx2 = await proxy.attach(proxyAddr).initialize(impl.address, encoded);
          console.log("proxy initialized:", contract.name, proxyAddr, tx2.hash);
        } else {
          console.log("deploying proxy with proxyfactory", { salt, impl: impl.address, encoded });
          tx2 = await proxyFactory.deployProxy(salt, impl.address, encoded, GAS_SETTINGS);
        }
        await countTotalGas(tx2, contract.name);
        const deployTx = await tx2.wait();
        if (nonAtomicDeployReceipt) {
          nonAtomicInitReceipt = deployTx;
        }
      } catch (e) {
        console.error("failed to deploy proxy, assuming it exists...", e);
      }

      if (nonAtomicDeployReceipt) {
        const endBlock = nonAtomicInitReceipt?.blockNumber ?? (await ethers.provider.getBlockNumber());
        await verifyProxyNotPoisoned(
          proxyAddr,
          [nonAtomicDeployReceipt.transactionHash, nonAtomicInitReceipt?.transactionHash].filter(Boolean) as string[],
          nonAtomicDeployReceipt.blockNumber,
          endBlock,
          nonAtomicInitReceipt?.transactionHash
        );
      }

      console.log("proxy deployed:", contract.name, proxyAddr);
      return Contract.attach(proxyAddr);
    } else {
      const constructor = Contract.interface.encodeDeploy(args);
      const bytecode = ethers.utils.solidityPack(["bytes", "bytes"], [Contract.bytecode, constructor]);
      const proxyAddr = await proxyFactory["getDeploymentAddress(uint256,address,bytes32)"](
        salt,
        await proxyFactory.signer.getAddress(),
        ethers.utils.keccak256(bytecode)
      );
      const code = await ethers.provider.getCode(proxyAddr);
      if (code && code !== "0x") {
        console.log("contract already exists:", contract.name, proxyAddr);
        return Contract.attach(proxyAddr);
      }

      console.log("Deploying:", contract.name, "using proxyfactory code", {
        proxyFactory: proxyFactory.address,
        args
      });

      const deployTx = await (await proxyFactory.deployCode(salt, bytecode, GAS_SETTINGS)).wait();

      console.log("proxy deployed:", contract.name, proxyAddr);

      const attached = Contract.attach(proxyAddr);
      (attached as any).deployReceipt = deployTx;
      return attached;
    }
  } catch (e) {
    console.log("Failed deploying contract:", { contract });
    throw e;
  }
};

export const upgradeDeterministicToNewImplViaGuardian = async (contract, factoryOpts = {}) => {
  try {
    let proxyFactory: ProxyFactory1967;
    proxyFactory = (await ethers.getContractAt("ProxyFactory1967", release.ProxyFactory)) as ProxyFactory1967;
    const Contract =
      (contract.factory as ContractFactory) || (await ethers.getContractFactory(contract.name, factoryOpts));

    const salt = ethers.BigNumber.from(
      ethers.utils.keccak256(ethers.utils.toUtf8Bytes(contract.salt || contract.name))
    );

    if (contract.isUpgradeable === true) {
      const proxyAddr = await proxyFactory["getDeploymentAddress(uint256,address)"](
        salt,
        await proxyFactory.signer.getAddress()
      );
      const code = await ethers.provider.getCode(proxyAddr);
      if (code && code !== "0x") {
        const implAddr = await getImplementationAddress(ethers.provider, proxyAddr).catch(e => "0x");
        if (implAddr && implAddr !== "0x") {
          console.log("proxy exists and impl set already:", contract.name, proxyAddr, implAddr);
          console.log("Deploying:", contract.name, " implementation", {
            proxyAddr
          });

          const tx = await Contract.deploy(GAS_SETTINGS);
          const impl = await tx.deployed();
          console.log("implementation deployed:", contract.name, impl.address);
          await countTotalGas(tx, contract.name);

          const proposalContracts = [release.DistributionHelper];

          const proposalEthValues = proposalContracts.map(_ => 0);

          const proposalFunctionSignatures = [
            "upgradeTo(address)" //add ubischeme
          ];

          const proposalFunctionInputs = [ethers.utils.defaultAbiCoder.encode(["address"], [impl.address])];
          let [root] = await ethers.getSigners();
          await executeViaGuardian(
            proposalContracts,
            proposalEthValues,
            proposalFunctionSignatures,
            proposalFunctionInputs,
            root
          );

          console.log("proxy upgraded:", contract.name, { proxyAddr, implAddr: impl.address });
          return Contract.attach(proxyAddr);
        }
      }
    } else {
      console.log("This contract is not upgradeable");
    }
  } catch (e) {
    console.log("Failed deploying contract:", { contract });
    throw e;
  }
};

export const executeViaGuardian = async (
  contracts,
  ethValues,
  functionSigs,
  functionInputs,
  guardian: Signer,
  network?: string,
  simulateOnly?: boolean
) => {
  let release: { [key: string]: any } = dao[network || networkName];
  const ctrl = await (await ethers.getContractAt("Controller", release.Controller)).connect(guardian);

  const results = [];
  let gasUsed = 0;
  for (let i = 0; i < contracts.length; i++) {
    const contract = contracts[i];
    if (!contract) {
      console.warn("skipping executing missing contract", i, contracts[i], functionSigs[i], functionInputs[i]);
      continue;
    }

    console.log("executing:", contracts[i], functionSigs[i], functionInputs[i]);
    const sigHash = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(functionSigs[i])).slice(0, 10);
    const encoded = ethers.utils.solidityPack(["bytes4", "bytes"], [sigHash, functionInputs[i]]);
    if (contract.toLowerCase().startsWith((await guardian.getAddress()).toLocaleLowerCase())) {
      const [, target] = contract.split("_");
      console.log("executing directly on target contract:", sigHash, encoded);
      gasUsed += await guardian.estimateGas({ to: target, data: encoded }).then(_ => _.toNumber());
      const tx = await guardian.sendTransaction({ to: target, data: encoded }).then(printDeploy);
      results.push(tx);
    } else if (contract === ctrl.address) {
      console.log("executing directly on controller:", sigHash, encoded);
      gasUsed += await guardian.estimateGas({ to: contract, data: encoded }).then(_ => _.toNumber());

      const tx = await guardian.sendTransaction({ to: contract, data: encoded }).then(printDeploy);

      results.push(tx);
    } else {
      const simulationResult = await ctrl.callStatic.genericCall(contract, encoded, release.Avatar, ethValues[i], {
        from: await guardian.getAddress()
      });
      gasUsed += await ctrl.estimateGas
        .genericCall(contract, encoded, release.Avatar, ethValues[i], {
          from: await guardian.getAddress()
        })
        .then(_ => _.toNumber());

      console.log("executing genericCall:", {
        sigHash,
        contract,
        encoded,
        simulationResult
      });
      if (simulationResult[0] === false) throw new Error("simulation failed:" + contract);
      if (simulateOnly) continue;
      const tx = await ctrl
        .genericCall(contract, encoded, release.Avatar, ethValues[i], {
          gasLimit: 8000000
        })
        .then(printDeploy);
      // console.log("generic call events:", tx.events);
      results.push(tx);
    }
  }
  console.log("total gas used:", gasUsed);
  return results;
};

export const executeViaSafe = async (
  contracts,
  ethValues,
  functionSigs,
  functionInputs,
  safeAddress: string,
  safeSignerOrNetwork?: Signer | string,
  safeOptions: SafeTransactionOptionalProps = {},
  isSimulation = false
) => {
  if (typeof safeSignerOrNetwork !== "object" && !process.env.SAFEOWNER_PRIVATE_KEY) {
    throw new Error("safe signer is missing");
  }

  // let safeSigner = new ethers.Wallet(
  //   process.env.SAFEOWNER_PRIVATE_KEY,
  //   new ethers.providers.JsonRpcProvider("https://rpc.flashbots.net")
  // );
  let chainId = 1;
  let provider = "https://mainnet.gateway.tenderly.co";
  if (typeof safeSignerOrNetwork === "string") {
    switch (safeSignerOrNetwork) {
      case "mainnet":
        break;
      case "celo":
        chainId = 42220;
        provider = "https://forno.celo.org";
        // safeSigner = new ethers.Wallet(process.env.SAFEOWNER_PRIVATE_KEY).connect(
        //   new ethers.providers.JsonRpcProvider("https://forno.celo.org")
        // );
        break;
      case "fuse":
        chainId = 122;
        provider = "https://rpc.fuse.io";
        // safeSigner = new ethers.Wallet(process.env.SAFEOWNER_PRIVATE_KEY).connect(
        //   new ethers.providers.JsonRpcProvider("https://rpc.fuse.io")
        // );
        break;
      case "xdc":
        chainId = 50;
        provider = "https://rpc.xdcrpc.com";
        break;
    }
  } else if (safeSignerOrNetwork) {
    // safeSigner = safeSignerOrNetwork as any;
  }

  console.log("safeSigner:", { chainId, safeAddress });
  let txServiceUrl;
  switch (chainId) {
    case 1:
      // txServiceUrl = "https://safe-transaction-mainnet.safe.global";
      break;
    case 122:
      txServiceUrl = "https://transaction-fuse.safe.fuse.io/api";
      break;
    case 42220:
      // txServiceUrl = "https://safe-transaction-celo.safe.global";
      break;
  }
  console.log("creating safe adapter", { txServiceUrl });
  const safeService = new SafeApiKit({
    chainId: BigInt(chainId),
    txServiceUrl,
    apiKey: txServiceUrl ? undefined : process.env.SAFE_TX_SERVICE_API_KEY
  });

  const safeSdk = await Safe.init({
    provider,
    signer: process.env.SAFEOWNER_PRIVATE_KEY,
    safeAddress
  });

  const senderAddress = await safeSdk.getSafeProvider().getSignerAddress();

  // console.log("creating safe client", { txServiceUrl });

  // const safeService = new SafeClient({
  //   txServiceUrl,
  //   ethAdapter
  // });

  // const safeSdk = await Safe.create({ ethAdapter, safeAddress });

  let release: { [key: string]: any } = dao[networkName];
  const ctrl = await ethers.getContractAt("Controller", release.Controller, null);

  const safeTransactionData: MetaTransactionData[] = [];

  for (let i = 0; i < contracts.length; i++) {
    const contract = contracts[i];

    const sigHash = ethers.utils.keccak256(ethers.utils.toUtf8Bytes(functionSigs[i])).slice(0, 10);
    console.log("creating tx:", contracts[i], functionSigs[i], functionInputs[i]);
    const encoded = ethers.utils.solidityPack(["bytes4", "bytes"], [sigHash, functionInputs[i]]);
    if (contract.toLowerCase().startsWith(safeAddress.toLocaleLowerCase())) {
      const [, target] = contract.split("_");
      const simulationResult = await ethers.provider.call({
        to: target,
        data: encoded,
        from: safeAddress,
        value: ethValues[i]
      });

      console.log("executing from guardians safe:", {
        sigHash,
        encoded,
        simulationResult
      });
      safeTransactionData.push({
        to: target,
        value: ethValues[i],
        data: encoded
      });
    } else if (contract === ctrl.address) {
      const simulationResult = await ethers.provider.call({
        to: ctrl.address,
        data: encoded,
        from: safeAddress,
        value: ethValues[i]
      });
      console.log("executing controller call:", {
        sigHash,
        encoded,
        simulationResult
      });
      safeTransactionData.push({
        to: ctrl.address,
        value: ethValues[i],
        data: encoded
      });
    } else {
      console.log("executing genericCall:", {
        sigHash,
        encoded,
        contract,
        avatar: release.Avatar,
        value: ethValues[i]
      });

      const simulationResult = await ctrl.callStatic.genericCall(contract, encoded, release.Avatar, ethValues[i], {
        from: safeAddress
      });
      console.log("executing genericCall simulation result:", {
        sigHash,
        simulationResult
      });
      if (isSimulation === true && simulationResult[0] === false) throw new Error("simulation failed:" + contract);
      const genericEncode = ctrl.interface.encodeFunctionData("genericCall", [
        contract,
        encoded,
        release.Avatar,
        ethValues[i]
      ]);
      safeTransactionData.push({
        to: ctrl.address,
        value: "0",
        data: genericEncode
      });
    }
  }

  const safeTransaction = await safeSdk.createTransaction({
    transactions: safeTransactionData,
    options: {
      ...safeOptions
    }
  });

  const safeTxHash = await safeSdk.getTransactionHash(safeTransaction);
  const signedHash = await safeSdk.signHash(safeTxHash);

  // const senderAddress = await safeSigner.getAddress();
  console.log("propose safe transaction", {
    safeAddress,
    safeTransactionData: safeTransaction.data,
    safeTxHash,
    senderSignature: signedHash,
    senderAddress
  });

  if (chainId === 122) {
    const fuseResult = await proposeFuseTx({
      safeAddress,
      safeTransactionData: safeTransaction.data,
      safeTxHash,
      senderSignature: signedHash.data,
      senderAddress,
      origin: "safe.fuse.io"
    });
  } else {
    await safeService.proposeTransaction({
      safeAddress,
      safeTransactionData: safeTransaction.data,
      safeTxHash,
      senderSignature: signedHash.data,
      senderAddress
    });
  }
};

const proposeFuseTx = async ({
  safeAddress,
  safeTransactionData,
  safeTxHash,
  senderAddress,
  senderSignature,
  origin
}) => {
  const headers = {
    Accept: "application/json",
    "Content-Type": "application/json"
  };

  const response = await fetch(
    `https://transaction-fuse.safe.fuse.io/api/v1/safes/${safeAddress}/multisig-transactions/`,
    {
      method: "POST",
      headers,
      body: JSON.stringify({
        ...safeTransactionData,
        contractTransactionHash: safeTxHash,
        sender: senderAddress,
        signature: senderSignature,
        origin
      })
    }
  );
  let jsonResponse;
  try {
    jsonResponse = await response.json();
  } catch (error) {
    if (!response.ok) {
      throw new Error(response.statusText);
    }
  }
  return jsonResponse;
};

export const verifyContract = async (
  address,
  contractPath,
  networkName = network.name,
  maybeProxy: boolean = true,
  forcedConstructorArguments?: string
) => {
  const impl = await getImplementationAddress(ethers.provider, address).catch(e => "");
  const contractAddress = maybeProxy ? impl || address : address;
  console.log("verifying contract:", { contractPath, address, impl, networkName, forcedConstructorArguments });
  const cmd = `yarn hardhat verify --contract ${contractPath} ${contractAddress} ${
    forcedConstructorArguments ?? ""
  } --network ${networkName}`;
  console.log("running...:", cmd);
  await exec(cmd)
    .then(({ stdout, stderr }) => {
      console.log("Result for:", cmd);
      console.log(stdout);
      console.log(stderr);
    })
    .catch(e => {
      console.error("Error verifying contract:", e);
    });
  if (maybeProxy && impl) {
    const chainid = network.config.chainId.toString();
    console.log("linking proxy to impl", { impl, address });
    const body = new URLSearchParams({
      chaini: network.config.chainId.toString(),
      apikey: process.env.ETHERSCAN_KEY,
      module: "contract",
      action: "verifyproxycontract",
      address
    });

    const response = await fetch(`https://api.etherscan.io/v2/api?chainid=${chainid}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body
    });

    const data = await response.json();
    if (data.status !== "1") {
      return console.log(`Proxy Verification submission failed: ${data.result}`);
    }

    const guid = data.result;
    console.log(`Proxy Verification submitted. GUID: ${guid}`);
  }
};

/**
 * Verify a flattened contract on Etherscan
 * @param {string} contractPath - Path to the contract (e.g., contracts/MyContract.sol)
 * @param {string} contractName - Contract name (e.g., MyContract)
 * @param {string} contractAddress - Deployed contract address
 * @param {string} compilerVersion - Compiler version (e.g., v0.8.24+commit.e11b9ed9)
 * @param {Array} constructorArgs - Object with {types:[], values:[]} for encoding
 */
export async function verifyOnEtherscan(
  chainid,
  contractPath,
  contractName,
  contractAddress,
  compilerVersion,
  constructorArgs = { types: [], values: [] }
) {
  const apiKey = process.env.ETHERSCAN_KEY;
  if (!apiKey) {
    throw new Error("ETHERSCAN_API_KEY not set in .env");
  }

  const sourceCode = readFileSync(contractPath, "utf8");

  let constructorEncoded = "";
  if (constructorArgs.types && constructorArgs.values) {
    constructorEncoded = ethers.utils.defaultAbiCoder.encode(constructorArgs.types, constructorArgs.values).slice(2); // Remove '0x'
  }

  console.log("Submitting verification request to Etherscan...", { chainid, contractAddress, contractName });

  const body = new URLSearchParams({
    chainid,
    apikey: apiKey,
    module: "contract",
    action: "verifysourcecode",
    contractaddress: contractAddress,
    sourceCode: sourceCode,
    codeformat: "solidity-single-file",
    contractname: contractName,
    compilerversion: compilerVersion,
    optimizationUsed: "1",
    runs: "200",
    constructorArguements: constructorEncoded
  });

  const response = await fetch(`https://api.etherscan.io/v2/api?chainid=${chainid}`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body
  });

  const data = await response.json();
  if (data.status !== "1") {
    return console.log(`Verification submission failed: ${data.result}`);
  }

  const guid = data.result;
  console.log(`Verification submitted. GUID: ${guid}`);
}
