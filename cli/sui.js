/* eslint-disable no-console */
/* eslint-disable camelcase */

const {
  ed25519_sign,
  ed25519_get_pubkey_hex,
} = require('@safeheron/master-key-derive')
const BigNumber = require('bignumber.js')

const { logReceipt, isMaxAmount } = require('./utils')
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
    // Format characters (Cf: zero width, bidi marks and overrides, U+061C,
    // interlinear annotation, BOM ...) and default ignorable code points
    // (U+180E, variation selectors, fillers ...), by Unicode property rather
    // than a hand kept list. A blacklist rather than a whitelist on purpose:
    // symbols and node messages may hold CJK or other scripts. Cost: U+200D
    // (ZWJ) and variation selectors go too, so a combined emoji shows as
    // separate ones; display only. U+2028 / U+2029 (line / paragraph separator)
    // are neither property, so they stay listed.
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}\u2028\u2029]/gu, '')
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

// The last word before signing. Without -y (config.confirm set by the CLI)
// the user is asked once, with where the transfer goes and what it costs;
// with -y the same lines are printed instead.
const confirmOrPrint = async (config, { owner, lines }) => {
  const all = [
    `Network: ${config.network}${config.rpc ? ` (RPC ${sanitize(config.rpc, 200)})` : ''}`,
    `From:    ${owner}`,
    `To:      ${config.receiver}`,
    ...lines,
  ]
  const asking = !config.yes && typeof config.confirm === 'function'
  if (!asking) {
    all.forEach(line => console.log(line))
    return
  }
  if (!(await config.confirm(all.join('\n')))) {
    throw new Error('Cancelled, nothing was sent.')
  }
}

const gasLine = gasData =>
  `Gas: budget ${formatUnits(BigInt(gasData.budget), SUI_DECIMALS)} SUI ` +
  `at ${BigInt(gasData.price)} MIST per unit (the fee charged is at most the budget)`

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
  // The digest ends up in a link that is printed: only a Base58 digest of the
  // right length may pass, whatever the node sent.
  const { digest } = result.Transaction
  if (typeof digest !== 'string' || !/^[1-9A-HJ-NP-Za-km-z]{43,44}$/.test(digest)) {
    throw new Error(
      `The node returned a malformed transaction digest (${sanitize(digest, 80)}); ` +
        'the transaction may or may not have been executed, check the explorer for the sender address before retrying.'
    )
  }
  return digest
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
  if (plan.kind === 'T3') {
    // Nothing else makes the chain look at the Coin type: split / merge /
    // transfer are generic. value<T> only accepts a Coin<T>, so a Coin the
    // node mislabeled as this token aborts the transaction (only gas is lost).
    tx.moveCall({
      target: '0x2::coin::value',
      typeArguments: [ftoken],
      arguments: [primary],
    })
  }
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
 * The most SUI that can be sent when `gasBudget` is reserved for gas:
 * address balance + every Coin object - gas budget (0 when nothing is left).
 */
