/* eslint-disable no-console */
/* eslint-disable camelcase */

const {
  ed25519_sign,
  ed25519_get_pubkey_hex,
} = require('@safeheron/master-key-derive')
const BigNumber = require('bignumber.js')

const { logReceipt } = require('./utils')
const { validateCustomRpcUrl } = require('./rpc')

const SUI_ADDRESS_LENGTH = 32 // 32 bytes = 64 hex chars
const SUI_DECIMALS = 9
const SUI_COIN_TYPE = '0x2::sui::SUI'
// A single MergeCoins command accepts at most 500 sources.
const MAX_MERGE_SOURCES = 500

// Sui Foundation disabled JSON-RPC on public full nodes in July 2026; the
// full node protocol is now gRPC (served over gRPC-Web on the same host).
const DEFAULT_GRPC_URLS = {
  mainnet: 'https://fullnode.mainnet.sui.io:443',
  testnet: 'https://fullnode.testnet.sui.io:443',
}

/**
 * Make a string that came from the chain or from a node safe to print: ANSI
 * escape sequences, control characters (newlines become spaces), and invisible
 * or bidi-control characters are removed, and the length is capped. A token
 * symbol or a node error could otherwise rewrite what the terminal shows.
 */
const sanitize = (value, maxLength = 64) => {
  const text = String(value ?? '')
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/g, '') // CSI sequences
    // eslint-disable-next-line no-control-regex
    .replace(/\u001b[\]P^_X][^\u0007\u001b]*(\u0007|\u001b\\)?/g, '') // OSC/DCS/...
    .replace(/[\n\r\t]+/g, ' ')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f]/g, '')
    .replace(/[\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, '')
  return text.length > maxLength ? `${text.slice(0, maxLength)}...` : text
}

/**
 * @mysten/sui v2 is ESM-only while the CLI is CommonJS, so the SDK is loaded
 * lazily via dynamic import. The result is cached after the first call.
 */
let sdkPromise = null
const loadSdk = () => {
  if (!sdkPromise) {
    // The imports are awaited one after another on purpose: firing them
    // concurrently (Promise.all) trips Jest's ESM loader with
    // "request for '../bcs/index.mjs' is not in cache".
    // eslint-plugin-import's resolver does not understand package `exports`
    // subpaths, hence the per-line disables.
    sdkPromise = (async () => {
      // eslint-disable-next-line import/no-unresolved
      const grpc = await import('@mysten/sui/grpc')
      // eslint-disable-next-line import/no-unresolved
      const transactions = await import('@mysten/sui/transactions')
      // eslint-disable-next-line import/no-unresolved
      const cryptography = await import('@mysten/sui/cryptography')
      // eslint-disable-next-line import/no-unresolved
      const ed25519 = await import('@mysten/sui/keypairs/ed25519')
      // eslint-disable-next-line import/no-unresolved
      const utils = await import('@mysten/sui/utils')
      return [grpc, transactions, cryptography, ed25519, utils]
    })().then(([grpc, transactions, cryptography, ed25519, utils]) => {
      class MPCSigner extends cryptography.Signer {
        constructor(privateKey) {
          super()
          const pubHex = ed25519_get_pubkey_hex(privateKey)
          const publicKey = Buffer.from(pubHex, 'hex')
          this.publicKey = new ed25519.Ed25519PublicKey(publicKey)
          this.privateKey = privateKey
        }

        getKeyScheme() {
          return 'ED25519'
        }

        getPublicKey() {
          return this.publicKey
        }

        async sign(bytes) {
          const sigHex = await ed25519_sign(this.privateKey, bytes)
          return Buffer.from(sigHex, 'hex')
        }
      }

      return {
        SuiGrpcClient: grpc.SuiGrpcClient,
        Transaction: transactions.Transaction,
        normalizeStructTag: utils.normalizeStructTag,
        MPCSigner,
      }
    }).catch(err => {
      // Do not cache a failed load so a retry in the same process can succeed.
      sdkPromise = null
      throw err
    })
  }
  return sdkPromise
}

/**
 * Validate a Sui address: must be 0x-prefixed, exactly 64 hex chars (32 bytes).
 * Rejects short addresses to prevent the SDK from silently zero-padding.
 */
function validateSuiAddress(address) {
  if (typeof address !== 'string' || !address.startsWith('0x')) {
    throw new Error(`Invalid Sui address: must start with 0x. Got: ${address}`)
  }
  const hex = address.slice(2)
  if (hex.length !== SUI_ADDRESS_LENGTH * 2) {
    throw new Error(
      `Invalid Sui address: expected ${SUI_ADDRESS_LENGTH * 2} hex chars after 0x, got ${hex.length}. Address: ${address}`
    )
  }
  if (!/^[0-9a-fA-F]+$/.test(hex)) {
    throw new Error(`Invalid Sui address: contains non-hex characters. Address: ${address}`)
  }
}

