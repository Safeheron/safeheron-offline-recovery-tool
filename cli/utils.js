/* eslint-disable no-console */
const BigNumber = require('bignumber.js')

/** `max` (any case, surrounding spaces ignored) asks for "send everything that can be sent". */
const isMaxAmount = amount =>
  typeof amount === 'string' && amount.trim().toLowerCase() === 'max'

const MAX_ONLY_SUI = 'max is only supported for Sui'

const parseAmount = (amount, coinDecimals) => new BigNumber(amount).shiftedBy(coinDecimals).integerValue()

const logReceipt = (blockchain, explorer) => {
  console.log('The transaction has been sent successfully!')
  console.log(
    '--------------------------------------------------------------------------------------------'
  )
  console.log(`Open link below to see transaction in ${blockchain} explorer`)
  console.log(explorer)
  console.log(
    '--------------------------------------------------------------------------------------------'
  )
}

const startTaskPolling = (task, interval, duration) => new Promise(resolve => {
    const endTime = Date.now() + duration * 1000
    const poll = async () => {
      if (Date.now() < endTime) {
        try {
          const finished = await task()
          if (finished) {
            resolve(true)
            return
          }
        } catch (error) {
          //
        }
        setTimeout(poll, interval * 1000)
      } else {
        resolve(false)
      }
    }
    poll()
  })

module.exports = {
  isMaxAmount,
  MAX_ONLY_SUI,
  parseAmount,
  logReceipt,
  startTaskPolling,
}