const maxSuiAmount = ({ addressBalance, coins, gasBudget }) => {
  const coinSum = coins.reduce((sum, coin) => sum + BigInt(coin.balance), 0n)
  const total = addressBalance + coinSum
  return total > gasBudget ? total - gasBudget : 0n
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
    const max = maxSuiAmount({ addressBalance, coins, gasBudget })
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

// Upper bounds for the gas of a transfer, applied before signing so that a
// hostile node (`-r`) cannot make the transfer burn the wallet's SUI as fees.
// The fee charged never exceeds the budget, so MAX_SUI_GAS_BUDGET (0.1 SUI)
// bounds the loss: a plain transfer needs about 0.003 SUI and even hundreds of
// merged Coin objects stay far below it.
// MAX_SUI_GAS_PRICE is 10x today's reference gas price (1000 MIST); the
// protocol's own cap (50 SUI per unit) is far too loose to help. It is the
// real defence: the reference price below is only what the same node says,
// so a hostile node can fake it, but it cannot talk its way past this local
// constant. The ceiling is meant to leave room for the price to rise (and
// for MAX_ALLOWANCE_PRICE, 3x today's price, to stay under it) without
// letting a node multiply the fee by a large factor.
const MAX_SUI_GAS_PRICE = 10000n
const MAX_SUI_GAS_BUDGET = 100000000n
// When the node pays gas with SUI Coin objects it puts every one of them (at
// most 256, plus one address balance reservation, version 0) into the payment,
// and each Coin beyond the first adds its loading cost to the budget: 600 gas
// units, rounded up to 1000 here, times the gas price. The allowance is
// computed from the Coins actually chosen and from the price the node gave
// (never above MAX_ALLOWANCE_PRICE, 3x today's reference price: covers a
// reference price up to about 5000).
const GAS_UNITS_PER_EXTRA_COIN = 1000n
const MAX_ALLOWANCE_PRICE = 3000n // < MAX_SUI_GAS_PRICE: the allowance never outgrows the price cap
const MAX_GAS_COINS = 256
const isReservationRef = ref => String(ref?.version) === '0'
const countGasCoins = payment => payment.filter(ref => !isReservationRef(ref)).length
const maxBudgetWithPayment = (payment, price) => {
  const coins = countGasCoins(payment)
  const unit = BigInt(price) < MAX_ALLOWANCE_PRICE ? BigInt(price) : MAX_ALLOWANCE_PRICE
  return (
    MAX_SUI_GAS_BUDGET +
    BigInt(coins > 1 ? coins - 1 : 0) * GAS_UNITS_PER_EXTRA_COIN * unit
  )
}
const paymentTooLarge = payment =>
  countGasCoins(payment) > MAX_GAS_COINS || payment.length - countGasCoins(payment) > 1
// A transaction is valid for about one epoch; anything wider is not what the
// node normally returns.
const MAX_EXPIRATION_EPOCHS = 2n
// Chain identifiers (base58 of the genesis checkpoint digest), fixed here and
// never taken from the node: a ValidDuring window names the chain it is valid
// on, and a hostile node must not get a testnet transfer signed for mainnet.
// Checked against fullnode.{mainnet,testnet}.sui.io (getServiceInfo) and the
// short ids 35834a8a / 4c78adac.
const SUI_CHAIN_IDS = {
  mainnet: '4btiuiMPvEENsttpZC7CZ53DruC3MAgfznDbASZ7DR6S',
  testnet: '69WiPg3DAQiwdxfncX6wYQ2siKwAe6L9BZthQea3JNMD',
}

const isSuiTypeTag = type => /^0x0*2::sui::SUI$/.test(String(type))
const isSuiCoinType = type =>
  /^0x0*2::coin::Coin<0x0*2::sui::SUI>$/.test(String(type))
const isFrameworkCall = (command, fn, isTypeTag) =>
  command?.$kind === 'MoveCall' &&
  /^0x0*2$/.test(String(command.MoveCall.package)) &&
  command.MoveCall.module === 'coin' &&
  command.MoveCall.function === fn &&
  command.MoveCall.typeArguments.length === 1 &&
  isTypeTag(command.MoveCall.typeArguments[0])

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

/** Indexes of the inputs that some command refers to. */
const referencedInputs = commands => {
  const used = new Set()
  const walk = value => {
    if (Array.isArray(value)) {
      value.forEach(walk)
    } else if (value && typeof value === 'object') {
      if (value.$kind === 'Input' && Number.isInteger(value.Input)) used.add(value.Input)
      Object.values(value).forEach(walk)
    }
  }
  walk(commands)
  return used
}

/**
 * Gas, sender and expiration checks shared by every transfer that is signed:
 * the sender and the gas owner are the wallet itself, budget and price stay
 * under the hard caps (and under `maxBudget` / `maxPrice` when given), the
 * gas objects are few and not used as inputs, and the transaction expires
 * within a reasonable number of epochs.
 */
const checkGasAndExpiration = (data, fail, { owner, maxBudget, maxPrice, addressBalancePaysGas, network }) => {
  const { gasData } = data
  const { payment } = gasData
  if (!Array.isArray(payment)) fail('the gas payment is missing')
  if (addressBalancePaysGas && payment.length !== 0) {
    fail('the node chose Coin objects to pay gas')
  }
  if (paymentTooLarge(payment)) fail('too many gas payment objects')
  if (JSON.stringify(data.commands).includes('GasCoin')) {
    fail('the transaction uses the gas coin')
  }
  // The gas owner must be named and be the sender (a missing owner is not
  // accepted); callers pass `owner`, the wallet address, to pin the sender.
  if (
    !data.sender ||
    gasData.owner !== data.sender ||
    (owner !== undefined && data.sender !== owner)
  ) {
    fail('unexpected sender or gas owner')
  }
  const budget = BigInt(gasData.budget ?? 0)
  const price = BigInt(gasData.price ?? 0)
  const budgetCap = addressBalancePaysGas
    ? MAX_SUI_GAS_BUDGET
    : maxBudgetWithPayment(payment, price)
  if (budget <= 0n || budget > budgetCap || (maxBudget !== undefined && budget > maxBudget)) {
    fail(`unexpected gas budget ${budget} MIST`)
  }
  if (price <= 0n || price > MAX_SUI_GAS_PRICE || (maxPrice !== undefined && price > maxPrice)) {
    fail(`unexpected gas price ${price} MIST`)
  }
  const inputIds = new Set(
    data.inputs.map(i => i.Object?.ImmOrOwnedObject?.objectId).filter(Boolean)
  )
  if (payment.some(ref => !ref?.objectId || inputIds.has(ref.objectId))) {
    fail('a gas payment object is also used as an input')
  }
  checkExpiration(data, fail, { network })
}

// The transaction expires within MAX_EXPIRATION_EPOCHS epochs, on the chain
// of `network`, so a node can neither widen the window in which the signed
// bytes can be submitted nor point them at another chain. No expiration is
// fine when Coin objects pay the gas (their versions stop a replay); when the
// address balance pays it (no payment objects) the protocol needs a
// ValidDuring window, so its absence is refused here already.
const checkExpiration = (data, fail, { network } = {}) => {
  const exp = data.expiration
  const kind = exp?.$kind
  const payment = data.gasData?.payment
  const addressBalanceGas = Array.isArray(payment) && payment.length === 0
  if (exp == null || kind === 'None') {
    if (addressBalanceGas) fail('a transaction paying gas from the address balance has no ValidDuring expiration')
    return
  }
  if (kind !== 'ValidDuring' && kind !== 'Validity') fail('unexpected transaction expiration')
  const window = exp.ValidDuring || exp.Validity
  let span
  try {
    span = BigInt(window.maxEpoch) - BigInt(window.minEpoch)
  } catch (e) {
    span = -1n
  }
  if (span < 0n || span > MAX_EXPIRATION_EPOCHS) fail('unexpected transaction expiration')
  const chain = SUI_CHAIN_IDS[network]
  if (!chain || window.chain !== chain) {
    fail(`the transaction expiration names another chain than ${network}`)
  }
}

/**
 * Re-check a resolved transfer before it is signed (the bytes that are signed
 * are the ones this was run on).
 * - gas: see checkGasAndExpiration. With `addressBalancePaysGas` the node must
 *   pay from the sender's address balance (no payment objects);
 * - inputs: the planned withdrawal, the planned Coin objects and the two Pure
 *   values the commands use; every input is referenced; nothing else;
 * - commands, exactly and nothing else (Coin<X> is the coin being sent):
 *     N1 / T1  redeem_funds<X>(withdrawal) ; TransferObjects([redeemed], receiver)
 *     N2 / T2  redeem_funds<X>(withdrawal) ; MergeCoins(primary, planned sources
 *              + the redeemed Coin)* ; SplitCoins(primary, [amount]) ;
 *              TransferObjects([split result], receiver) ; [destroy_zero<X>(primary)]
 *     T3       MergeCoins(primary, planned sources)* ; SplitCoins ; TransferObjects ;
 *              [destroy_zero<X>(primary) when nothing is left]
 */
const verifyPlannedTransfer = (data, opts) => {
  const {
    plan, amount, receiver, owner, maxBudget, maxPrice,
    label, isTypeTag, isCoinType, addressBalancePaysGas, network,
  } = opts
  const fail = why => {
    throw new Error(`Refusing to sign the ${label} transfer: ${why}`)
  }
  checkGasAndExpiration(data, fail, { owner, maxBudget, maxPrice, addressBalancePaysGas, network })

  // Inputs: only the kinds the planned transfer uses, each one used.
  if (
    data.inputs.some(
      i =>
        !(
          i.$kind === 'Pure' ||
          i.$kind === 'FundsWithdrawal' ||
          (i.$kind === 'Object' && i.Object?.ImmOrOwnedObject)
        )
    )
  ) {
    fail('unexpected kind of input')
  }
  const used = referencedInputs(data.commands)
  if (data.inputs.some((_, n) => !used.has(n))) fail('an input is not used by any command')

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
        !isTypeTag(i.FundsWithdrawal.typeArg?.Balance) ||
        i.FundsWithdrawal.withdrawFrom?.$kind !== 'Sender'
    )
  ) {
    fail(`the withdrawal is not ${label === 'SUI' ? 'SUI' : 'the token'} from the sender`)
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
    isFrameworkCall(command, 'redeem_funds', isTypeTag) &&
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

  const direct = plan.kind === 'N1' || plan.kind === 'T1'
  const topUp = plan.kind === 'N2' || plan.kind === 'T2'
  if (!direct && !topUp && plan.kind !== 'T3') fail(`unknown plan ${plan.kind}`)

  if (direct) {
    if (plan.withdraw !== amount || cmds.length !== 2 || !isRedeem(cmds[0])) {
      fail(`unexpected ${plan.kind} commands`)
    }
    checkTransfer(cmds[1], 'result:0,0')
    return
  }

  // With a top up the redeemed Coin is merged into the primary Coin, which
  // makes the chain reject any planned Coin of another type; without a
  // redeem (T3) nothing on chain would, so the type is checked here too.
  if (topUp && (plan.withdraw <= 0n || !isRedeem(cmds[0]))) {
    fail(`unexpected ${plan.kind} commands: an address balance redeem is required`)
  }
  if (plan.coins.length === 0 || plan.coins.some(coin => !isCoinType(coin.type))) {
    fail(`a planned Coin object is not a Coin<${label === 'SUI' ? 'SUI' : 'token'}>`)
  }
  if (!topUp) {
    // T3: the chain-side type check on the primary Coin comes first. Locally
    // the Coin's type, version and digest are only what the node says, so this
    // protection rests on `coin::value<T>` aborting on chain for a Coin that is
    // not a Coin<T> (the loss is then only gas); it is not verified here.
    const check = cmds[0]
    if (
      !isFrameworkCall(check, 'value', isTypeTag) ||
      check.MoveCall.arguments.length !== 1 ||
      argKey(data, check.MoveCall.arguments[0]) !== `object:${plan.coins[0].objectId}`
    ) {
      fail('coin::value<T> check of the primary Coin expected')
    }
  }
  const expectedSources = plannedIds.slice(1).map(id => `object:${id}`)
  if (topUp) expectedSources.push('result:0,0')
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
      !isFrameworkCall(destroy, 'destroy_zero', isTypeTag) ||
      destroy.MoveCall.arguments.length !== 1 ||
      argKey(data, destroy.MoveCall.arguments[0]) !== primary
    ) {
      fail('destroy_zero expected for the emptied Coin')
    }
    i += 1
  }
  if (i !== cmds.length) fail('unexpected extra commands')
}