const getClient = (SuiGrpcClient, network, rpc) => {
  const baseUrl = validateCustomRpcUrl(rpc) || DEFAULT_GRPC_URLS[network]
  if (!baseUrl) {
    throw new Error(`Unsupported Sui network: ${network}`)
  }
  return new SuiGrpcClient({ network, baseUrl })
}

/**
 * Execute a signed transaction and return its digest, failing loudly if the
 * chain reports an execution error instead of printing a receipt for a
 * transaction that did not do what the user asked.
 */
const executeAndVerify = async (client, tx, signer) => {
  const result = await client.signAndExecuteTransaction({
    transaction: tx,
    signer,
  })
  // v2 returns a discriminated union: { $kind: 'Transaction' } on success,
  // { $kind: 'FailedTransaction' } when the chain executed it but it aborted.
  if (result.$kind === 'FailedTransaction') {
    const failed = result.FailedTransaction
    const reason =
      failed.status?.error?.message || JSON.stringify(failed.status?.error)
    throw new Error(
      `Transaction ${sanitize(failed.digest)} failed on-chain: ${sanitize(reason, 500)}`
    )
  }
  if (result.$kind !== 'Transaction' || !result.Transaction?.digest) {
    throw new Error(
      `Unexpected execution result from node: ${sanitize(JSON.stringify(result), 300)}`
    )
  }
  return result.Transaction.digest
}

/**
 * Convert a user supplied decimal amount to base units, rejecting values that
 * are not positive or that would silently be rounded (e.g. too many decimals).
 */
const toBaseUnits = (amount, decimals) => {
  const shifted = new BigNumber(amount).shiftedBy(decimals)
  if (!shifted.isFinite() || shifted.isLessThanOrEqualTo(0)) {
    throw new Error(`Invalid amount: ${amount}. It must be greater than 0.`)
  }
  if (!shifted.isInteger()) {
    throw new Error(
      `Invalid amount: ${amount} has more than ${decimals} decimal places.`
    )
  }
  return BigInt(shifted.toFixed(0))
}

const formatUnits = (value, decimals) =>
  new BigNumber(value.toString()).shiftedBy(-decimals).toFixed()

/**
 * Balance of one coin type: `coinBalance` is held in Coin objects,
 * `addressBalance` in the SIP-58 address balance, `total` is the sum.
 *
 * A node that predates SIP-58 returns neither field and the SDK fills in "0",
 * so "missing" cannot be told apart from "zero". When the two parts do not add
 * up to the total the split is reported as unknown (`splitKnown: false`).
 */
const normalizeFunds = balance => {
  const total = BigInt(balance.balance)
  const coinBalance = BigInt(balance.coinBalance)
  const addressBalance = BigInt(balance.addressBalance)
  return {
    total,
    coinBalance,
    addressBalance,
    splitKnown: coinBalance + addressBalance === total,
  }
}

const getFunds = async (client, owner, coinType) => {
  const { balance } = await client.getBalance({ owner, coinType })
  return normalizeFunds(balance)
}

const describeFunds = (funds, symbol, decimals) =>
  funds.splitKnown
    ? `${formatUnits(funds.total, decimals)} ${symbol} ` +
      `(coin objects ${formatUnits(funds.coinBalance, decimals)} + ` +
      `address balance ${formatUnits(funds.addressBalance, decimals)})`
    : `${formatUnits(funds.total, decimals)} ${symbol} ` +
      '(the node did not report the coin objects / address balance split)'

/** Pick Coin objects, largest first, until their sum covers `amount`. */
const selectCoins = (coins, amount, alreadyCovered = 0n) => {
  const picked = []
  let sum = alreadyCovered
  for (const coin of coins) {
    if (sum >= amount) break
    picked.push(coin)
    sum += BigInt(coin.balance)
  }
  if (sum < amount) {
    throw new Error('Insufficient balance')
  }
  return picked
}

/**
 * Decide how a token transfer is funded.
 *   T3  address balance is empty: merge/split Coin objects (original behavior)
 *   T1  address balance alone covers the amount: redeem it, no Coin touched
 *   T2  address balance is redeemed in full and topped up with Coin objects
 * `coins` must be sorted by balance, largest first.
 */
