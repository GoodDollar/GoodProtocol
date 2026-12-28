// SPDX-License-Identifier: MIT
pragma solidity >=0.8.0;

import "../utils/DAOUpgradeableContract.sol";
import "../Interfaces.sol";
import "../governance/ClaimersDistribution.sol";

// Pre-claim-period storage, initialization and claim path from UBISchemeV2
// at 8c7c8e00. Kept independent of the new implementation for upgrade tests.
contract UBISchemeV2Legacy is DAOUpgradeableContract {
	struct Day {
		mapping(address => bool) hasClaimed;
		uint256 amountOfClaimers;
		uint256 claimAmount;
	}

	mapping(uint256 => Day) public claimDay;
	mapping(address => uint256) public lastClaimed;
	uint256 public currentDay;
	uint256 public periodStart;
	uint256 public dailyUbi;
	uint256 private iterationGasLimit_unused;
	uint256 private activeUsersCount_unused;
	uint256 public lastWithdrawDay;
	uint256 private maxInactiveDays_unused;
	bool public shouldWithdrawFromDAO;
	uint256 public cycleLength;
	uint256 public dailyCyclePool;
	uint256 public startOfCycle;
	uint256 public currentCycleLength;
	bool private useFirstClaimPool_unused;
	uint256 public minActiveUsers;
	IFirstClaimPool private firstClaimPool_unused;

	struct Funds {
		bool hasWithdrawn;
		uint256 openAmount;
	}

	mapping(uint256 => Funds) public dailyUBIHistory;
	mapping(address => bool) private fishedUsersAddresses_unused;
	mapping(address => uint256) public totalClaimsPerUser;
	bool public paused;
	uint32 public reserveFactor;

	event WithdrawFromDao(uint256 prevBalance, uint256 newBalance);
	event UBICalculated(uint256 day, uint256 dailyUbi, uint256 blockNumber);
	event UBICycleCalculated(
		uint256 day,
		uint256 pool,
		uint256 cycleLength,
		uint256 dailyUBIPool
	);
	event UBIClaimed(address indexed claimer, uint256 amount);
	event DaySet(uint256 newDay);

	function initialize(
		INameService _ns,
		uint256 _minActiveUsers
	) public initializer {
		setDAO(_ns);
		shouldWithdrawFromDAO = false;
		cycleLength = 30;
		periodStart = (block.timestamp / (1 days)) * 1 days - 12 hours;
		startOfCycle = periodStart;
		minActiveUsers = _minActiveUsers;
		reserveFactor = 10500;
	}

	modifier requireStarted() {
		require(
			paused == false && periodStart > 0 && block.timestamp >= periodStart,
			"not in periodStarted or paused"
		);
		_;
	}

	function _withdrawFromDao() internal {
		IGoodDollar token = nativeToken();
		uint256 prevBalance = token.balanceOf(address(this));
		uint256 toWithdraw = token.balanceOf(address(avatar));
		dao.genericCall(
			address(token),
			abi.encodeWithSignature(
				"transfer(address,uint256)",
				address(this),
				toWithdraw
			),
			address(avatar),
			0
		);
		uint256 newBalance = prevBalance + toWithdraw;
		require(
			newBalance == token.balanceOf(address(this)),
			"DAO transfer has failed"
		);
		emit WithdrawFromDao(prevBalance, newBalance);
	}

	function currentDayInCycle() public view returns (uint256) {
		return (block.timestamp - startOfCycle) / (1 days);
	}

	function distributionFormula() internal returns (uint256) {
		setDay();
		if (currentDay != lastWithdrawDay || dailyUbi == 0) {
			IGoodDollar token = nativeToken();
			uint256 currentBalance = token.balanceOf(address(this));
			uint256 nextDailyPool = currentBalance / cycleLength;
			bool shouldStartCycle = currentDayInCycle() >= currentCycleLength ||
				(nextDailyPool > (dailyCyclePool * 105) / 100 ||
					currentBalance <
					(dailyCyclePool * (cycleLength - currentDayInCycle())));
			if (shouldStartCycle) {
				if (shouldWithdrawFromDAO) {
					_withdrawFromDao();
					currentBalance = token.balanceOf(address(this));
				}
				dailyCyclePool = nextDailyPool;
				currentCycleLength = cycleLength;
				startOfCycle = (block.timestamp / (1 hours)) * 1 hours;
				emit UBICycleCalculated(
					currentDay,
					currentBalance,
					cycleLength,
					dailyCyclePool
				);
			}
			uint256 prevDayClaimers = claimDay[lastWithdrawDay].amountOfClaimers;
			lastWithdrawDay = currentDay;
			Funds storage funds = dailyUBIHistory[currentDay];
			funds.hasWithdrawn = shouldWithdrawFromDAO;
			funds.openAmount = currentBalance;
			dailyUbi =
				dailyCyclePool /
				max((prevDayClaimers * reserveFactor) / 10000, minActiveUsers);
			minActiveUsers = (prevDayClaimers + minActiveUsers * 29) / 30;
			emit UBICalculated(currentDay, dailyUbi, block.number);
		}
		return dailyUbi;
	}

	function max(uint256 a, uint256 b) private pure returns (uint256) {
		return a >= b ? a : b;
	}

	function setDay() public {
		uint256 day = (block.timestamp - periodStart) / (1 days);
		if (day > currentDay) {
			currentDay = day;
			emit DaySet(day);
		}
	}

	function hasClaimed(address account) public view returns (bool) {
		return claimDay[currentDay].hasClaimed[account];
	}

	function _transferTokens(
		address _account,
		address _target,
		uint256 _amount
	) internal {
		claimDay[currentDay].amountOfClaimers += 1;
		claimDay[currentDay].hasClaimed[_account] = true;
		lastClaimed[_account] = block.timestamp;
		totalClaimsPerUser[_account] += 1;
		claimDay[currentDay].claimAmount += _amount;
		emit UBIClaimed(_account, _amount);
		IGoodDollar token = nativeToken();
		require(token.transfer(_target, _amount), "claim transfer failed");
	}

	function _claim(address _account, address _target) internal returns (bool) {
		uint256 newDistribution = distributionFormula();
		if (!hasClaimed(_account)) {
			_transferTokens(_account, _target, newDistribution);
			return true;
		}
		return false;
	}

	function claim() public requireStarted returns (bool) {
		address whitelistedRoot = IIdentityV2(nameService.getAddress("IDENTITY"))
			.getWhitelistedRoot(msg.sender);
		require(whitelistedRoot != address(0), "UBIScheme: not whitelisted");
		bool didClaim = _claim(whitelistedRoot, msg.sender);
		address claimerDistribution = nameService.getAddress("GDAO_CLAIMERS");
		if (didClaim && claimerDistribution != address(0)) {
			ClaimersDistribution(claimerDistribution).updateClaim(whitelistedRoot);
		}
		return didClaim;
	}
}