/** SUI: an N1 / N2 transfer whose gas the address balance pays. */
const verifySuiTransfer = (data, opts) =>
  verifyPlannedTransfer(data, {
    ...opts,
    label: 'SUI',
    isTypeTag: isSuiTypeTag,
    isCoinType: isSuiCoinType,
    addressBalancePaysGas: true,
  })

/**
 * A token transfer (T1 / T2 / T3). Gas is paid by the node from the address
 * balance or from SUI Coin objects, so payment objects are allowed (a few,
 * bounded, never inputs). `normalizeStructTag` comes from the SDK.
 */
const verifyTokenTransfer = (data, { ftoken, normalizeStructTag, ...opts }) => {
  const same = (a, b) => {
    try {
      return normalizeStructTag(a) === normalizeStructTag(b)
    } catch (e) {
      return false
    }
  }
  return verifyPlannedTransfer(data, {
    ...opts,
    label: 'token',
    isTypeTag: type => same(type, ftoken),
    isCoinType: type => same(type, `0x2::coin::Coin<${normalizeStructTag(ftoken)}>`),
    addressBalancePaysGas: false,
  })
}

/**
 * Ask the node for the gas budget of an address balance funded SUI transfer
 * by resolving a 1 MIST redeem + transfer (never signed). The budget does not
 * depend on the amounts. Returns `{ budget, price }`, or null when the address
 * balance cannot pay it. A budget or price above the hard caps is refused.
 */