const planTokenFunding = ({ amount, addressBalance, coins }) => {
  if (addressBalance >= amount && addressBalance > 0n) {
    return { kind: 'T1', withdraw: amount, coins: [], remainder: 0n }
  }
  const withdraw = addressBalance
  const picked = selectCoins(coins, amount, withdraw)
  const remainder =
    picked.reduce((sum, coin) => sum + BigInt(coin.balance), withdraw) - amount
  return {
    kind: withdraw === 0n ? 'T3' : 'T2',
    withdraw,
    coins: picked,
    remainder,
  }
}

const coinInput = (tx, coin) =>
  tx.objectRef({
    objectId: coin.objectId,
    version: coin.version,
    digest: coin.digest,
  })

/**
 * Add the commands that deliver `amount` of `ftoken` to `receiver`.
 * Gas is left to the node, which pays it from SUI Coin objects and/or the
 * SUI address balance.
 */
const buildTokenTransfer = (tx, { plan, amount, receiver, ftoken }) => {
  const withdrawAsCoin = () => {
    const [redeemed] = tx.moveCall({
      target: '0x2::coin::redeem_funds',
      typeArguments: [ftoken],
      arguments: [tx.withdrawal({ amount: plan.withdraw, type: ftoken })],
    })
    return redeemed
  }

  if (plan.kind === 'T1') {
    tx.transferObjects([withdrawAsCoin()], receiver)
    return
  }

  // T2 / T3: work on a primary Coin object.
  const [first, ...rest] = plan.coins
  const primary = coinInput(tx, first)
  const sources = rest.map(coin => coinInput(tx, coin))
  if (plan.kind === 'T2') {
    sources.push(withdrawAsCoin())
  }
  for (let i = 0; i < sources.length; i += MAX_MERGE_SOURCES) {
    tx.mergeCoins(primary, sources.slice(i, i + MAX_MERGE_SOURCES))
  }
  const [coin] = tx.splitCoins(primary, [tx.pure.u64(amount)])
  tx.transferObjects([coin], receiver)
  if (plan.remainder === 0n) {
    // Nothing is left in the primary Coin: destroy it instead of leaving a
    // zero-value object (and its storage deposit) in the wallet.
    tx.moveCall({
      target: '0x2::coin::destroy_zero',
      typeArguments: [ftoken],
      arguments: [primary],
    })
  }
}

/** Pull the gas budget (MIST) out of a node error such as "... required budget 2988000". */
const parseGasBudget = message => {
  const m = /required\s+budget\D{0,3}(\d+)/i.exec(message || '')
  return m ? BigInt(m[1]) : null
}

/**
 * Add the balance split to gas related errors. When the node reports the gas
 * budget it requires, also say how much can be sent at most.
 */
const withGasHint = (err, funds) => {
  if (!/gas|insufficient/i.test(err?.message || '')) return err
  const budget = parseGasBudget(err.message)
  let hint =
    '| Not enough SUI to cover the amount plus gas. ' +
    `Balance: ${describeFunds(funds, 'SUI', SUI_DECIMALS)}.`
  if (budget !== null) {
    const max = funds.total > budget ? funds.total - budget : 0n
    hint +=
      ` The node requires a gas budget of ${formatUnits(budget, SUI_DECIMALS)} SUI, ${
      max > 0n
        ? `i.e. send at most ${formatUnits(max, SUI_DECIMALS)} SUI.`
        : 'which leaves nothing to send from the balance.'}`
  }
  return new Error(`${sanitize(err.message, 500)} ${hint}`)
}

const isNativeCoinType = (coinType, normalizeStructTag) => {
  try {
    return normalizeStructTag(coinType) === normalizeStructTag(SUI_COIN_TYPE)
  } catch (e) {
    return false // not a valid type tag, let the normal path report it
  }
}

/**
 * Decide how a native SUI transfer is funded when the address balance can
 * pay the gas budget `gasBudget` (the node pays gas from the address balance
 * only while `addressBalance - withdrawn >= gasBudget`).
 *   N1  address balance covers amount + gas: redeem `amount`, no Coin touched
 *   N2  address balance covers gas only: redeem `addressBalance - gasBudget`
 *       (always > 0) and top up with Coin objects; what is left stays in Coin.
 *       The redeemed Coin<SUI> is merged into every picked Coin, so the chain
 *       itself rejects a picked Coin that is not SUI.
 * An address balance that only just pays gas (nothing left to redeem) is
 * refused: the caller then uses the gas coin path.
 * `coins` must be sorted by balance, largest first.
 */
