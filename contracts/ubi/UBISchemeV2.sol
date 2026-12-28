// SPDX-License-Identifier: MIXED

// License-Identifier: MIT
pragma solidity >=0.8.0;

import "../utils/DAOUpgradeableContract.sol";
import "../utils/NameService.sol";
import "../Interfaces.sol";
import "../governance/ClaimersDistribution.sol";
import "@openzeppelin/contracts/utils/math/Math.sol";

// import "hardhat/console.sol";

/* @title Dynamic amount-per-period UBI scheme with a configurable claim period
 * V2 adds a reserve factor based on the previous claim period's claimers.
 * Legacy daily names are retained for ABI and storage compatibility.
 */
contract UBISchemeV2 is DAOUpgradeableContract {
	struct Day {
		mapping(address => bool) hasClaimed;
		uint256 amountOfClaimers;
		uint256 claimAmount;
	}

	// Period statistics, keyed by the window's starting UBI day.
	mapping(uint256 => Day) public claimDay;

	//last ubi claim of user
	mapping(address => uint256) public lastClaimed;

	// Current UBI day, also consumed by daily staking collection guards.
	uint256 public currentDay;

	//starting date of contract, used to determine the hour where daily ubi cycle starts
	uint256 public periodStart;

	// Result of distribution formula
	// calculated once per claim window
	uint256 public dailyUbi;

	// Limits the gas for each iteration at `fishMulti`
	uint256 private iterationGasLimit_unused;

	// Tracks the active users number. It changes when
	// a new user claim for the first time or when a user
	// has been fished
	uint256 private activeUsersCount_unused;

	// Starting UBI day of the last calculated claim window.
	uint256 public lastWithdrawDay;

	// How long can a user be inactive.
	// After those days the user can be fished
	// (see `fish` notes)
	uint256 private maxInactiveDays_unused;

	// Whether to withdraw GD from avatar
	// before claim-period pool calculation
	bool public shouldWithdrawFromDAO;

	//number of days of each UBI pool cycle
	//periodPool = Pool * min(claimPeriod, cycleLength) / cycleLength
	uint256 public cycleLength;

	// G$ pool allocated to each claim window, divided by active users.
	uint256 public dailyCyclePool;

	//timestamp of current cycle start
	uint256 public startOfCycle;

	// Zero forces distributionFormula to start a new cycle.
	uint256 public currentCycleLength;

	//dont use first claim, and give ubi as usual
	bool private useFirstClaimPool_unused;

	//minimum amount of users to divide the pool for, renamed from defaultDailyUbi
	uint256 public minActiveUsers;

	// A pool of GD to give to activated users,
	// since they will enter the UBI pool
	// calculations only in the next day,
	// meaning they can only claim in the next
	// day
	IFirstClaimPool private firstClaimPool_unused;

	struct Funds {
		// marks if the funds for a specific day has
		// withdrawn from avatar
		bool hasWithdrawn;
		// total GD held after withdrawing
		uint256 openAmount;
	}

	// Tracks balances at the start of each claim window.
	mapping(uint256 => Funds) public dailyUBIHistory;

	// Marks users that have been fished to avoid
	// double fishing
	mapping(address => bool) private fishedUsersAddresses_unused;

	// Total claims per user stat
	mapping(address => uint256) public totalClaimsPerUser;

	bool public paused;

	uint32 public reserveFactor;

	// Number of UBI days in each shared claim window. Zero uses the
	// one-day default to keep existing proxy storage compatible.
	uint256 private _claimPeriod;
	uint256 private _claimPeriodStartDay;
	uint256 public pendingClaimPeriod;
	// Starting UBI day at which the scheduled period takes effect.
	uint256 public pendingClaimPeriodStartDay;
	uint256 private _previousClaimPeriod;
	bool private _hasCalculatedWindow;
	uint256 public pendingAvgClaimers;
	uint256 private _transitionAvgClaimers;

	// Emits when a withdraw has succeeded
	event WithdrawFromDao(uint256 prevBalance, uint256 newBalance);

	// Emits when the claim window's UBI is calculated.
	event UBICalculated(uint256 day, uint256 dailyUbi, uint256 blockNumber);

	//Emits whenever a new multi day cycle starts
	event UBICycleCalculated(
		uint256 day,
		uint256 pool,
		uint256 cycleLength,
		uint256 dailyUBIPool
	);

	event UBIClaimed(address indexed claimer, uint256 amount);
	event CycleLengthSet(uint256 newCycleLength);
	event ClaimPeriodSet(uint256 newClaimPeriod);
	event ClaimPeriodScheduled(uint256 newClaimPeriod, uint256 startDay);
	event DaySet(uint256 newDay);
	event ShouldWithdrawFromDAOSet(bool ShouldWithdrawFromDAO);

	/**
	 * @dev Initializer
	 * @param _ns the DAO
	 * @param _minActiveUsers initial minimum active users floor
	 */
	function initialize(
		INameService _ns,
		uint256 _minActiveUsers
	) public initializer {
		setDAO(_ns);
		shouldWithdrawFromDAO = false;
		cycleLength = 30; //30 days
		periodStart = (block.timestamp / (1 days)) * 1 days - 12 hours; //set start time to GMT noon
		startOfCycle = periodStart;
		minActiveUsers = _minActiveUsers;
		reserveFactor = 10500;
		_claimPeriod = 1;
	}

	/**
	 * @dev Returns the effective window length in UBI days, including a scheduled
	 * change once its boundary is reached, even before the next claim.
	 */
	function claimPeriod() public view returns (uint256) {
		if (_claimPeriodChangeReady()) return pendingClaimPeriod;
		return _claimPeriod == 0 ? 1 : _claimPeriod;
	}

	/**
	 * @dev Schedules a new window length from the end of the current window.
	 * Replaces any pending change. Before UBI starts, takes effect at periodStart.
	 * Upgrade ClaimersDistribution to timestamp-based deduplication before
	 * enabling multi-day windows when GDAO_CLAIMERS is configured.
	 * With GDAO_CLAIMERS configured, periods cannot exceed its 30-day month.
	 * Before configuring GDAO_CLAIMERS, finish any transition from longer periods.
	 * @param _newPeriod the claim period in UBI days
	 * @param _avgClaimers expected claimers per window for the new period (0 keeps previous window count)
	 */
	function setClaimPeriod(uint256 _newPeriod, uint256 _avgClaimers) public {
		_onlyAvatar();
		require(_newPeriod > 0, "claim period must be at least 1 day");
		require(
			_newPeriod <= 30 ||
				nameService.getAddress("GDAO_CLAIMERS") == address(0),
			"claim period exceeds reputation month"
		);
		_applyClaimPeriod();
		pendingClaimPeriodStartDay = block.timestamp < periodStart
			? 0
			: _currentClaimDay() + claimPeriod();
		pendingClaimPeriod = _newPeriod;
		pendingAvgClaimers = _avgClaimers;
		emit ClaimPeriodScheduled(_newPeriod, pendingClaimPeriodStartDay);
	}

	function _claimPeriodChangeReady() internal view returns (bool) {
		return
			pendingClaimPeriod > 0 &&
			block.timestamp >= periodStart &&
			(block.timestamp - periodStart) / (1 days) >= pendingClaimPeriodStartDay;
	}

	function _applyClaimPeriod() internal {
		if (_claimPeriodChangeReady()) {
			_previousClaimPeriod = _claimPeriod == 0 ? 1 : _claimPeriod;
			_claimPeriod = pendingClaimPeriod;
			_claimPeriodStartDay = pendingClaimPeriodStartDay;
			_transitionAvgClaimers = pendingAvgClaimers;
			if (pendingAvgClaimers > 0) {
				minActiveUsers = pendingAvgClaimers;
			}
			pendingClaimPeriod = 0;
			pendingClaimPeriodStartDay = 0;
			pendingAvgClaimers = 0;
			currentCycleLength = 0;
			dailyUbi = 0;
			_hasCalculatedWindow = false;
			emit ClaimPeriodSet(_claimPeriod);
		}
	}

	function _currentClaimDay() internal view returns (uint256) {
		if (block.timestamp < periodStart) return _claimPeriodStartDay;
		uint256 today = (block.timestamp - periodStart) / (1 days);
		uint256 length = claimPeriod();
		uint256 startDay = _claimPeriodChangeReady()
			? pendingClaimPeriodStartDay
			: _claimPeriodStartDay;
		return
			startDay + ((today - startDay) / length) * length;
	}

	/**
	 * @dev Returns the starting UBI day of the current shared claim window.
	 */
	function currentClaimDay() public view returns (uint256) {
		return _currentClaimDay();
	}

	function _isWindowCalculated(uint256 day) internal view returns (bool) {
		// Existing proxies have no flag; their cached payout or claims establish it.
		return
			!_claimPeriodChangeReady() &&
			day == lastWithdrawDay &&
			(_hasCalculatedWindow ||
				dailyUbi > 0 ||
				claimDay[day].amountOfClaimers > 0);
	}

	function _previousClaimers(
		uint256 day,
		uint256 length
	) internal view returns (uint256) {
		bool isPendingWindow = pendingClaimPeriod > 0 &&
			day >= pendingClaimPeriodStartDay;
		uint256 startDay = isPendingWindow
			? pendingClaimPeriodStartDay
			: _claimPeriodStartDay;
		if (day == startDay) {
			if (isPendingWindow && pendingAvgClaimers > 0) {
				return pendingAvgClaimers;
			}
			if (!isPendingWindow && _transitionAvgClaimers > 0) {
				return _transitionAvgClaimers;
			}
			// Only the first window at a transition looks back by the old length.
			length = isPendingWindow
				? (_claimPeriod == 0 ? 1 : _claimPeriod)
				: (_previousClaimPeriod == 0 ? 1 : _previousClaimPeriod);
		}
		return day < length ? 0 : claimDay[day - length].amountOfClaimers;
	}

	/**
	 * @dev Gets the number of claimers in a claim window.
	 * @param day the starting UBI day of the window
	 * @return the number of people who claimed in that window
	 */
	function getClaimerCount(uint256 day) public view returns (uint256) {
		return claimDay[day].amountOfClaimers;
	}

	/**
	 * @dev Gets the total amount claimed in a claim window.
	 * @param day the starting UBI day of the window
	 * @return the amount claimed in that window
	 */
	function getClaimAmount(uint256 day) public view returns (uint256) {
		return claimDay[day].claimAmount;
	}

	/**
	 * @dev Gets the claimer count and amount claimed for the current window.
	 * @return the count of claimers and the amount claimed.
	 */
	function getDailyStats() public view returns (uint256, uint256) {
		uint256 today = _currentClaimDay();
		return (getClaimerCount(today), getClaimAmount(today));
	}

	modifier requireStarted() {
		require(
			paused == false && periodStart > 0 && block.timestamp >= periodStart,
			"not started or paused"
		);
		_;
	}

	/**
	 * @dev Withdraws tokens from GoodDao when starting a distribution cycle.
	 * Emits event with the previous balance and the
	 * updated balance.
	 */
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

	/**
	 * @dev sets the ubi calculation cycle length
	 * @param _newLength the new length in days
	 */
	function setCycleLength(uint256 _newLength) public {
		_onlyAvatar();
		require(_newLength > 0, "cycle must be at least 1 day long");
		cycleLength = _newLength;
		currentCycleLength = 0; //this will trigger a distributionFormula on next claim day
		emit CycleLengthSet(_newLength);
	}

	/**
	 * @dev returns the day count since start of current cycle
	 */
	function currentDayInCycle() public view returns (uint256) {
		return (block.timestamp - startOfCycle) / (1 days);
	}

	/**
	 * @dev Divides the claim-period pool by the estimated active users.
	 * Cycle lengths remain in days; a window longer than the cycle receives
	 * at most the entire balance. Cycles renew early rather than allocate a
	 * full claim window across the cycle's end.
	 * @return The amount of GoodDollar the user can claim
	 */
	function distributionFormula() internal returns (uint256) {
		_applyClaimPeriod();
		setDay();
		uint256 day = _currentClaimDay();
		// Calculate once per shared claim window.
		if (!_isWindowCalculated(day)) {
			IGoodDollar token = nativeToken();
			uint256 currentBalance = token.balanceOf(address(this));
			uint256 length = claimPeriod();
			uint256 nextDailyPool = _periodPool(currentBalance, length);
			bool shouldStartCycle = _shouldStartCycle(
				currentBalance,
				nextDailyPool,
				_cycleDaysAt(day),
				length
			);

			if (shouldStartCycle) //start of cycle or first time
			{
				if (shouldWithdrawFromDAO) {
					_withdrawFromDao();
					currentBalance = token.balanceOf(address(this));
					nextDailyPool = _periodPool(currentBalance, length);
				}
				dailyCyclePool = nextDailyPool;
				currentCycleLength = cycleLength;
				startOfCycle = periodStart + day * 1 days;
				emit UBICycleCalculated(
					day,
					currentBalance,
					cycleLength,
					dailyCyclePool
				);
			}

			uint256 prevDayClaimers = _previousClaimers(day, length);
			lastWithdrawDay = day;
			_hasCalculatedWindow = true;
			Funds storage funds = dailyUBIHistory[day];
			funds.hasWithdrawn = shouldWithdrawFromDAO;
			funds.openAmount = currentBalance;
			dailyUbi =
				dailyCyclePool /
				max((prevDayClaimers * reserveFactor) / 10000, max(minActiveUsers, 1));
			//update minActiveUsers as claimers grow
			minActiveUsers = max((prevDayClaimers + minActiveUsers * 29) / 30, 1); //smooth over claim windows

			emit UBICalculated(day, dailyUbi, block.number);
		}

		return dailyUbi;
	}

	function max(uint256 a, uint256 b) private pure returns (uint256) {
		return a >= b ? a : b;
	}

	function _periodPool(
		uint256 balance,
		uint256 length
	) internal view returns (uint256) {
		return
			Math.mulDiv(balance, Math.min(length, cycleLength), cycleLength);
	}

	function _cycleDaysAt(uint256 day) internal view returns (uint256) {
		uint256 windowStart = periodStart + day * 1 days;
		return windowStart > startOfCycle
			? (windowStart - startOfCycle) / (1 days)
			: 0;
	}

	function _shouldStartCycle(
		uint256 balance,
		uint256 nextPool,
		uint256 elapsedDays,
		uint256 length
	) internal view returns (bool) {
		return
			elapsedDays >= currentCycleLength ||
			Math.min(length, cycleLength) > currentCycleLength - elapsedDays ||
			balance < dailyCyclePool ||
			nextPool > Math.mulDiv(dailyCyclePool, 105, 100) ||
			balance <
			Math.mulDiv(dailyCyclePool, cycleLength - elapsedDays, length);
	}

	/**
	 * @dev Updates the daily counter independently of the claim window.
	 */
	function setDay() public {
		uint256 day = (block.timestamp - periodStart) / (1 days);
		if (day > currentDay) {
			currentDay = day;
			emit DaySet(day);
		}
	}

	/**
	 * @dev Checks if the given account is still within its claim period
	 * @param account to check
	 * @return True if the given user is not yet eligible to claim
	 */
	function hasClaimed(address account) public view returns (bool) {
		if (block.timestamp < periodStart) return false;

		uint256 today = _currentClaimDay();
		if (claimDay[today].hasClaimed[account]) return true;

		uint256 lastClaimedAt = lastClaimed[account];
		if (lastClaimedAt == 0) return false;

		return lastClaimedAt >= periodStart + today * 1 days;
	}

	/**
	 * @dev Checks if the given account has been owned by a registered user.
	 * @param _account to check
	 * @return True for an existing user. False for a new user
	 */
	function isNotNewUser(address _account) public view returns (bool) {
		if (lastClaimed[_account] > 0) {
			// the account has already claimed
			return true;
		}
		return false;
	}

	/**
	 * @dev Transfers `amount` DAO tokens to `target`. Updates stats
	 * and emits an event in case of claimed.
	 * @param _account the claimer identity
	 * @param _target the account which receives the funds
	 * @param _amount the amount to transfer
	 */
	function _transferTokens(
		address _account,
		address _target,
		uint256 _amount
	) internal {
		// updates the stats
		uint256 day = _currentClaimDay();
		claimDay[day].amountOfClaimers += 1;
		claimDay[day].hasClaimed[_account] = true;
		lastClaimed[_account] = block.timestamp;
		totalClaimsPerUser[_account] += 1;
		claimDay[day].claimAmount += _amount;

		emit UBIClaimed(_account, _amount);
		IGoodDollar token = nativeToken();
		require(token.transfer(_target, _amount), "claim transfer failed");
	}

	/**
	 * @dev Estimates the next uncalculated claim window's payout.
	 */
	function estimateNextDailyUBI() public view returns (uint256) {
		uint256 currentBalance = nativeToken().balanceOf(address(this));
		uint256 length = claimPeriod();
		uint256 nextDay = _currentClaimDay();
		if (_isWindowCalculated(nextDay)) {
			nextDay += length;
		}
		bool isPendingWindow = pendingClaimPeriod > 0 &&
			nextDay >= pendingClaimPeriodStartDay;
		if (isPendingWindow) length = pendingClaimPeriod;
		uint256 nextDailyPool = _periodPool(currentBalance, length);
		bool shouldStartEarlyCycle = isPendingWindow ||
			_shouldStartCycle(
				currentBalance,
				nextDailyPool,
				_cycleDaysAt(nextDay),
				length
			);

		uint256 _dailyCyclePool = dailyCyclePool;
		uint256 _dailyUbi;
		if (shouldStartEarlyCycle) //start of cycle or first time
		{
			if (shouldWithdrawFromDAO) {
				nextDailyPool = _periodPool(
					currentBalance + nativeToken().balanceOf(address(avatar)),
					length
				);
			}
			_dailyCyclePool = nextDailyPool;
		}

		uint256 _minActiveUsers = isPendingWindow && pendingAvgClaimers > 0
			? pendingAvgClaimers
			: minActiveUsers;
		_dailyUbi =
			_dailyCyclePool /
			max(
				(_previousClaimers(nextDay, length) * reserveFactor) / 10000,
				max(_minActiveUsers, 1)
			);

		return _dailyUbi;
	}

	function checkEntitlement() public view returns (uint256) {
		return checkEntitlement(msg.sender);
	}

	/**
	 * @dev Checks the amount which the sender address is eligible to claim for,
	 * regardless if they have been whitelisted or not.
	 * @return The amount of GD tokens the address can claim.
	 */
	function checkEntitlement(address _member) public view returns (uint256) {
		if (block.timestamp < periodStart) return 0; //not started

		address whitelistedRoot = IIdentityV2(nameService.getAddress("IDENTITY"))
			.getWhitelistedRoot(_member);
		if (hasClaimed(whitelistedRoot)) return 0;

		// Reuse the payout only if this window's distribution was calculated.
		if (_isWindowCalculated(_currentClaimDay())) {
			return dailyUbi;
		}
		return estimateNextDailyUBI();
	}

	/**
	 * @dev Function for claiming UBI. Requires contract to be active. Calls distributionFormula,
	 * calculates the amount the account can claim, and transfers the amount to the account.
	 * Emits the address of account and amount claimed.
	 * @param _account The claimer account
	 * @param _target recipient of funds
	 * @return A bool indicating if UBI was claimed
	 */
	function _claim(address _account, address _target) internal returns (bool) {
		// The first claim in each window uses the previous window's claimer count.
		uint256 newDistribution = distributionFormula();

		// Each identity can claim once in the shared window.
		if (!hasClaimed(_account)) {
			_transferTokens(_account, _target, newDistribution);
			return true;
		}
		return false;
	}

	/**
	 * @dev Function for claiming UBI. Requires contract to be active and claimer to be whitelisted.
	 * Calls distributionFormula, calculates the amount the caller can claim, and transfers the amount
	 * to the caller. Emits the address of caller and amount claimed.
	 * @return A bool indicating if UBI was claimed
	 */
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

	/**
	 * @dev Sets whether to also withdraw GD from avatar for UBI
	 * @param _shouldWithdraw boolean if to withdraw
	 */
	function setShouldWithdrawFromDAO(bool _shouldWithdraw) public {
		_onlyAvatar();
		shouldWithdrawFromDAO = _shouldWithdraw;
		emit ShouldWithdrawFromDAOSet(shouldWithdrawFromDAO);
	}

	function pause(bool _pause) public {
		_onlyAvatar();
		paused = _pause;
	}

	// function upgrade() public {
	// 	_onlyAvatar();
	// 	paused = true;
	// 	activeUsersCount = 50000; //estimated
	// 	dailyUbi = 0; //required so distributionformula will trigger
	// 	cycleLength = 30;
	// 	currentCycleLength = 0; //this will trigger a new cycle calculation in distribution formula
	// 	startOfCycle = block.timestamp - 91 days; //this will trigger a new calculation in distributionFormula
	// 	periodStart = 1646136000;
	// 	maxDailyUBI = 50000;
	// 	distributionFormula();
	// 	emit CycleLengthSet(cycleLength);
	// }

	function setNewClaimersReserveFactor(uint32 _reserveFactor) public {
		_onlyAvatar();
		reserveFactor = _reserveFactor;
	}

	function withdraw(uint256 _amount, address _recipient) external {
		_onlyAvatar();
		IGoodDollar token = nativeToken();
		require(token.transfer(_recipient, _amount), "withdraw failed");
	}
}