const probeAddressBalanceGas = async (client, Transaction, sender, receiver, maxPrice = MAX_SUI_GAS_PRICE) => {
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
  if (budget > MAX_SUI_GAS_BUDGET || price <= 0n || price > maxPrice) {
    throw new Error(
      `The node asks for an implausible gas budget (${budget} MIST) or price ` +
        `(${price} MIST); nothing was sent. Check the RPC node.`
    )
  }
  return { budget, price }
}

const MAX_GAS_ATTEMPTS = 3

/**
 * The gas price a transfer may use: twice the node's reference gas price (the
 * price may double should the epoch change while the transfer is built), never
 * above MAX_SUI_GAS_PRICE. The reference price comes from the same node, so it
 * can only tighten the limit, never loosen it: when it cannot be read, or is
 * not plausible (<= 0 or above the hard cap), the hard cap alone applies.
 * Falling back rather than refusing keeps nodes that do not expose it usable;
 * the loss is bounded by the hard cap either way.
 */
const readMaxGasPrice = async client => {
  try {
    const res = await client.core.getReferenceGasPrice()
    const reference = BigInt(res.referenceGasPrice)
    if (reference > 0n && reference <= MAX_SUI_GAS_PRICE) {
      const doubled = reference * 2n
      return doubled < MAX_SUI_GAS_PRICE ? doubled : MAX_SUI_GAS_PRICE
    }
  } catch (e) {
    // fall through to the hard cap
  }
  return MAX_SUI_GAS_PRICE
}

/**
 * Refuse to sign a gas coin transfer whose budget or price a node inflated:
 * the budget may exceed MAX_SUI_GAS_BUDGET only by the (small) loading cost of
 * the gas payment objects that were actually chosen.
 */
const checkGasCoinBudget = (data, owner, maxPrice = MAX_SUI_GAS_PRICE) => {
  const { gasData } = data
  if (!data.sender || data.sender !== owner || gasData.owner !== data.sender) {
    throw new Error(
      'Refusing to sign the SUI transfer: unexpected sender or gas owner; nothing was sent.'
    )
  }
  const budget = BigInt(gasData.budget ?? 0)
  const price = BigInt(gasData.price ?? 0)
  const payment = gasData.payment ?? []
  const objects = countGasCoins(payment)
  const max = maxBudgetWithPayment(payment, price)
  if (budget <= 0n || budget > max || paymentTooLarge(payment)) {
    throw new Error(
      'Refusing to sign the SUI transfer: the node asks for an implausible gas budget ' +
        `(${budget} MIST, at most ${max} expected for ${objects} gas Coin object(s)); nothing was sent.`
    )
  }
  if (price <= 0n || price > MAX_SUI_GAS_PRICE || price > maxPrice) {
    throw new Error(
      'Refusing to sign the SUI transfer: the node asks for an implausible gas price ' +
        `(${price} MIST, at most ${maxPrice}); nothing was sent.`
    )
  }
}