const planSuiFunding = ({ amount, addressBalance, coins, gasBudget }) => {
  if (addressBalance <= gasBudget) {
    throw new Error('Address balance cannot pay the gas budget')
  }
  if (addressBalance - gasBudget >= amount) {
    return { kind: 'N1', withdraw: amount, coins: [], remainder: 0n }
  }
  const withdraw = addressBalance - gasBudget
  const coinSum = coins.reduce((sum, coin) => sum + BigInt(coin.balance), 0n)
  if (withdraw + coinSum < amount) {
    const total = addressBalance + coinSum
    const max = total > gasBudget ? total - gasBudget : 0n
    throw new Error(
      `Insufficient SUI: need ${formatUnits(amount, SUI_DECIMALS)} + gas ` +
        `(budget ${formatUnits(gasBudget, SUI_DECIMALS)}), have ` +
        `${formatUnits(total, SUI_DECIMALS)} (coin objects ${formatUnits(coinSum, SUI_DECIMALS)} + ` +
        `address balance ${formatUnits(addressBalance, SUI_DECIMALS)}). ${
          max > 0n
            ? `Send at most ${formatUnits(max, SUI_DECIMALS)} SUI.`
            : 'Nothing can be sent after gas.'}`
    )
  }
  const picked = selectCoins(coins, amount, withdraw)
  const remainder =
    picked.reduce((sum, coin) => sum + BigInt(coin.balance), withdraw) - amount
  return { kind: 'N2', withdraw, coins: picked, remainder }
}

/** Add the commands of a planned N1 / N2 SUI transfer. Never uses `tx.gas`. */
const buildSuiTransfer = (tx, { plan, amount, receiver }) => {
  if (plan.withdraw <= 0n) {
    throw new Error('A SUI transfer from the address balance must redeem from it')
  }
  buildTokenTransfer(tx, {
    plan: { ...plan, kind: plan.kind === 'N1' ? 'T1' : 'T2' },
    amount,
    receiver,
    ftoken: SUI_COIN_TYPE,
  })
}

// Upper bounds for the gas of an address balance funded SUI transfer, applied
// before signing so that a hostile node (`-r`) cannot make the transfer burn
// the address balance as fees. The fee charged never exceeds the budget, so
// MAX_SUI_GAS_BUDGET (0.1 SUI) bounds the loss: a plain transfer needs about
// 0.003 SUI and even hundreds of merged Coin objects stay far below it.
// MAX_SUI_GAS_PRICE is 100x today's reference gas price (1000 MIST); the
// protocol's own cap (50 SUI per unit) is far too loose to help.
const MAX_SUI_GAS_PRICE = 100000n
const MAX_SUI_GAS_BUDGET = 100000000n

const isSuiTypeTag = type => /^0x0*2::sui::SUI$/.test(String(type))
const isSuiCoinType = type =>
  /^0x0*2::coin::Coin<0x0*2::sui::SUI>$/.test(String(type))
const isFrameworkCall = (command, fn) =>
  command?.$kind === 'MoveCall' &&
  /^0x0*2$/.test(String(command.MoveCall.package)) &&
  command.MoveCall.module === 'coin' &&
  command.MoveCall.function === fn &&
  command.MoveCall.typeArguments.length === 1 &&
  isSuiTypeTag(command.MoveCall.typeArguments[0])

/** A short key for a PTB argument: an owned object input by id, or a result. */
const argKey = (data, arg) => {
  if (arg?.$kind === 'Input') {
    const input = data.inputs[arg.Input]
    if (input?.Object?.ImmOrOwnedObject) {
      return `object:${input.Object.ImmOrOwnedObject.objectId}`
    }
    return `input:${arg.Input}`
  }
  if (arg?.$kind === 'NestedResult') return `result:${arg.NestedResult.join(',')}`
  return `other:${arg?.$kind}`
}

const pureU64 = (data, arg) => {
  const input = arg?.$kind === 'Input' ? data.inputs[arg.Input] : null
  if (!input?.Pure) return null
  const bytes = Buffer.from(input.Pure.bytes, 'base64')
  return bytes.length === 8 ? bytes.readBigUInt64LE(0) : null
}

const pureAddress = (data, arg) => {
  const input = arg?.$kind === 'Input' ? data.inputs[arg.Input] : null
  if (!input?.Pure) return null
  const bytes = Buffer.from(input.Pure.bytes, 'base64')
  return bytes.length === 32 ? `0x${bytes.toString('hex')}` : null
}

/**
 * Re-check a resolved N1 / N2 transaction before it is signed.
 * - gas: paid from the sender's address balance only (no payment objects, no
 *   gas coin), budget <= `maxBudget` and <= MAX_SUI_GAS_BUDGET, price <=
 *   `maxPrice` and <= MAX_SUI_GAS_PRICE;
 * - funds: the only address balance withdrawal is the planned SUI one, from
 *   the sender; the only object inputs are the planned Coin objects;
 * - commands, exactly and nothing else:
 *     N1  redeem_funds<SUI>(withdrawal) ; TransferObjects([redeemed], receiver)
 *     N2  [redeem_funds<SUI>(withdrawal)] ; MergeCoins(primary, planned sources)*
 *         ; SplitCoins(primary, [amount]) ; TransferObjects([split result], receiver)
 *         ; [destroy_zero<SUI>(primary) when nothing is left]
 */