/**
 * Re-check a gas coin transfer before it is signed: gas (checkGasCoinBudget),
 * the expiration (checkExpiration), then the commands and inputs, exactly and nothing else:
 *     SplitCoins(GasCoin, [amount]) ; TransferObjects([split result], receiver)
 * with two Pure inputs, the amount and the receiver, both used. verifyPlanned
 * Transfer cannot be reused: it refuses the gas coin by design.
 */
const verifyGasCoinTransfer = (data, { owner, amount, receiver, maxPrice, network }) => {
  checkGasCoinBudget(data, owner, maxPrice)
  const fail = why => {
    throw new Error(`Refusing to sign the SUI transfer: ${why}; nothing was sent.`)
  }
  checkExpiration(data, fail, { network })
  const cmds = data.commands
  if (!Array.isArray(cmds) || cmds.length !== 2) fail('unexpected commands')
  const [split, send] = cmds
  if (
    split?.$kind !== 'SplitCoins' ||
    split.SplitCoins.coin?.$kind !== 'GasCoin' ||
    split.SplitCoins.amounts.length !== 1 ||
    pureU64(data, split.SplitCoins.amounts[0]) !== amount
  ) {
    fail('the split of the gas coin does not match the amount')
  }
  if (
    send?.$kind !== 'TransferObjects' ||
    send.TransferObjects.objects.length !== 1 ||
    argKey(data, send.TransferObjects.objects[0]) !== 'result:0,0' ||
    pureAddress(data, send.TransferObjects.address) !== receiver.toLowerCase()
  ) {
    fail('unexpected transfer (object or receiver)')
  }
  if (data.inputs.length !== 2 || data.inputs.some(i => i.$kind !== 'Pure')) {
    fail('unexpected inputs')
  }
  const used = referencedInputs(cmds)
  if (data.inputs.some((_, n) => !used.has(n))) fail('an input is not used by any command')
}

const transfer = async config => {
  const { amount, receiver, network, privateKey, rpc } = config
  validateSuiAddress(receiver)
  // `max`: send everything, i.e. total balance minus the gas budget. The
  // amount is worked out below, once the node has said what gas costs.
  const isMax = isMaxAmount(amount)
  let bigIntAmount = isMax ? null : toBaseUnits(amount, SUI_DECIMALS)
  const { SuiGrpcClient, Transaction, MPCSigner } = await loadSdk()
  // `config.client` lets the unit tests inject a fake node client.
  const client = config.client || getClient(SuiGrpcClient, network, rpc)
  const signer = new MPCSigner(privateKey)
  const owner = signer.toSuiAddress()
  const funds = await getFunds(client, owner, SUI_COIN_TYPE)
  console.log(`Balance: ${describeFunds(funds, 'SUI', SUI_DECIMALS)}`)
  if (isMax ? funds.total <= 0n : funds.total < bigIntAmount) {
    throw new Error(
      `Insufficient SUI: need ${isMax ? 'more than 0 plus gas' : amount}, ` +
        `have ${describeFunds(funds, 'SUI', SUI_DECIMALS)}`
    )
  }
  if (isMax && !funds.splitKnown) {
    throw new Error(
      'The node did not report the coin objects / address balance split of SUI, ' +
        'so the whole balance cannot be determined for max; nothing was sent. ' +
        'Enter the amount instead of max.'
    )
  }
  // The gas (and, for `max`, the amount) is only known once the node has
  // built the transaction: show it, and let the caller (the CLI, without -y)
  // ask for a last confirmation before anything is signed.
  // `reserved` (max only) is what was held back for gas when the amount was
  // worked out; it can differ from the budget of the transaction that is
  // signed, in which case the screen says so: every number shown is one of the
  // signed transaction (amount, budget) or follows from it (what stays).
  const confirmSend = async (value, source, gasData, reserved = null, paidBy = '') => {
    const budget = BigInt(gasData.budget)
    const lines = []
    if (isMax) {
      const exact = reserved === null || reserved === budget
      const how = exact
        ? `${source} minus the gas budget${paidBy}`
        : `${source} minus ${formatUnits(reserved, SUI_DECIMALS)} SUI reserved for gas${paidBy}`
      lines.push(`Max: sending ${formatUnits(value, SUI_DECIMALS)} SUI = ${value} MIST (${how})`)
      lines.push(gasLine(gasData))
      if (!exact) {
        lines.push(
          `Reserved for gas: ${formatUnits(reserved, SUI_DECIMALS)} SUI held back, ` +
            `the gas budget is ${formatUnits(budget, SUI_DECIMALS)} SUI; after the fee at least ` +
            `${formatUnits(reserved - budget, SUI_DECIMALS)} SUI stays at the source address.`
        )
      }
    } else {
      lines.push(`Sending ${formatUnits(value, SUI_DECIMALS)} SUI`, gasLine(gasData))
    }
    await confirmOrPrint(config, { owner, lines })
  }
  const report = digest =>
    logReceipt('SUI', `https://suiscan.xyz/${network}/tx/${digest}`)

  // Gas coin path: the node pays gas from every SUI Coin object (and the
  // address balance, via a reservation) and merges them into the address
  // balance (or, with no address balance, into one Coin).
  const viaGasCoin = async () => {
    const maxPrice = await readMaxGasPrice(client)
    const buildWith = async value => {
      const tx = new Transaction()
      const [coin] = tx.splitCoins(tx.gas, [tx.pure.u64(value)])
      tx.transferObjects([coin], receiver)
      // Build here, exactly as signAndExecuteTransaction would, so that the
      // gas budget can be checked before signing.
      tx.setSenderIfNotSet(owner)
      let built
      try {
        built = await tx.build({ client })
      } catch (err) {
        throw withGasHint(err, funds)
      }
      const data = tx.getData()
      verifyGasCoinTransfer(data, { owner, amount: value, receiver, maxPrice, network })
      return { bytes: built, budget: BigInt(data.gasData.budget), gasData: data.gasData }
    }
    let bytes
    let gasData
    let reserved = null
    if (!isMax) {
      ({ bytes, gasData } = await buildWith(bigIntAmount))
    } else {
      // The budget does not depend on the amount, but it can depend on the
      // shape of the transaction: learn it from a 1 MIST build, reserve it,
      // build the real transfer and, when the node's budget differs (larger
      // or smaller), reserve that instead and build again. It is settled when
      // the reserve equals the budget of the transaction that is signed.
      // `spendable` counts the Coin objects only: the gas coin always holds
      // every Coin object, while how much of an address balance it holds was
      // never verified, so that part is left alone.
      const spendable = funds.coinBalance
      let { budget: reserve } = await buildWith(1n)
      let last = null
      for (let attempt = 1; attempt <= MAX_GAS_ATTEMPTS; attempt += 1) {
        bigIntAmount = spendable > reserve ? spendable - reserve : 0n
        if (bigIntAmount <= 0n) {
          throw new Error(
            `Nothing to send: the Coin balance ${formatUnits(spendable, SUI_DECIMALS)} SUI ` +
              `does not exceed the gas budget ${formatUnits(reserve, SUI_DECIMALS)} SUI.`
          )
        }
        // eslint-disable-next-line no-await-in-loop
        const built = await buildWith(bigIntAmount)
        last = { ...built, amount: bigIntAmount, reserve }
        if (built.budget === reserve) break
        reserve = built.budget
      }
      if (last.budget > last.reserve) {
        throw new Error(
          `The gas budget kept changing after ${MAX_GAS_ATTEMPTS} attempts; nothing was sent.`
        )
      }
      // Either settled, or the last build asks for less than was reserved
      // (safe: the amount plus budget fits the balance); that transaction is
      // the one signed, and the screen shows the reserve as it is.
      bytes = last.bytes
      gasData = last.gasData
      bigIntAmount = last.amount
      reserved = last.reserve
    }
    await confirmSend(
      bigIntAmount,
      'Coin objects',
      gasData,
      reserved,
      ', gas paid by the gas coin'
    )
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
  const priceCap = await readMaxGasPrice(client)
  const probed = await probeAddressBalanceGas(client, Transaction, owner, receiver, priceCap)
  if (probed === null) {
    console.log(
      'The address balance cannot pay the gas budget; paying gas with the gas coin ' +
        '(Coin objects and address balance are merged into the address balance).'
    )
    return viaGasCoin()
  }
  let gasBudget = probed.budget
  // The price may at most double should the epoch change between the probe
  // and the transfer; the reference price based cap (and so MAX_SUI_GAS_PRICE)
  // holds in any case.
  const maxPrice = probed.price * 2n < priceCap ? probed.price * 2n : priceCap

  // Signs and sends one verified transaction. `reserved` (max) is what the
  // amount held back for gas; the screen shows it next to the real budget.
  const send = async ({ plan, amount: value, bytes, data, reserved }) => {
    await confirmSend(
      value,
      'address balance + Coin objects',
      data.gasData,
      isMax ? reserved : null
    )
    console.log(
      `Sending ${formatUnits(value, SUI_DECIMALS)} SUI (${plan.kind}): ` +
        `${formatUnits(plan.withdraw, SUI_DECIMALS)} from the address balance${
        plan.coins.length
          ? ` + ${plan.coins.length} Coin object(s), ` +
            `${formatUnits(plan.remainder, SUI_DECIMALS)} SUI stays in the Coin`
          : ', no Coin object touched'
        }; gas paid from the address balance`
    )
    let digest
    try {
      // Sign exactly the bytes the node resolved and checked.
      digest = await executeAndVerify(client, bytes, signer)
    } catch (err) {
      throw withGasHint(err, funds)
    }
    return report(digest)
  }

  // For `max` the budget reserved for the amount and the budget of the real
  // transaction must be the same: when they differ (larger or smaller, the
  // shape with Coin objects can be cheaper than the probe) the amount is
  // worked out again for the real budget. If the attempts run out on the safe
  // side (the last build asks for less than was reserved) that last build is
  // signed and the screen shows the reserve.
  let safeLast = null
  for (let attempt = 1; attempt <= MAX_GAS_ATTEMPTS; attempt += 1) {
    safeLast = null
    if (gasBudget >= funds.addressBalance) {
      console.log(
        'The address balance cannot pay the gas budget; paying gas with the gas coin.'
      )
      return viaGasCoin()
    }
    if (isMax) {
      // Recomputed for every budget: the address balance covers the budget
      // here, so the most that can go out is everything else.
      bigIntAmount = maxSuiAmount({
        addressBalance: funds.addressBalance,
        coins,
        gasBudget,
      })
      if (bigIntAmount <= 0n) {
        throw new Error(
          `Nothing to send: the balance ${formatUnits(funds.total, SUI_DECIMALS)} SUI ` +
            `does not exceed the gas budget ${formatUnits(gasBudget, SUI_DECIMALS)} SUI.`
        )
      }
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
          network,
        })
        const realBudget = BigInt(data.gasData.budget)
        const done = { plan, amount: bigIntAmount, bytes, data, reserved: gasBudget }
        if (!isMax || realBudget === gasBudget) {
          return send(done)
        }
        // max, budget below the reserve (verify refused anything above it):
        // reserve the real one and build again.
        safeLast = done
        retryBudget = realBudget
      }
    }
    if (!safeLast) {
      if (retryBudget > MAX_SUI_GAS_BUDGET) {
        throw new Error(
          `The node asks for an implausible gas budget (${retryBudget} MIST); ` +
            'nothing was sent. Check the RPC node.'
        )
      }
    }
    gasBudget = retryBudget
  }
  if (safeLast) return send(safeLast)
  throw new Error(
    'Could not build a SUI transfer whose gas the address balance pays ' +
      `after ${MAX_GAS_ATTEMPTS} attempts; nothing was sent.`
  )
}