const verifySuiTransfer = (
  data,
  { plan, amount, receiver, owner, maxBudget, maxPrice }
) => {
  const fail = why => {
    throw new Error(`Refusing to sign the SUI transfer: ${why}`)
  }
  const { gasData } = data
  if (!Array.isArray(gasData.payment) || gasData.payment.length !== 0) {
    fail('the node chose Coin objects to pay gas')
  }
  if (JSON.stringify(data.commands).includes('GasCoin')) {
    fail('the transaction uses the gas coin')
  }
  if (owner !== undefined) {
    if (data.sender !== owner || (gasData.owner != null && gasData.owner !== owner)) {
      fail('unexpected sender or gas owner')
    }
  }
  const budget = BigInt(gasData.budget ?? 0)
  const price = BigInt(gasData.price ?? 0)
  if (budget <= 0n || budget > MAX_SUI_GAS_BUDGET || (maxBudget !== undefined && budget > maxBudget)) {
    fail(`unexpected gas budget ${budget} MIST`)
  }
  if (price <= 0n || price > MAX_SUI_GAS_PRICE || (maxPrice !== undefined && price > maxPrice)) {
    fail(`unexpected gas price ${price} MIST`)
  }

  // Inputs: the planned withdrawal and the planned Coin objects only.
  const withdrawals = data.inputs.filter(i => i.$kind === 'FundsWithdrawal')
  const withdrawn = withdrawals.map(i =>
    BigInt(i.FundsWithdrawal.reservation.MaxAmountU64)
  )
  const expected = plan.withdraw > 0n ? [plan.withdraw] : []
  if (withdrawn.join() !== expected.join()) {
    fail(`unexpected address balance withdrawal ${withdrawn.join() || 0}`)
  }
  if (
    withdrawals.some(
      i =>
        !isSuiTypeTag(i.FundsWithdrawal.typeArg?.Balance) ||
        i.FundsWithdrawal.withdrawFrom?.$kind !== 'Sender'
    )
  ) {
    fail('the withdrawal is not SUI from the sender')
  }
  const plannedIds = plan.coins.map(coin => coin.objectId)
  const objectIds = data.inputs
    .filter(i => i.$kind === 'Object')
    .map(i => i.Object.ImmOrOwnedObject?.objectId)
  if ([...objectIds].sort().join() !== [...plannedIds].sort().join()) {
    fail('unexpected object inputs')
  }

  const cmds = data.commands
  let i = 0
  const isRedeem = command =>
    isFrameworkCall(command, 'redeem_funds') &&
    command.MoveCall.arguments.length === 1 &&
    command.MoveCall.arguments[0].$kind === 'Input' &&
    data.inputs[command.MoveCall.arguments[0].Input]?.$kind === 'FundsWithdrawal'
  const checkTransfer = (command, objectKey) => {
    if (
      command?.$kind !== 'TransferObjects' ||
      command.TransferObjects.objects.length !== 1 ||
      argKey(data, command.TransferObjects.objects[0]) !== objectKey ||
      pureAddress(data, command.TransferObjects.address) !== receiver.toLowerCase()
    ) {
      fail('unexpected transfer (object or receiver)')
    }
  }

  if (plan.kind === 'N1') {
    if (plan.withdraw !== amount || cmds.length !== 2 || !isRedeem(cmds[0])) {
      fail('unexpected N1 commands')
    }
    checkTransfer(cmds[1], 'result:0,0')
    return
  }

  // The redeemed Coin<SUI> is merged into the primary Coin, which makes the
  // chain reject any planned Coin that is not SUI; without it nothing would.
  if (plan.withdraw <= 0n || !isRedeem(cmds[0])) {
    fail('unexpected N2 commands: an address balance redeem is required')
  }
  if (plan.coins.length === 0 || plan.coins.some(coin => !isSuiCoinType(coin.type))) {
    fail('a planned Coin object is not a Coin<SUI>')
  }
  const expectedSources = plannedIds.slice(1).map(id => `object:${id}`)
  expectedSources.push('result:0,0')
  i = 1
  const primary = `object:${plannedIds[0]}`
  const sources = []
  while (cmds[i]?.$kind === 'MergeCoins') {
    if (argKey(data, cmds[i].MergeCoins.destination) !== primary) {
      fail('unexpected merge destination')
    }
    sources.push(...cmds[i].MergeCoins.sources.map(arg => argKey(data, arg)))
    i += 1
  }
  if (sources.join() !== expectedSources.join()) fail('unexpected merge sources')
  const split = cmds[i]
  if (
    split?.$kind !== 'SplitCoins' ||
    argKey(data, split.SplitCoins.coin) !== primary ||
    split.SplitCoins.amounts.length !== 1 ||
    pureU64(data, split.SplitCoins.amounts[0]) !== amount
  ) {
    fail('the split amount does not match')
  }
  checkTransfer(cmds[i + 1], `result:${i},0`)
  i += 2
  if (plan.remainder === 0n) {
    const destroy = cmds[i]
    if (
      !isFrameworkCall(destroy, 'destroy_zero') ||
      destroy.MoveCall.arguments.length !== 1 ||
      argKey(data, destroy.MoveCall.arguments[0]) !== primary
    ) {
      fail('destroy_zero expected for the emptied Coin')
    }
    i += 1
  }
  if (i !== cmds.length) fail('unexpected extra commands')
}

/**
 * Ask the node for the gas budget of an address balance funded SUI transfer
 * by resolving a 1 MIST redeem + transfer (never signed). The budget does not
 * depend on the amounts. Returns `{ budget, price }`, or null when the address
 * balance cannot pay it. A budget or price above the hard caps is refused.
 */
const probeAddressBalanceGas = async (client, Transaction, sender, receiver) => {
  const probe = new Transaction()
  probe.setSender(sender)
  buildSuiTransfer(probe, {
    plan: { kind: 'N1', withdraw: 1n, coins: [], remainder: 0n },
    amount: 1n,
    receiver,
  })
  try {
    await probe.build({ client })
  } catch (err) {
    if (/gas|insufficient/i.test(err?.message || '')) return null
    throw err
  }
  const { gasData } = probe.getData()
  const budget = BigInt(gasData.budget || 0)
  const price = BigInt(gasData.price || 0)
  if (gasData.payment?.length !== 0 || budget <= 0n) return null
  if (budget > MAX_SUI_GAS_BUDGET || price <= 0n || price > MAX_SUI_GAS_PRICE) {
    throw new Error(
      `The node asks for an implausible gas budget (${budget} MIST) or price ` +
        `(${price} MIST); nothing was sent. Check the RPC node.`
    )
  }
  return { budget, price }
}

const MAX_GAS_ATTEMPTS = 3

// Each gas payment object adds its loading cost to the budget (about
// 0.0006 SUI at today's price, 256 objects at most), so the gas coin path
// allows that on top of MAX_SUI_GAS_BUDGET: a wallet of many small Coin
// objects must still be able to send.
const GAS_COIN_LOADING_ALLOWANCE = 600000n

/** Refuse to sign a gas coin transfer whose budget a node inflated. */
const checkGasCoinBudget = gasData => {
  const budget = BigInt(gasData.budget ?? 0)
  const objects = BigInt(gasData.payment?.length ?? 0)
  const max = MAX_SUI_GAS_BUDGET + objects * GAS_COIN_LOADING_ALLOWANCE
  if (budget > max) {
    throw new Error(
      'Refusing to sign the SUI transfer: the node asks for an implausible gas budget ' +
        `(${budget} MIST, at most ${max} expected for ${objects} gas object(s)); nothing was sent.`
    )
  }
}