// Decimals of well known tokens, so that `-y` (no human looking at the
// numbers) can check what the node reports. Sources: the mainnet coin types
// are the ones Circle (native USDC) and the Sui Bridge / Wormhole (USDT)
// publish for Sui; testnet USDC is Circle's testnet deployment. Testnet USDT
// is NOT published by its issuer: it is just the test token the CLI tests use,
// listed as an exception so that testnet runs work. All report 6 decimals in
// their on-chain CoinMetadata (cross-checked against the public full nodes on
// 2026-12-07; a node cannot vouch for itself, so any other entry must come
// from the issuer's documentation). An entry only counts on its own network.
const KNOWN_TOKEN_DECIMALS = [
  { network: 'mainnet', symbol: 'USDC', decimals: 6, coinType: '0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC' },
  { network: 'mainnet', symbol: 'USDT', decimals: 6, coinType: '0x375f70cf2ae4c00bf37117d0c85a2c71545e6ee05c4a5c7d282cd66a4504b068::usdt::USDT' },
  { network: 'mainnet', symbol: 'USDT (Wormhole)', decimals: 6, coinType: '0xc060006111016b8a020ad5b33834984a437aaa7d3c74c18e09a95d48aceab08c::coin::COIN' },
  { network: 'testnet', symbol: 'USDC', decimals: 6, coinType: '0xa1ec7fc00a6f40db9693ad1415d0c193ad3906494428cf252621037bd7117e29::usdc::USDC' },
  { network: 'testnet', symbol: 'USDT', decimals: 6, coinType: '0xaeb43b38a849ca57db490eea40d0d62ec76e57e9d0abbef83a688a257048969d::usdt::USDT' },
]

/**
 * Compare the decimals the node reports with what the user passed
 * (`--decimals N`) and with the built in list. Returns 'flag' / 'list' when a
 * trusted value agrees with the node, null when nothing could vouch for it;
 * throws when a trusted value disagrees (the node is lying or wrong).
 */