const transfer = async config => {
  const { amount, receiver, network, privateKey, rpc } = config
  validateSuiAddress(receiver)
  const bigIntAmount = toBaseUnits(amount, SUI_DECIMALS)
  const { SuiGrpcClient, Transaction, MPCSigner } = await loadSdk()
  // `config.client` lets the unit tests inject a fake node client.
  const client = config.client || getClient(SuiGrpcClient, network, rpc)
  const signer = new MPCSigner(privateKey)
  const owner = signer.toSuiAddress()
  const funds = await getFunds(client, owner, SUI_COIN_TYPE)
  console.log(`Balance: ${describeFunds(funds, 'SUI', SUI_DECIMALS)}`)
  if (funds.total < bigIntAmount) {
    throw new Error(
      `Insufficient SUI: need ${amount}, have ${describeFunds(funds, 'SUI', SUI_DECIMALS)}`
    )
  }
  const report = digest =>
    logReceipt('SUI', `https://suiscan.xyz/${network}/tx/${digest}`)

  // Gas coin path: the node pays gas from every SUI Coin object (and the
  // address balance, via a reservation) and merges them into the address
  // balance (or, with no address balance, into one Coin).
  const viaGasCoin = async () => {
    const tx = new Transaction()
    const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(bigIntAmount)])
    tx.transferObjects([coin], receiver)
    // Build here, exactly as signAndExecuteTransaction would, so that the gas
    // budget can be checked before signing.
    tx.setSenderIfNotSet(owner)
    let bytes
    try {
      bytes = await tx.build({ client })
    } catch (err) {
      throw withGasHint(err, funds)
    }
    checkGasCoinBudget(tx.getData().gasData)
    let digest
    try {
      digest = await executeAndVerify(client, bytes, signer)
    } catch (err) {
      throw withGasHint(err, funds)
    }
    report(digest)
  }
  if (!funds.splitKnown || funds.addressBalance === 0n) {
    return viaGasCoin()
  }

  const coins = await getTargetCoinObjects(client, SUI_COIN_TYPE, owner)
  const coinSum = coins.reduce((sum, coin) => sum + BigInt(coin.balance), 0n)
  if (coinSum !== funds.coinBalance) {
    // The Coin list and the balance disagree (e.g. a transfer landed between
    // the two reads): do not plan with them, use the gas coin path.
    console.log(
      `Coin objects of SUI do not add up to the coin balance (${coinSum} vs ${funds.coinBalance}); ` +
        'paying gas with the gas coin.'
    )
    return viaGasCoin()
  }
  if (coins.some(coin => !isSuiCoinType(coin.type))) {
    throw new Error(
      'The node listed a Coin object that is not a Coin<SUI>; nothing was sent. Check the RPC node.'
    )
  }
  const probed = await probeAddressBalanceGas(client, Transaction, owner, receiver)
  if (probed === null) {
    console.log(
      'The address balance cannot pay the gas budget; paying gas with the gas coin ' +
        '(Coin objects and address balance are merged into the address balance).'
    )
    return viaGasCoin()
  }
  let gasBudget = probed.budget
  // The price may at most double should the epoch change between the probe
  // and the transfer; MAX_SUI_GAS_PRICE caps it in any case.
  const maxPrice = probed.price * 2n

  for (let attempt = 1; attempt <= MAX_GAS_ATTEMPTS; attempt += 1) {
    if (gasBudget >= funds.addressBalance) {
      console.log(
        'The address balance cannot pay the gas budget; paying gas with the gas coin.'
      )
      return viaGasCoin()
    }
    const plan = planSuiFunding({
      amount: bigIntAmount,
      addressBalance: funds.addressBalance,
      coins,
      gasBudget,
    })
    const tx = new Transaction()
    tx.setSender(owner)
    buildSuiTransfer(tx, { plan, amount: bigIntAmount, receiver })
    let bytes
    let retryBudget = null
    try {
      // eslint-disable-next-line no-await-in-loop
      bytes = await tx.build({ client })
    } catch (err) {
      retryBudget = parseGasBudget(err?.message)
      if (retryBudget === null || retryBudget <= gasBudget) {
        throw withGasHint(err, funds)
      }
    }
    if (bytes) {
      const data = tx.getData()
      if (data.gasData.payment?.length) {
        // The node wanted more gas than the address balance keeps back and
        // picked Coin objects instead. Its budget (plus loading cost) is an
        // upper bound for the real one: retry with it.
        retryBudget = BigInt(data.gasData.budget)
        if (retryBudget <= gasBudget) retryBudget = gasBudget + 1000000n
      } else {
        verifySuiTransfer(data, {
          plan,
          amount: bigIntAmount,
          receiver,
          owner,
          maxBudget: gasBudget,
          maxPrice,
        })
        console.log(
          `Sending ${formatUnits(bigIntAmount, SUI_DECIMALS)} SUI (${plan.kind}): ` +
            `${formatUnits(plan.withdraw, SUI_DECIMALS)} from the address balance${
            plan.coins.length
              ? ` + ${plan.coins.length} Coin object(s), ` +
                `${formatUnits(plan.remainder, SUI_DECIMALS)} SUI stays in the Coin`
              : ', no Coin object touched'
            }; gas paid from the address balance, budget ${formatUnits(
              BigInt(data.gasData.budget),
              SUI_DECIMALS
            )} SUI`
        )
        let digest
        try {
          // Sign exactly the bytes the node resolved and checked.
          // eslint-disable-next-line no-await-in-loop
          digest = await executeAndVerify(client, bytes, signer)
        } catch (err) {
          throw withGasHint(err, funds)
        }
        return report(digest)
      }
    }
    if (retryBudget > MAX_SUI_GAS_BUDGET) {
      throw new Error(
        `The node asks for an implausible gas budget (${retryBudget} MIST); ` +
          'nothing was sent. Check the RPC node.'
      )
    }
    gasBudget = retryBudget
  }
  throw new Error(
    'Could not build a SUI transfer whose gas the address balance pays ' +
      `after ${MAX_GAS_ATTEMPTS} attempts; nothing was sent.`
  )
}

const ftTransfer = async config => {
  const { amount, receiver, network, privateKey, ftoken, rpc } = config
  validateSuiAddress(receiver)

  const { SuiGrpcClient, Transaction, MPCSigner, normalizeStructTag } =
    await loadSdk()
  // `-t 0x2::sui::SUI` (in any spelling) is the native coin. The Coin based
  // token path would pick SUI Coin objects as inputs while the node also needs
  // SUI for gas, so hand it to the native path, which is built for that.
  if (isNativeCoinType(ftoken, normalizeStructTag)) {
    console.log('Token is the native SUI coin, sending it as a SUI transfer.')
    return transfer(config)
  }
  const client = config.client || getClient(SuiGrpcClient, network, rpc)
  const signer = new MPCSigner(privateKey)
  const owner = signer.toSuiAddress()
  const [coinMetadata, objects, reported] = await Promise.all([
    getCoinMetadata(client, ftoken),
    getTargetCoinObjects(client, ftoken, owner),
    getFunds(client, owner, ftoken),
  ])
  const symbol = sanitize(coinMetadata.symbol, 32) || 'token'
  const { decimals } = coinMetadata
  if (!Number.isInteger(decimals) || decimals < 0 || decimals > 38) {
    throw new Error(`Invalid token decimals reported by the node: ${sanitize(decimals)}`)
  }
  const coinSum = objects.reduce((sum, coin) => sum + BigInt(coin.balance), 0n)
  // Without a reported split fall back to the Coin objects, which is the
  // behavior before address balances existed.
  const funds = reported.splitKnown
    ? reported
    : {
        total: coinSum,
        coinBalance: coinSum,
        addressBalance: 0n,
        splitKnown: false,
      }
  console.log(`Balance: ${describeFunds(funds, symbol, decimals)}`)
  const bigIntAmount = toBaseUnits(amount, decimals)
  if (funds.total < bigIntAmount) {
    throw new Error(
      `Insufficient ${symbol}: need ${amount}, have ${describeFunds(funds, symbol, decimals)}`
    )
  }
  if (coinSum !== funds.coinBalance) {
    throw new Error(
      `Coin objects of ${symbol} do not add up to the coin balance ` +
        `(${coinSum} vs ${funds.coinBalance}); the node data may be stale, please retry.`
    )
  }

  const plan = planTokenFunding({
    amount: bigIntAmount,
    addressBalance: funds.addressBalance,
    coins: objects,
  })
  console.log(
    `Sending ${sanitize(amount)} ${symbol} = ${bigIntAmount} base units ` +
      `(decimals = ${decimals}, coinType = ${sanitize(ftoken, 200)})`
  )
  const tx = new Transaction()
  buildTokenTransfer(tx, {
    plan,
    amount: bigIntAmount,
    receiver,
    ftoken,
  })
  const digest = await executeAndVerify(client, tx, signer)
  const explorer = `https://suiscan.xyz/${network}/tx/${digest}`
  logReceipt('SUI', explorer)
}

const handleException = err => sanitize(err?.message, 1000)

/**
 * Collect every coin object of `ftoken` owned by `owner`, following the
 * gRPC cursor so a wallet with many small coins is not truncated to one page.
 */
const getTargetCoinObjects = async (client, ftoken, owner) => {
  const objects = []
  let cursor = null
  do {
    // eslint-disable-next-line no-await-in-loop
    const res = await client.listCoins({
      owner,
      coinType: ftoken,
      cursor,
    })
    objects.push(...res.objects)
    cursor = res.hasNextPage ? res.cursor : null
  } while (cursor)

  // Largest balance first so the fewest coin objects need merging.
  return objects.sort((a, b) => {
    const diff = BigInt(b.balance) - BigInt(a.balance)
    if (diff === 0n) return 0
    return diff > 0n ? 1 : -1
  })
}

const getCoinMetadata = async (client, ftoken) => {
  const { coinMetadata } = await client.getCoinMetadata({
    coinType: ftoken,
  })
  if (!coinMetadata) {
    throw new Error(
      `Failed to get coin metadata for ${ftoken}. The CoinMetadata object may not be shared or frozen.`
    )
  }
  return coinMetadata
}

module.exports = {
  transfer,
  ftTransfer,
  handleException,
  // exported for unit tests
  toBaseUnits,
  sanitize,
  normalizeFunds,
  planTokenFunding,
  buildTokenTransfer,
  planSuiFunding,
  buildSuiTransfer,
  verifySuiTransfer,
  selectCoins,
  withGasHint,
  parseGasBudget,
  loadSdk,
}