const checkNodeDecimals = ({ ftoken, network, nodeDecimals, userDecimals, normalizeStructTag }) => {
  let trusted = null
  if (userDecimals !== undefined && userDecimals !== null && userDecimals !== '') {
    const n = Number(userDecimals)
    if (!Number.isInteger(n) || n < 0 || n > 38) {
      throw new Error(`Invalid --decimals ${sanitize(userDecimals)}: expected an integer from 0 to 38.`)
    }
    if (n !== nodeDecimals) {
      throw new Error(
        `The node reports ${nodeDecimals} decimals for this token but --decimals ${n} was given; ` +
          'nothing was sent. Check the token and the RPC node.'
      )
    }
    trusted = 'flag'
  }
  const key = normalizeStructTag(ftoken)
  const known = KNOWN_TOKEN_DECIMALS.find(
    t => t.network === network && normalizeStructTag(t.coinType) === key
  )
  if (known) {
    if (known.decimals !== nodeDecimals) {
      throw new Error(
        `The node reports ${nodeDecimals} decimals for ${known.symbol} but it has ${known.decimals}; ` +
          'nothing was sent. Check the RPC node.'
      )
    }
    trusted = trusted || 'list'
  }
  return trusted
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
  // Every Coin object the node lists must be a Coin of this token: a node
  // could slip in a Coin of another (valuable) token, which a plain
  // split + transfer would happily send.
  const coinTypeOf = type => {
    try {
      return normalizeStructTag(type)
    } catch (e) {
      return null
    }
  }
  const expectedCoinType = normalizeStructTag(`0x2::coin::Coin<${normalizeStructTag(ftoken)}>`)
  if (objects.some(coin => coinTypeOf(coin.type) !== expectedCoinType)) {
    throw new Error(
      `The node listed a Coin object that is not a Coin<${sanitize(ftoken, 120)}>; ` +
        'nothing was sent. Check the RPC node.'
    )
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
  // `max`: everything of the token (address balance + Coin objects); gas is
  // paid in SUI, so it does not reduce the token amount.
  const isMax = isMaxAmount(amount)
  if (isMax && !reported.splitKnown) {
    throw new Error(
      `The node did not report the coin objects / address balance split of ${symbol}, ` +
        'so the whole balance cannot be determined for max; nothing was sent. ' +
        'Enter the amount instead of max.'
    )
  }
  const bigIntAmount = isMax ? funds.total : toBaseUnits(amount, decimals)
  if (isMax && bigIntAmount <= 0n) {
    throw new Error(`Nothing to send: no ${symbol} balance, ${describeFunds(funds, symbol, decimals)}`)
  }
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
  const trustedDecimals = checkNodeDecimals({
    ftoken,
    network,
    nodeDecimals: decimals,
    userDecimals: config.decimals,
    normalizeStructTag,
  })
  const sendingLine =
    `Sending ${isMax ? formatUnits(bigIntAmount, decimals) : sanitize(amount)} ${symbol} = ` +
    `${bigIntAmount} base units ` +
    `(decimals = ${decimals}, coinType = ${sanitize(ftoken, 200)})`
  const shownLine = isMax ? `Max: ${sendingLine}` : sendingLine
  // For `max` the amount is the balance, whatever the decimals are. Otherwise
  // the number of base units comes from decimals that only the node vouches
  // for, unless --decimals or the built in list agree with it. With -y nobody
  // would see the line, so an unvouched token is refused; without -y the user
  // is always asked (below, with the gas), with the base units on screen.
  if (!isMax && trustedDecimals === null && (config.yes || typeof config.confirm !== 'function')) {
    throw new Error(
      `Refusing to send: the token decimals (${decimals}) come only from the node. ` +
        `Pass --decimals ${decimals} (after checking them), or use the interactive confirmation; nothing was sent.`
    )
  }
  let why = ''
  if (!isMax) {
    why =
      trustedDecimals === null
        ? `The decimals (${decimals}) come from the node and are not a known value; pass --decimals ${decimals} once you have checked them.`
        : `The decimals (${decimals}) agree with ${trustedDecimals === 'flag' ? '--decimals' : 'the built in token list'}.`
  }
  const tx = new Transaction()
  tx.setSender(owner)
  buildTokenTransfer(tx, {
    plan,
    amount: bigIntAmount,
    receiver,
    ftoken,
  })
  // Build here, exactly as signAndExecuteTransaction would, check what the node
  // resolved (gas, inputs, commands) and sign those very bytes.
  const maxPrice = await readMaxGasPrice(client)
  const bytes = await tx.build({ client })
  verifyTokenTransfer(tx.getData(), {
    maxPrice,
    plan,
    amount: bigIntAmount,
    receiver,
    owner,
    ftoken,
    normalizeStructTag,
    network,
  })
  await confirmOrPrint(config, {
    owner,
    lines: [shownLine, why, gasLine(tx.getData().gasData)].filter(Boolean),
  })
  const digest = await executeAndVerify(client, bytes, signer)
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
  maxSuiAmount,
  buildSuiTransfer,
  verifySuiTransfer,
  verifyGasCoinTransfer,
  readMaxGasPrice,
  MAX_SUI_GAS_PRICE,
  SUI_CHAIN_IDS,
  verifyTokenTransfer,
  checkNodeDecimals,
  KNOWN_TOKEN_DECIMALS,
  selectCoins,
  withGasHint,
  parseGasBudget,
  loadSdk,
}
